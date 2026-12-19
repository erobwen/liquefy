/**
 * Directories outside the store, owned by objects in it (design section 9.5; whitepaper section
 * 8.19). A `Directory` is a stored object that stands for one directory under a root that
 * belongs to the store. While something refers to the object, the directory stays. When the
 * collector reclaims the object, the directory is deleted, with everything in it, in the
 * background.
 *
 *   import { open } from "@liquefy/deepwell";
 *   import { fileRoot } from "@liquefy/deepwell/files";
 *
 *   const well = open({ store });
 *   const files = fileRoot(well, "/data/work");
 *
 *   node.work = files.directory("harbour");        // a new Directory, with a path of its own
 *   const path = files.ensure(node.work);          // the directory on disk, made if missing
 *   node.preview = files.inside(node.work, "preview");     // a directory inside it, with an owner of its own
 *   node.gif = files.claim(node.work, "to-gif");   // a directory at a chosen path, shared by whoever claims it
 *   item.folder = files.adopt(null, "my-book");    // a chosen path that is on disk already
 *   files.rename(item.folder, "my-book-2");        // the disk follows when the transaction is stored
 *   ...
 *   delete node.preview;                           // the preview's files go, the rest stays
 *   delete shelf.node;                             // everything of the node goes
 *   await well.releaseAll();                       // or Fountain's background work
 *
 *   files.sweep();                                 // what lies under the root that nothing owns
 *   files.watch(({ added, changed, removed, missing }) => ...);   // what changes on disk, by anyone
 *
 * A store may have several file roots, each by a name of the application's (a work directory of
 * its own: `fileRoot(well, "/mnt/share/work", { name: "share" })`); the one without a name is the
 * default. A Directory belongs to the root it was made under, and its release waits while that
 * root is not given, as all of them wait before any is.
 *
 * It runs on Node only, and is not part of Deepwell's index, which also loads in a browser.
 */

import { rm } from "node:fs/promises";
import { mkdirSync, readdirSync, renameSync, existsSync, statSync, rmdirSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join, resolve, sep, dirname, basename } from "node:path";
import { Synchronized, Index, weak, synchronized, registerClasses, model } from "./index.js";
import { watchTree } from "./watch.js";

const roots = new WeakMap(); // well → Map(name → what fileRoot set up for it): its file roots, "" the default one

/** What fileRoot set up for the root of this name that a store has now, or undefined. */
const rootOf = (well, name) => roots.get(well)?.get(name ?? "");

/** The absolute path of a relative one under a root: never the root itself, never outside it. */
function inside(root, relative) {
  if (typeof(relative) !== "string" || relative === "") throw new Error("A directory object has a path.");
  const absolute = resolve(root, relative);
  if (absolute === root || !absolute.startsWith(root + sep)) throw new Error("The path \"" + relative + "\" is not inside the file root.");
  return absolute;
}

/**
 * A directory that belongs to the store: `path` is relative to the store's file root. Made by
 * `files.directory()` and `files.inside()`, with a fresh name, or by `files.claim()`, at a
 * chosen path; never by the application itself, so that no two objects stand for the same
 * directory (design section 9.5).
 *
 * It is the server's only: a client has no use for a path on the server's disk.
 */
export class Directory extends Synchronized {
  static serverOnly = true;

  constructor(path, parent = null, claimed = false, root = "") {
    super();
    this.path = path;
    // The file root it is under, by its name: none for the default one
    if (root !== "") this.root = root;
    // The directory this one is inside, if any. The reference keeps that one's object, and so
    // its directory, for as long as this one lives: a directory is never deleted from around
    // one that is still in use.
    this.parent = parent;
    // At a chosen path (`claim`): another object may come to stand for the path after this one
    // is reclaimed, and before its directory is deleted.
    if (claimed) this.claimed = true;
  }

  /** A Directory is released while the store has the file root it is under: until that is given, its tombstone waits. */
  static canRelease(well, fields) {
    return rootOf(well, fields?.root) !== undefined;
  }

