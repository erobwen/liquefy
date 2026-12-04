/**
 * The picture library's server: a Fountain with a library of pictures imported from a directory
 * of originals, converted between formats by an external program, run as jobs. It serves the
 * protocol over WebSockets at /fountain and, in development, the page through Vite, on one port.
 *
 *   npm start -w @liquefy/fountain.pictures      → http://localhost:5191
 *
 * Environment: PORT, DATA (the database and the work directories; ./data), ORIGINALS (the
 * pictures to import; ./originals, made with 300 pictures if it is missing), DELAY (how long
 * each conversion takes at least, in milliseconds), CONCURRENCY (conversions at once), VITE=0 (serve
 * the protocol only), REMOVE_DELAY (milliseconds added to deleting each directory: a slow disk),
 * VERIFY_DELAY, THUMBNAIL_DELAY (milliseconds the verifier and the thumbnailer wait between
 * batches, to watch them work).
 */

import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { dirname, join, relative } from "node:path";
import { openSync, readSync, closeSync, readdirSync, readFileSync, mkdtempSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { MemoryStore } from "@liquefy/aquifer";
import { LmdbStore } from "@liquefy/aquifer/src/store/LmdbStore.js";
import { open, registerClasses, Synchronized, synchronized, Index } from "@liquefy/deepwell";
import { fileRoot } from "@liquefy/deepwell/files";
import { createFountain, Session, Job, runProcess, RemoteError } from "@liquefy/fountain";
import { serveWebSockets } from "@liquefy/fountain/websocket";
import { defineClasses, selectors, tagsOf, CODE, FORMATS, OPERATIONS, PAGE_SIZE, TAG_LIMIT } from "./shared/classes.js";
import { infoOf } from "./converter/images.js";
import { generateOriginals } from "./converter/generate.js";

const here = dirname(fileURLToPath(import.meta.url));
const CONVERTER = join(here, "converter", "convert.js");
const VERIFIER = join(here, "workers", "verifier.js");
const THUMBNAILER = join(here, "workers", "thumbnailer.js");

const classes = defineClasses({ Synchronized, synchronized });
registerClasses(classes);
const { PicturesLibrary: Library, PicturesPicture: Picture, PicturesConversion: Conversion, PicturesThumbnail: Thumbnail, PicturesVerification: Verification, PicturesThumbnailing: Thumbnailing, PicturesTag: Tag } = classes;

/**
 * The library's pictures, in the order of their originals' names, which is the order they are
 * imported in: what holds them (Deepwell's indexes.md M3), and what the library's pages read
 * (Fountain's queries.md). The server's only: it is at the root, which no client holds.
 */
class PicturesByOriginal extends Index {
  keyOf(picture) { return picture.original; }
}

/**
 * The pictures by name, without regard to case: what the search reads. A rename moves a picture
 * in it, in the transaction that renamed it (Deepwell's indexes.md T1).
 */
class PicturesByName extends Index {
  keyOf(picture) { return picture.name.toLowerCase(); }
}

/**
 * The tags by name: what holds them, and what a client's list of tags reads. A tag has an index
 * of its own, `pictures`, a PicturesByOriginal of the pictures that have it: an index files a
 * member under one key (Deepwell's indexes.md), so a picture with five tags is a member of five
 * indexes. A path of several tags is a query of the smallest of them, filtered by the others.
 */
class TagsByName extends Index {
  keyOf(tag) { return tag.name; }
}
registerClasses({ PicturesByOriginal, PicturesByName, TagsByName });

/** Gives a picture a tag, which is made if no picture had it. False if it had it already. */
function addTag(root, picture, name) {
  if (picture.tags.includes(name)) return false;
  let [tag] = root.tags.get(name);
  if (tag === undefined) {
    tag = new Tag(name);
    tag.pictures = new PicturesByOriginal();
    root.tags.add(tag);
  }
  tag.pictures.add(picture);
  tag.count++;
  picture.tags.push(name);
  return true;
}

/**
 * Takes a tag from a picture. False if it did not have it. A tag that no picture has any more is
 * kept, with its index, and not listed: a query of a path with it stays live, and shows the
 * pictures given the tag again.
 */
function removeTag(root, picture, name) {
  const at = picture.tags.indexOf(name);
  if (at === -1) return false;
  picture.tags.splice(at, 1);
  const [tag] = root.tags.get(name);
  if (tag === undefined) return true;
  tag.pictures.delete(picture);
  tag.count--;
  return true;
}

/** A tag's name as it is kept: trimmed, in lower case, without "/". Null if nothing is left. */
function tagName(text) {
  const name = typeof text === "string" ? text.trim().toLowerCase().replaceAll("/", "") : "";
  return name === "" || name.length > 40 ? null : name;
}

/**
 * A page of up to a hundred pictures, as libraries kept them before their pages were queries:
 * registered so that such a library can be read, once, as the server starts, and migrated.
 */
export class PicturesPage extends Synchronized {}
registerClasses({ PicturesPage });

export const USERS = ["ann", "ben", "cy"];
export const PASSWORD = "pictures";

/** What a running server knows besides its database: where the files are, and how to convert. */
const contexts = new WeakMap(); // fountain → { files, originals, delay, verifyDelay, thumbnailDelay }

/**
 * The session: every method here is a remote method. Each is answered at once: it changes the
 * shared objects and queues jobs, and the work is done afterwards (guide, section 2.2).
 */
class PicturesSession extends Session {
  signedIn() {
    this.home = this.fountain.well.root.library;
    // The user's name, on the session that every client of it holds: the user object itself is
    // in no selection, and would be a stub (guide, section 2.3).
    this.userName = this.user.name;
  }

  get library() {
    return this.fountain.well.root.library;
  }

  /** Imports what is new among the originals: one job, which adds pictures a few at a time. */
  importOriginals() {
    signedInOnly(this);
    const library = this.library;
    if (library.importJob && (library.importJob.state === "queued" || library.importJob.state === "running")) return false;
    library.importJob = this.fountain.enqueue(new Job("import", { target: library, progress: 0 }));
    library.stats.queued++;
    return true;
  }

  /**
   * Makes a preview of each picture: the picture decoded, and its thumbnail, in a directory
   * inside its work directory. The first few are queued at once; the rest are queued by a job, a
   * few at a time, each a transaction of its own (guide, section 2.7): a call that made a hundred
   * jobs and their directories at once kept the server from answering anyone for 150 to 250 ms.
   * The rest are not written to meanwhile: giving each the waiting job cost as much as queueing
   * it. They show as queued when their batch is, and one queued meanwhile by another call is
   * left as it is.
   */
  preview(...nodes) {
    signedInOnly(this);
    const wanted = nodes.filter((node) => node instanceof Picture && !busy(node));
    const now = wanted.slice(0, PREVIEW_BATCH);
    const later = wanted.slice(PREVIEW_BATCH);
    for (const node of now) queuePreview(this.fountain, node);
    if (later.length > 0) {
      const job = this.fountain.enqueue(new Job("queuePreviews", { target: this.library, nodes: synchronized(later) }));
      this.library.stats.queued++;
    }
    return wanted.length;
  }

  /**
   * Verifies the originals: a job that starts the verifier, a worker client that reads them in a
   * process of its own and writes what it finds (workers/verifier.js). Cancelling the
   * verification's job stops it, and keeps what it wrote.
   */
  verify() {
    signedInOnly(this);
    const library = this.library;
    if (library.verification !== null && busy(library.verification)) return false;
    library.verification = new Verification(library, library.stats.pictures);
    library.verification.job = this.fountain.enqueue(new Job("verify", { target: library.verification }));
    library.stats.queued++;
    return true;
  }

  /**
   * Makes a thumbnail for every picture that has none: a job that starts the thumbnailer, a
   * worker client that reads the originals in a process of its own and gives each picture its
   * thumbnail (workers/thumbnailer.js). A client that shows thumbnails subscribes to its pictures
   * with them (the selector "pictures"), and sees them arrive. Cancelling the job stops it, and
   * keeps what it made.
   */
  makeThumbnails() {
    signedInOnly(this);
    const library = this.library;
    if (library.thumbnailing !== null && busy(library.thumbnailing)) return false;
    library.thumbnailing = new Thumbnailing(library, library.stats.pictures);
    library.thumbnailing.job = this.fountain.enqueue(new Job("thumbnails", { target: library.thumbnailing }));
    library.stats.queued++;
    return true;
  }

  /**
   * The library's pictures, in the order they were imported, a hundred at a time: a live query,
   * which the client subscribes to with the selector "pictures", and pages by writing its
   * cursors. Imported and removed pictures come and go as it happens.
   */
  browse() {
    signedInOnly(this);
    return this.fountain.query(this, this.fountain.well.root.pictures, { limit: PAGE_SIZE }, { maxLimit: PAGE_SIZE });
  }

  /**
   * The pictures of a path, a set of tags: those that have every one of them, in the order of
   * their originals, a hundred at a time, and of those, with `text`, the ones whose names begin
   * with it. A live query, subscribed to with the selector "pictures" and paged by its cursors,
   * as browse and search are, which it is without tags. With tags it is a query of the index of
   * the tag that the fewest pictures have, filtered by the others and by the name: a picture
   * tagged, renamed, imported or removed meanwhile comes and goes as it happens. A computation
   * examines at most twenty pages of that index (queries.md Q4): where the others refuse more
   * than that, a page is not full, and says that there is more.
   */
  explore(tags = [], text = "") {
    signedInOnly(this);
    if (!Array.isArray(tags) || tags.some((tag) => typeof tag !== "string") || typeof text !== "string") throw new RemoteError("A path is a list of tags.");
    const root = this.fountain.well.root;
    const names = [...new Set(tags)];
    const prefix = text.trim().toLowerCase();
    if (names.length === 0) return prefix === "" ? this.browse() : this.search(text);
    // A tag that was never given has no index: the path is read from the others', or from the
    // library's, and filtered by it, so that it shows the pictures given the tag later.
    const found = names.map((name) => root.tags.get(name)[0]).filter(Boolean);
    const smallest = found.length === 0 ? null : found.reduce((least, tag) => (tag.count < least.count ? tag : least));
    const others = names.filter((name) => smallest === null || name !== smallest.name);
    const filter = others.length === 0 && prefix === "" ? undefined
      : (picture) => others.every((name) => picture.tags.includes(name)) && picture.name.toLowerCase().startsWith(prefix);
    return this.fountain.query(this, smallest === null ? root.pictures : smallest.pictures, { limit: PAGE_SIZE }, { filter, maxLimit: PAGE_SIZE, scan: 20 * PAGE_SIZE });
  }

  /** The tags that pictures have, in order of their names, each with how many have it: a live query, subscribed to with the selector "tags". */
  tags() {
    signedInOnly(this);
    return this.fountain.query(this, this.fountain.well.root.tags, { limit: TAG_LIMIT }, { filter: (tag) => tag.count > 0, maxLimit: TAG_LIMIT });
  }

  /** Gives pictures a tag. Returns how many did not have it. */
  tag(name, ...pictures) {
    signedInOnly(this);
    const tag = tagName(name);
    if (tag === null) throw new RemoteError("Not a tag.");
    const root = this.fountain.well.root;
    return pictures.filter((picture) => picture instanceof Picture && root.pictures.has(picture) && addTag(root, picture, tag)).length;
  }

  /** Takes a tag from pictures. Returns how many had it. */
  untag(name, ...pictures) {
    signedInOnly(this);
    const root = this.fountain.well.root;
    return pictures.filter((picture) => picture instanceof Picture && root.pictures.has(picture) && removeTag(root, picture, name)).length;
  }

  /**
   * The pictures whose names begin with `text`, without regard to case, a hundred at a time: a
   * live query, which the client subscribes to with the selector "pictures", and pages by writing its cursors. Renamed, imported and removed pictures come and
   * go as it happens. An empty text is every picture, by name.
   */
  search(text) {
    signedInOnly(this);
    const prefix = String(text ?? "").trim().toLowerCase();
    const range = prefix === "" ? { limit: PAGE_SIZE } : { from: prefix, before: prefix + "\uffff", limit: PAGE_SIZE };
    return this.fountain.query(this, this.fountain.well.root.picturesByName, range, { maxLimit: PAGE_SIZE });
  }

  /** Converts each node to a format, with an operation: a new conversion under it, at once, and a job that fills it in. */
  convert(format, operation, ...nodes) {
    signedInOnly(this);
    if (!FORMATS.includes(format)) throw new RemoteError("No format \"" + format + "\".");
    if (!OPERATIONS.includes(operation)) throw new RemoteError("No operation \"" + operation + "\".");
    const { files } = contexts.get(this.fountain);
    let queued = 0;
    for (const node of nodes) {
      // A conversion is converted further once its own result is there.
      if (node instanceof Conversion && node.file === null) continue;
      if (!(node instanceof Picture) && !(node instanceof Conversion)) continue;
      const conversion = new Conversion(node, format, operation);
      conversion.work = files.inside(node.work, format + "-" + operation);
      node.conversions.push(conversion);
      conversion.job = this.fountain.enqueue(new Job("convert", { target: conversion }));
      this.library.stats.queued++;
      queued++;
    }
    return queued;
  }

  /**
   * Removes pictures and conversions: each is taken out of where it is, and that is all. What it
   * owned, its conversions, thumbnails and directories, goes in the background (guide, section 2.1).
   * A picture is where its indexes are, which hold their members (Deepwell's indexes.md M3).
   */
  remove(...nodes) {
    signedInOnly(this);
    const root = this.fountain.well.root;
    let removed = 0;
    for (const node of nodes) {
      if (node instanceof Picture) {
        if (!root.pictures.delete(node)) continue;
        root.picturesByName.delete(node);
        for (const name of [...node.tags]) removeTag(root, node, name); // its tags' indexes hold it too
        this.library.stats.pictures--;
      } else if (node instanceof Conversion) {
        const at = node.source.conversions.indexOf(node);
        if (at === -1) continue;
        node.source.conversions.splice(at, 1);
      } else continue;
      removed++;
    }
    return removed;
  }

  /** Lets the previews of pictures go: their directories are deleted in the background, the pictures stay. */
  dropPreview(...nodes) {
    signedInOnly(this);
    for (const node of nodes) {
      if (!(node instanceof Picture) || busy(node)) continue;
      node.preview = null;
      node.thumbnail = null;
    }
  }

  /** Cancels the jobs of nodes, of a verification, or of a making of thumbnails. */
  cancel(...nodes) {
    signedInOnly(this);
    for (const node of nodes) if (node.job && busy(node)) this.fountain.cancelJob(node.job);
  }
}

/** Not a method: every method of the session class is one that clients can call. */
function signedInOnly(session) {
  if (session.user === null) throw new RemoteError("Sign in first.");
}

const busy = (node) => node.job !== null && (node.job.state === "queued" || node.job.state === "running");

/** How many previews one transaction queues: those a call queues at once, and each batch after. */
const PREVIEW_BATCH = 10;

/** Queues the preview of a picture, with its directory, in the transaction under way. */
function queuePreview(fountain, picture) {
  const { files } = contexts.get(fountain);
  if (picture.preview === null) picture.preview = files.inside(picture.work, "preview");
  picture.job = fountain.enqueue(new Job("preview", { target: picture }));
  fountain.well.root.library.stats.queued++;
}

/** Counts of jobs, kept in the stats that every client shows, in the transaction that changes each job. */
function countJob(stats, from, to) {
  if (from === "queued" || from === "running") stats[from]--;
  if (to === "queued" || to === "running" || to === "done" || to === "failed") stats[to]++;
}

/** The format and size of a picture, from the first bytes of its file. */
function headerOf(path) {
  const handle = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(256);
    const length = readSync(handle, buffer, 0, buffer.length, 0);
    return infoOf(buffer.subarray(0, length));
  } finally {
    closeSync(handle);
  }
}

