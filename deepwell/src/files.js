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
 *   book.folder = files.adopt(store.folder, "Lisen och tjuven");  // one that is on disk already, taken over
 *   ...
 *   delete node.preview;                           // the preview's files go, the rest stays
 *   delete shelf.node;                             // everything of the node goes
 *   await well.releaseAll();                       // or Fountain's background work
 *
 * It runs on Node only, and is not part of Deepwell's index, which also loads in a browser.
 */

import { readdir, rm } from "node:fs/promises";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, join, resolve, sep } from "node:path";
import { Synchronized, Index, weak, registerClasses } from "./index.js";

const roots = new WeakMap(); // well → { root, remove, grace }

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

  /** Directories are released only once the store has its file root: before, they wait. */
  static releasable(well) {
    return roots.has(well);
  }

  /**
   * Called when a Directory has been reclaimed: deletes the directory. Deleting what is gone is
   * no error. A directory at a chosen path is deleted only if no object stands for the path
   * now: one that was claimed again meanwhile is the new object's, with what is in it.
   */
  static async release(fields, well) {
    const configured = roots.get(well);
    if (configured === undefined) throw new Error("A Directory was reclaimed, and the store has no file root: fileRoot(well, directory).");
    const path = inside(configured.root, fields.path);
    if (fields.claimed !== true) return dispose(configured, path);
    // Whether the path is still wanted, and moving it aside if it is not, happen in one turn:
    // no claim comes in between, and a claim after it finds no directory there, or a whole one.
    let wanted = false;
    well.atomic(() => {
      const registry = well.root[REGISTRY];
      const entries = registry instanceof DirectoryPaths ? registry.get(fields.path) : [];
      wanted = entries.some((entry) => standsFor(entry) !== undefined);
      if (!wanted) for (const entry of entries) registry.delete(entry);
    });
    if (wanted) return;
    if (configured.grace > 0) return putAway(configured.root, path);
    const aside = moveAside(configured.root, path);
    if (aside !== null) await configured.remove(aside);
  }
}

/** A directory released: deleted, or, with a grace period, put away to be deleted when it is over. */
function dispose(configured, path) {
  if (configured.grace > 0) return putAway(configured.root, path);
  return configured.remove(path);
}

/** Where the store keeps its chosen paths: an index at this field of its root. */
const REGISTRY = "Deepwell.files";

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

/** The object an entry names, if it exists. */
function standsFor(entry) {
  return entry.directory ? entry.directory.deref() : undefined;
}

registerClasses({ "Deepwell.Directory": Directory, "Deepwell.DirectoryPaths": DirectoryPaths, "Deepwell.ClaimedPath": ClaimedPath });

/** Names of directories being deleted: no name given by `directory` or `claim` begins so. */
const ASIDE = ".removing-";

/**
 * Where released directories wait out a grace period: `.removed/<when>-<random>/`, holding the
 * directory under its own name and `removed.json`, which says where it was and when it went.
 */
const REMOVED = ".removed";
const RECORD = "removed.json";

/** Where a sweep puts the directories nobody owns: `.unowned/<when>-<random>/`, as the removed ones. */
const UNOWNED = ".unowned";
const FOUND = "unowned.json";

/**
 * Moves a released directory into the removed ones (or, from a sweep, an unowned one into those),
 * by one rename: whole, or not at all. Its place there, or null if it was not there.
 */
function putAway(root, path, [folder, record, field] = [REMOVED, RECORD, "removed"]) {
  const now = new Date();
  const place = join(root, folder, now.toISOString().replace(/[:.]/g, "-") + "-" + randomBytes(6).toString("hex"));
  mkdirSync(place, { recursive: true });
  writeFileSync(join(place, record), JSON.stringify({ path: path.slice(root.length + 1), [field]: now.getTime() }) + "\n");
  try {
    renameSync(path, join(place, basename(path)));
    return place;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    rmSync(place, { recursive: true, force: true });
    return null;
  }
}

/** The removed directories whose grace period is over, deleted: each in its turn. */
async function purge(root, grace, remove, now = Date.now()) {
  const removed = join(root, REMOVED);
  const entries = statSync(removed, { throwIfNoEntry: false })?.isDirectory() ? readdirSync(removed) : [];
  for (const name of entries) {
    const record = readRecord(join(removed, name));
    if (record === null || now - record.removed >= grace) await remove(join(removed, name));
  }
}

function readRecord(place) {
  const file = join(place, RECORD);
  if (!statSync(file, { throwIfNoEntry: false })?.isFile()) return null;
  const record = JSON.parse(readFileSync(file, "utf8"));
  return typeof(record?.removed) === "number" ? record : null;
}


