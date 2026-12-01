import assert from "assert";
import { mkdtempSync, rmSync, writeFileSync, existsSync, readdirSync } from "node:fs";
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