const pause = () => new Promise((resolve) => setImmediate(resolve));

/** How many pictures one transaction of the import adds. */
const IMPORT_BATCH = 25;

/** Runs the converter, and gives what it printed: { file, width, height, bytes }. */
async function convert(input, output, format, operation, { name = "result", delay = 0, signal } = {}) {
  const { stdout } = await runProcess(process.execPath, [CONVERTER, input, output, format, operation, "--name=" + name, "--delay=" + delay], { signal, timeout: 60000 });
  return JSON.parse(stdout.trim().split("\n").pop());
}

/** The job handlers. Each runs outside transactions, and writes what it finds as it goes (jobs.md). */
function handlersFor(fountain) {
  const context = contexts.get(fountain);
  const { files, originals } = context;
  const inputOf = (node) => (node instanceof Picture ? join(originals, node.original) : join(files.pathOf(node.work), node.file));

  return {
    /**
     * Adds the originals not yet imported, in order of their paths, 25 at a time:
     * each a transaction of its own, with a pause between, so that clients are answered between
     * them (guide, section 2.7). The originals are the files of the directory and of those inside
     * it; each is tagged by where it was found and what it is called (tagsOf).
     */
    import: async (job, { update }) => {
      const library = job.target;
      const names = readdirSync(originals, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => relative(originals, join(entry.parentPath ?? entry.path, entry.name)).replaceAll("\\", "/"))
        .filter((name) => !name.split("/").some((part) => part.startsWith(".")))
        .sort();
      while (library.imported < names.length) {
        const batch = names.slice(library.imported, library.imported + IMPORT_BATCH);
        const found = batch.map((name) => {
          try {
            return { name, ...headerOf(join(originals, name)) };
          } catch (error) {
            return { name, format: name.split(".").pop(), broken: true };
          }
        });
        update(() => {
          for (const each of found) {
            const picture = new Picture(each.name.split("/").pop().replace(/\.[^.]+$/, ""), each.name, library, each.format);
            picture.width = each.width ?? null;
            picture.height = each.height ?? null;
            picture.broken = each.broken === true;
            picture.work = files.directory(picture.name);
            fountain.well.root.pictures.add(picture);
            fountain.well.root.picturesByName.add(picture);
            for (const tag of tagsOf(each.name)) addTag(fountain.well.root, picture, tag);
          }
          library.imported += found.length;
          library.stats.pictures += found.length;
          job.progress = library.imported / names.length;
        });
        await pause(); // give way between transactions (guide, section 2.7)
      }
    },

    /**
     * Queues the previews that a call left for later, a batch a transaction, with a pause between.
     * A picture that was removed, or was queued by another call meanwhile, is left as it is.
     */
    queuePreviews: async (job, { signal, update }) => {
      const nodes = [...job.nodes];
      for (let at = 0; at < nodes.length && !signal.aborted; at += PREVIEW_BATCH) {
        const batch = nodes.slice(at, at + PREVIEW_BATCH);
        update(() => {
          for (const picture of batch) {
            if (busy(picture) || !fountain.well.root.pictures.has(picture)) continue;
            queuePreview(fountain, picture);
          }
          job.progress = Math.min(1, (at + batch.length) / nodes.length);
        });
        await pause(); // give way between transactions (guide, section 2.7)
      }
    },

    /** Decodes a picture into its preview directory, and makes its thumbnail from it. */
    preview: async (job, { signal, update }) => {
      const picture = job.target;
      const directory = picture.preview;
      if (directory === null) return;
      const output = files.ensure(directory);
      await convert(inputOf(picture), output, "bmp", "none", { name: "full", delay: context.delay, signal });
      update(() => { job.progress = 0.5; });
      const thumb = await convert(join(output, "full.bmp"), output, "bmp", "thumb", { name: "thumb", signal });
      const data = new Uint8Array(readFileSync(join(output, thumb.file)));
      update(() => {
        // Let go of meanwhile: the thumbnail is not wanted any more.
        if (picture.preview !== directory) return;
        picture.thumbnail = new Thumbnail(data, thumb.width, thumb.height);
      });
    },

    /**
     * Verifies the originals in a worker client, signed in as the library's verifier, which
     * writes what it finds and the verification's counts itself. The job ends when it does, and
     * cancelling the job stops it.
     */
    verify: async (job, { signal, fork }) => {
      const verification = job.target;
      const library = verification.library;
      const worker = fork(VERIFIER, {
        user: library.verifier,
        give: { library, verification },
        env: { ORIGINALS: originals, VERIFY_DELAY: String(context.verifyDelay) },
      });
      const code = await worker.exited;
      if (code !== 0 && !signal.aborted) throw new Error("The verifier ended with code " + code + ".");
    },

    /**
     * Makes the thumbnails in a worker client, signed in as the library's thumbnailer, which
     * gives each picture its thumbnail and writes the counts itself. The job ends when it does,
     * and cancelling the job stops it.
     */
    thumbnails: async (job, { signal, fork }) => {
      const thumbnailing = job.target;
      const library = thumbnailing.library;
      const worker = fork(THUMBNAILER, {
        user: library.thumbnailer,
        give: { library, thumbnailing },
        env: { ORIGINALS: originals, THUMBNAIL_DELAY: String(context.thumbnailDelay) },
      });
      const code = await worker.exited;
      if (code !== 0 && !signal.aborted) throw new Error("The thumbnailer ended with code " + code + ".");
    },

    /** Converts, into the conversion's work directory, and makes the result's thumbnail. */
    convert: async (job, { signal, update }) => {
      const conversion = job.target;
      const output = files.ensure(conversion.work);
      const result = await convert(inputOf(conversion.source), output, conversion.format, conversion.operation, { delay: context.delay, signal });
      update(() => {
        job.progress = 0.5;
        conversion.file = result.file;
        conversion.width = result.width;
        conversion.height = result.height;
        conversion.bytes = result.bytes;
      });
      const thumb = await convert(join(output, result.file), output, "bmp", "thumb", { name: "thumb", signal });
      const data = new Uint8Array(readFileSync(join(output, thumb.file)));
      update(() => { conversion.thumbnail = new Thumbnail(data, thumb.width, thumb.height); });
    },
  };
}

