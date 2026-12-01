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
 *   ...
 *   delete node.preview;                           // the preview's files go, the rest stays
 *   delete shelf.node;                             // everything of the node goes
 *   await well.releaseAll();                       // or Fountain's background work
 *
 * It runs on Node only, and is not part of Deepwell's index, which also loads in a browser.
 */

import { rm } from "node:fs/promises";
import { mkdirSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { resolve, sep } from "node:path";
import { Synchronized, registerClasses } from "./index.js";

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
 * `files.directory()` and `files.inside()`, never with a path of the application's choosing,
 * so that no two objects stand for the same directory (whitepaper section 8.19).
 *
 * It is the server's only: a client has no use for a path on the server's disk.
 */
export class Directory extends Synchronized {
  static serverOnly = true;

  constructor(path, parent = null) {
    super();
    this.path = path;
    // The directory this one is inside, if any. The reference keeps that one's object, and so
    // its directory, for as long as this one lives: a directory is never deleted from around
    // one that is still in use.
    this.parent = parent;
  }

  /** Called when a Directory has been reclaimed: deletes the directory. Deleting what is gone is no error. */
  static async release(fields, well) {
    const configured = roots.get(well);
    if (configured === undefined) throw new Error("A Directory was reclaimed, and the store has no file root: fileRoot(well, directory).");
    await configured.remove(inside(configured.root, fields.path));
  }
}

registerClasses({ "Deepwell.Directory": Directory });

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