  /**
   * Called when a Directory has been reclaimed: deletes the directory, or with a grace period
   * moves it to `.removed/`. Deleting what is gone is no error. A directory at a chosen path is
   * let go only if no object stands for the path now: one that was claimed again meanwhile is
   * the new object's, with what is in it.
   */
  static async release(fields, well) {
    const configured = rootOf(well, fields.root);
    if (configured === undefined) throw new Error("A Directory was reclaimed, and the store has no file root " + JSON.stringify(fields.root ?? "") + ": fileRoot(well, directory).");
    const path = inside(configured.root, fields.path);
    if (fields.claimed === true && stillWanted(well, fields.path, fields.root)) return;
    await configured.letGo(path, fields.path, fields.claimed === true);
  }

  /**
   * Called when releasing has failed too often (Deepwell's `releaseAttempts`): the directory is
   * moved to `.unowned/` under the root, where people find it, and is never deleted there.
   */
  static abandon(fields, well) {
    const configured = rootOf(well, fields.root);
    if (configured === undefined) throw new Error("A Directory was given up, and the store has no file root " + JSON.stringify(fields.root ?? "") + ".");
    const path = inside(configured.root, fields.path);
    if (fields.claimed === true && stillWanted(well, fields.path, fields.root)) return;
    configured.putAside(path, fields.path, UNOWNED);
  }
}

/** Where the store keeps its chosen paths: an index at this field of its root (a named file root's: at `Deepwell.files:name`). */
const REGISTRY = "Deepwell.files";
/** Where it keeps the renames and moves whose disk side is not yet done (a named file root's: at `Deepwell.files.moves:name`). */
const MOVES = "Deepwell.files.moves";
/** A field of the store's root as a file root of this name has it. */
const fieldOf = (field, name) => (name ?? "") === "" ? field : field + ":" + name;

/** The directories at chosen paths, by path: one entry for each path, naming its object weakly. */
class DirectoryPaths extends Index {
  static serverOnly = true;
  keyOf(entry) { return entry.path; }
}

/**
 * A chosen path, and the object that stands for it. The reference is weak: the entry does not
 * keep the object. While the object exists, also unreachable and not yet reclaimed, claiming the
 * path gives it again; once it has been reclaimed, a new object takes the entry.
 */
class ClaimedPath extends Synchronized {
  static serverOnly = true;
  constructor(path, directory) {
    super();
    this.path = path;
    this.directory = directory;
  }
}

/** The renames and moves stored, whose directories are still to be renamed on disk. */
class DirectoryMoves extends Synchronized {
  static serverOnly = true;
  constructor() {
    super();
    this.pending = synchronized([]);
  }
}

/** A rename or move: the directory at `from` goes to `to`, once the transaction is stored. */
class DirectoryMove extends Synchronized {
  static serverOnly = true;
  constructor(from, to) {
    super();
    this.from = from;
    this.to = to;
  }
}

/** The object an entry names, if it exists. */
function standsFor(entry) {
  return entry.directory ? entry.directory.deref() : undefined;
}

/**
 * Whether an object stands for a chosen path now; if none does, its entries are removed. In one
 * turn with what the caller does next on disk, so that no claim comes in between.
 */
function stillWanted(well, path, root) {
  let wanted = false;
  well.atomic(() => {
    const registry = well.root[fieldOf(REGISTRY, root)];
    const entries = registry instanceof DirectoryPaths ? registry.get(path) : [];
    wanted = entries.some((entry) => standsFor(entry) !== undefined);
    if (!wanted) for (const entry of entries) registry.delete(entry);
  });
  return wanted;
}

registerClasses({
  "Deepwell.Directory": Directory, "Deepwell.DirectoryPaths": DirectoryPaths, "Deepwell.ClaimedPath": ClaimedPath,
  "Deepwell.DirectoryMoves": DirectoryMoves, "Deepwell.DirectoryMove": DirectoryMove,
});

/** Names of directories being deleted: no name given by `directory` or `claim` begins so. */
const ASIDE = ".removing-";
/** Where released directories wait out a grace period, and where those given up are put. */
const REMOVED = ".removed";
const UNOWNED = ".unowned";
/** A fresh name ends so (see `unique`). */
const FRESH = /-[0-9a-f]{24}$|^[0-9a-f]{24}$/;

