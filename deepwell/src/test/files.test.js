import assert from "assert";
import { mkdtempSync, rmSync, writeFileSync, existsSync, readdirSync, readFileSync, mkdirSync, renameSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { MemoryStore, checkIntegrity } from "@liquefy/aquifer";
import { open, Synchronized, synchronized, registerClasses, Index, repeat } from "../index.js";
import { fileRoot, Directory } from "../files.js";

// A picture as the application sees it: an object that owns a work directory, and may own a
// directory of preview files inside it.
class Picture extends Synchronized {
  constructor(title) {
    super();
    this.title = title;
    this.work = null;
    this.preview = null;
    this.conversions = synchronized([]);
  }
}
registerClasses({ FilesPicture: Picture });

describe("directories owned by objects", function () {
  let base;
  let well;
  let store;
  let files;

  beforeEach(function () {
    base = mkdtempSync(join(tmpdir(), "deepwell-files-"));
    store = new MemoryStore();
    well = open({ store, releaseRetry: 0 });
    files = fileRoot(well, join(base, "work"));
  });
  afterEach(function () {
    well.close();
    rmSync(base, { recursive: true, force: true });
  });

  /** A stored picture with a work directory holding a file, and preview files inside it. */
  function hung(title) {
    const picture = new Picture(title);
    well.atomic(() => {
      picture.work = files.directory(title);
      picture.preview = files.inside(picture.work, "preview");
      well.root[title] = picture;
    });
    writeFileSync(join(files.ensure(picture.work), "picture.tiff"), "the picture");
    writeFileSync(join(files.ensure(picture.preview), "thumbnail.bmp"), "the thumbnail");
    return picture;
  }

  it("keeps a directory while its object is referred to, under a path of its own inside the root", function () {
    const first = hung("one");
    const second = hung("two");
    assert.ok(first.work.path !== second.work.path);
    assert.ok(files.pathOf(first.work).startsWith(files.root));
    assert.ok(files.pathOf(first.preview).startsWith(files.pathOf(first.work)), "inside the work directory");
    well.workUntilIdle();
    assert.equal(well.hasReleases(), false);
    assert.ok(existsSync(join(files.pathOf(first.preview), "thumbnail.bmp")));
  });

  it("deletes a directory when its object is reclaimed, and nothing around it", async function () {
    const picture = hung("one");
    const preview = files.pathOf(picture.preview);
    const work = files.pathOf(picture.work);
    well.atomic(() => { picture.preview = null; });
    assert.ok(existsSync(preview), "not deleted by the write");
    well.workUntilIdle();
    assert.ok(existsSync(preview), "nor by the collector: it only says what is to be released");
    assert.equal(well.hasReleases(), true);
    assert.equal(await well.releaseAll(), 1);
    assert.ok(!existsSync(preview));
    assert.ok(existsSync(join(work, "picture.tiff")), "the work directory stays");
    assert.equal(well.hasReleases(), false);
  });

  it("deletes everything an object owns when the object goes, whatever order the releases come in", async function () {
    const picture = hung("one");
    const other = hung("two");
    const work = files.pathOf(picture.work);
    well.atomic(() => { delete well.root.one; });
    well.workUntilIdle();
    assert.equal(await well.releaseAll(), 2, "the work directory, and the one inside it, which may be gone already");
    assert.ok(!existsSync(work));
    assert.ok(existsSync(join(files.pathOf(other.work), "picture.tiff")));
    assert.deepEqual(readdirSync(files.root).length, 1);
    assert.deepEqual(checkIntegrity(store), []);
  });

  it("keeps the directory around one that is still in use", async function () {
    const picture = hung("one");
    const work = files.pathOf(picture.work);
    const preview = files.pathOf(picture.preview);
    // Something else comes to refer to the inner directory, and the picture goes.
    well.atomic(() => {
      well.root.kept = picture.preview;
      delete well.root.one;
    });
    well.workUntilIdle();
    assert.equal(await well.releaseAll(), 0, "nothing is released: the inner one is in use, and keeps the outer");
    assert.ok(existsSync(join(preview, "thumbnail.bmp")));
    assert.ok(existsSync(work));
    // When the inner one goes too, both do.
    well.atomic(() => { delete well.root.kept; });
    well.workUntilIdle();
    assert.equal(await well.releaseAll(), 2);
    assert.ok(!existsSync(work));
    assert.deepEqual(readdirSync(files.root), []);
  });

  it("never gives a path twice", function () {
    const paths = new Set();
    for (let i = 0; i < 2000; i++) paths.add(files.directory("same").path);
    assert.equal(paths.size, 2000);
    const outer = files.directory("outer");
    assert.ok(files.inside(outer, "in").path !== files.inside(outer, "in").path);
    assert.equal(files.inside(outer, "in").parent, outer);
  });

  it("releases after a crash what was reclaimed before it", async function () {
    const picture = hung("one");
    const work = files.pathOf(picture.work);
    well.atomic(() => { delete well.root.one; });
    well.workUntilIdle();
    // The server stops between the collector's commit and the deletion.
    well.close();
    assert.ok(existsSync(work));
    well = open({ store, releaseRetry: 0 });
    files = fileRoot(well, join(base, "work"));
    assert.equal(well.hasReleases(), true, "what is left to do is in the store");
    await well.releaseAll();
    assert.ok(!existsSync(work));
    assert.equal(well.hasReleases(), false);
  });

  it("keeps what could not be released, and tries again", async function () {
    let failing = true;
    const removed = [];
    files = fileRoot(well, join(base, "work"), {
      remove: async (path) => {
        if (failing) throw new Error("The disk is not there.");
        removed.push(path);
        await rm(path, { recursive: true, force: true });
      },
    });
    const picture = hung("one");
    const work = files.pathOf(picture.work);
    well.atomic(() => { delete well.root.one; });
    well.workUntilIdle();
    await assert.rejects(well.releaseNext(), /The disk is not there/);
    assert.ok(existsSync(work));
    assert.equal(well.hasReleases(), true);
    failing = false;
    assert.equal(await well.releaseAll(), 2);
    assert.ok(!existsSync(work));
    assert.equal(removed.length, 2);
  });

  it("leaves a release that ends after it is closed to the next start, touching nothing of the closed store", async function () {
    // A deletion under way when the well is closed (a server stopping)
    let go = null;
    files = fileRoot(well, join(base, "work"), { remove: (path) => new Promise((resolve) => { go = () => rm(path, { recursive: true, force: true }).then(resolve); }) });
    const picture = new Picture("one");
    well.atomic(() => {
      picture.work = files.directory("one");
      well.root.one = picture;
    });
    const work = files.ensure(picture.work);
    well.atomic(() => { delete well.root.one; });
    well.workUntilIdle();
    const under = well.releaseNext();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const db = well.db;
    well.close();
    const cleared = [];
    const clear = db.clearTombstone;
    db.clearTombstone = (...args) => { cleared.push(args); return clear.apply(db, args); };
    go();
    await under;
    assert.ok(!existsSync(work));
    assert.deepEqual(cleared, [], "nothing written to the closed store");

    // Opened again: released again, which does no harm to what is gone already
    well = open({ store, releaseRetry: 0 });
    files = fileRoot(well, join(base, "work"));
    assert.equal(well.hasReleases(), true, "its tombstone stayed");
    assert.equal(await well.releaseAll(), 1);
    assert.equal(well.hasReleases(), false);
  });

  it("can have several releases under way, each object once", async function () {
    const waiting = [];
    files = fileRoot(well, join(base, "work"), { remove: (path) => new Promise((resolve) => waiting.push(() => rm(path, { recursive: true, force: true }).then(resolve))) });
    for (const title of ["a", "b", "c"]) {
      const picture = new Picture(title);
      well.atomic(() => {
        picture.work = files.directory(title);
        well.root[title] = picture;
      });
      files.ensure(picture.work);
    }
    well.atomic(() => { for (const title of ["a", "b", "c"]) delete well.root[title]; });
    well.workUntilIdle();
    const under = [well.releaseNext(), well.releaseNext(), well.releaseNext()];
    assert.ok(under.every((promise) => promise !== null));
    assert.equal(well.releaseNext(), null, "nothing more that is not under way");
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(waiting.length, 3, "three deletions at once");
    for (const go of waiting) go();
    assert.equal(new Set(await Promise.all(under)).size, 3);
    assert.deepEqual(readdirSync(files.root), []);
    assert.equal(well.hasReleases(), false);
  });

  it("refuses a path that is not inside the root", async function () {
    const outside = join(base, "precious");
    writeFileSync(outside, "not the store's");
    const stray = new Directory("../precious");
    well.atomic(() => { well.root.stray = stray; });
    assert.throws(() => files.pathOf(stray), /not inside the file root/);
    well.atomic(() => { delete well.root.stray; });
    well.workUntilIdle();
    await assert.rejects(well.releaseNext(), /not inside the file root/);
    assert.ok(existsSync(outside));
  });
});

// A conversion as the application sees it: an object that refers to the directory its result
// is in. Several may refer to the same one.
class Conversion extends Synchronized {
  constructor(format, directory = null) {
    super();
    this.format = format;
    this.directory = directory;
  }
}
registerClasses({ FilesConversion: Conversion });

describe("directories at chosen paths", function () {
  let base;
  let well;
  let store;
  let files;

  beforeEach(function () {
    base = mkdtempSync(join(tmpdir(), "deepwell-claim-"));
    store = new MemoryStore();
    well = open({ store, releaseRetry: 0 });
    files = fileRoot(well, join(base, "work"));
  });
  afterEach(function () {
    well.close();
    rmSync(base, { recursive: true, force: true });
  });

  /** A stored original, with a work directory of a fresh name. */
  function original(name) {
    const picture = new Picture(name);
    well.atomic(() => {
      picture.work = files.directory(name);
      well.root[name] = picture;
    });
    files.ensure(picture.work);
    return picture;
  }

  /** A stored conversion of an original, in the directory claimed for its format, with a result in it. */
  function converted(picture, format, key = format) {
    let conversion;
    well.atomic(() => {
      conversion = new Conversion(format, files.claim(picture.work, "to-" + format));
      well.root[key] = conversion;
    });
    const result = join(files.ensure(conversion.directory), "result." + format);
    if (!existsSync(result)) writeFileSync(result, "converted");
    return conversion;
  }

  const collect = () => well.workUntilIdle();

  it("gives one object for a path, at the path asked for, inside its parent's directory", function () {
    const picture = original("harbour");
    let first, second;
    well.atomic(() => {
      first = files.claim(picture.work, "to-gif");
      second = files.claim(picture.work, "to-gif");
      well.root.a = new Conversion("gif", first);
    });
    assert.equal(first, second);
    assert.equal(first.path, picture.work.path + "/to-gif");
    assert.equal(first.parent, picture.work);
    assert.equal(files.pathOf(first), join(files.pathOf(picture.work), "to-gif"));
    let top;
    well.atomic(() => { well.root.top = top = files.claim(null, "originals"); });
    assert.equal(top.path, "originals");
    assert.equal(top.parent, null);
  });

  it("refuses names that are not one plain level, that Windows refuses, or that look fresh", function () {
    const picture = original("harbour");
    for (const name of ["", ".", "..", ".hidden", "-x", " x", "x ", "x.", "a/b", "a\\b", "a:b", "what?", "a*", "a\"b", "<a>", "a|b", "tab\tname", "x".repeat(256), "x-0123456789abcdef01234567"]) {
      assert.throws(() => well.atomic(() => { well.root.x = files.claim(picture.work, name); }), /claimed|cannot be claimed/, JSON.stringify(name));
    }
  });

  it("takes the names people give folders: spaces, and letters of any language", function () {
    const picture = original("harbour");
    for (const name of ["to gif", "Lisen och tjuven P30453", "Ämnet_teckenspråk_P35830", "Frukost på Tiffany's", "книга (2)", "v1.2"]) {
      let claimed;
      well.atomic(() => { well.root[name] = claimed = files.claim(picture.work, name); });
      assert.equal(files.ensure(claimed), join(files.pathOf(picture.work), name));
      assert.ok(existsSync(join(files.pathOf(picture.work), name)));
    }
  });

  it("refuses a claim whose directory is not stored in the same transaction", function () {
    const picture = original("harbour");
    assert.throws(() => well.atomic(() => { files.claim(picture.work, "to-gif"); }), /weak reference/);
    // Nothing was kept of it: the path can be claimed and stored.
    well.atomic(() => { well.root.a = new Conversion("gif", files.claim(picture.work, "to-gif")); });
    assert.equal(well.root.a.directory.path, picture.work.path + "/to-gif");
  });

  it("keeps a shared directory until the last of those that refer to it no longer does", async function () {
    const picture = original("harbour");
    const one = converted(picture, "gif", "one");
    const two = converted(picture, "gif", "two");
    assert.equal(one.directory, two.directory, "the same object, so the same directory");
    const path = files.pathOf(one.directory);
    well.atomic(() => { delete well.root.one; });
    collect();
    assert.equal(await well.releaseAll(), 0);
    assert.ok(existsSync(join(path, "result.gif")));
    well.atomic(() => { delete well.root.two; });
    collect();
    assert.equal(await well.releaseAll(), 1);
    assert.ok(!existsSync(path));
    assert.ok(existsSync(files.pathOf(picture.work)), "the directory around it stays");
    assert.deepEqual(readdirSync(files.pathOf(picture.work)), []);
    assert.equal(well.root["Deepwell.files"].size, 0, "and its entry is gone");
    assert.deepEqual(checkIntegrity(store), []);
  });

  it("gives the same object for a path after the one it made was freed from memory, and keeps the directory", async function () {
    if (typeof(global.gc) !== "function") this.skip(); // run with --expose-gc
    well.atomic(() => { well.root.one = new Conversion("gif"); well.root.two = new Conversion("gif"); });
    // Opened again, so that what the root refers to is read from records, and not kept by it.
    well.close();
    well = open({ store, releaseRetry: 0 });
    files = fileRoot(well, join(base, "work"));
    const id = (() => {
      const one = well.root.one;
      well.atomic(() => { one.directory = files.claim(null, "shared"); });
      files.ensure(one.directory);
      return well.model.identityOf(one.directory);
    })();
    let freed = false;
    for (let attempt = 0; attempt < 20 && !freed; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      global.gc();
      const entry = well.objects.get(id);
      freed = entry === undefined || entry.deref() === undefined;
    }
    assert.ok(freed, "the directory object was freed from memory");
    // The registry's weak reference was written before the directory had an identity: it was
    // given it, and finds the directory by it.
    well.atomic(() => { well.root.two.directory = files.claim(null, "shared"); });
    assert.equal(well.model.identityOf(well.root.two.directory), id, "the same object");
    well.atomic(() => { delete well.root.two; });
    collect();
    assert.equal(await well.releaseAll(), 0, "nothing is released while one still refers to it");
    assert.ok(existsSync(files.pathOf(well.root.one.directory)));
    assert.deepEqual(checkIntegrity(store), []);
  });

  it("gives the same object again while it is on its way out, which rescues it", async function () {
    const picture = original("harbour");
    const first = converted(picture, "gif", "one");
    const directory = first.directory;
    well.atomic(() => { delete well.root.one; }); // unreachable, and not yet reclaimed
    const again = converted(picture, "gif", "two");
    assert.equal(again.directory, directory);
    collect();
    assert.equal(await well.releaseAll(), 0, "nothing was reclaimed");
    assert.ok(existsSync(join(files.pathOf(directory), "result.gif")));
  });

  it("lets a new object take a path whose object was reclaimed, with what is on disk, which the old release leaves", async function () {
    const picture = original("harbour");
    const first = converted(picture, "gif", "one");
    const path = files.pathOf(first.directory);
    writeFileSync(join(path, "kept.txt"), "made by the first");
    well.atomic(() => { delete well.root.one; });
    collect(); // reclaimed: its release waits
    assert.equal(well.hasReleases(), true);
    const second = converted(picture, "gif", "two");
    assert.notEqual(well.model.identityOf(second.directory), undefined);
    assert.ok(existsSync(join(path, "kept.txt")), "rediscovered, not made anew");
    assert.equal(await well.releaseAll(), 1, "the first one's release is done");
    assert.ok(existsSync(join(path, "kept.txt")), "and it left the directory to the second");
    // When the second goes, the directory goes.
    well.atomic(() => { delete well.root.two; });
    collect();
    assert.equal(await well.releaseAll(), 1);
    assert.ok(!existsSync(path));
  });

  it("deletes a chosen path's directory, and gives the path to a new object, after the store is opened again", async function () {
    // Opened again, the path's entry names its object by identity only, and finds it gone by
    // looking it up: found by the full-stack simulation, where a claim then gave null, and a
    // release kept the directory as though something still stood for its path.
    original("harbour");
    converted(well.root.harbour, "gif", "one");
    const path = files.pathOf(well.root.one.directory);
    well.close();
    well = open({ store, releaseRetry: 0 });
    files = fileRoot(well, join(base, "work"));
    well.atomic(() => { delete well.root.one; });
    collect();
    assert.equal(await well.releaseAll(), 1);
    assert.ok(!existsSync(path), "nothing stands for the path: its directory is deleted");
    const again = converted(well.root.harbour, "gif", "two");
    assert.ok(again.directory instanceof Directory, "a new object for the path");
    assert.equal(files.pathOf(again.directory), path);
  });

  it("deletes a chosen path's directory at once for a claim that follows, and leaves it whole until then", async function () {
    const waiting = [];
    files = fileRoot(well, join(base, "work"), { remove: (path) => new Promise((resolve) => waiting.push(() => rm(path, { recursive: true, force: true }).then(resolve))) });
    const picture = original("harbour");
    const first = converted(picture, "gif", "one");
    const path = files.pathOf(first.directory);
    well.atomic(() => { delete well.root.one; });
    collect();
    const releasing = well.releaseNext();
    assert.ok(!existsSync(path), "moved aside in the same turn: no claim finds it half deleted");
    assert.equal(readdirSync(files.root).filter((name) => name.startsWith(".removing-")).length, 1);
    // A claim while it is being deleted gets an empty directory of its own.
    const second = converted(picture, "gif", "two");
    assert.deepEqual(readdirSync(files.pathOf(second.directory)), ["result.gif"]);
    await new Promise((resolve) => setTimeout(resolve, 5));
    for (const go of waiting) go();
    await releasing;
    assert.deepEqual(readdirSync(files.root).filter((name) => name.startsWith(".removing-")), []);
    assert.ok(existsSync(join(files.pathOf(second.directory), "result.gif")));
  });

  it("finishes after a crash, whichever step it stopped at", async function () {
    let failing = true;
    const removing = (path) => (failing ? Promise.reject(new Error("The server stops.")) : rm(path, { recursive: true, force: true }));
    files = fileRoot(well, join(base, "work"), { remove: removing });
    const picture = original("harbour");
    const first = converted(picture, "gif", "one");
    const path = files.pathOf(first.directory);
    well.atomic(() => { delete well.root.one; });
    collect();
    // It stops after moving the directory aside, before deleting it.
    await assert.rejects(well.releaseNext(), /The server stops/);
    assert.ok(!existsSync(path));
    well.close();
    failing = false;
    well = open({ store, releaseRetry: 0 });
    files = fileRoot(well, join(base, "work"), { remove: removing }); // sweeps what was moved aside
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(readdirSync(files.root).filter((name) => name.startsWith(".removing-")), []);
    assert.equal(await well.releaseAll(), 1, "the release is run again, and finds nothing left to do");
    assert.equal(well.hasReleases(), false);
    assert.deepEqual(checkIntegrity(store), []);
  });

  it("keeps a claimed directory around one inside it, of either kind, until that one goes", async function () {
    const picture = original("harbour");
    let gif, frames, scratch;
    well.atomic(() => {
      gif = files.claim(picture.work, "to-gif");
      frames = files.claim(gif, "frames");
      scratch = files.inside(gif, "scratch");
      well.root.frames = new Conversion("frames", frames);
      well.root.scratch = new Conversion("scratch", scratch);
    });
    writeFileSync(join(files.ensure(frames), "1.png"), "a frame");
    files.ensure(scratch);
    assert.equal(frames.path, picture.work.path + "/to-gif/frames");
    // Nothing refers to the gif directory but the two inside it.
    collect();
    assert.equal(await well.releaseAll(), 0);
    well.atomic(() => { delete well.root.scratch; });
    collect();
    assert.equal(await well.releaseAll(), 1, "the scratch directory");
    assert.ok(existsSync(join(files.pathOf(frames), "1.png")));
    well.atomic(() => { delete well.root.frames; });
    collect();
    assert.equal(await well.releaseAll(), 2, "the frames, and the gif directory around them");
    assert.ok(!existsSync(files.pathOf(gif)));
    assert.ok(existsSync(files.pathOf(picture.work)));
  });
});
class Node extends Synchronized {
  constructor(name, folder = null) {
    super();
    this.name = name;
    this.folder = folder;
    this.format = "pef";
  }
}
class NodesByFormat extends Index {
  keyOf(node) { return node.format; }
}
registerClasses({ FilesNode: Node, FilesNodesByFormat: NodesByFormat });

/** Every directory under a root, as relative paths, sorted: what is on disk. */
function tree(root, under = "") {
  const found = [];
  for (const entry of readdirSync(join(root, under), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const path = under === "" ? entry.name : under + "/" + entry.name;
    found.push(path, ...tree(root, path));
  }
  return found.sort();
}

async function until(condition, what) {
  const end = Date.now() + 2000;
  while (!condition()) {
    if (Date.now() > end) throw new Error("Timed out waiting for " + what + ".");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("owned directories over time: adopting, sweeping, grace, renaming", function () {
  let base;
  let well;
  let store;
  let files;
  let time;

  beforeEach(function () {
    base = mkdtempSync(join(tmpdir(), "deepwell-owned-"));
    store = new MemoryStore();
    time = Date.UTC(2026, 11, 8, 10, 0, 0);
    well = open({ store, options: { releaseRetry: 0, releaseAttempts: 3 } });
    files = fileRoot(well, join(base, "work"));
  });
  afterEach(function () {
    well.close();
    rmSync(base, { recursive: true, force: true });
  });

  const collect = () => well.workUntilIdle();
  const reopen = (options = {}) => {
    well.close();
    well = open({ store, options: { releaseRetry: 0, releaseAttempts: 3 } });
    files = fileRoot(well, join(base, "work"), options);
  };

  it("waits to release a Directory until the store has its file root, and counts it meanwhile", async function () {
    let node;
    well.atomic(() => {
      node = new Node("book", files.claim(null, "book"));
      well.root.node = node;
    });
    const path = files.ensure(node.folder);
    well.close();
    well = open({ store, options: { releaseRetry: 0 } }); // no file root yet
    well.atomic(() => { delete well.root.node; });
    collect();
    assert.equal(well.pendingReleases, 1);
    assert.equal(well.releaseNext(), null, "it waits, and does not fail");
    assert.ok(existsSync(path));
    files = fileRoot(well, join(base, "work"));
    assert.equal(await well.releaseAll(), 1);
    assert.ok(!existsSync(path));
    assert.equal(well.pendingReleases, 0);
  });

  it("counts the releases waiting, observably", async function () {
    const seen = [];
    repeat(() => { seen.push(well.pendingReleases); });
    well.atomic(() => {
      well.root.a = new Node("a", files.claim(null, "a"));
      well.root.b = new Node("b", files.directory("b"));
    });
    files.ensure(well.root.a.folder);
    well.atomic(() => {
      delete well.root.a;
      delete well.root.b;
    });
    collect();
    assert.equal(seen[seen.length - 1], 2);
    await well.releaseAll();
    assert.equal(seen[seen.length - 1], 0);
  });

  it("gives up a release that keeps failing, and puts the directory in .unowned/", async function () {
    files = fileRoot(well, join(base, "work"), { remove: () => Promise.reject(new Error("The disk is read-only.")) });
    well.atomic(() => { well.root.node = new Node("book", files.directory("book")); });
    const path = files.ensure(well.root.node.folder);
    writeFileSync(join(path, "book.epub"), "the book");
    const name = well.root.node.folder.path;
    well.atomic(() => { delete well.root.node; });
    collect();
    await assert.rejects(well.releaseNext(), /read-only/);
    await assert.rejects(well.releaseNext(), /read-only/);
    await assert.rejects(well.releaseNext(), (error) => /Gave up releasing Deepwell.Directory .* after 3 attempts, and abandoned it/.test(error.message) && /read-only/.test(error.cause.message));
    assert.ok(!existsSync(path));
    assert.ok(existsSync(join(files.root, ".unowned", name, "book.epub")), "kept where people find it");
    assert.equal(well.pendingReleases, 0);
    assert.equal(well.releaseNext(), null);
  });

  it("adopts a tree that is on disk, in batches that go on where they stopped, making and deleting nothing", function () {
    this.timeout(20000);
    const items = 50, conversions = 20; // 1050 directories
    for (let i = 0; i < items; i++) {
      for (let c = 0; c < conversions; c++) mkdirSync(join(files.root, "item-" + i, "to-" + c), { recursive: true });
      writeFileSync(join(files.root, "item-" + i, "book.epub"), "book " + i);
    }
    const before = tree(files.root);
    assert.throws(() => well.atomic(() => files.adopt(null, "no-such-item")), /no directory at "no-such-item"/);
    const adoptBatch = (from, to) => well.atomic(() => {
      if (well.root.items === undefined) well.root.items = synchronized([]);
      for (let i = from; i < to; i++) {
        const folder = files.adopt(null, "item-" + i);
        const node = new Node("item-" + i, folder);
        node.conversions = synchronized([]);
        for (let c = 0; c < conversions; c++) node.conversions.push(new Node("to-" + c, files.adopt(folder, "to-" + c)));
        well.root.items[i] = node;
      }
    });
    for (let from = 0; from < 50; from += 10) adoptBatch(from, from + 10);
    reopen(); // stopped halfway
    const first = well.root.items[3].folder;
    adoptBatch(0, 10); // done again: the same objects
    assert.equal(well.root.items[3].folder, first);
    for (let from = 10; from < items; from += 10) adoptBatch(from, from + 10);
    assert.equal(well.root["Deepwell.files"].keys().length, items * (conversions + 1));
    collect();
    assert.deepEqual(tree(files.root), before, "no directory made or deleted");
    assert.equal(well.pendingReleases, 0);
  });

  it("reports what lies under the root that nothing owns, and moves it aside when asked, deleting nothing", function () {
    let node;
    well.atomic(() => {
      node = new Node("book", files.claim(null, "book"));
      node.scratch = files.directory("scratch");
      node.braille = files.claim(node.folder, "to braille");
      node.work = files.inside(node.folder, "work");
      well.root.node = node;
    });
    files.ensure(node.folder);
    files.ensure(node.scratch);
    files.ensure(node.work);
    mkdirSync(join(files.ensure(node.folder), "steps")); // the application's own, in an owned directory
    mkdirSync(join(files.ensure(node.braille), "stray copy")); // in a claimed directory, two levels down
    mkdirSync(join(files.root, "copied-by-hand"));
    writeFileSync(join(files.root, "copied-by-hand", "a.txt"), "a");
    writeFileSync(join(files.root, "loose-file.txt"), "a file, not a directory");
    // A claim whose transaction failed, after its directory was made.
    assert.throws(() => well.atomic(() => {
      files.ensure(files.claim(null, "never-stored"));
      throw new Error("The transaction fails.");
    }), /fails/);
    const report = files.sweep();
    assert.deepEqual(report.unowned.sort(), ["book/steps", "book/to braille/stray copy", "copied-by-hand", "never-stored"], "at every level of what is claimed, and not what inside() made");
    assert.deepEqual(report.unchecked, [node.scratch.path]);
    assert.ok(existsSync(join(files.root, "copied-by-hand")), "a report moves nothing");
    // A claimed directory's own work folders are its business: not looked at.
    const consider = (path) => path !== "book/steps";
    files.sweep({ act: "aside", consider });
    assert.ok(existsSync(join(files.root, ".unowned", "copied-by-hand", "a.txt")));
    assert.ok(!existsSync(join(files.root, "copied-by-hand")));
    assert.ok(!existsSync(join(files.pathOf(node.braille), "stray copy")));
    assert.ok(existsSync(join(files.pathOf(node.folder), "steps")));
    assert.ok(existsSync(files.pathOf(node.work)));
    assert.ok(existsSync(join(files.root, "loose-file.txt")));
    assert.deepEqual(files.sweep({ consider }).unowned, []);
    assert.throws(() => files.sweep({ act: "delete" }), /act is/);
  });

  it("keeps a released directory for a grace period, brings it back when its path is claimed, and deletes it after", async function () {
    reopen({ grace: 7 * 24 * 3600e3, now: () => time });
    let item, conversion;
    well.atomic(() => {
      item = new Node("book", files.claim(null, "book"));
      conversion = files.claim(item.folder, "to-pef");
      item.conversion = conversion;
      well.root.item = item;
    });
    writeFileSync(join(files.ensure(conversion), "book.pef"), "an hour of work");
    well.atomic(() => { delete well.root.item; });
    collect();
    assert.equal(await well.releaseAll(), 2);
    assert.ok(!existsSync(join(files.root, "book")));
    assert.deepEqual(readdirSync(join(files.root, ".removed")), ["20261208T100000000Z+book"]);
    // Regretted, two days later.
    time += 2 * 24 * 3600e3;
    well.atomic(() => {
      item = new Node("book", files.claim(null, "book"));
      item.conversion = files.claim(item.folder, "to-pef");
      well.root.item = item;
    });
    assert.equal(readFileSync(join(files.pathOf(item.conversion), "book.pef"), "utf8"), "an hour of work");
    assert.deepEqual(readdirSync(join(files.root, ".removed")), []);
    // Let go again, and the grace period passes.
    well.atomic(() => { delete well.root.item; });
    collect();
    await well.releaseAll();
    assert.equal(readdirSync(join(files.root, ".removed")).length, 1);
    time += 8 * 24 * 3600e3;
    files.purge();
    await until(() => readdirSync(join(files.root, ".removed")).length === 0 && readdirSync(files.root).every((name) => !name.startsWith(".removing-")), "the purge");
    well.atomic(() => { well.root.again = new Node("book", files.claim(null, "book")); });
    assert.ok(!existsSync(files.pathOf(well.root.again.folder)), "nothing to bring back");
  });

  it("reads .removed/ when it is given and at each purge, not for each claim, and looks again when what it knew of is gone", async function () {
    reopen({ grace: 7 * 24 * 3600e3, now: () => time });
    const removed = join(files.root, ".removed");
    const release = async (name) => {
      well.atomic(() => { well.root[name] = new Node(name, files.claim(null, name)); });
      writeFileSync(join(files.ensure(well.root[name].folder), "kept.txt"), name);
      well.atomic(() => { delete well.root[name]; });
      collect();
      await well.releaseAll();
    };
    // Its own releases it knows of without reading: many of them, each brought back by its claim.
    const names = Array.from({ length: 20 }, (_, n) => "book " + n);
    for (const name of names) await release(name);
    assert.equal(readdirSync(removed).length, 20);
    well.atomic(() => { for (const name of names) well.root[name] = new Node(name, files.claim(null, name)); });
    for (const name of names) assert.equal(readFileSync(join(files.pathOf(well.root[name].folder), "kept.txt"), "utf8"), name);
    assert.deepEqual(readdirSync(removed), []);
    // Put there by hand, it is not seen by a claim: .removed/ is not read for each.
    mkdirSync(join(removed, "20261208T100000000Z+by hand"));
    well.atomic(() => { well.root.first = new Node("first", files.claim(null, "by hand")); });
    assert.ok(!existsSync(join(files.root, "by hand")));
    well.atomic(() => { delete well.root.first; });
    collect();
    await well.releaseAll();
    // A purge reads it, and the next claim brings it back.
    files.purge();
    well.atomic(() => { well.root.second = new Node("second", files.claim(null, "by hand")); });
    assert.ok(existsSync(join(files.root, "by hand")));
    // Taken out by hand, it is looked for again, and the claim is of a new directory.
    await release("gone");
    for (const name of readdirSync(removed)) rmSync(join(removed, name), { recursive: true });
    well.atomic(() => { well.root.gone = new Node("gone", files.claim(null, "gone")); });
    assert.ok(!existsSync(join(files.root, "gone")));
    // And one in its place is found by that second look.
    await release("swapped");
    const [was] = readdirSync(removed);
    renameSync(join(removed, was), join(removed, "20261209T100000000Z+swapped"));
    well.atomic(() => { well.root.swapped = new Node("swapped", files.claim(null, "swapped")); });
    assert.equal(readFileSync(join(files.pathOf(well.root.swapped.folder), "kept.txt"), "utf8"), "swapped");
  });

  it("renames and moves a claimed directory with the claimed ones inside it, the disk following the commit", async function () {
    let item, conversion, other;
    well.atomic(() => {
      item = new Node("a", files.claim(null, "a"));
      conversion = files.claim(item.folder, "to-pef");
      item.conversion = conversion;
      other = new Node("other", files.claim(null, "other"));
      well.root.item = item;
      well.root.other = other;
    });
    writeFileSync(join(files.ensure(conversion), "book.pef"), "pef");
    files.ensure(other.folder);
    well.atomic(() => files.rename(item.folder, "b"));
    assert.equal(item.folder.path, "b");
    assert.equal(conversion.path, "b/to-pef");
    assert.ok(existsSync(join(files.root, "a")), "the disk follows after the commit");
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(!existsSync(join(files.root, "a")));
    assert.equal(readFileSync(join(files.pathOf(conversion), "book.pef"), "utf8"), "pef");
    well.atomic(() => {
      assert.equal(files.claim(item.folder, "to-pef"), conversion, "found at its new path");
      well.root.fresh = new Node("a", files.claim(null, "a"));
      assert.notEqual(well.root.fresh.folder, item.folder, "the old path is free");
    });
    // Moved into another, and used at once.
    well.atomic(() => files.move(conversion, other.folder));
    assert.equal(readFileSync(join(files.ensure(conversion), "book.pef"), "utf8"), "pef", "ensure waits for nothing");
    assert.equal(conversion.path, "other/to-pef");
    assert.equal(conversion.parent, other.folder);
    // Refused.
    assert.throws(() => well.atomic(() => files.rename(item.folder, "other")), /claimed already/);
    mkdirSync(join(files.root, "taken"));
    assert.throws(() => well.atomic(() => files.rename(item.folder, "taken")), /on disk already/);
    assert.throws(() => well.atomic(() => files.move(other.folder, other.folder)), /into itself/);
    assert.throws(() => well.atomic(() => files.rename(files.directory("x"), "y")), /chosen path/);
    // The released conversion at its last path, after the move.
    well.atomic(() => { delete well.root.item; delete well.root.other; });
    collect();
    await well.releaseAll();
    assert.ok(!existsSync(join(files.root, "other")));
    assert.ok(!existsSync(join(files.root, "b")));
  });

  it("completes a rename at the next start when the server stopped before the disk followed", function () {
    well.atomic(() => { well.root.item = new Node("a", files.claim(null, "a")); });
    files.ensure(well.root.item.folder);
    well.atomic(() => files.rename(well.root.item.folder, "b"));
    reopen(); // before the disk followed
    assert.ok(existsSync(join(files.root, "b")));
    assert.ok(!existsSync(join(files.root, "a")));
    assert.equal(well.root["Deepwell.files.moves"].pending.length, 0);
  });

  it("says so when a directory made by inside() is in one that was renamed", function () {
    let scratch;
    well.atomic(() => {
      well.root.item = new Node("a", files.claim(null, "a"));
      scratch = files.inside(well.root.item.folder, "scratch");
      well.root.item.scratch = scratch;
    });
    well.atomic(() => files.rename(well.root.item.folder, "b"));
    assert.throws(() => files.pathOf(scratch), /made by files.inside\(\) in one that was renamed/);
  });

  it("names what keeps an object alive, such as an index it was not taken out of", async function () {
    let node;
    well.atomic(() => {
      node = new Node("book", files.claim(null, "book"));
      well.root.byFormat = new NodesByFormat();
      well.root.byFormat.add(node);
      well.root.shelf = synchronized([node]);
    });
    const path = files.ensure(node.folder);
    assert.deepEqual(well.whyAlive(node)[0], { id: "root", class: well.whyAlive(well.root)[0].class, field: "shelf" });
    well.atomic(() => { well.root.shelf.splice(0, 1); });
    const why = well.whyAlive(node);
    assert.equal(why[0].field, "byFormat");
    assert.equal(why[1].class, "FilesNodesByFormat");
    assert.equal(why[why.length - 1].class, "FilesNode");
    well.atomic(() => { well.root.byFormat.delete(node); });
    assert.equal(well.whyAlive(node), null);
    collect();
    await well.releaseAll();
    assert.ok(!existsSync(path), "its folder released");
  });
});

describe("several file roots in one store", function () {
  let base;
  let store;
  let well;

  beforeEach(function () {
    base = mkdtempSync(join(tmpdir(), "deepwell-roots-"));
    store = new MemoryStore();
    well = open({ store, options: { releaseRetry: 0 } });
  });
  afterEach(function () {
    well.close();
    rmSync(base, { recursive: true, force: true });
  });

  it("keeps each root's directories, and its chosen paths, apart: the same path under two roots is two objects", function () {
    const [one, two] = [fileRoot(well, join(base, "one"), { name: "one" }), fileRoot(well, join(base, "two"), { name: "two" })];
    for (const files of [one, two]) mkdirSync(join(files.root, "local"), { recursive: true });
    well.atomic(() => {
      well.root.a = one.adopt(null, "local");
      well.root.b = two.adopt(null, "local");
      well.root.fresh = two.inside(well.root.b, "work");
    });
    assert.notEqual(well.root.a, well.root.b);
    assert.equal(one.pathOf(well.root.a), join(base, "one", "local"));
    assert.equal(two.pathOf(well.root.b), join(base, "two", "local"));
    assert.ok(two.ensure(well.root.fresh).startsWith(join(base, "two", "local") + sep));
    // (A directory of one root's means nothing to another)
    assert.throws(() => one.pathOf(well.root.b), /under another file root \("two"\)/);
    assert.throws(() => one.claim(well.root.b, "x"), /under another file root/);
    assert.equal(well.atomic(() => one.claim(null, "local")), well.root.a);
  });

  it("releases a root's directories only while it is given, and with that root's own grace period", async function () {
    const one = fileRoot(well, join(base, "one"), { name: "one" });
    const two = fileRoot(well, join(base, "two"), { name: "two", grace: 3600e3 });
    for (const files of [one, two]) mkdirSync(join(files.root, "book"), { recursive: true });
    well.atomic(() => { well.root.a = one.adopt(null, "book"); well.root.b = two.adopt(null, "book"); });
    // Opened again with one root alone: the other's release waits, no failure
    well.close();
    well = open({ store, options: { releaseRetry: 0 } });
    fileRoot(well, join(base, "one"), { name: "one" });
    well.atomic(() => { delete well.root.a; delete well.root.b; });
    well.workUntilIdle();
    assert.equal(await well.releaseAll(), 1);
    assert.ok(!existsSync(join(base, "one", "book")));
    assert.ok(existsSync(join(base, "two", "book")));
    assert.equal(well.pendingReleases, 1);
    // Given again - where it is now - it goes, put away as that root says
    renameSync(join(base, "two"), join(base, "moved"));
    fileRoot(well, join(base, "moved"), { name: "two", grace: 3600e3 });
    assert.equal(await well.releaseAll(), 1);
    assert.ok(!existsSync(join(base, "moved", "book")));
    assert.equal(readdirSync(join(base, "moved", ".removed")).length, 1);
  });

  it("finds the chosen directories that went from the disk, owned still, under its own root alone", async function () {
    const [one, two] = [fileRoot(well, join(base, "one"), { name: "one" }), fileRoot(well, join(base, "two"), { name: "two" })];
    for (const path of ["one/local/book/to-wpf", "one/local/other", "two/local/book"]) mkdirSync(join(base, path), { recursive: true });
    well.atomic(() => {
      const local = one.adopt(null, "local");
      const book = one.adopt(local, "book");
      Object.assign(well.root, { local, book, wpf: one.adopt(book, "to-wpf"), other: one.adopt(local, "other"), theirs: two.adopt(null, "local") });
    });
    assert.deepEqual(one.sweep().missing, []);
    // Deleted by someone else: the book with its conversion, and the other root's (which isn't this one's business)
    rmSync(join(base, "one", "local", "book"), { recursive: true });
    rmSync(join(base, "two", "local"), { recursive: true });
    assert.deepEqual(one.sweep().missing.sort(), ["local/book", "local/book/to-wpf"]);
    assert.deepEqual(two.sweep().missing, ["local"]);
    // (What is being released is not missing: it is going)
    well.atomic(() => { delete well.root.wpf; delete well.root.book; });
    well.workUntilIdle();
    assert.deepEqual(one.sweep().missing, []);
  });
});
