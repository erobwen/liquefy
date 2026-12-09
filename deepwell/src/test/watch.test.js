import assert from "assert";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "@liquefy/aquifer";
import { open, Synchronized, registerClasses } from "../index.js";
import { fileRoot } from "../files.js";

class WatchedBook extends Synchronized {
  constructor(title) {
    super();
    this.title = title;
    this.folder = null;
  }
}
registerClasses({ WatchedBook });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits until `test()` holds, or fails after `ms`. */
async function until(test, ms = 5000, what = "a change") {
  const end = Date.now() + ms;
  while (!test()) {
    if (Date.now() > end) throw new Error("Timed out waiting for " + what + ".");
    await sleep(20);
  }
}

/** The handles and timers of the process, by kind, but those that are always there. */
function resources() {
  const counted = {};
  for (const kind of process.getActiveResourcesInfo()) counted[kind] = (counted[kind] ?? 0) + 1;
  return counted;
}

// Each mode finds the same changes: events on this machine's own disk, or reading the tree.
for (const mode of ["events", "poll"]) {
  describe("watching a file root's tree (files.watch, " + mode + ")", function () {
    this.timeout(20000);
    let base;
    let well;
    let files;
    let batches;
    let watching;
    const options = { mode, debounce: 100, interval: 150 };

    beforeEach(function () {
      base = mkdtempSync(join(tmpdir(), "deepwell-watch-"));
      well = open({ store: new MemoryStore(), releaseRetry: 0 });
      files = fileRoot(well, join(base, "work"));
      batches = [];
      watching = null;
    });
    afterEach(function () {
      watching?.stop();
      if (!well.closed) well.close();
      rmSync(base, { recursive: true, force: true });
    });

    const at = (...parts) => join(files.root, ...parts);
    /** Every path reported as `kind`, in the order reported. */
    const reported = (kind) => batches.flatMap((batch) => batch[kind]);
    /** Starts watching, and waits for the first reading of the tree. */
    async function watch(more = {}) {
      watching = files.watch((batch) => batches.push(batch), { ...options, ...more });
      assert.equal(watching.mode, mode);
      await watching.ready;
      return watching;
    }

    it("reports a folder added, a file changed and a folder removed, each once", async function () {
      mkdirSync(at("old"));
      writeFileSync(at("old", "page.txt"), "a page");
      writeFileSync(at("notes.txt"), "notes");
      await watch();
      assert.deepEqual(batches, [], "what was there at the start is not reported");

      mkdirSync(at("book"));
      writeFileSync(at("book", "chapter.txt"), "a chapter");
      await until(() => reported("added").includes("book/chapter.txt"));
      writeFileSync(at("notes.txt"), "notes, longer now");
      await until(() => reported("changed").includes("notes.txt"));
      rmSync(at("old"), { recursive: true });
      await until(() => reported("removed").includes("old"));
      await sleep(400); // anything more would come by now

      assert.deepEqual(reported("added").sort(), ["book", "book/chapter.txt"]);
      assert.deepEqual(reported("changed"), ["notes.txt"]);
      assert.deepEqual(reported("removed").sort(), ["old", "old/page.txt"]);
      for (const batch of batches) assert.deepEqual(batch.missing, []);
    });

    it("reports a folder moved in whole, and one renamed, as added and removed", async function () {
      mkdirSync(join(base, "outside", "deep"), { recursive: true });
      writeFileSync(join(base, "outside", "deep", "file.txt"), "a file");
      mkdirSync(at("before"));
      await watch();
      renameSync(join(base, "outside"), at("moved"));
      renameSync(at("before"), at("after"));
      await until(() => reported("added").includes("moved/deep/file.txt") && reported("removed").includes("before") && reported("added").includes("after"));
      await sleep(400);
      assert.deepEqual(reported("added").sort(), ["after", "moved", "moved/deep", "moved/deep/file.txt"]);
      assert.deepEqual(reported("removed"), ["before"]);
    });

    it("leaves out what consider refuses, with everything inside a refused folder", async function () {
      await watch({ consider: (path, directory) => !path.split("/").includes("tmp") && (directory || path.endsWith(".txt")) });
      mkdirSync(at("tmp", "deeper"), { recursive: true });
      writeFileSync(at("tmp", "deeper", "a.txt"), "refused, inside tmp");
      writeFileSync(at("picture.png"), "refused, not .txt");
      mkdirSync(at("book"));
      writeFileSync(at("book", "a.txt"), "taken");
      await until(() => reported("added").includes("book/a.txt"));
      await sleep(400);
      assert.deepEqual(reported("added").sort(), ["book", "book/a.txt"]);
    });

    it("does not watch the root's own names, such as what is released", async function () {
      const book = new WatchedBook("released");
      well.atomic(() => {
        book.folder = files.directory("released");
        well.root.book = book;
      });
      const path = book.folder.path;
      writeFileSync(join(files.ensure(book.folder), "page.txt"), "a page");
      await watch();
      well.atomic(() => delete well.root.book);
      well.workUntilIdle();
      assert.equal(await well.releaseAll(), 1);
      await until(() => reported("removed").includes(path));
      await sleep(400);
      assert.deepEqual(reported("added"), [], "the folder it was moved aside to, to be deleted, is not reported");
      assert.deepEqual(reported("removed").sort(), [path, path + "/page.txt"]);
      assert.deepEqual(reported("missing"), [], "a released directory is not missing: its object is gone");
    });

    it("reports a claimed folder deleted by hand as missing, also one inside another", async function () {
      const book = new WatchedBook("Harbour");
      well.atomic(() => {
        book.folder = files.claim(null, "Harbour");
        book.conversion = files.claim(book.folder, "to-pef");
        well.root.book = book;
      });
      files.ensure(book.conversion);
      mkdirSync(at("Plain"));
      await watch();
      rmSync(at("Harbour"), { recursive: true });
      rmSync(at("Plain"), { recursive: true });
      await until(() => reported("removed").includes("Harbour") && reported("removed").includes("Plain"));
      assert.deepEqual(reported("missing").sort(), ["Harbour", "Harbour/to-pef"]);
      assert.deepEqual(files.sweep().missing.sort(), ["Harbour", "Harbour/to-pef"], "as the sweep finds");
    });

    it("reports nothing after stop() or after the store is closed, and leaves no handle or timer", async function () {
      await sleep(10); // mocha's timer of the test is made once the test has begun: counted in both
      const before = resources();
      const first = await watch();
      mkdirSync(at("one"));
      await until(() => reported("added").includes("one"));
      first.stop();
      mkdirSync(at("two"));

      const second = await watch();
      well.close();
      mkdirSync(at("three"));
      await sleep(500);
      assert.deepEqual(reported("added"), ["one"]);
      assert.equal(second.stop(), undefined, "stopping what the close stopped is no error");
      assert.throws(() => files.watch(() => {}), /closed/);
      await sleep(50);
      const after = resources();
      for (const kind of ["FSEventWrap", "Timeout", "StatWatcher"]) {
        assert.equal(after[kind] ?? 0, before[kind] ?? 0, kind + " left behind");
      }
    });
  });
}

