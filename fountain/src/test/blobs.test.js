import assert from "assert";
import { createServer, request as httpRequest } from "node:http";
import { createHash } from "node:crypto";
import { Synchronized, synchronized, registerClasses } from "@liquefy/deepwell";
import { Blob } from "@liquefy/deepwell/blobs";
import { Session } from "../index.js";
import { sessionCookie, serveBlobs } from "../http.js";
import { createClientStore } from "../client/store.js";
import { server, link, pump, newClient, signIn } from "./harness.js";

// A shelf of books, each with a cover: a blob of the application's own class, which the book's
// owner reads, and anyone if the book is public.
class Shelf extends Synchronized {
  constructor() {
    super();
    this.books = synchronized([]);
    this.logo = null;
  }
}
class Book extends Synchronized {
  constructor(owner, title, isPublic = false) {
    super();
    this.owner = owner;
    this.title = title;
    this.isPublic = isPublic;
    this.cover = null;
  }
}
class Cover extends Blob {
  constructor(bytes, book) {
    super(bytes, { type: "image/jpeg" });
    this.book = book;
  }
  canRead(user) { return this.book.isPublic || (user !== null && this.book.owner === user); }
}
registerClasses({ BlobShelf: Shelf, BlobBook: Book, BlobCover: Cover });

class ShelfSession extends Session {
  signedIn() { this.home = this.fountain.well.root.shelf || null; }
  /** Lets this session read a book's cover, whoever its user is. */
  lend(book) { this.grant(book.cover); return true; }
}
const selectors = {
  shelf: {
    BlobShelf: (shelf, selection) => selection.add(shelf.logo, ...shelf.books),
    BlobBook: (book, selection) => selection.add(book.cover),
  },
};

const picture = (size, fill) => new Uint8Array(size).fill(fill);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

const running = [];
afterEach(async () => {
  while (running.length) await running.pop()();
});

/** A server with a shelf: ann's book, ben's book and a public one, each with a cover, and a logo that is a plain blob. */
async function site(options = {}, blobOptions = {}) {
  const world = server({ Session: ShelfSession, selectors, ...options });
  const { fountain, well } = world;
  const admin = fountain.sessionFor(fountain.superUser);
  const ann = fountain.call(admin, "createUser", [{ name: "ann", password: "a" }]);
  const ben = fountain.call(admin, "createUser", [{ name: "ben", password: "b" }]);
  const shelf = new Shelf();
  const books = { ann: new Book(ann, "ann's"), ben: new Book(ben, "ben's"), open: new Book(ben, "anyone's", true) };
  well.atomic(() => {
    let fill = 1;
    for (const book of Object.values(books)) {
      book.cover = new Cover(picture(3000, fill++), book);
      shelf.books.push(book);
    }
    shelf.logo = new Blob("<svg/>", { type: "image/svg+xml" });
    well.root.shelf = shelf;
  });

  const cookie = sessionCookie(fountain, { secure: false });
  const blobs = serveBlobs(fountain, { cookie, ...blobOptions });
  const http = createServer((req, res) => {
    if (cookie.handle(req, res) || blobs.handle(req, res)) return;
    res.statusCode = 418;
    res.end("the application's");
  });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  running.push(async () => {
    await new Promise((resolve) => http.close(resolve));
    fountain.close();
    well.close();
  });
  const base = "http://127.0.0.1:" + http.address().port;
  /** A request: { status, headers, body }, the body as bytes. */
  const ask = (path, { method = "GET", token = null, headers = {} } = {}) => new Promise((resolve, reject) => {
    const req = httpRequest(base + path, { method, headers: { ...headers, ...(token ? { Authorization: "Bearer " + token } : {}) } }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: new Uint8Array(Buffer.concat(chunks)) }));
    });
    req.on("error", reject);
    req.end();
  });
  /** A token of a user's sign-in. */
  const tokenOf = (name, password) => {
    const channel = link(world, newClient());
    pump([channel]);
    return signIn(channel, name, password);
  };
  const urlOf = (blob) => blobs.path + "/" + well.model.identityOf(blob) + "/" + blob.hash;
  return { ...world, ann, ben, shelf, books, blobs, base, ask, tokenOf, urlOf };
}

/** A client store with the application's classes, connected, signed in and subscribed to the shelf. */
function reader(at, name, password, options = {}) {
  const store = createClientStore(options);
  class ClientShelf extends store.Synchronized {}
  class ClientBook extends store.Synchronized {}
  class ClientCover extends store.Blob {}
  store.registerClasses({ BlobShelf: ClientShelf, BlobBook: ClientBook, BlobCover: ClientCover });
  const channel = link(at, store);
  pump([channel]);
  let token = null;
  store.session.signIn(name, password).then((value) => { token = value; });
  pump([channel]);
  store.subscribe(store.session.home, "shelf");
  pump([channel]);
  return { store, channel, ClientCover, token: () => token };
}

