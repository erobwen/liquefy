import assert from "assert";
import { mkdtempSync, mkdirSync, renameSync, rmSync, writeFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore, checkIntegrity } from "@liquefy/aquifer";
import { open, Synchronized, synchronized, registerClasses } from "../index.js";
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

  describe("taking over what is on disk (adopt)", function () {
    it("claims a directory that is there, and makes none and deletes none", function () {
      const work = join(files.root, "store", "Lisen och tjuven", "to-wpf");
      mkdirSync(work, { recursive: true });
      writeFileSync(join(work, "book.wpf"), "made before");
      let store, book, wpf;
      well.atomic(() => {
        store = files.adopt(null, "store");
        book = files.adopt(store, "Lisen och tjuven");
        wpf = files.adopt(book, "to-wpf");
        well.root.adopted = synchronized([wpf]);
      });
      assert.equal(files.pathOf(wpf), work);
      assert.equal(wpf.parent, book);
      assert.equal(readFileSync(join(work, "book.wpf"), "utf8"), "made before");
      // Adopted again (a taking over that stopped halfway, done again): the same objects
      well.atomic(() => { assert.equal(files.adopt(files.adopt(files.adopt(null, "store"), "Lisen och tjuven"), "to-wpf"), wpf); });
    });

    it("refuses a directory that is not there, and makes none", function () {
      assert.throws(() => well.atomic(() => { well.root.x = files.adopt(null, "missing"); }), /no directory "missing" to adopt/);
      assert.ok(!existsSync(join(files.root, "missing")));
      writeFileSync(join(files.root, "a-file"), "");
      assert.throws(() => well.atomic(() => { well.root.x = files.adopt(null, "a-file"); }), /no directory/);
    });
  });
});