/**
 * Starts a server. `data` is a directory for the database and the work directories, or null for
 * a database in memory and work directories in a temporary directory; `vite: false` serves the
 * protocol only; `remove` replaces how directories are deleted, for measuring a slow disk.
 */
export async function startServer({ port = 5191, vite = true, data = null, originals, delay = 0, verifyDelay = 0, thumbnailDelay = 0, concurrency = 4, remove, heartbeat, lmdb = {}, log = () => {} } = {}) {
  const store = data === null ? new MemoryStore() : new LmdbStore(join(data, "db"), lmdb);
  const well = open({ store });
  const files = fileRoot(well, data === null ? mkdtempSync(join(tmpdir(), "pictures-work-")) : join(data, "work"), remove ? { remove } : {});
  const fountain = createFountain({ well, Session: PicturesSession, superUser: { name: "admin", password: PASSWORD }, code: CODE });
  contexts.set(fountain, { files, originals, delay, verifyDelay, thumbnailDelay });
  for (const [name, rules] of Object.entries(selectors)) fountain.registerSelector(name, rules);

  if (well.root.library === undefined) {
    const admin = fountain.sessionFor(fountain.superUser);
    for (const name of USERS) fountain.call(admin, "createUser", [{ name, password: PASSWORD }]);
    well.atomic(() => { well.root.library = new Library("Pictures"); });
  }
  const library = well.root.library;
  if (!well.root.pictures) {
    // A library from before its pages were queries: its pictures, in pages of a hundred, are
    // indexed once, as the server starts, and the pages let go.
    well.atomic(() => {
      const inOrder = new PicturesByOriginal();
      const byName = well.root.picturesByName || new PicturesByName();
      for (const page of library.pages || []) {
        for (const picture of page.pictures) {
          picture.library = library;
          delete picture.page;
          inOrder.add(picture);
          byName.add(picture); // false for one indexed already
        }
      }
      delete library.pages;
      well.root.pictures = inOrder;
      well.root.picturesByName = byName;
    });
  }
  if (!well.root.tags) {
    // A library from before its pictures had tags: each is given those of its original, once.
    well.atomic(() => {
      well.root.tags = new TagsByName();
      for (const picture of well.root.pictures.members({})) {
        picture.tags = synchronized([]);
        for (const tag of tagsOf(picture.original)) addTag(well.root, picture, tag);
      }
    });
  }
  if (!library.verifier) {
    // The user the verifier signs in as: one no one signs in as with a password, made for the
    // work, with the rights it needs (Fountain's workers.md, W1).
    const admin = fountain.sessionFor(fountain.superUser);
    const existing = fountain.accountNamed("verifier");
    const verifier = existing ? existing.user : fountain.call(admin, "createUser", [{ name: "verifier", password: randomBytes(24).toString("hex") }]);
    well.atomic(() => {
      library.verifier = verifier;
      if (library.verification === undefined) library.verification = null;
    });
  }
  if (!library.thumbnailer) {
    // And the user the thumbnailer signs in as, which may give a picture its thumbnail.
    const admin = fountain.sessionFor(fountain.superUser);
    const existing = fountain.accountNamed("thumbnailer");
    const thumbnailer = existing ? existing.user : fountain.call(admin, "createUser", [{ name: "thumbnailer", password: randomBytes(24).toString("hex") }]);
    well.atomic(() => {
      library.thumbnailer = thumbnailer;
      if (library.thumbnailing === undefined) library.thumbnailing = null;
    });
  }

  const report = (error) => log(error && error.message ? error.message : String(error));
  const work = fountain.startWork({ onError: report });
  const jobs = fountain.startJobs({
    concurrency,
    handlers: handlersFor(fountain),
    onChange: (job, from, to) => countJob(well.root.library.stats, from, to),
    onError: (error, job) => log(job.kind + ": " + (error && error.message)),
  });

  let viteServer = null;
  const http = createServer((request, response) => {
    if (viteServer !== null) return viteServer.middlewares(request, response);
    response.writeHead(404);
    response.end();
  });
  if (vite) {
    const { createServer: createViteServer } = await import("vite");
    // The root as the file system spells it: on Windows a drive letter in another case than the
    // one Vite finds for a file makes it serve one module under two addresses, and so twice.
    viteServer = await createViteServer({ root: realpathSync.native(here), server: { middlewareMode: true, hmr: { server: http } }, appType: "spa" });
  }
  const sockets = serveWebSockets(fountain, { server: http, path: "/fountain", heartbeat });
  await new Promise((resolve) => http.listen(port, resolve));
  return {
    well, fountain, files, work, jobs, http,
    port: http.address().port,
    async close() {
      await jobs.stop(); // and the workers of its jobs
      work.stop();
      await sockets.close();
      if (viteServer !== null) await viteServer.close();
      await new Promise((resolve) => http.close(resolve));
      fountain.close();
      well.close();
      if (data !== null) await store.close();
    },
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const port = Number(process.env.PORT) || 5191;
  const data = process.env.DATA || join(here, "data");
  const originals = process.env.ORIGINALS || join(here, "originals");
  generateOriginals(originals, 300);
  const removeDelay = Number(process.env.REMOVE_DELAY) || 0;
  const server = await startServer({
    port, data, originals,
    vite: process.env.VITE !== "0",
    lmdb: process.env.LMDB_NOSYNC === "1" ? { noSync: true } : {},
    remove: removeDelay > 0 ? async (path) => { await new Promise((resolve) => setTimeout(resolve, removeDelay)); await rm(path, { recursive: true, force: true }); } : undefined,
    delay: process.env.DELAY === undefined ? 300 : Number(process.env.DELAY),
    concurrency: Number(process.env.CONCURRENCY) || 4,
    verifyDelay: Number(process.env.VERIFY_DELAY) || 0,
    thumbnailDelay: Number(process.env.THUMBNAIL_DELAY) || 0,
    log: (message) => console.log(message),
  });
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => server.close().then(() => process.exit(0)));
  // For the bench: a CPU profile of the server, written when the bench asks for it.
  if (process.env.PROFILE_FILE && process.send) {
    const { Session: Inspector } = await import("node:inspector/promises");
    const { writeFileSync } = await import("node:fs");
    const inspector = new Inspector();
    inspector.connect();
    await inspector.post("Profiler.enable");
    await inspector.post("Profiler.start");
    process.on("message", async (message) => {
      if (message !== "profile") return;
      const { profile } = await inspector.post("Profiler.stop");
      writeFileSync(process.env.PROFILE_FILE, JSON.stringify(profile));
      process.send("profiled");
    });
  }
  console.log("Pictures on http://localhost:" + server.port + " - sign in as " + USERS.join(", ") + ", password \"" + PASSWORD + "\".");
}
