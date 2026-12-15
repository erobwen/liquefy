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
import { LmdbStore } from "@liquefy/aquifer/lmdb";
import { open, registerClasses, Synchronized, synchronized, Index } from "@liquefy/deepwell";
import { fileRoot } from "@liquefy/deepwell/files";
import { createFountain, Session, Job, runProcess, RemoteError } from "@liquefy/fountain";
import { serveWebSockets } from "@liquefy/fountain/websocket";
import { inspectable, mountInspector } from "@liquefy/inspector/server";
import { defineClasses, selectors, tagsOf, CODE, FORMATS, OPERATIONS, PAGE_SIZE, TAG_LIMIT } from "./shared/classes.js";
import { infoOf } from "./converter/images.js";
import { generateOriginals } from "./converter/generate.js";

const here = dirname(fileURLToPath(import.meta.url));
const CONVERTER = join(here, "converter", "convert.js");
const VERIFIER = join(here, "workers", "verifier.js");
const THUMBNAILER = join(here, "workers", "thumbnailer.js");

const classes = defineClasses({ Synchronized, synchronized });
registerClasses(classes);
const { PicturesLibrary: Library, PicturesPicture: Picture, PicturesConversion: Conversion, PicturesThumbnail: Thumbnail, PicturesVerification: Verification, PicturesThumbnailing: Thumbnailing, PicturesTag: Tag, PicturesBatch: Batch } = classes;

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
 * in it, in the transaction that renamed it (Deepwell's indexes.md T1). A secondary index: it
 * orders what PicturesByOriginal keeps, and does not keep a picture itself (indexes.md
 * section 9), so a picture that leaves the library goes, with its files, whether or not it
 * was taken out of this one too.
 */
class PicturesByName extends Index {
  static weak = true;
  keyOf(picture) { return picture.name.toLowerCase(); }
}

/**
 * The pictures that have a tag, in the order of their originals: a secondary index, like
 * PicturesByName. Tags made before it have a PicturesByOriginal, which keeps what it holds.
 */
class TaggedPictures extends Index {
  static weak = true;
  keyOf(picture) { return picture.original; }
}

/**
 * The tags by name: what holds them, and what a client's list of tags reads. A tag has an index
 * of its own, `pictures`, a TaggedPictures of the pictures that have it: an index files a
 * member under one key (Deepwell's indexes.md), so a picture with five tags is a member of five
 * indexes. A path of several tags is a query of the smallest of them, filtered by the others.
 */
class TagsByName extends Index {
  keyOf(tag) { return tag.name; }
}

/** The batches, in the order they were asked for: what holds them, and what a client's list of batches reads. */
class BatchesByNumber extends Index {
  keyOf(batch) { return batch.number; }
}

/** The conversions a batch expects: a set, which the batch's scrubbing pages through. One of each batch, `conversions`. */
class ConversionsOfBatch extends Index {
  keyOf() { return 0; }
}
registerClasses({ PicturesByOriginal, PicturesByName, TaggedPictures, TagsByName, BatchesByNumber, ConversionsOfBatch });

/**
 * Where the pictures of a path are read from: the index of the tag that the fewest pictures
 * have, or the library's, and the filter that the other tags and the name make, if any.
 * A tag that was never given has no index: it is in the filter.
 */
function pathSource(root, tags, prefix) {
  const found = tags.map((name) => root.tags.get(name)[0]).filter(Boolean);
  const smallest = found.length === 0 ? null : found.reduce((least, tag) => (tag.count < least.count ? tag : least));
  const others = tags.filter((name) => smallest === null || name !== smallest.name);
  const filter = others.length === 0 && prefix === "" ? undefined
    : (picture) => others.every((name) => picture.tags?.includes(name) === true) && picture.name.toLowerCase().startsWith(prefix);
  return { index: smallest === null ? root.pictures : smallest.pictures, filter };
}

/** A node's conversion to a format, with an operation, if it has one: it has one of each at most. */
function conversionOf(node, format, operation) {
  return [...node.conversions].find((each) => each.format === format && each.operation === operation);
}

/**
 * Makes a conversion of a node, at once, and queues the job that fills it in. Its directory is
 * named for what it is, "ppm-gray" inside its source's, and claimed (Deepwell's files.claim): a
 * conversion removed and made again, while its directory is not yet deleted, has the same one,
 * with what is in it. What is there counts for nothing until the job has written the result's
 * name into the conversion, and the job writes over it.
 */
function makeConversion(fountain, node, format, operation) {
  const { files } = contexts.get(fountain);
  const library = fountain.well.root.library;
  const conversion = new Conversion(node, format, operation);
  conversion.work = files.claim(node.work, format + "-" + operation);
  node.conversions.push(conversion);
  conversion.job = fountain.enqueue(new Job("convert", { target: conversion }));
  library.stats.queued++;
  return conversion;
}

/** Starts the batch that has waited longest, if none is running. */
function startNextBatch(fountain) {
  const library = fountain.well.root.library;
  if (library.batch !== null) return;
  const next = library.waiting.shift();
  if (next === undefined) return;
  library.batch = next;
  next.state = "running";
  next.job = fountain.enqueue(new Job("batch", { target: next }));
  library.stats.queued++;
}

/** A running batch whose originals are all found and converted is done, and the next one starts. */
function settleBatch(fountain, batch) {
  if (batch.state !== "running" || !batch.found || batch.pending > 0) return;
  batch.state = "done";
  const library = fountain.well.root.library;
  if (library.batch === batch) library.batch = null;
  startNextBatch(fountain);
}

/** A batch's part in one original: the conversion it expects of it is made, or found there. */
function expectConversion(fountain, batch, picture) {
  let conversion = conversionOf(picture, batch.format, batch.operation);
  batch.total++;
  if (conversion === undefined) {
    conversion = makeConversion(fountain, picture, batch.format, batch.operation);
    conversion.madeBy = batch;
    batch.made++;
  } else {
    retryConversion(fountain, conversion);
  }
  if (!conversion.batches) conversion.batches = synchronized([]); // one from before there were batches
  if (batch.conversions.add(conversion)) conversion.batches.push(batch);
  if (busy(conversion)) batch.pending++;
}

/** A conversion that failed, or was cancelled, is tried again. False if it is converting, or converted. */
function retryConversion(fountain, conversion) {
  if (busy(conversion) || conversion.file !== null) return false;
  conversion.job = fountain.enqueue(new Job("convert", { target: conversion }));
  fountain.well.root.library.stats.queued++;
  return true;
}

/** A conversion that is removed is missing from the batches that expected it, which hold it no more. */
function detachConversion(fountain, conversion) {
  for (const batch of [...(conversion.batches || [])]) {
    if (!batch.conversions.delete(conversion)) continue;
    batch.missing++;
    if (busy(conversion)) {
      batch.pending = Math.max(0, batch.pending - 1);
      settleBatch(fountain, batch);
    }
  }
  if (conversion.batches) conversion.batches.splice(0, conversion.batches.length);
}

/** Takes a conversion out of what it was converted from. False if it was not there. */
function removeConversion(fountain, conversion) {
  const at = conversion.source.conversions.indexOf(conversion);
  if (at === -1) return false;
  conversion.source.conversions.splice(at, 1);
  detachConversion(fountain, conversion);
  return true;
}

/** A conversion's job has ended: the batches that expect it have one less to wait for. */
function conversionEnded(fountain, conversion, state) {
  for (const batch of conversion.batches || []) {
    batch.pending = Math.max(0, batch.pending - 1);
    if (state !== "done") batch.failed++;
    settleBatch(fountain, batch);
  }
}

/** Gives a picture a tag, which is made if no picture had it. False if it had it already. */
function addTag(root, picture, name) {
  if (picture.tags.includes(name)) return false;
  let [tag] = root.tags.get(name);
  if (tag === undefined) {
    tag = new Tag(name);
    tag.pictures = new TaggedPictures();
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
 *
 * It is inspectable: the super user can browse and repair the library's raw data in the
 * inspector (@liquefy/inspector), whose remote methods are added here.
 */
class PicturesSession extends inspectable(Session) {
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
    const names = [...new Set(tags)];
    const prefix = text.trim().toLowerCase();
    if (names.length === 0) return prefix === "" ? this.browse() : this.search(text);
    // A tag that was never given is in the filter, so that the path shows the pictures given it later.
    const { index, filter } = pathSource(this.fountain.well.root, names, prefix);
    return this.fountain.query(this, index, { limit: PAGE_SIZE }, { filter, maxLimit: PAGE_SIZE, scan: 20 * PAGE_SIZE });
  }

  /**
   * Converts every original of a path to a format, with an operation: a batch, answered at once.
   * It waits for the batches before it, and then finds its originals a few at a time, and
   * makes the conversion of each that is not there already. Returns the batch.
   */
  batchConvert(tags, text, format, operation) {
    signedInOnly(this);
    if (!Array.isArray(tags) || tags.some((tag) => typeof tag !== "string") || typeof text !== "string") throw new RemoteError("A path is a list of tags.");
    if (!FORMATS.includes(format)) throw new RemoteError("No format \"" + format + "\".");
    if (!OPERATIONS.includes(operation)) throw new RemoteError("No operation \"" + operation + "\".");
    const root = this.fountain.well.root;
    const library = this.library;
    const batch = new Batch(library, ++library.batches, [...new Set(tags)], text.trim().toLowerCase(), format, operation, this.user.name);
    batch.conversions = new ConversionsOfBatch();
    root.batches.add(batch);
    library.waiting.push(batch);
    startNextBatch(this.fountain);
    return batch;
  }

  /** The batches, the last first, each with its counts: a live query, subscribed to with the selector "batches". */
  batches() {
    signedInOnly(this);
    return this.fountain.query(this, this.fountain.well.root.batches, { limit: PAGE_SIZE, reverse: true }, { maxLimit: PAGE_SIZE });
  }

  /**
   * Runs a batch again: it waits its turn, finds the originals of its path as they are now,
   * makes the conversions that are missing, and tries those that failed again.
   */
  redo(batch) {
    signedInOnly(this);
    if (!(batch instanceof Batch) || (batch.state !== "done" && batch.state !== "cancelled")) return false;
    batch.state = "queued";
    this.library.waiting.push(batch);
    startNextBatch(this.fountain);
    return true;
  }

  /**
   * Scrubs a batch: every conversion it made is removed, a few at a time, by a job. The
   * originals stay, and so do the conversions it found there, made by others. The batch is then
   * incomplete, and can be run again.
   */
  scrub(batch) {
    signedInOnly(this);
    if (!(batch instanceof Batch) || (batch.state !== "done" && batch.state !== "cancelled")) return false;
    batch.state = "scrubbing";
    batch.job = this.fountain.enqueue(new Job("scrub", { target: batch }));
    this.library.stats.queued++;
    return true;
  }

  /** Removes everything converted from an original. Returns how many conversions it had. */
  clear(picture) {
    signedInOnly(this);
    if (!(picture instanceof Picture)) return 0;
    return [...picture.conversions].filter((conversion) => removeConversion(this.fountain, conversion)).length;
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

  /**
   * Converts each node to a format, with an operation: a new conversion under it, at once, and a
   * job that fills it in. A node has one conversion of each kind, in a directory named for it: one
   * that is there is not made again, and is tried again if it failed. How many were queued.
   */
  convert(format, operation, ...nodes) {
    signedInOnly(this);
    if (!FORMATS.includes(format)) throw new RemoteError("No format \"" + format + "\".");
    if (!OPERATIONS.includes(operation)) throw new RemoteError("No operation \"" + operation + "\".");
    let queued = 0;
    for (const node of nodes) {
      // A conversion is converted further once its own result is there.
      if (node instanceof Conversion && node.file === null) continue;
      if (!(node instanceof Picture) && !(node instanceof Conversion)) continue;
      const existing = conversionOf(node, format, operation);
      if (existing !== undefined && !retryConversion(this.fountain, existing)) continue;
      if (existing === undefined) makeConversion(this.fountain, node, format, operation);
      queued++;
    }
    return queued;
  }

  /**
   * Removes pictures and conversions: each is taken out of where it is, and that is all. What it
   * owned, its conversions, thumbnails and directories, goes in the background (guide, section 2.1).
   * A picture is kept by the library's index of them (Deepwell's indexes.md M3); the others
   * are secondary, and would let it go by themselves once it is reclaimed (section 9). It is
   * taken out of them here all the same, so that a page or a search that shows it loses it now,
   * not when the collector comes to it, and so that its tags' counts are right.
   */
  remove(...nodes) {
    signedInOnly(this);
    const root = this.fountain.well.root;
    let removed = 0;
    // The pictures leave each index all at once: an index writes a leaf once for all that
    // leave it (Deepwell's deleteAll). Its tags' indexes hold a picture too. It is taken out
    // of them, and no more: its own list of tags goes with it, and each tag's count is written
    // once, for all that a call removes.
    const pictures = new Set();
    const tagged = new Map(); // a tag's name → the pictures removed that have it
    for (const node of nodes) {
      if (node instanceof Picture) {
        if (pictures.has(node) || !root.pictures.has(node)) continue;
        pictures.add(node);
        for (const name of node.tags) {
          const found = tagged.get(name);
          if (found === undefined) tagged.set(name, [node]);
          else found.push(node);
        }
        for (const conversion of node.conversions) detachConversion(this.fountain, conversion); // and the batches hold its conversions
      } else if (node instanceof Conversion) {
        if (!removeConversion(this.fountain, node)) continue;
        removed++;
      }
    }
    if (pictures.size > 0) {
      root.pictures.deleteAll(pictures);
      root.picturesByName.deleteAll(pictures);
      for (const [name, those] of tagged) {
        const tag = root.tags.get(name)[0];
        if (tag === undefined) continue;
        const count = tag.pictures.deleteAll(those);
        if (count > 0) tag.count -= count;
      }
      this.library.stats.pictures -= pictures.size;
    }
    return removed + pictures.size;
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

  /**
   * Cancels the jobs of nodes, of a verification, or of a making of thumbnails. And a batch: one
   * that waits never runs; one that runs stops finding originals, the conversions it made and
   * has not converted yet fail when their turn comes, and the next batch starts.
   */
  cancel(...nodes) {
    signedInOnly(this);
    const library = this.library;
    for (const node of nodes) {
      if (node instanceof Batch) {
        if (node.state !== "queued" && node.state !== "running") continue;
        const at = library.waiting.indexOf(node);
        if (at !== -1) library.waiting.splice(at, 1);
        node.state = "cancelled";
        if (node.job && busy(node)) this.fountain.cancelJob(node.job);
        if (library.batch === node) library.batch = null;
        startNextBatch(this.fountain);
      } else if (node.job && busy(node)) this.fountain.cancelJob(node.job);
    }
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
/** How many originals a batch conversion takes on in one transaction, and how many entries it reads at most to find them. */
const BATCH_STEP = 25;
const BATCH_SCAN = 500;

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
      const end = await worker.exited; // { code, signal, reason, error, stderr }
      if (end.reason !== "done" && !signal.aborted) throw new Error("The verifier " + end.reason + (end.error ? ": " + end.error : "") + ".");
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
      const end = await worker.exited; // { code, signal, reason, error, stderr }
      if (end.reason !== "done" && !signal.aborted) throw new Error("The thumbnailer " + end.reason + (end.error ? ": " + end.error : "") + ".");
    },

    /**
     * Finds the originals of a batch's path, 25 a transaction, with a pause between, and makes
     * or finds the conversion of each. The index it reads is chosen once, and read on from the
     * last entry of each step: an original that comes later meanwhile is found, one before is
     * not. Run again after a restart, it counts from nothing, and finds what it made.
     */
    batch: async (job, { signal, update }) => {
      const batch = job.target;
      const root = fountain.well.root;
      let source = null;
      let cursor = null;
      let more = true;
      update(() => {
        Object.assign(batch, { found: false, total: 0, made: 0, pending: 0, failed: 0, missing: 0 });
        source = pathSource(root, [...batch.tags], batch.text);
      });
      while (more && !signal.aborted) {
        update(() => {
          if (batch.state !== "running") { more = false; return; }
          const entries = source.index.entries({ ...(cursor === null ? {} : { after: cursor }), limit: BATCH_SCAN });
          let taken = 0;
          let read = 0;
          for (const entry of entries) {
            cursor = { key: entry.key, sequence: entry.sequence };
            read++;
            if (source.filter && !source.filter(entry.member)) continue;
            expectConversion(fountain, batch, entry.member);
            if (++taken === BATCH_STEP) break;
          }
          more = read < entries.length || entries.length === BATCH_SCAN;
        });
        await pause(); // give way between transactions (guide, section 2.7)
      }
      update(() => {
        if (batch.state !== "running" || signal.aborted) return;
        batch.found = true;
        settleBatch(fountain, batch);
      });
    },

    /** Removes the conversions a batch made, 25 a transaction, with a pause between. */
    scrub: async (job, { signal, update }) => {
      const batch = job.target;
      let cursor = null;
      let more = true;
      while (more && !signal.aborted) {
        update(() => {
          const entries = batch.conversions.entries({ ...(cursor === null ? {} : { after: cursor }), limit: BATCH_STEP });
          for (const entry of entries) {
            // What it found there, made by another, stays, and is passed by.
            if (entry.member.madeBy !== batch || !removeConversion(fountain, entry.member)) cursor = { key: entry.key, sequence: entry.sequence };
          }
          more = entries.length === BATCH_STEP;
        });
        await pause();
      }
      update(() => { if (batch.state === "scrubbing") batch.state = "done"; });
    },

    /** Converts, into the conversion's work directory, and makes the result's thumbnail. */
    convert: async (job, { signal, update }) => {
      const conversion = job.target;
      // Made by a batch that was cancelled meanwhile, and expected by no other: not converted.
      if (conversion.madeBy && conversion.madeBy.state === "cancelled" && [...conversion.batches].every((batch) => batch.state === "cancelled")) throw new Error("Its batch was cancelled.");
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
  mountInspector(fountain);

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
  if (!well.root.batches) {
    // A library from before there were batches.
    well.atomic(() => {
      well.root.batches = new BatchesByNumber();
      library.batch = null;
      library.waiting = synchronized([]);
      library.batches = 0;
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
    onChange: (job, from, to) => {
      countJob(well.root.library.stats, from, to);
      if (job.kind === "convert" && (to === "done" || to === "failed" || to === "cancelled")) conversionEnded(fountain, job.target, to);
    },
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
