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
 * VERIFY_DELAY (milliseconds the verifier waits between batches, to watch it work).
 */

import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { openSync, readSync, closeSync, readdirSync, readFileSync, mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { MemoryStore } from "@liquefy/aquifer";
import { LmdbStore } from "@liquefy/aquifer/src/store/LmdbStore.js";
import { open, registerClasses, Synchronized, synchronized, Index } from "@liquefy/deepwell";
import { fileRoot } from "@liquefy/deepwell/files";
import { createFountain, Session, Job, runProcess, RemoteError } from "@liquefy/fountain";
import { serveWebSockets } from "@liquefy/fountain/websocket";
import { defineClasses, selectors, CODE, FORMATS, OPERATIONS, PAGE_SIZE } from "./shared/classes.js";
import { infoOf } from "./converter/images.js";
import { generateOriginals } from "./converter/generate.js";

const here = dirname(fileURLToPath(import.meta.url));
const CONVERTER = join(here, "converter", "convert.js");
const VERIFIER = join(here, "workers", "verifier.js");

const classes = defineClasses({ Synchronized, synchronized });
registerClasses(classes);
const { PicturesLibrary: Library, PicturesPage: Page, PicturesPicture: Picture, PicturesConversion: Conversion, PicturesThumbnail: Thumbnail, PicturesVerification: Verification } = classes;

/**
 * The pictures by name, without regard to case: what the search reads (Fountain's queries.md).
 * The server's only: it is at the root, which no client holds. A rename moves a picture in it,
 * in the transaction that renamed it (Deepwell's indexes.md T1).
 */
class PicturesByName extends Index {
  keyOf(picture) { return picture.name.toLowerCase(); }
}
registerClasses({ PicturesByName });

/** How many pictures a page of a search shows. */
export const SEARCH_PAGE = 100;

export const USERS = ["ann", "ben", "cy"];
export const PASSWORD = "pictures";

/** What a running server knows besides its database: where the files are, and how to convert. */
const contexts = new WeakMap(); // fountain → { files, originals, delay, verifyDelay }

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
   * The pictures whose names begin with `text`, without regard to case, a hundred at a time: a
   * live query (Fountain's queries.md), which the client subscribes to with the selector
   * "search", and pages by writing its cursors. Renamed, imported and removed pictures come and
   * go as it happens. An empty text is every picture, by name.
   */
  search(text) {
    signedInOnly(this);
    const prefix = String(text ?? "").trim().toLowerCase();
    const range = prefix === "" ? { limit: SEARCH_PAGE } : { from: prefix, before: prefix + "\uffff", limit: SEARCH_PAGE };
    return this.fountain.query(this, this.fountain.well.root.picturesByName, range, { maxLimit: SEARCH_PAGE });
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
   */
  remove(...nodes) {
    signedInOnly(this);
    let removed = 0;
    for (const node of nodes) {
      const list = node instanceof Picture ? node.page.pictures : node instanceof Conversion ? node.source.conversions : null;
      const at = list === null ? -1 : list.indexOf(node);
      if (at === -1) continue;
      list.splice(at, 1);
      if (node instanceof Picture) {
        this.library.stats.pictures--;
        this.fountain.well.root.picturesByName.delete(node); // an index holds its members (Deepwell's indexes.md M3)
      }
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

  /** Cancels the jobs of nodes, or of a verification. */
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
     * Adds the originals not yet imported, in order of their names, a quarter of a page at a time:
     * each a transaction of its own, with a pause between, so that clients are answered between
     * them (guide, section 2.7).
     */
    import: async (job, { update }) => {
      const library = job.target;
      const names = readdirSync(originals).filter((name) => !name.startsWith(".")).sort();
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
            let page = library.pages[library.pages.length - 1];
            if (page === undefined || page.pictures.length >= PAGE_SIZE) {
              page = new Page(library.pages.length + 1, library);
              library.pages.push(page);
            }
            const picture = new Picture(each.name.replace(/\.[^.]+$/, ""), each.name, page, each.format);
            picture.width = each.width ?? null;
            picture.height = each.height ?? null;
            picture.broken = each.broken === true;
            picture.work = files.directory(picture.name);
            page.pictures.push(picture);
            fountain.well.root.picturesByName.add(picture);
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
            if (busy(picture) || !picture.page.pictures.includes(picture)) continue;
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
export async function startServer({ port = 5191, vite = true, data = null, originals, delay = 0, verifyDelay = 0, concurrency = 4, remove, heartbeat, lmdb = {}, log = () => {} } = {}) {
  const store = data === null ? new MemoryStore() : new LmdbStore(join(data, "db"), lmdb);
  const well = open({ store });
  const files = fileRoot(well, data === null ? mkdtempSync(join(tmpdir(), "pictures-work-")) : join(data, "work"), remove ? { remove } : {});
  const fountain = createFountain({ well, Session: PicturesSession, superUser: { name: "admin", password: PASSWORD }, code: CODE });
  contexts.set(fountain, { files, originals, delay, verifyDelay });
  for (const [name, rules] of Object.entries(selectors)) fountain.registerSelector(name, rules);
  // A search: the query's pictures, with their jobs and thumbnails, which the results show.
  fountain.registerSelector("search", {
    "Fountain.Query": (query, selection) => selection.add(...query.items),
    PicturesPicture: (picture, selection) => selection.add(picture.job, picture.thumbnail),
  });

  if (well.root.library === undefined) {
    const admin = fountain.sessionFor(fountain.superUser);
    for (const name of USERS) fountain.call(admin, "createUser", [{ name, password: PASSWORD }]);
    well.atomic(() => { well.root.library = new Library("Pictures"); });
  }
  const library = well.root.library;
  if (!well.root.picturesByName) {
    // A library from before the search: its pictures are indexed once, as the server starts.
    well.atomic(() => {
      const byName = new PicturesByName();
      for (const page of library.pages) for (const picture of page.pictures) byName.add(picture);
      well.root.picturesByName = byName;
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
      for (const page of library.pages) if (!page.library) page.library = library; // pages from before verification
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
    viteServer = await createViteServer({ root: here, server: { middlewareMode: true, hmr: { server: http } }, appType: "spa" });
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
