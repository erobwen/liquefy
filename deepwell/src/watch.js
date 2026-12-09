/**
 * Watching a tree on disk for changes made by anyone: the server, a person, another program
 * (design section 9.5, "Watching"). Used by `files.watch` of a file root; not exported by
 * itself.
 *
 * What was there is kept, as a map from relative path ("a/b/c") to what a stat says of it: a
 * directory, or a file's size and time of change. A change is found by looking again and
 * comparing, never taken from what the operating system says happened: its events only say
 * where to look. So the two ways of finding changes report the same ones:
 *
 * - `events`: `fs.watch(root, { recursive: true })`, where it is reliable: Windows and macOS,
 *   and Linux on a local disk. An event marks a path to look at again; once things have been
 *   quiet for `debounce` ms, the marked paths are looked at and what changed is reported as one
 *   batch. An event without a name (the operating system lost track, as when its buffer
 *   overflows) has the whole tree looked at again. A watch that fails goes on as `poll`.
 * - `poll`: the whole tree is read every `interval` ms, and compared. For a network disk (SMB,
 *   NFS, WSL's drives of Windows), where a watch does not see what other machines write.
 */

import { watch as watchFs } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join, sep } from "node:path";
import { networkFilesystem } from "@liquefy/aquifer/disk";

const DIRECTORY = Object.freeze({ directory: true });
/** At most so many stats at a time, within one directory. */
const STATS_AT_ONCE = 64;
/** Errors that mean the path is not there, or not to be read: nothing to report. */
const GONE = new Set(["ENOENT", "ENOTDIR"]);
const UNREADABLE = new Set(["EACCES", "EPERM", "EBUSY"]);

/** What a stat says that a change shows in. */
const entryOf = (stat) => stat.isDirectory() ? DIRECTORY : { directory: false, size: stat.size, mtimeMs: stat.mtimeMs };
const same = (a, b) => a.directory ? b.directory : !b.directory && a.size === b.size && a.mtimeMs === b.mtimeMs;
const parentOf = (path) => path.lastIndexOf("/") === -1 ? "" : path.slice(0, path.lastIndexOf("/"));

/** The changes of one batch: a path added and removed again within it is not reported. */
class Batch {
  constructor() {
    this.added = new Set();
    this.changed = new Set();
    this.removed = new Set();
  }
  add(path) {
    if (this.removed.delete(path)) this.changed.add(path);
    else this.added.add(path);
  }
  change(path) {
    if (!this.added.has(path)) this.changed.add(path);
  }
  remove(path) {
    if (this.added.delete(path)) return;
    this.changed.delete(path);
    this.removed.add(path);
  }
  get empty() {
    return this.added.size === 0 && this.changed.size === 0 && this.removed.size === 0;
  }
  report() {
    return { added: [...this.added].sort(), changed: [...this.changed].sort(), removed: [...this.removed].sort() };
  }
}

/**
 * Watches the tree under `root` (an absolute path), calling `onChange({ added, changed,
 * removed })` with the relative paths of what changed, a batch at a time. Returns
 * `{ mode, ready, stop() }`: `mode` is "events" or "poll" (it may go from the first to the
 * second), `ready` a promise of the first reading of the tree, after which changes are reported.
 *
 * - `consider(path, directory)`: whether to watch a path. A directory it refuses is left out
 *   with everything in it.
 * - `mode`: "auto" (the default: "poll" on a network disk, "events" elsewhere), "events" or
 *   "poll".
 * - `debounce`: ms of quiet before a batch is reported (events), 500. A tree that never goes
 *   quiet has a batch reported at least every 10 × debounce.
 * - `interval`: ms between readings of the whole tree (poll), 60000.
 * - `onMode(mode, reason)`: when it goes from "events" to "poll", also while starting.
 * - `onError(error)`: a reading that failed, other than for a path that went meanwhile.
 * - `detect(root)`: the kind of network disk `root` is on, or null: Aquifer's, for tests.
 * - `watch(root, options, listener)`: Node's `fs.watch`, for tests.
 */
