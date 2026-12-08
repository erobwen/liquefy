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
 *
 * It runs on Node only, and is not part of Deepwell's index, which also loads in a browser.
 */

import { rm } from "node:fs/promises";
import { mkdirSync, readdirSync, renameSync, existsSync, statSync, rmdirSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join, resolve, sep, dirname } from "node:path";
import { Synchronized, Index, weak, synchronized, registerClasses, model } from "./index.js";

const roots = new WeakMap(); // well → what fileRoot set up for it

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

  constructor(path, parent = null, claimed = false) {
    super();
    this.path = path;
    // The directory this one is inside, if any. The reference keeps that one's object, and so
    // its directory, for as long as this one lives: a directory is never deleted from around
    // one that is still in use.
    this.parent = parent;
    // At a chosen path (`claim`): another object may come to stand for the path after this one
    // is reclaimed, and before its directory is deleted.
    if (claimed) this.claimed = true;
  }

  /** A Directory is released once the store has its file root: until then, its tombstone waits. */
  static canRelease(well) {
    return roots.has(well);
  }

  /**
   * Called when a Directory has been reclaimed: deletes the directory, or with a grace period
   * moves it to `.removed/`. Deleting what is gone is no error. A directory at a chosen path is
   * let go only if no object stands for the path now: one that was claimed again meanwhile is
   * the new object's, with what is in it.
   */
  static async release(fields, well) {
    const configured = roots.get(well);
    if (configured === undefined) throw new Error("A Directory was reclaimed, and the store has no file root: fileRoot(well, directory).");
    const path = inside(configured.root, fields.path);
    if (fields.claimed === true && stillWanted(well, fields.path)) return;
    await configured.letGo(path, fields.path, fields.claimed === true);
  }

  /**
   * Called when releasing has failed too often (Deepwell's `releaseAttempts`): the directory is
   * moved to `.unowned/` under the root, where people find it, and is never deleted there.
   */
  static abandon(fields, well) {
    const configured = roots.get(well);
    if (configured === undefined) throw new Error("A Directory was given up, and the store has no file root.");
    const path = inside(configured.root, fields.path);
    if (fields.claimed === true && stillWanted(well, fields.path)) return;
    configured.putAside(path, fields.path, UNOWNED);
  }
}

/** Where the store keeps its chosen paths: an index at this field of its root. */
const REGISTRY = "Deepwell.files";
/** Where it keeps the renames and moves whose disk side is not yet done. */
const MOVES = "Deepwell.files.moves";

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
function stillWanted(well, path) {
  let wanted = false;
  well.atomic(() => {
    const registry = well.root[REGISTRY];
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
 */
export function fileRoot(well, directory, { remove = (path) => rm(path, { recursive: true, force: true }), grace = null, now = () => Date.now() } = {}) {
  const root = resolve(directory);
  mkdirSync(root, { recursive: true });
  if (grace !== null && !(typeof(grace) === "number" && grace >= 0)) throw new Error("fileRoot(): grace is a number of milliseconds.");
  const before = roots.get(well);
  if (before !== undefined && before.timer !== null) clearInterval(before.timer);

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

  /** Deletes what has waited in `.removed/` longer than the grace period. */
  function purge() {
    if (grace === null) return;
    const place = join(root, REMOVED);
    let names;
    try {
      names = readdirSync(place);
    } catch (error) {
      return;
    }
    const time = now();
    for (const name of names) {
      const at = timeOf(name.split("+")[0]);
      if (!(time - at >= grace)) continue;
      const aside = moveAside(root, join(place, name));
      if (aside !== null) Promise.resolve().then(() => remove(aside)).catch(() => {});
    }
  }

  /** Brings a released directory at a chosen path back from `.removed/`, if it is there and nothing is at its path. */
  function restore(relative) {
    if (grace === null) return false;
    const absolute = inside(root, relative);
    if (existsSync(absolute)) return false;
    let names;
    try {
      names = readdirSync(join(root, REMOVED));
    } catch (error) {
      return false;
    }
    const wanted = flat(relative);
    const found = names.filter((name) => {
      const at = name.indexOf("+");
      const rest = name.slice(at + 1).replace(/~\d+$/, "");
      return at !== -1 && rest === wanted;
    }).sort();
    if (found.length === 0) return false;
    mkdirSync(dirname(absolute), { recursive: true });
    renameSync(join(root, REMOVED, found[found.length - 1]), absolute);
    return true;
  }

  /** Renames on disk what stored renames and moves name, and forgets them. */
  function completeMoves() {
    const moves = well.root[MOVES];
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
        putAside(absolute, relative, REMOVED, stampOf(now()) + "+");
        purge();
        return;
      }
      if (!claimed) return remove(absolute);
      // Moved aside first: a claim after this finds no directory there, or a whole one.
      const aside = moveAside(root, absolute);
      if (aside !== null) await remove(aside);
    },
  };
  roots.set(well, configured);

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
    if (!(well.root[REGISTRY] instanceof DirectoryPaths)) well.root[REGISTRY] = new DirectoryPaths();
    return well.root[REGISTRY];
  }

  /** The path a Directory object has, checked against the one it is inside. */
  function current(object) {
    const parent = object.parent;
    if (parent && typeof(parent.path) === "string" && !object.path.startsWith(parent.path + "/")) {
      throw new Error("The directory \"" + object.path + "\" was made by files.inside() in one that was renamed or moved since, to \"" + parent.path + "\": a directory that is renamed or moved has only claimed directories inside it.");
    }
    return inside(root, object.path);
  }

  const files = {
    root,
    /** A new Directory object, with a path of its own under the root. The directory is made on disk by `ensure`. */
    directory(label = "") {
      return new Directory(unique(label));
    },
    /**
     * A new Directory object for a directory inside another's. It has an owner of its own, and
     * goes when its object is reclaimed. It refers to the directory around it, which therefore
     * stays for as long as this one does: the outer one goes last, or both go together.
     */
    inside(parent, label = "") {
      return new Directory(parent.path + "/" + unique(label), parent);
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
      const path = parent === null ? name : parent.path + "/" + name;
      inside(root, path);
      const paths = registry();
      const entries = paths.get(path);
      for (const entry of entries) {
        const existing = standsFor(entry);
        if (existing !== undefined) return existing;
      }
      const made = new Directory(path, parent, true);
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
      const path = parent === null ? name : parent.path + "/" + name;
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
      const from = object.path;
      const to = parent === null ? name : parent.path + "/" + name;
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
      if (!(well.root[MOVES] instanceof DirectoryMoves)) well.root[MOVES] = new DirectoryMoves();
      well.root[MOVES].pending.push(new DirectoryMove(from, to));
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
     */
    sweep({ act = "report", consider = () => true } = {}) {
      if (act !== "report" && act !== "aside") throw new Error("files.sweep(): act is \"report\" or \"aside\".");
      completeMoves();
      const paths = well.root[REGISTRY];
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
      return { unowned, unchecked };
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
  return files;
}
