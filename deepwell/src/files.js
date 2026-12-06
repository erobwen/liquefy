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
 *   ...
 *   delete node.preview;                           // the preview's files go, the rest stays
 *   delete shelf.node;                             // everything of the node goes
 *   await well.releaseAll();                       // or Fountain's background work
 *
 * It runs on Node only, and is not part of Deepwell's index, which also loads in a browser.
 */

import { rm } from "node:fs/promises";
import { mkdirSync, readdirSync, renameSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join, resolve, sep } from "node:path";
import { Synchronized, Index, weak, registerClasses } from "./index.js";

const roots = new WeakMap(); // well → { root, remove }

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

  /**
   * Called when a Directory has been reclaimed: deletes the directory. Deleting what is gone is
   * no error. A directory at a chosen path is deleted only if no object stands for the path
   * now: one that was claimed again meanwhile is the new object's, with what is in it.
   */
  static async release(fields, well) {
    const configured = roots.get(well);
    if (configured === undefined) throw new Error("A Directory was reclaimed, and the store has no file root: fileRoot(well, directory).");
    const path = inside(configured.root, fields.path);
    if (fields.claimed !== true) return configured.remove(path);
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
    const aside = moveAside(configured.root, path);
    if (aside !== null) await configured.remove(aside);
  }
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

/** A chosen name: one level, of letters, digits, dots, dashes and underscores, not a fresh one's. */
function checkName(name) {
  if (typeof(name) !== "string" || !/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(name)) {
    throw new Error("A claimed directory's name is one level of letters, digits, \".\", \"-\" and \"_\", not beginning with \".\" or \"-\": not \"" + name + "\".");
  }
  if (/-[0-9a-f]{24}$/.test(name)) throw new Error("The name \"" + name + "\" ends as a fresh directory's does (files.directory), and cannot be claimed.");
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
export function fileRoot(well, directory, { remove = (path) => rm(path, { recursive: true, force: true }) } = {}) {
  const root = resolve(directory);
  mkdirSync(root, { recursive: true });
  roots.set(well, { root, remove });
  // What was moved aside to be deleted, and was not, because the server stopped: deleted now,
  // or tried again at the next start.
  for (const name of readdirSync(root)) {
    if (name.startsWith(ASIDE)) Promise.resolve().then(() => remove(join(root, name))).catch(() => {});
  }
  return {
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
     * earlier object left that is not deleted yet. Whoever refers to the object shares the
     * directory, and it is deleted when the last of them no longer does.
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
      if (!(well.root[REGISTRY] instanceof DirectoryPaths)) well.root[REGISTRY] = new DirectoryPaths();
      const registry = well.root[REGISTRY];
      const [entry] = registry.get(path);
      const existing = entry === undefined ? undefined : standsFor(entry);
      if (existing !== undefined) return existing;
      const made = new Directory(path, parent, true);
      if (entry === undefined) registry.add(new ClaimedPath(path, weak(made)));
      else entry.directory = weak(made);
      return made;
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