/** Renames a directory aside, under the root, to be deleted there: its new path, or null if it was not there. */
function moveAside(root, path) {
  const aside = join(root, ASIDE + randomBytes(12).toString("hex"));
  try {
    renameSync(path, aside);
    return aside;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

/**
 * A chosen name: one level, as people name folders - letters of any language, digits, spaces and
 * punctuation - but none of the characters a file system of Windows refuses (a tree may be shared
 * with one), not beginning with "." (the root's own: what is being removed), "-" or a space, and
 * not ending with a space or a ".". Not a fresh one's.
 */
const REFUSED = /[\u0000-\u001f\u007f/\\:*?"<>|]/;
const claimable = (name) => typeof(name) === "string" && name !== "" && !REFUSED.test(name) && !/^[.\-\s]/.test(name) && !/[.\s]$/.test(name) && Buffer.byteLength(name) <= 255;
function checkName(name) {
  if (!claimable(name)) {
    throw new Error("A claimed directory's name is one level, without \\ / : * ? \" < > | or control characters, not beginning with \".\", \"-\" or a space, and not ending with \".\" or a space: not \"" + name + "\".");
  }
  if (/-[0-9a-f]{24}$/.test(name)) throw new Error("The name \"" + name + "\" ends as a fresh directory's does (files.directory), and cannot be claimed.");
}

const clean = (label) => String(label).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+/, "").slice(0, 60);
// A name that is never given twice: the label is for people, the random part is what makes it
// unique (96 bits: no two alike among any number of directories a disk can hold). A path is
// therefore never used again, also not while the directory that had it is still being deleted.
const unique = (label) => (label ? clean(label) + "-" : "") + randomBytes(12).toString("hex");

/** A relative path as one name, for `.removed/` and `.unowned/`: "a/b/c" is "a+b+c". */
const flat = (relative) => relative.split("/").join("+");

/** A moment as a name that sorts as time does: 20261208T104200123Z. */
const stampOf = (time) => new Date(time).toISOString().replace(/[-:.]/g, "");
/** The moment a stamp names, or NaN. */
function timeOf(stamp) {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})Z$/.exec(stamp);
  return m === null ? NaN : Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], +m[7]);
}

/**
 * Gives a store its file root: the directory under which its Directory objects live. Nothing
 * else should write there. Until it is given, the releases of Directory objects wait.
 *
 * - `remove(path)` deletes a directory with what is in it; it is given for tests, and for disks
 *   that need their own way.
 * - `grace`, in milliseconds: a released directory is moved to `.removed/` under the root, named
 *   by when and from where, and deleted when the grace period is over. Claiming its path within
 *   it brings it back.
 * - `now()`: the time, for tests.
 * - `name`: one of several roots, by the application's name for it ("" the default one). Its
 *   Directory objects are its own, and given again - at another directory, if that is where it
 *   is now - it finds them.
 */