describe("blobs over HTTP", function () {

  it("delivers a blob's type, size and hash with a selection, and not its bytes", async function () {
    const at = await site();
    const sent = [];
    const client = newClient();
    const channel = link(at, client, (_, message) => sent.push(JSON.stringify(message)));
    pump([channel]);
    signIn(channel, "ann", "a");
    client.subscribe(1, "shelf", at.well.model.identityOf(at.shelf));
    pump([channel]);

    const cover = client.objects.get(at.well.model.identityOf(at.books.ann.cover));
    assert.equal(cover.$class, "BlobCover");
    assert.deepEqual([cover.type, cover.size, cover.hash], ["image/jpeg", 3000, sha256(picture(3000, 1))]);
    assert.equal(client.objects.has(at.well.model.identityOf(at.books.ben.cover)), false, "a cover she may not read is not hers");
    assert.ok(sent.join("").length < 6000, "four blobs of 3000 bytes and less would not fit: the bytes are not sent");
  });

  it("serves the bytes to a user who may read the blob, by a Bearer token", async function () {
    const at = await site();
    const token = at.tokenOf("ann", "a");
    const answer = await at.ask(at.urlOf(at.books.ann.cover), { token });
    assert.equal(answer.status, 200);
    assert.deepEqual(answer.body, picture(3000, 1));
    assert.equal(answer.headers["content-type"], "image/jpeg");
    assert.equal(answer.headers["content-length"], "3000");
    assert.equal(answer.headers["x-content-type-options"], "nosniff");

    const head = await at.ask(at.urlOf(at.books.ann.cover), { token, method: "HEAD" });
    assert.deepEqual([head.status, head.body.length, head.headers["content-length"]], [200, 0, "3000"]);
    // A blob of the plain class, with no canRead: any user who is signed in.
    const logo = await at.ask(at.urlOf(at.shelf.logo), { token });
    assert.deepEqual([logo.status, Buffer.from(logo.body).toString(), logo.headers["content-type"]], [200, "<svg/>", "image/svg+xml"]);
  });

  it("serves it by the session cookie, as a page's <img> asks for it", async function () {
    const at = await site();
    const token = at.tokenOf("ann", "a");
    const set = await new Promise((resolve, reject) => {
      const req = httpRequest(at.base + "/fountain/session", { method: "POST", headers: { Origin: at.base } }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.headers["set-cookie"][0].split(";")[0]));
      });
      req.on("error", reject);
      req.end(token);
    });
    const answer = await at.ask(at.urlOf(at.books.ann.cover), { headers: { Cookie: set } });
    assert.equal(answer.status, 200);
    assert.deepEqual(answer.body, picture(3000, 1));
  });

  it("refuses without a sign-in, and a blob the user may not read", async function () {
    const at = await site();
    const token = at.tokenOf("ann", "a");
    assert.equal((await at.ask(at.urlOf(at.books.ann.cover))).status, 401);
    assert.equal((await at.ask(at.urlOf(at.books.ann.cover), { token: "not-a-token" })).status, 401);
    assert.equal((await at.ask(at.urlOf(at.shelf.logo))).status, 401, "a blob without canRead is a signed-in user's");
    const refused = await at.ask(at.urlOf(at.books.ben.cover), { token });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.length, 0);
    assert.equal(refused.headers["cache-control"], "no-store");
    // What its own canRead gives to anyone is served to anyone.
    assert.equal((await at.ask(at.urlOf(at.books.open.cover))).status, 200);
    assert.equal((await at.ask(at.urlOf(at.books.open.cover), { token })).status, 200);
    // The super user reads everything, and a session's grant counts for its user.
    assert.equal((await at.ask(at.urlOf(at.books.ben.cover), { token: at.tokenOf("admin", "secret") })).status, 200);
    const session = at.fountain.sessionFor(at.ann);
    at.fountain.call(session, "lend", [at.books.ben]);
    assert.equal((await at.ask(at.urlOf(at.books.ben.cover), { token })).status, 200);
  });

  it("answers 404 for what is no blob, has another hash, or is gone, and says nothing without a sign-in", async function () {
    const at = await site();
    const token = at.tokenOf("ann", "a");
    const id = at.well.model.identityOf(at.books.ann.cover);
    const path = at.blobs.path;
    assert.equal((await at.ask(path + "/" + id + "/" + "0".repeat(64), { token })).status, 404, "another hash");
    assert.equal((await at.ask(path + "/" + at.well.model.identityOf(at.books.ann) + "/" + at.books.ann.cover.hash, { token })).status, 404, "a book is no blob");
    assert.equal((await at.ask(path + "/n999999/" + at.books.ann.cover.hash, { token })).status, 404, "no such object");
    assert.equal((await at.ask(path + "/" + id, { token })).status, 404, "no hash");
    assert.equal((await at.ask(path + "/../etc/passwd", { token })).status, 418, "not under the path: the application's");
    assert.equal((await at.ask(path + "/n999999/" + at.books.ann.cover.hash)).status, 401);
    assert.equal((await at.ask(at.urlOf(at.books.ann.cover), { token, method: "POST" })).status, 405);
    assert.equal((await at.ask("/other", { token })).status, 418, "anything else is the application's");

    const url = at.urlOf(at.books.ann.cover);
    at.books.ann.cover = null;
    at.well.workUntilIdle();
    assert.equal((await at.ask(url, { token })).status, 404, "collected");
  });

  it("is cached for good: immutable, and 304 for who has it", async function () {
    const at = await site();
    const token = at.tokenOf("ann", "a");
    const url = at.urlOf(at.books.ann.cover);
    const first = await at.ask(url, { token });
    assert.equal(first.headers["cache-control"], "private, max-age=31536000, immutable");
    assert.equal(first.headers.etag, "\"" + at.books.ann.cover.hash + "\"");

    const again = await at.ask(url, { token, headers: { "If-None-Match": first.headers.etag } });
    assert.deepEqual([again.status, again.body.length], [304, 0]);
    assert.equal(again.headers["cache-control"], "private, max-age=31536000, immutable");
    const other = await at.ask(url, { token, headers: { "If-None-Match": "\"something-else\"" } });
    assert.equal(other.status, 200);
    // Not for one who may not read it, whatever they say they have.
    const ben = await at.ask(at.urlOf(at.books.ben.cover), { token, headers: { "If-None-Match": "\"" + at.books.ben.cover.hash + "\"" } });
    assert.equal(ben.status, 403);
  });

  it("serves a local user's requests without a sign-in", async function () {
    const at = await site({ localUser: { name: "local" } });
    assert.equal((await at.ask(at.urlOf(at.shelf.logo))).status, 200);
    assert.equal((await at.ask(at.urlOf(at.books.ann.cover))).status, 403, "as that user, with that user's rights");
  });

  it("gives a client store the URL of a blob it holds, and its bytes", async function () {
    const at = await site();
    const { store, ClientCover, token } = reader(at, "ann", "a");
    await new Promise((resolve) => setImmediate(resolve));
    const book = store.session.home.books.find((each) => each.title === "ann's");
    assert.ok(book.cover instanceof ClientCover && book.cover instanceof store.Blob);
    assert.equal(book.cover.size, 3000);
    assert.equal(store.blobUrl(book.cover), at.urlOf(at.books.ann.cover));
    assert.equal(store.blobUrl(store.session.home.logo), at.urlOf(at.shelf.logo));
    assert.equal(store.blobUrl(book), null, "not a blob");
    assert.equal(store.blobUrl(null), null);
    const theirs = store.session.home.books.find((each) => each.title === "ben's");
    assert.equal(store.blobUrl(theirs.cover), null, "a cover she may not read has not arrived");

    // Fetched with the store's token, from where the store is told the server is.
    store.blobs = at.base + at.blobs.path;
    store.token = token();
    assert.deepEqual(await store.blobBytes(book.cover), picture(3000, 1));
    assert.equal(await store.blobText(store.session.home.logo), "<svg/>");
    assert.equal(await store.blobBytes(book), null);
    store.token = null;
    assert.equal(await store.blobBytes(book.cover), null, "refused: nothing");
  });

  it("answers under another path, for another time, when told to", async function () {
    const at = await site({}, { path: "/files/blob", maxAge: 60 });
    const answer = await at.ask(at.urlOf(at.shelf.logo), { token: at.tokenOf("ann", "a") });
    assert.ok(at.urlOf(at.shelf.logo).startsWith("/files/blob/"));
    assert.deepEqual([answer.status, answer.headers["cache-control"]], [200, "private, max-age=60, immutable"]);
    assert.equal((await at.ask("/fountain/blob/x/" + at.shelf.logo.hash)).status, 418);
  });
});
