/**
 * Blobs: binary data as an object (whitepaper section 8.17; design section 9.6). A `Blob` is a
 * stored object that stands for bytes that never change. Its record holds what describes them,
 * their type, their size and their hash; the bytes are kept beside the record, in the database,
 * and are read only when asked for. So a blob costs a selection, a client, and the collector as
 * it traces, a few fields, whatever its size.
 *
 *   import { Blob } from "@liquefy/deepwell/blobs";
 *
 *   book.cover = new Blob(jpegBytes, { type: "image/jpeg" });      // stored when the book is
 *   book.cover = await Blob.fromFile("/work/cover.jpg", { type: "image/jpeg" });
 *   book.cover.size, book.cover.hash                               // fields, as of any object
 *   book.cover.bytes()                                             // a Uint8Array, read now
 *   book.cover = null;                                             // the collector takes the bytes too
 *
 * A blob is referred to, selected, protected and reclaimed like any object. An application
 * that decides who may read one extends the class, and gives it a `canRead(user)`:
 *
 *   class Cover extends Blob {
 *     constructor(bytes, book) { super(bytes, { type: "image/jpeg" }); this.book = book; }
 *     canRead(user) { return this.book.canRead(user); }
 *   }
 *
 * Fountain delivers a blob's fields to the clients that select it, and serves its bytes over
 * HTTP (`serveBlobs` of `@liquefy/fountain/http`).
 *
 * The bytes are in the database, so they are for what is small: a thumbnail, a cover, an icon,
 * up to `Blob.limit` (1 MiB). Larger content belongs in a directory that an object owns
 * (files.js).
 *
 * It runs on Node only, and is not part of Deepwell's index, which also loads in a browser.
 */

import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { Synchronized, registerClasses, model } from "./index.js";
import { giveContent, contentBeforeStored } from "./well.js";
import { addWellValidator } from "./validate.js";

/** The bytes of what a blob is made from, as a Uint8Array of the blob's own: bytes, or a string, as UTF-8. */
function bytesOf(content) {
  if (typeof(content) === "string") return new Uint8Array(Buffer.from(content, "utf8"));
  if (content instanceof Uint8Array) return new Uint8Array(content);
  if (content instanceof ArrayBuffer) return new Uint8Array(content.slice(0));
  throw new Error("A blob is made from a Uint8Array, an ArrayBuffer or a string.");
}

/** Refuses a size over the limit: what is larger belongs in files. */
function checkSize(size) {
  if (size > Blob.limit) {
    throw new Error("A blob holds at most " + Blob.limit + " bytes (Blob.limit), and this is " + size + ": larger content belongs in a directory owned by an object (@liquefy/deepwell/files).");
  }
}

export class Blob extends Synchronized {
  /** The most bytes a blob holds. They are kept in the database: raise it with that in mind. */
  static limit = 1024 * 1024;

  /**
   * A blob of `content`: a Uint8Array, an ArrayBuffer or a string. `type` is its media type,
   * which it is served with. It is stored, with its bytes, when a stored object refers to it.
   */
  constructor(content, { type = "application/octet-stream" } = {}) {
    super();
    // Take the bytes, as the blob's own
    if (typeof(type) !== "string" || type === "") throw new Error("A blob's type is a media type, such as \"image/jpeg\".");
    const bytes = bytesOf(content);
    checkSize(bytes.length);
    // Describe them: these are the fields a selection delivers
    this.type = type;
    this.size = bytes.length;
    this.hash = createHash("sha256").update(bytes).digest("hex");
    giveContent(this, bytes);
  }

  /** A blob of a file's bytes, as they are now: the file is not kept, and may go. */
  static async fromFile(path, options = {}) {
    checkSize((await stat(path)).size);
    return new this(await readFile(path), options);
  }

  /**
   * The blob's bytes, as a Uint8Array of the caller's own, or null if they are gone: its record
   * was reclaimed while this object was held, or it was made by other means than its constructor.
   */
  bytes() {
    const well = model.infoOf(this)?.well;
    return well ? well.content(this) : contentBeforeStored(this);
  }

  /** A blob never changes: no client writes one. */
  canWrite() {
    return false;
  }

  /** A blob is made on the server, from bytes: a client cannot make one. */
  canCreate() {
    return false;
  }
}

registerClasses({ "Deepwell.Blob": Blob });

/**
 * Validation (validate.js): every blob's record has its content beside it; with `bytes`, of the
 * size and hash the record says. A blob of an application's own class is a blob too.
 */
addWellValidator("blobs", (well, { records, bytes }) => {
  const findings = [];
  const add = (message, id) => findings.push({ layer: "deepwell", rule: "blobs", severity: "error", message, ids: [id] });
  for (const [name, ids] of records) {
    const registered = model.findClass(name);
    if (registered === undefined || !(registered.Class === Blob || registered.Class.prototype instanceof Blob)) continue;
    for (const id of ids) {
      if (!well.db.store.has("a/" + id)) {
        add("The blob " + id + " (" + name + ") has no content.", id);
        continue;
      }
      if (!bytes) continue;
      const record = well.db.get(id);
      const content = well.db.content(id);
      if (content === undefined || content === null) continue; // dead: on its way out
      if (content.length !== record.size) add("The blob " + id + " holds " + content.length + " bytes, and its record says " + record.size + ".", id);
      else if (createHash("sha256").update(content).digest("hex") !== record.hash) add("The blob " + id + "'s bytes do not have the hash its record says.", id);
    }
  }
  return findings;
});
