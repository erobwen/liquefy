import assert from "assert";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore, checkIntegrity } from "@liquefy/aquifer";
import { LmdbStore } from "@liquefy/aquifer/lmdb";
import { open, Synchronized, registerClasses } from "../index.js";
import { Blob } from "../blobs.js";

// A book as the application sees it: an object that may have a cover, a blob.
class Book extends Synchronized {
  constructor(title) {
    super();
    this.title = title;
    this.cover = null;
  }
}
// A blob of the application's own class, which knows what it is the cover of.
class Cover extends Blob {
  constructor(bytes, book) {
    super(bytes, { type: "image/jpeg" });
    this.book = book;
  }
}
registerClasses({ BlobsBook: Book, BlobsCover: Cover });

const picture = (size, fill = 7) => new Uint8Array(size).fill(fill);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
/** The identity of a stored object. */
const idOf = (well, object) => well.model.identityOf(object);

describe("blobs", function () {
  let base;
  let well;
  let store;

  beforeEach(function () {
    base = mkdtempSync(join(tmpdir(), "deepwell-blobs-"));
    store = new MemoryStore();
    well = open({ store });
  });
  afterEach(function () {
    well.close();
    rmSync(base, { recursive: true, force: true });
  });

  it("describes its bytes in its fields, and keeps them out of its record", function () {
    const bytes = picture(5000);
    const book = new Book("one");
    book.cover = new Blob(bytes, { type: "image/jpeg" });
    assert.deepEqual([book.cover.type, book.cover.size, book.cover.hash], ["image/jpeg", 5000, sha256(bytes)]);
    assert.deepEqual(book.cover.bytes(), bytes, "read before it is stored");
    well.root.book = book;

    const record = store.get("o/" + idOf(well, book.cover));
    assert.deepEqual(Object.keys(record).sort(), ["$class", "$version", "hash", "size", "type"]);
    assert.ok(JSON.stringify(record).length < 300, "the record is small, whatever the size of the bytes");
    assert.deepEqual(book.cover.bytes(), bytes, "read from the store");
    assert.deepEqual(checkIntegrity(store), []);
  });

  it("takes its own copy of the bytes, and gives a copy to whoever reads them", function () {
    const bytes = picture(10);
    const blob = new Blob(bytes);
    bytes[0] = 99;
    assert.equal(blob.bytes()[0], 7);
    blob.bytes()[0] = 98;
    assert.equal(blob.bytes()[0], 7);
    well.root.blob = blob;
    blob.bytes()[0] = 97;
    assert.equal(blob.bytes()[0], 7);
    assert.equal(blob.type, "application/octet-stream");
  });

  it("is made from a string, as UTF-8, and from a file", async function () {
    const text = new Blob("blåbär", { type: "text/plain; charset=utf-8" });
    assert.equal(text.size, 8);
    assert.equal(Buffer.from(text.bytes()).toString("utf8"), "blåbär");

    const path = join(base, "cover.jpg");
    writeFileSync(path, picture(300, 3));
    const cover = await Blob.fromFile(path, { type: "image/jpeg" });
    rmSync(path);
    well.root.cover = cover;
    assert.deepEqual([cover.type, cover.size, cover.hash], ["image/jpeg", 300, sha256(picture(300, 3))]);
    assert.deepEqual(cover.bytes(), picture(300, 3), "the file is not needed afterwards");
  });

  it("refuses what is larger than the limit, also from a file, and what is not bytes", async function () {
    assert.throws(() => new Blob(picture(Blob.limit + 1)), /at most/);
    const path = join(base, "large.bin");
    writeFileSync(path, picture(Blob.limit + 1));
    await assert.rejects(() => Blob.fromFile(path), /at most/);
    assert.throws(() => new Blob({ length: 3 }), /Uint8Array/);
    assert.throws(() => new Blob(picture(1), { type: "" }), /media type/);
    assert.ok(new Blob(picture(Blob.limit)).size === Blob.limit, "the limit itself is taken");
  });

  it("is of a class of the application's, with fields of its own", function () {
    const book = new Book("two");
    book.cover = new Cover(picture(40), book);
    well.root.book = book;
    assert.ok(book.cover instanceof Cover && book.cover instanceof Blob);
    assert.equal(book.cover.book, book);
    assert.equal(book.cover.type, "image/jpeg");
    assert.deepEqual(book.cover.bytes(), picture(40));
  });

  it("is collected when nothing refers to it, and its bytes with it", function () {
    const book = new Book("three");
    book.cover = new Blob(picture(2000));
    well.root.book = book;
    well.root.other = new Blob(picture(100, 1));
    assert.equal(store.keys("a/").length, 2);

    const cover = book.cover;
    book.cover = null;
    well.workUntilIdle();
    assert.deepEqual(store.keys("a/"), ["a/" + idOf(well, well.root.other)], "the bytes went with the blob");
    assert.equal(cover.bytes(), null, "a blob that is still held has no bytes once it is reclaimed");
    assert.deepEqual(well.root.other.bytes(), picture(100, 1));
    assert.equal(well.hasReleases(), false, "nothing is left to release: the bytes were in the database");
    assert.deepEqual(checkIntegrity(store), []);
  });

  it("writes nothing for a blob that is never stored", function () {
    const blob = new Blob(picture(100));
    well.root.title = "no blob here";
    assert.deepEqual(store.keys("a/"), []);
    assert.deepEqual(blob.bytes(), picture(100));
  });

  it("stores nothing of a transaction that fails", function () {
    assert.throws(() => well.atomic(() => {
      well.root.cover = new Blob(picture(100));
      throw new Error("no");
    }), /no/);
    assert.equal(well.root.cover, undefined);
    assert.deepEqual(store.keys("a/"), []);
  });

  it("is refused to clients: no user writes or makes one", function () {
    const blob = new Blob(picture(1));
    assert.equal(blob.canWrite({}), false);
    assert.equal(blob.canCreate({}), false);
  });
});

describe("blobs, on LMDB", function () {
  let path;
  beforeEach(() => (path = mkdtempSync(join(tmpdir(), "deepwell-blobs-"))));
  afterEach(() => rmSync(path, { recursive: true, force: true }));

  it("keeps the bytes when the store is closed and opened again, and in a backup", async function () {
    const large = new Uint8Array(Blob.limit);
    for (let i = 0; i < large.length; i++) large[i] = (i * 31) % 251;
    let store = new LmdbStore(path, { noSync: true });
    let well = open({ store });
    well.atomic(() => {
      well.root.small = new Blob(picture(20), { type: "image/png" });
      well.root.large = new Blob(large);
    });
    assert.deepEqual(well.root.large.bytes(), large);
    await well.db.backup(join(path, "backup"));
    well.close();
    await store.close();

    for (const directory of [path, join(path, "backup")]) {
      store = new LmdbStore(directory, { noSync: true });
      well = open({ store });
      assert.ok(well.root.small instanceof Blob);
      assert.deepEqual([well.root.small.type, well.root.small.size], ["image/png", 20]);
      assert.deepEqual(well.root.small.bytes(), picture(20));
      const read = well.root.large.bytes();
      assert.ok(read instanceof Uint8Array && !(read instanceof Buffer), "bytes as a Uint8Array");
      assert.deepEqual(read, large);
      assert.equal(well.root.large.hash, sha256(large));

      delete well.root.large;
      well.workUntilIdle();
      assert.deepEqual(store.keys("a/").length, 1);
      assert.deepEqual(checkIntegrity(store), []);
      well.close();
      await store.close();
    }
  });
});