/** The names of the directories in one, read without blocking: none if it is not there. */
async function directoriesIn(path) {
  const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
}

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
 * with one), not beginning with "." (the root's own: what is being removed) or "-", and not ending
 * with a space or a ".". Not a fresh one's.
 */
const REFUSED = /[\u0000-\u001f\u007f/\\:*?"<>|]/;
const claimable = (name) => typeof(name) === "string" && name !== "" && !REFUSED.test(name) && !/^[.\-\s]/.test(name) && !/[.\s]$/.test(name) && Buffer.byteLength(name) <= 255;
const FRESH = /-[0-9a-f]{24}$/;
function checkName(name) {
  if (!claimable(name)) {
    throw new Error("A claimed directory's name is one level, without \\ / : * ? \" < > | or control characters, not beginning with \".\", \"-\" or a space, and not ending with \".\" or a space: not \"" + name + "\".");
  }
  if (FRESH.test(name)) throw new Error("The name \"" + name + "\" ends as a fresh directory's does (files.directory), and cannot be claimed.");
}

const clean = (label) => String(label).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+/, "").slice(0, 60);
// A name that is never given twice: the label is for people, the random part is what makes it
// unique (96 bits: no two alike among any number of directories a disk can hold). A path is
// therefore never used again, also not while the directory that had it is still being deleted.
const unique = (label) => (label ? clean(label) + "-" : "") + randomBytes(12).toString("hex");

/**
 * Gives a store its file root: the directory under which its Directory objects live. Nothing
 * else should write there. `remove(path)` deletes a directory with what is in it; it is given
 * for tests, and for disks that need their own way.
 */
export function fileRoot(well, directory, { remove = (path) => rm(path, { recursive: true, force: true }), grace = 0 } = {}) {
  const root = resolve(directory);
  mkdirSync(root, { recursive: true });
  roots.set(well, { root, remove, grace });
  // What was moved aside to be deleted, and was not, because the server stopped: deleted now,
  // or tried again at the next start. And what was put away, whose grace period is over.
  for (const name of readdirSync(root)) {
    if (name.startsWith(ASIDE)) Promise.resolve().then(() => remove(join(root, name))).catch(() => {});
  }
  if (grace > 0) Promise.resolve().then(() => purge(root, grace, remove)).catch(() => {});
  // Whether an object stands for a path now
  const isOwned = (path) => {
    const registry = well.root[REGISTRY];
    return registry instanceof DirectoryPaths && registry.get(path).some((entry) => standsFor(entry) !== undefined);
  };
  const claim = (parent, name) => {
    checkName(name);
    const path = parent === null ? name : parent.path + "/" + name;
    inside(root, path);
    if (!(well.root[REGISTRY] instanceof DirectoryPaths)) well.root[REGISTRY] = new DirectoryPaths();
    const registry = well.root[REGISTRY];
    const [entry] = registry.get(path);
    const existing = entry === undefined ? undefined : standsFor(entry);
    if (existing !== undefined) return existing;
    const made = new Directory(path, parent, true);
    if (entry === undefined) registry.add(new ClaimedPath(path, weak(made)));
    else entry.directory = weak(made);
    return made;
  };
  return {
    root,
    /**
     * With a grace period: the released directories whose period is over, deleted. Done when the
     * root is given; an application that runs for long calls it now and then.
     */
    purge(now = Date.now()) {
      return grace > 0 ? purge(root, grace, remove, now) : Promise.resolve();
    },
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
     * earlier object left that is not deleted yet. Whoever refers to the object shares the
     * directory, and it is deleted when the last of them no longer does.
     *
     * Call it in a transaction that stores what it gives: an entry names the object weakly, and
     * a weak reference to an object that is not stored cannot be written. What is found in a
     * directory claimed again may be unfinished: tell finished from unfinished, by a file
     * written last, or by what an object says of it.
     */
    claim,
    /**
     * Takes over a directory that is on disk already: `claim`, for a path that must exist. It
     * makes no directory, and deletes none. For a tree made before the store owned it: claimed
     * level by level, parents first, in transactions of a few hundred; claiming again gives the
     * same objects, so a taking over that stopped halfway is done again from the start.
     */
    adopt(parent, name) {
      checkName(name);
      const path = parent === null ? name : parent.path + "/" + name;
      if (!statSync(inside(root, path), { throwIfNoEntry: false })?.isDirectory()) throw new Error("There is no directory \"" + path + "\" to adopt.");
      return claim(parent, name);
    },
    /**
     * The directories under the root that nobody owns, found by walking the directories at chosen
     * paths (the root, and each one claimed): of what is in each, a directory with a name that
     * can be claimed, whose path no object stands for and none is being released from. Not
     * deleted, ever: with `act: "report"` (the default) only listed, with `act: "aside"` also
     * moved, each by one rename, into `.unowned/<when>-<random>/`, beside `unowned.json` (where
     * it was, when it was found), where a person decides; moved back, it can be adopted.
     *
     * `consider(path)` says which to look at: a claimed directory may hold directories of its own
     * that are its business (an application's work folders), not the store's. Fresh names
     * (`directory`, `inside`) are not looked at: they are not in the registry of chosen paths.
     * It reads the disk without blocking, and looks at the registry again just before it moves.
     *
     * Returns `{ unowned: [path], aside: [place] }`, paths relative to the root.
     */
    async sweep({ act = "report", consider = () => true } = {}) {
      // What is owned now, and what is being released
      const registry = well.root[REGISTRY];
      const owned = registry instanceof DirectoryPaths ? registry.members().filter((entry) => standsFor(entry) !== undefined).map((entry) => entry.path) : [];
      const releasing = new Set(well.waitingReleases().filter((waiting) => waiting.className === "Deepwell.Directory").map((waiting) => waiting.fields.path));
      // Each directory owned, and the root: what in it is a directory nobody owns
      const found = [];
      for (const container of ["", ...owned]) {
        for (const name of await directoriesIn(container === "" ? root : join(root, container))) {
          const path = container === "" ? name : container + "/" + name;
          if (claimable(name) && !FRESH.test(name) && !releasing.has(path) && !isOwned(path) && consider(path)) found.push(path);
        }
      }
      // Moved aside, each if nobody owns it still
      const aside = [];
      for (const path of act === "aside" ? found : []) {
        const place = isOwned(path) ? null : putAway(root, join(root, path), [UNOWNED, FOUND, "found"]);
        if (place !== null) aside.push(place.slice(root.length + 1));
      }
      return { unowned: found, aside };
    },
    /** The absolute path of a Directory object. */
    pathOf(object) {
      return inside(root, object.path);
    },
    /** The absolute path of a Directory object, made on disk if it is missing. */
    ensure(object) {
      const path = inside(root, object.path);
      mkdirSync(path, { recursive: true });
      return path;
    },
  };
}