export function watchTree(root, {
  onChange,
  consider = () => true,
  mode = "auto",
  debounce = 500,
  interval = 60000,
  onMode = () => {},
  onError = (error) => console.error("Deepwell: watching " + root + ":", error),
  detect = networkFilesystem,
  watch = watchFs,
} = {}) {
  if (typeof(onChange) !== "function") throw new Error("Watching a tree needs onChange(changes).");
  if (!["auto", "events", "poll"].includes(mode)) throw new Error("A watch's mode is \"auto\", \"events\" or \"poll\".");
  if (!(debounce >= 0) || !(interval > 0)) throw new Error("A watch's debounce and interval are numbers of milliseconds.");

  const known = new Map(); // path → entry: what was there when last looked at
  const absolute = (path) => path === "" ? root : join(root, ...path.split("/"));
  let stopped = false;
  let watcher = null;
  let timer = null; // the debounce's (events) or the next reading's (poll)
  let firstDirty = null; // when the oldest of the marked paths was marked
  let dirty = new Map(); // path → whether to look at what is inside it too: marked by events
  let everything = false; // an event without a name: the whole tree is looked at
  let working = null; // the looking that runs now, so that two never do
  let ready = false;

  /** Whether every directory a path is in is watched. */
  function within(path) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      if (!consider(parts.slice(0, i).join("/"), true)) return false;
    }
    return true;
  }
  /** Whether a path, and every directory it is in, is watched. */
  const accepted = (path, directory) => within(path) && consider(path, directory);

  /** Reads what is under `start` (the whole tree for ""), `start` included, into a map. */
  async function read(start) {
    const found = new Map();
    const queue = [];
    if (start === "") queue.push("");
    else {
      let stat;
      try {
        stat = await lstat(absolute(start));
      } catch (error) {
        if (GONE.has(error.code)) return found;
        throw error;
      }
      if (!accepted(start, stat.isDirectory())) return found;
      found.set(start, entryOf(stat));
      if (stat.isDirectory()) queue.push(start);
    }
    while (queue.length > 0 && !stopped) {
      const directory = queue.shift();
      let entries;
      try {
        entries = await readdir(absolute(directory), { withFileTypes: true });
      } catch (error) {
        if (GONE.has(error.code)) continue;
        if (UNREADABLE.has(error.code) && directory !== "") {
          onError(error);
          continue;
        }
        throw error;
      }
      for (let at = 0; at < entries.length; at += STATS_AT_ONCE) {
        await Promise.all(entries.slice(at, at + STATS_AT_ONCE).map(async (entry) => {
          const path = directory === "" ? entry.name : directory + "/" + entry.name;
          const isDirectory = entry.isDirectory();
          if (!consider(path, isDirectory)) return;
          if (isDirectory) {
            found.set(path, DIRECTORY);
            queue.push(path);
            return;
          }
          try {
            found.set(path, entryOf(await lstat(absolute(path))));
          } catch (error) {
            if (!GONE.has(error.code)) throw error;
          }
        }));
      }
    }
    return found;
  }

  /** What is known under `path` (the whole tree for ""), `path` included. */
  function knownUnder(path) {
    if (path === "") return new Map(known);
    const under = new Map();
    const prefix = path + "/";
    if (known.has(path)) under.set(path, known.get(path));
    for (const [each, entry] of known) if (each.startsWith(prefix)) under.set(each, entry);
    return under;
  }

  /** Compares what was with what is, for the paths of `before` and `after`, and keeps what is. */
  function compare(before, after, batch) {
    for (const [path, entry] of after) {
      const was = before.get(path);
      if (was === undefined) batch.add(path);
      else if (was.directory !== entry.directory) {
        batch.remove(path);
        batch.add(path);
      } else if (!same(was, entry)) batch.change(path);
      known.set(path, entry);
    }
    for (const path of before.keys()) {
      if (!after.has(path)) {
        batch.remove(path);
        known.delete(path);
      }
    }
  }

  /**
   * Looks at a marked path again. A directory that was there before, and is looked at for an
   * event of its own contents' (`deep` false), is read one level: what is new in it is read
   * whole, and what went from it goes with all that was inside it.
   */
  async function lookAt(path, deep, batch) {
    const was = known.get(path);
    if (deep || was === undefined || !was.directory) {
      compare(knownUnder(path), await read(path), batch);
      return;
    }
    let stat;
    try {
      stat = await lstat(absolute(path));
    } catch (error) {
      if (!GONE.has(error.code)) throw error;
    }
    if (stat === undefined || !stat.isDirectory()) {
      compare(knownUnder(path), await read(path), batch);
      return;
    }
    let names;
    try {
      names = new Set(await readdir(absolute(path)));
    } catch (error) {
      if (GONE.has(error.code)) return compare(knownUnder(path), new Map(), batch);
      throw error;
    }
    const children = new Set();
    for (const each of known.keys()) if (parentOf(each) === path) children.add(each);
    for (const child of children) {
      const name = child.slice(path.length + 1);
      if (!names.has(name)) compare(knownUnder(child), new Map(), batch);
      else if (!known.get(child).directory) compare(knownUnder(child), await read(child), batch);
    }
    for (const name of names) {
      const child = path + "/" + name;
      if (!children.has(child)) compare(knownUnder(child), await read(child), batch);
    }
  }

  /** Reports a batch, unless stopped meanwhile or empty. */
  function report(batch) {
    if (stopped || batch.empty) return;
    try {
      onChange(batch.report());
    } catch (error) {
      onError(error);
    }
  }

  /** Runs one looking at a time; a failure is reported, and the next one goes on. */
  function work(task) {
    const run = (working ?? Promise.resolve()).then(() => stopped ? undefined : task()).catch((error) => {
      if (!stopped) onError(error);
    });
    working = run.finally(() => {
      if (working === run) working = null;
    });
    return run;
  }

  /** Looks at the paths that events marked. */
  function flush() {
    timer = null;
    firstDirty = null;
    const marked = dirty;
    const whole = everything;
    dirty = new Map();
    everything = false;
    return work(async () => {
      const batch = new Batch();
      if (whole) compare(knownUnder(""), await read(""), batch);
      else {
        // Parents first: what a parent's reading covers is not read again
        const covered = [];
        for (const path of [...marked.keys()].sort()) {
          if (covered.some((above) => path.startsWith(above + "/"))) continue;
          if (!within(path)) continue; // the path itself is looked at as what it is now
          const wasDirectory = known.get(path)?.directory === true;
          await lookAt(path, marked.get(path), batch);
          if (marked.get(path) || !wasDirectory || known.get(path)?.directory !== true) covered.push(path);
        }
      }
      report(batch);
    });
  }

  /** Marks a path to look at once things are quiet. */
  function mark(filename, eventType) {
    if (stopped) return;
    if (filename === null || filename === undefined || filename === "") everything = true;
    else {
      const path = String(filename).split(sep).join("/");
      dirty.set(path, (dirty.get(path) ?? false) || eventType === "rename");
    }
    if (!ready) return; // looked at once the first reading is done
    if (firstDirty === null) firstDirty = Date.now();
    if (timer !== null) clearTimeout(timer);
    const wait = Math.max(0, Math.min(debounce, firstDirty + 10 * debounce - Date.now()));
    timer = setTimeout(flush, wait);
    timer.unref?.();
  }

  /** Reads the whole tree, and again after `interval`. */
  function poll() {
    timer = null;
    work(async () => {
      const batch = new Batch();
      compare(knownUnder(""), await read(""), batch);
      report(batch);
    }).then(() => {
      if (stopped || handle.mode !== "poll") return;
      timer = setTimeout(poll, interval);
      timer.unref?.();
    });
  }

  /** Goes on by reading the tree every `interval`, from now. */
  function toPoll(reason) {
    if (watcher !== null) {
      try { watcher.close(); } catch { /* closed already */ }
      watcher = null;
    }
    if (timer !== null) clearTimeout(timer);
    timer = null;
    dirty = new Map();
    everything = false;
    const was = handle.mode;
    handle.mode = "poll";
    handle.reason = reason;
    if (was === "events") {
      onMode("poll", reason);
      if (ready) poll();
    }
  }

  const handle = {
    mode: "events",
    reason: null, // why it polls, when it does
    ready: null,
    /** Stops watching: nothing is reported after, and no timer or handle is left. */
    stop() {
      if (stopped) return;
      stopped = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      if (watcher !== null) {
        try { watcher.close(); } catch { /* closed already */ }
        watcher = null;
      }
    },
  };

  if (mode === "poll") {
    handle.mode = "poll";
    handle.reason = "asked for";
  } else if (mode === "auto") {
    const disk = detect(root);
    if (disk !== null && disk !== undefined) {
      handle.mode = "poll";
      handle.reason = "on a network disk (" + disk + ")";
    }
  }
  if (handle.mode === "events") {
    try {
      watcher = watch(root, { recursive: true, persistent: false }, (eventType, filename) => mark(filename, eventType));
      watcher.on("error", (error) => {
        if (!stopped) toPoll("the watch failed: " + (error?.code ?? error?.message ?? error));
      });
    } catch (error) {
      toPoll("the watch could not start: " + (error?.code ?? error?.message ?? error));
    }
  }

  // The first reading. Events that come meanwhile are marked, and looked at after it.
  handle.ready = work(async () => {
    compare(new Map(), await read(""), new Batch());
  }).then(() => {
    ready = true;
    if (stopped) return;
    if (handle.mode === "poll") {
      timer = setTimeout(poll, interval);
      timer.unref?.();
    } else if (everything || dirty.size > 0) {
      timer = setTimeout(flush, debounce);
      timer.unref?.();
    }
  });
  return handle;
}