describe("watching a file root's tree: the mode", function () {
  let base;
  let well;
  let files;

  beforeEach(function () {
    base = mkdtempSync(join(tmpdir(), "deepwell-watch-"));
    well = open({ store: new MemoryStore() });
    files = fileRoot(well, join(base, "work"));
  });
  afterEach(function () {
    well.close();
    rmSync(base, { recursive: true, force: true });
  });

  it("polls on a network disk, and says why", async function () {
    const watching = files.watch(() => {}, { detect: () => "nfs" });
    assert.equal(watching.mode, "poll");
    assert.match(watching.reason, /network disk \(nfs\)/);
    await watching.ready;
    watching.stop();
  });

  it("takes events on a local disk", async function () {
    const watching = files.watch(() => {}, { detect: () => null });
    assert.equal(watching.mode, "events");
    assert.equal(watching.reason, null);
    await watching.ready;
    watching.stop();
  });

  /** A stand-in for fs.watch, that the test makes fail or lose track. */
  function fakeWatch() {
    const fake = { listener: null, watcher: new EventEmitter(), closed: false };
    fake.watcher.close = () => { fake.closed = true; };
    fake.watch = (root, options, listener) => {
      assert.equal(options.recursive, true);
      fake.listener = listener;
      return fake.watcher;
    };
    return fake;
  }

  it("goes on by polling when the watch fails, and says so", async function () {
    const fake = fakeWatch();
    const batches = [];
    const modes = [];
    const watching = files.watch((batch) => batches.push(batch), {
      detect: () => null, watch: fake.watch, debounce: 50, interval: 100, onMode: (mode, reason) => modes.push([mode, reason]),
    });
    await watching.ready;
    assert.equal(watching.mode, "events");
    fake.watcher.emit("error", Object.assign(new Error("too many watches"), { code: "ENOSPC" }));
    assert.equal(watching.mode, "poll");
    assert.equal(fake.closed, true);
    assert.deepEqual(modes, [["poll", "the watch failed: ENOSPC"]]);
    mkdirSync(join(files.root, "book"));
    await until(() => batches.some((batch) => batch.added.includes("book")));
    watching.stop();
  });

  it("reads the whole tree again when the watch has lost track, as an event without a name says", async function () {
    const fake = fakeWatch();
    const batches = [];
    const watching = files.watch((batch) => batches.push(batch), { detect: () => null, watch: fake.watch, debounce: 50 });
    await watching.ready;
    mkdirSync(join(files.root, "book"));
    writeFileSync(join(files.root, "book", "page.txt"), "a page");
    await sleep(200);
    assert.deepEqual(batches, [], "no event, nothing looked at");
    fake.listener("rename", null);
    await until(() => batches.length > 0);
    assert.deepEqual(batches, [{ added: ["book", "book/page.txt"], changed: [], removed: [], missing: [] }]);
    watching.stop();
  });

  it("refuses a mode it does not have, and a watch without onChange", function () {
    assert.throws(() => files.watch(() => {}, { mode: "inotify" }), /mode/);
    assert.throws(() => files.watch(undefined), /onChange/);
  });
});