describe("a grace period before a released directory goes", function () {
  let base;
  let well;
  let files;
  const DAY = 24 * 3600e3;

  beforeEach(function () {
    base = mkdtempSync(join(tmpdir(), "deepwell-grace-"));
    well = open({ store: new MemoryStore(), releaseRetry: 0 });
    files = fileRoot(well, join(base, "work"), { grace: 7 * DAY });
  });
  afterEach(function () {
    well.close();
    rmSync(base, { recursive: true, force: true });
  });

  /** What is in the removed directories: [{ record, entries }], each one's record and what it holds. */
  const removed = () => {
    const dir = join(files.root, ".removed");
    return existsSync(dir) ? readdirSync(dir).map((name) => ({
      record: JSON.parse(readFileSync(join(dir, name, "removed.json"), "utf8")),
      entries: readdirSync(join(dir, name)).filter((entry) => entry !== "removed.json"),
    })) : [];
  };

  it("puts a released directory away, whole and under its own name, saying where it was", async function () {
    let book;
    well.atomic(() => { well.root.store = files.claim(null, "store"); });
    well.atomic(() => { well.root.book = book = files.claim(well.root.store, "Lisen och tjuven"); });
    writeFileSync(join(files.ensure(book), "book.epub"), "an hour's work");
    const before = Date.now();
    well.atomic(() => { delete well.root.book; });
    well.workUntilIdle();
    assert.equal(await well.releaseAll(), 1);
    assert.ok(!existsSync(join(files.root, "store", "Lisen och tjuven")));
    const [put] = removed();
    assert.equal(put.record.path, "store/Lisen och tjuven");
    assert.ok(put.record.removed >= before);
    assert.deepEqual(put.entries, ["Lisen och tjuven"]);
    assert.ok(existsSync(join(files.root, "store")), "what was around it stays");
  });

  it("puts away a directory of a fresh name too, and nothing for one that was never made", async function () {
    well.atomic(() => { well.root.scratch = files.directory("scratch"); well.root.never = files.directory("never"); });
    files.ensure(well.root.scratch);
    well.atomic(() => { delete well.root.scratch; delete well.root.never; });
    well.workUntilIdle();
    await well.releaseAll();
    assert.equal(removed().length, 1);
    assert.match(removed()[0].entries[0], /^scratch-/);
  });

  it("deletes what was put away once its grace period is over, and not before", async function () {
    well.atomic(() => { well.root.a = files.claim(null, "a"); });
    files.ensure(well.root.a);
    well.atomic(() => { delete well.root.a; });
    well.workUntilIdle();
    await well.releaseAll();
    await files.purge(Date.now() + 6 * DAY);
    assert.equal(removed().length, 1);
    await files.purge(Date.now() + 7 * DAY + 1000);
    assert.equal(removed().length, 0);
  });

  it("deletes, when the root is given again, what is over its grace period", async function () {
    well.atomic(() => { well.root.a = files.claim(null, "a"); });
    files.ensure(well.root.a);
    well.atomic(() => { delete well.root.a; });
    well.workUntilIdle();
    await well.releaseAll();
    const [name] = readdirSync(join(files.root, ".removed"));
    writeFileSync(join(files.root, ".removed", name, "removed.json"), JSON.stringify({ path: "a", removed: Date.now() - 8 * DAY }));
    fileRoot(well, files.root, { grace: 7 * DAY });
    for (let i = 0; i < 50 && removed().length > 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(removed().length, 0);
  });
});

describe("releases waiting, given up, and counted", function () {
  let base;
  let store;
  let well;

  beforeEach(function () {
    base = mkdtempSync(join(tmpdir(), "deepwell-pending-"));
    store = new MemoryStore();
  });
  afterEach(function () {
    well.close();
    rmSync(base, { recursive: true, force: true });
  });

  /** A directory of a fresh name, stored at the root's field `name` and made on disk, then dropped and collected. */
  function dropped(files, name) {
    well.atomic(() => { well.root[name] = files.directory(name); });
    const path = files.ensure(well.root[name]);
    well.atomic(() => { delete well.root[name]; });
    well.workUntilIdle();
    return path;
  }

  it("keeps a directory's release waiting until the store has its file root, and counts it, not as a failure", async function () {
    well = open({ store, releaseRetry: 0 });
    const path = dropped(fileRoot(well, join(base, "work")), "one");
    // Opened again, its file root not given yet
    well.close();
    well = open({ store, releaseRetry: 0 });
    assert.equal(well.releaseNext(), null);
    assert.deepEqual(well.pendingReleases(), { waiting: 1, underWay: 0, failing: 0 });
    assert.equal(well.waitingReleases()[0].className, "Deepwell.Directory");
    assert.ok(existsSync(path));
    // Given, it goes
    fileRoot(well, join(base, "work"));
    assert.equal(await well.releaseAll(), 1);
    assert.ok(!existsSync(path));
    assert.deepEqual(well.pendingReleases(), { waiting: 0, underWay: 0, failing: 0 });
  });

  it("gives a release up after so many attempts, and leaves the directory as it is", async function () {
    well = open({ store, releaseRetry: 0, releaseAttempts: 3 });
    const files = fileRoot(well, join(base, "work"), { remove: async () => { throw new Error("The disk is not there."); } });
    const path = dropped(files, "one");
    await assert.rejects(well.releaseNext(), /The disk is not there/);
    await assert.rejects(well.releaseNext(), /The disk is not there/);
    assert.deepEqual(well.pendingReleases(), { waiting: 1, underWay: 0, failing: 1 });
    await assert.rejects(well.releaseNext(), /Gave up releasing Deepwell.Directory .* after 3 attempts: The disk is not there/);
    assert.equal(well.hasReleases(), false);
    assert.equal(well.releaseNext(), null);
    assert.ok(existsSync(path));
  });
});

describe("folders nobody owns (sweep)", function () {
  let base;
  let well;
  let files;

  beforeEach(function () {
    base = mkdtempSync(join(tmpdir(), "deepwell-sweep-"));
    well = open({ store: new MemoryStore(), releaseRetry: 0 });
    files = fileRoot(well, join(base, "work"));
    // A store's tree: a store, a book in it with a conversion, each owned; and what nobody owns
    for (const path of ["local/book/to-wpf/steps", "local/stray", "loose", "local/.db", "local/book/notes"]) mkdirSync(join(files.root, path), { recursive: true });
    writeFileSync(join(files.root, "local", "stray", "kept.txt"), "kept");
    well.atomic(() => {
      const local = files.adopt(null, "local");
      const book = files.adopt(local, "book");
      well.root.local = local;
      well.root.book = book;
      well.root.wpf = files.adopt(book, "to-wpf");
    });
  });
  afterEach(function () {
    well.close();
    rmSync(base, { recursive: true, force: true });
  });

  it("reports the folders nobody owns, at every level of what is owned, and moves nothing", async function () {
    const found = await files.sweep();
    assert.deepEqual(found.unowned.sort(), ["local/book/notes", "local/book/to-wpf/steps", "local/stray", "loose"]);
    assert.deepEqual(found.aside, []);
    assert.ok(existsSync(join(files.root, "local", "stray", "kept.txt")));
  });

  it("looks only at what it is told to: a folder's own work folders are its business", async function () {
    const found = await files.sweep({ consider: (path) => !path.endsWith("/steps") });
    assert.deepEqual(found.unowned.sort(), ["local/book/notes", "local/stray", "loose"]);
  });

  it("passes over what can't be claimed, a fresh name, and what is being released", async function () {
    well.atomic(() => { well.root.fresh = files.directory("fresh"); });
    files.ensure(well.root.fresh);
    well.atomic(() => { well.root.gone = files.claim(well.root.local, "gone"); });
    files.ensure(well.root.gone);
    well.atomic(() => { delete well.root.gone; });
    well.workUntilIdle();
    assert.equal(well.hasReleases(), true);
    const found = await files.sweep({ consider: (path) => !path.endsWith("/steps") });
    assert.deepEqual(found.unowned.sort(), ["local/book/notes", "local/stray", "loose"]);
  });

  it("moves them aside, whole, saying where they were; moved back, they can be adopted", async function () {
    const found = await files.sweep({ act: "aside", consider: (path) => path === "local/stray" });
    assert.deepEqual(found.unowned, ["local/stray"]);
    assert.equal(found.aside.length, 1);
    assert.ok(found.aside[0].startsWith(".unowned/"));
    const place = join(files.root, found.aside[0]);
    assert.deepEqual(readdirSync(place).sort(), ["stray", "unowned.json"]);
    assert.equal(JSON.parse(readFileSync(join(place, "unowned.json"), "utf8")).path, "local/stray");
    assert.ok(existsSync(join(place, "stray", "kept.txt")));
    assert.ok(existsSync(join(files.root, "local", "book", "to-wpf")), "what is owned stays");
    // Moved back by a person, and taken over
    renameSync(join(place, "stray"), join(files.root, "local", "stray"));
    well.atomic(() => { well.root.stray = files.adopt(well.root.local, "stray"); });
    assert.deepEqual((await files.sweep({ consider: (path) => path === "local/stray" })).unowned, []);
  });
});