export function fileRoot(well, directory, { name: rootName = "", remove = (path) => rm(path, { recursive: true, force: true }), grace = null, now = () => Date.now() } = {}) {
  if (typeof(rootName) !== "string") throw new Error("fileRoot(): a file root's name is a string.");
  const root = resolve(directory);
  mkdirSync(root, { recursive: true });
  if (grace !== null && !(typeof(grace) === "number" && grace >= 0)) throw new Error("fileRoot(): grace is a number of milliseconds.");
  if (!roots.has(well)) roots.set(well, new Map());
  const before = roots.get(well).get(rootName);
  if (before !== undefined && before.timer !== null) clearInterval(before.timer);
  // This root's own fields of the store's root
  const REGISTRY_FIELD = fieldOf(REGISTRY, rootName);
  const MOVES_FIELD = fieldOf(MOVES, rootName);
  /** A Directory of this root's, or an error: a path of another root's means nothing here. */
  const own = (object) => {
    if ((object?.root ?? "") !== rootName) throw new Error("The directory \"" + object?.path + "\" is under another file root (" + JSON.stringify(object?.root ?? "") + ").");
    return object;
  };

  /** Moves a directory to a folder under the root, named by its path: where it went, or null if it was not there. */
  function putAside(absolute, relative, folder, prefix = "") {
    const place = join(root, folder);
    mkdirSync(place, { recursive: true });
    const name = prefix + flat(relative);
    let target = join(place, name);
    for (let n = 2; existsSync(target); n++) target = join(place, name + "~" + n);
    try {
      renameSync(absolute, target);
      return target;
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  }

  // The names in `.removed/`, as last read and as this file root has changed them since, or null
  // before the first reading. Reading it takes long when it holds a grace period's releases, on
  // a network disk above all, so it is read when the file root is given and at each purge, not
  // for each claim. What a person moves in or out by hand is seen at the next purge; what is
  // found gone when it is to be brought back is looked for again.
  let waiting = null;
  function readWaiting() {
    try {
      waiting = new Set(readdirSync(join(root, REMOVED)));
    } catch (error) {
      waiting = new Set();
    }
    return waiting;
  }

  /** Deletes what has waited in `.removed/` longer than the grace period. */
  function purge() {
    if (grace === null) return;
    const place = join(root, REMOVED);
    const time = now();
    for (const name of [...readWaiting()]) {
      const at = timeOf(name.split("+")[0]);
      if (!(time - at >= grace)) continue;
      const aside = moveAside(root, join(place, name));
      waiting.delete(name);
      if (aside !== null) Promise.resolve().then(() => remove(aside)).catch(() => {});
    }
  }

  /** Brings a released directory at a chosen path back from `.removed/`, if it is there and nothing is at its path. */
  function restore(relative) {
    if (grace === null) return false;
    const absolute = inside(root, relative);
    if (existsSync(absolute)) return false;
    const wanted = flat(relative);
    for (const again of [false, true]) {
      const names = again || waiting === null ? readWaiting() : waiting;
      const found = [...names].filter((name) => {
        const at = name.indexOf("+");
        const rest = name.slice(at + 1).replace(/~\d+$/, "");
        return at !== -1 && rest === wanted;
      }).sort();
      if (found.length === 0) return false;
      const name = found[found.length - 1];
      mkdirSync(dirname(absolute), { recursive: true });
      try {
        renameSync(join(root, REMOVED, name), absolute);
        waiting.delete(name);
        return true;
      } catch (error) {
        // Taken out of .removed/ by hand since it was read: read it again, once.
        if (error.code !== "ENOENT" || again) throw error;
      }
    }
    return false;
  }

  /** Renames on disk what stored renames and moves name, and forgets them. */
  function completeMoves() {
    const moves = well.root[MOVES_FIELD];
    if (!(moves instanceof DirectoryMoves) || moves.pending.length === 0) return;
    const done = [];
    for (const move of [...moves.pending]) {
      if (model.identityOf(move) === undefined) continue; // its transaction is not stored yet
      const from = inside(root, move.from);
      const to = inside(root, move.to);
      if (existsSync(from)) {
        // An empty directory made at the new path before the disk followed, by ensure(), is taken
        // over. Anything else there is left, and so is the directory: sweep() reports it.
        if (existsSync(to)) {
          try {
            rmdirSync(to);
          } catch (error) {
            // not empty
          }
        }
        if (!existsSync(to)) {
          mkdirSync(dirname(to), { recursive: true });
          renameSync(from, to);
        }
      }
      done.push(move);
    }
    if (done.length > 0) {
      well.atomic(() => {
        for (const move of done) {
          const at = moves.pending.indexOf(move);
          if (at !== -1) moves.pending.splice(at, 1);
        }
      });
    }
  }
  let completing = false;
  const completeSoon = () => {
    if (completing) return;
    completing = true;
    setImmediate(() => {
      completing = false;
      if (!well.closed) completeMoves();
    });
  };

  const configured = {
    root,
    remove,
    timer: null,
    putAside,
    /** Deletes a released directory, or moves it to `.removed/` for the grace period. */
    async letGo(absolute, relative, claimed) {
      if (grace !== null) {
        // Purged on the timer, not here: purging reads all of `.removed/`, which holds a grace
        // period's releases, and a collection that releases many reads it once for each.
        const target = putAside(absolute, relative, REMOVED, stampOf(now()) + "+");
        if (target !== null && waiting !== null) waiting.add(basename(target));
        return;
      }
      if (!claimed) return remove(absolute);
      // Moved aside first: a claim after this finds no directory there, or a whole one.
      const aside = moveAside(root, absolute);
      if (aside !== null) await remove(aside);
    },
  };
  roots.get(well).set(rootName, configured);

  // What was moved aside to be deleted, and was not, because the server stopped: deleted now,
  // or tried again at the next start. Renames whose disk side a crash cut off are done.
  for (const name of readdirSync(root)) {
    if (name.startsWith(ASIDE)) Promise.resolve().then(() => remove(join(root, name))).catch(() => {});
  }
  completeMoves();
  if (grace !== null) {
    purge();
    configured.timer = setInterval(() => {
      if (well.closed) clearInterval(configured.timer);
      else purge();
    }, Math.max(1000, Math.min(grace, 60 * 60 * 1000)));
    if (typeof(configured.timer.unref) === "function") configured.timer.unref();
  }

  function registry() {
    if (!(well.root[REGISTRY_FIELD] instanceof DirectoryPaths)) well.root[REGISTRY_FIELD] = new DirectoryPaths();
    return well.root[REGISTRY_FIELD];
  }

  /**
   * Of the paths that went from the disk, the chosen paths an object stands for, at them or
   * inside them, whose directory is not there now: what `sweep()` reports as missing.
   */
  function missingOf(removed) {
    const paths = well.root[REGISTRY_FIELD];
    if (!(paths instanceof DirectoryPaths) || removed.length === 0) return [];
    const found = new Set();
    for (const path of removed) {
      const entries = [...paths.get(path), ...paths.entries({ after: path + "/", before: path + "/￿" }).map(({ member }) => member)];
      for (const entry of entries) {
        if (standsFor(entry) === undefined) continue; // reclaimed: its directory is going
        if (!statSync(join(root, entry.path), { throwIfNoEntry: false })?.isDirectory()) found.add(entry.path);
      }
    }
    return [...found].sort();
  }

  /** The path a Directory object has, checked against the one it is inside. */
  function current(object) {
    const parent = own(object).parent;
    if (parent && typeof(parent.path) === "string" && !object.path.startsWith(parent.path + "/")) {
      throw new Error("The directory \"" + object.path + "\" was made by files.inside() in one that was renamed or moved since, to \"" + parent.path + "\": a directory that is renamed or moved has only claimed directories inside it.");
    }
    return inside(root, object.path);
  }

  const files = {
    root,
    /** A new Directory object, with a path of its own under the root. The directory is made on disk by `ensure`. */
    directory(label = "") {
      return new Directory(unique(label), null, false, rootName);
    },
    /**
     * A new Directory object for a directory inside another's. It has an owner of its own, and
     * goes when its object is reclaimed. It refers to the directory around it, which therefore
     * stays for as long as this one does: the outer one goes last, or both go together.
     */
    inside(parent, label = "") {
      return new Directory(own(parent).path + "/" + unique(label), parent, false, rootName);
    },
    /**
     * The Directory object at a chosen path: `name` inside `parent`'s directory, or under the
     * root if `parent` is null. Claiming a path that an object stands for gives that object,
     * also one that is unreachable and not yet reclaimed, which a reference then rescues.
     * Otherwise a new object stands for it, and finds on disk whatever is there, also what an
     * earlier object left that is not deleted yet, or, with a grace period, what waits in
     * `.removed/`, which is brought back. Whoever refers to the object shares the directory, and
     * it is deleted when the last of them no longer does.
     *
     * Call it in a transaction that stores what it gives: an entry names the object weakly, and
     * a weak reference to an object that is not stored cannot be written. What is found in a
     * directory claimed again may be unfinished: tell finished from unfinished, by a file
     * written last, or by what an object says of it.
     */
    claim(parent, name) {
      checkName(name);
      const path = parent === null ? name : own(parent).path + "/" + name;
      inside(root, path);
      const paths = registry();
      const entries = paths.get(path);
      for (const entry of entries) {
        const existing = standsFor(entry);
        if (existing !== undefined) return existing;
      }
      const made = new Directory(path, parent, true, rootName);
      if (entries.length === 0) paths.add(new ClaimedPath(path, weak(made)));
      else entries[0].directory = weak(made);
      restore(path);
      return made;
    },
    /**
     * Claims a path that is on disk already: for taking over a tree that was made before the
     * store owned it. It refuses if there is no directory there, and makes and deletes nothing.
     * Claiming again gives the same object, so a take-over of many directories, in batches of a
     * transaction each, goes on where it stopped (design section 9.5).
     */
    adopt(parent, name) {
      checkName(name);
      const path = parent === null ? name : own(parent).path + "/" + name;
      const absolute = inside(root, path);
      let isDirectory = false;
      try {
        isDirectory = statSync(absolute).isDirectory();
      } catch (error) {
        isDirectory = false;
      }
      if (!isDirectory) throw new Error("files.adopt(): there is no directory at \"" + path + "\" to adopt.");
      return files.claim(parent, name);
    },
    /** Renames a claimed directory where it is. See `move`. */
    rename(object, name) {
      return files.move(object, object.parent || null, name);
    },
    /**
     * Moves a claimed directory into another, or under the root if `parent` is null, as `name`,
     * its own name by default. The paths of the object and of the claimed directories inside it
     * change in the transaction, with the move recorded; the disk follows once the transaction
     * is stored, and a move that a crash cut off is done when the file root is given again.
     * Whoever refers to the objects finds them at their new paths. A directory made by
     * `inside()` within it does not follow: rename and move what has claimed directories inside.
     */
    move(object, parent, name = object.path.slice(object.path.lastIndexOf("/") + 1)) {
      if (!(object instanceof Directory) || object.claimed !== true) throw new Error("Only a directory at a chosen path (files.claim) is renamed or moved.");
      checkName(name);
      const from = own(object).path;
      const to = parent === null ? name : own(parent).path + "/" + name;
      if (to === from) return object;
      if (parent !== null && (parent === object || parent.path.startsWith(from + "/"))) throw new Error("A directory is not moved into itself.");
      inside(root, to);
      const paths = registry();
      if (paths.get(to).some((entry) => standsFor(entry) !== undefined)) throw new Error("The path \"" + to + "\" is claimed already.");
      if (existsSync(inside(root, to))) throw new Error("There is something at \"" + to + "\" on disk already.");
      // The object's entry and those of the claimed directories inside it, by their paths.
      const affected = [...paths.get(from), ...paths.entries({ after: from + "/", before: from + "/￿" }).map(({ member }) => member)];
      for (const entry of affected) {
        const standing = standsFor(entry);
        if (standing === undefined) {
          paths.delete(entry); // reclaimed: its release finds nothing at the old path
          continue;
        }
        const moved = to + entry.path.slice(from.length);
        for (const stale of paths.get(moved)) paths.delete(stale);
        entry.path = moved;
        standing.path = moved;
      }
      object.parent = parent;
      if (!(well.root[MOVES_FIELD] instanceof DirectoryMoves)) well.root[MOVES_FIELD] = new DirectoryMoves();
      well.root[MOVES_FIELD].pending.push(new DirectoryMove(from, to));
      completeSoon();
      return object;
    },
    /**
     * Looks for directories that nothing owns: at the top level of the root, and in every
     * claimed directory, where a claimed path may begin. A directory there with a name that can
     * be claimed, which no claimed path names, is `unowned`: made for a transaction that was
     * never stored, copied in by hand, or left by another program. Its paths are relative to the
     * root, with "/". `consider(path)` says which to look at: a claimed directory may hold
     * directories of its own that are its business, such as an application's work folders.
     * Fresh names cannot be told from those of objects without reading the whole store: those at
     * the top level are listed apart, as `unchecked`, and those deeper, made by `inside()`, are
     * not looked at. With `act: "aside"`, the unowned are moved to `.unowned/`, each whole.
     * Nothing is ever deleted. Call it outside a transaction.
     *
     * It also finds what went the other way: `missing`, the chosen paths an object stands for
     * whose directory is not on disk (deleted, or moved, by someone else) - for the application
     * to let their objects go, or make them again. A path whose object is reclaimed is not
     * missing: its directory is going.
     */
    sweep({ act = "report", consider = () => true } = {}) {
      if (act !== "report" && act !== "aside") throw new Error("files.sweep(): act is \"report\" or \"aside\".");
      completeMoves();
      const paths = well.root[REGISTRY_FIELD];
      // An entry whose object is reclaimed is a release on its way: not unowned.
      const claimed = new Set(paths instanceof DirectoryPaths ? paths.members().map((entry) => entry.path) : []);
      const unowned = [];
      const unchecked = [];
      const directoriesIn = (directory) => {
        try {
          return readdirSync(directory, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
        } catch (error) {
          if (error.code === "ENOENT" || error.code === "ENOTDIR") return [];
          throw error;
        }
      };
      for (const container of ["", ...claimed]) {
        for (const name of directoriesIn(container === "" ? root : join(root, container))) {
          if (name.startsWith(".")) continue;
          const path = container === "" ? name : container + "/" + name;
          if (FRESH.test(name)) {
            if (container === "") unchecked.push(name);
            continue;
          }
          if (!claimable(name) || claimed.has(path) || !consider(path)) continue;
          unowned.push(path);
        }
      }
      if (act === "aside") for (const path of unowned) putAside(join(root, path), path, UNOWNED);
      // Owned, and gone from the disk
      const standing = paths instanceof DirectoryPaths ? paths.members().filter((entry) => standsFor(entry) !== undefined).map((entry) => entry.path) : [];
      const missing = standing.filter((path) => !statSync(join(root, path), { throwIfNoEntry: false })?.isDirectory());
      return { unowned, unchecked, missing };
    },
    /**
     * Watches the tree under the root for changes, made by the server or by anyone else: copied
     * in, deleted or unzipped by hand, written by another program. `onChange({ added, changed,
     * removed, missing })` is called with a batch at a time, as paths relative to the root, with
     * "/": the directories and files added and removed, and the files changed (a directory is
     * not "changed" when something in it is: that is reported by its own path). `missing` is what
     * `sweep()` reports as missing, for what this batch removed: the chosen paths an object
     * stands for whose directory is gone, for the application to let their objects go, in a
     * transaction, or make them again. The root's own names, beginning with ".", are not
     * watched.
     *
     * - `consider(path, directory)` says what to watch; a directory it refuses is left out with
     *   everything in it.
     * - `mode`: "auto" (the default), "events" or "poll". "events" takes the operating system's
     *   events, reported once things have been quiet for `debounce` ms (500); "poll" reads the
     *   whole tree every `interval` ms (60000) and compares. "auto" polls on a network disk (SMB,
     *   NFS, WSL's drives of Windows), where a watch does not see what other machines write, and
     *   goes to polling when a watch fails; `onMode(mode, reason)` says so.
     * - `onError(error)`: a reading that failed. Watching goes on.
     *
     * Returns `{ mode, reason, ready, stop() }`: `ready` is a promise of the first reading of the
     * tree, from which changes are reported. It stops when the store is closed. It keeps no
     * process alive.
     */
    watch(onChange, { consider = () => true, mode, debounce, interval, onMode, onError, detect, watch } = {}) {
      if (typeof(onChange) !== "function") throw new Error("files.watch(onChange): onChange({ added, changed, removed, missing }) is called with what changed.");
      if (well.closed) throw new Error("files.watch(): the store is closed.");
      const watching = watchTree(root, {
        mode, debounce, interval, onMode, onError, detect, watch,
        consider: (path, directory) => !(path.indexOf("/") === -1 && path.startsWith(".")) && consider(path, directory),
        onChange: ({ added, changed, removed }) => {
          if (well.closed) return;
          onChange({ added, changed, removed, missing: missingOf(removed) });
        },
      });
      const forget = well.whenClosed(() => watching.stop());
      const stop = watching.stop;
      watching.stop = () => {
        forget();
        stop();
      };
      return watching;
    },
    /** Deletes what has waited in `.removed/` past the grace period. It is also done on a timer. */
    purge,
    /** The absolute path of a Directory object. */
    pathOf(object) {
      return current(object);
    },
    /** The absolute path of a Directory object, made on disk if it is missing. */
    ensure(object) {
      completeMoves();
      const path = current(object);
      mkdirSync(path, { recursive: true });
      return path;
    },
  };

  // Validation (validateWell): the directories on disk against the Directory objects stored.
  const removeValidator = well.addValidator(rootName === "" ? "files" : "files:" + rootName, (context) => validateRoot(context));
  well.whenClosed(removeValidator);

  /**
   * The directories of this root against the objects that stand for them (design section 9.5):
   *
   * - a directory with a fresh name, at the top or inside a directory an object stands for,
   *   that no object stands for: left on disk, which nothing will ever delete (an error);
   * - a Directory object whose directory is not there: `ensure()` makes one when asked, so this
   *   is a warning, and an error for a chosen path (sweep's `missing`);
   * - what `sweep()` finds unowned at chosen names (a warning: copied in, or another program's);
   * - what waits in `.unowned/`, and directories being deleted when the store was stopped.
   *
   * Directories being released, whose objects are reclaimed and whose tombstones wait, are not
   * findings. Since every record is read anyway, the fresh names that `sweep()` leaves as
   * `unchecked` are checked here.
   */
  function validateRoot({ records }) {
    const findings = [];
    const finding = (rule, message, severity, ids = []) => findings.push({ layer: "deepwell", rule, severity, message: "File root " + JSON.stringify(rootName === "" ? root : rootName) + ": " + message, ids });
    const owned = new Map(); // path → identity
    for (const id of records.get("Deepwell.Directory") || []) {
      const record = well.db.get(id);
      if (!record || typeof(record.path) !== "string" || (record.root ?? "") !== rootName) continue;
      owned.set(record.path, id);
    }
    const releasing = new Set();
    for (const { value } of well.db.tombstones()) {
      const record = value && value.record;
      if (record && record.$class === "Deepwell.Directory" && (record.root ?? "") === rootName && typeof(record.path) === "string") releasing.add(record.path);
    }
    const directoriesIn = (absolute) => {
      try {
        return readdirSync(absolute, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
      } catch (error) {
        return [];
      }
    };
    // Fresh names, at the top and inside what objects stand for, down the tree of owned paths.
    const visit = (relative) => {
      for (const name of directoriesIn(relative === "" ? root : join(root, relative))) {
        if (relative === "" && name.startsWith(".")) continue;
        const path = relative === "" ? name : relative + "/" + name;
        if (owned.has(path)) {
          visit(path);
          continue;
        }
        if (FRESH.test(name) && !releasing.has(path)) finding("unowned", "the directory " + path + " has a fresh name, and no object stands for it: nothing will delete it.", "error");
      }
    };
    visit("");
    for (const [path, id] of owned) {
      if (statSync(join(root, path), { throwIfNoEntry: false })?.isDirectory()) continue;
      const claimedPath = !FRESH.test(path.split("/").pop());
      if (!claimedPath) finding("absent", "the Directory " + id + " has no directory at " + path + " (ensure() makes it when asked).", "warning", [id]);
    }
    const swept = files.sweep(); // which completes the moves a crash cut off
    const moves = well.root[MOVES_FIELD];
    if (moves instanceof DirectoryMoves) {
      for (const move of moves.pending) {
        if (model.identityOf(move) === undefined) continue; // its transaction is not stored yet
        finding("moves", "the move of " + move.from + " to " + move.to + " is not done, and could not be completed: is something at " + move.to + " already?", "error");
      }
    }
    // What waits in .removed/ is deleted when its grace period is over, at most an interval later.
    let removed = [];
    try {
      removed = readdirSync(join(root, REMOVED));
    } catch (error) {
      // none
    }
    const interval = grace === null ? 0 : Math.max(1000, Math.min(grace, 60 * 60 * 1000));
    for (const name of removed) {
      const at = timeOf(name.split("+")[0]);
      if (grace === null) finding("removed", "a released directory waits in .removed/, and this root has no grace period to delete it after: " + name + ".", "warning");
      else if (!(now() - at < grace + 2 * interval)) finding("removed", "a released directory has waited in .removed/ past its grace period: " + name + ".", "warning");
    }
    for (const path of swept.unowned) finding("unowned", "the directory " + path + " has a name that can be claimed, and no claim names it: copied in, or another program's.", "warning");
    for (const path of swept.missing) finding("missing", "the chosen path " + path + " has an object that stands for it, and no directory.", "error", owned.has(path) ? [owned.get(path)] : []);
    for (const name of directoriesIn(join(root, UNOWNED))) finding("abandoned", "a directory whose release was given up waits in .unowned/: " + name + ".", "warning");
    for (const name of readdirSync(root)) {
      if (name.startsWith(ASIDE)) finding("aside", "a directory moved aside to be deleted is still there: " + name + ".", "warning");
    }
    return findings;
  }
  return files;
}
