import assert from "assert";
import { mkdtempSync, rmSync, existsSync, readdirSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkIntegrity } from "@liquefy/aquifer";
import { LmdbStore } from "@liquefy/aquifer/lmdb";
import { Synchronized, synchronized, registerClasses } from "@liquefy/deepwell";
import { fileRoot } from "@liquefy/deepwell/files";
import { Session } from "../index.js";
import { createClientStore } from "../client/store.js";
import { server, link, pump } from "./harness.js";

// Pictures that own a work directory each, on a album that clients watch.
class Album extends Synchronized {
  constructor() {
    super();
    this.pictures = synchronized([]);
  }
}
class Picture extends Synchronized {
  constructor(title, work) {
    super();
    this.title = title;
    this.work = work;
  }
}
registerClasses({ WorkAlbum: Album, WorkPicture: Picture });

class WorkSession extends Session {
  signedIn() { this.home = this.fountain.well.root.album; }
  /** Removes pictures from the album: one write, whatever they own on disk. */
  clear(count) {
    const pictures = this.fountain.well.root.album.pictures;
    pictures.splice(0, count);
    return pictures.length;
  }
}
const selectors = { album: { WorkAlbum: (album, selection) => selection.add(...album.pictures) } };

function clientStore() {
  const store = createClientStore();
  class ClientAlbum extends store.Synchronized {}
  class ClientPicture extends store.Synchronized {}
  store.registerClasses({ WorkAlbum: ClientAlbum, WorkPicture: ClientPicture });
  return store;
}

describe("background work", function () {
  this.timeout(20000);
  let base;
  let world;
  let files;

  beforeEach(function () {
    base = mkdtempSync(join(tmpdir(), "fountain-work-"));
  });
  afterEach(function () {
    world.fountain.close();
    world.well.close();
    rmSync(base, { recursive: true, force: true });
  });

  /** A server with `count` pictures, each with a directory holding a file, and a signed-in client that watches them. */
  async function hung(count, { serverStore = null, ...options } = {}) {
    world = server({ Session: WorkSession, selectors, ...(serverStore ? { store: serverStore } : {}) });
    const { fountain, well } = world;
    files = fileRoot(well, join(base, "work"), options);
    const admin = fountain.sessionFor(fountain.superUser);
    fountain.call(admin, "createUser", [{ name: "alice", password: "a" }]);
    well.atomic(() => {
      well.root.album = new Album();
      for (let i = 0; i < count; i++) well.root.album.pictures.push(new Picture("picture " + i, files.directory("picture-" + i)));
    });
    for (const picture of well.root.album.pictures) writeFileSync(join(files.ensure(picture.work), "picture.tiff"), "pixels");
    const store = clientStore();
    const channel = link(world, store);
    pump([channel]);
    const signedIn = store.session.signIn("alice", "a");
    pump([channel]);
    await signedIn;
    store.subscribe(store.session.home, "album");
    pump([channel]);
    assert.equal(store.session.home.pictures.length, count);
    assert.deepEqual(store.errors, [], "a reference to a server-only directory is a stub, not an error");
    return { store, channel };
  }

  it("reclaims what was removed, and deletes its directories, without being asked", async function () {
    const { store, channel } = await hung(12);
    const work = world.fountain.startWork({ idle: 10 });
    assert.equal(readdirSync(files.root).length, 12);
    const cleared = store.session.clear(9);
    pump([channel]);
    assert.equal(await cleared, 3);
    assert.equal(store.session.home.pictures.length, 3, "the client sees it at once");
    assert.equal(readdirSync(files.root).length, 12, "nothing is deleted by the call");
    await work.settled();
    assert.equal(readdirSync(files.root).length, 3, "the directories of the removed pictures are gone");
    for (const picture of world.well.root.album.pictures) assert.ok(existsSync(join(files.pathOf(picture.work), "picture.tiff")));
    assert.equal(world.well.db.objectIds().filter((id) => (world.well.db.get(id) || {}).$class === "WorkPicture").length, 3);
    assert.equal(world.well.hasReleases(), false);
    assert.deepEqual(checkIntegrity(world.store), []);
  });

  it("answers clients while a slow disk is deleting", async function () {
    let deleting = 0;
    let most = 0;
    const slow = async (path) => {
      deleting++;
      most = Math.max(most, deleting);
      await new Promise((resolve) => setTimeout(resolve, 30)); // an external drive
      await rm(path, { recursive: true, force: true });
      deleting--;
    };
    const { store, channel } = await hung(60, { remove: slow });
    const work = world.fountain.startWork({ idle: 10, releases: 4 });
    const started = Date.now();
    const cleared = store.session.clear(60);
    pump([channel]);
    await cleared;
    const answered = Date.now() - started;
    assert.ok(answered < 200, "the call that removes sixty pictures is answered at once: " + answered + " ms");

    // While the directories are being deleted, the server answers as usual.
    let slowest = 0;
    let calls = 0;
    while (world.well.hasReleases() || readdirSync(files.root).length > 0) {
      const before = Date.now();
      const length = store.session.clear(0);
      pump([channel]);
      await length;
      slowest = Math.max(slowest, Date.now() - before);
      calls++;
      await new Promise((resolve) => setTimeout(resolve, 5));
      assert.ok(Date.now() - started < 15000, "the deletions finish");
    }
    await work.settled();
    assert.equal(readdirSync(files.root).length, 0);
    assert.ok(calls > 10, "calls were made meanwhile: " + calls);
    assert.ok(slowest < 100, "none waited for the disk: the slowest took " + slowest + " ms");
    assert.ok(most > 1 && most <= 4, "up to four deletions at once: " + most);
  });

  it("touches nothing once closed, when a deletion under way ends after", async function () {
    // A deletion under way, on a store on disk, when the server stops: Fountain, Deepwell, the store closed
    let go = null;
    let deleting = null;
    const started = new Promise((resolve) => { deleting = resolve; });
    const remove = (path) => new Promise((resolve) => {
      go = () => rm(path, { recursive: true, force: true }).then(resolve);
      deleting();
    });
    const store = new LmdbStore(join(base, "db"), { noSync: true });
    const { store: client, channel } = await hung(1, { serverStore: store, remove });
    const errors = [];
    const work = world.fountain.startWork({ idle: 5, onError: (error) => errors.push(error) });
    client.session.clear(1);
    pump([channel]);
    await started;
    // (The collector idle meanwhile, its turns going on: nothing but the deletion left)
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.deepEqual([work.stats().remaining, work.stats().releasing], [false, 1]);
    world.fountain.close();
    world.well.close();
    store.close();
    await work.settled(); // (at once, once stopped)

    // It ends: nothing read or written, nothing thrown
    const stray = [];
    const onStray = (error) => stray.push(error);
    process.on("unhandledRejection", onStray);
    try {
      go();
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      process.off("unhandledRejection", onStray);
    }
    assert.deepEqual(stray.map(String), []);
    assert.deepEqual(errors.map(String), []);
    assert.equal(readdirSync(files.root).length, 0);
  });

  it("stops with the Fountain", async function () {
    await hung(2);
    const work = world.fountain.startWork({ idle: 5 });
    assert.equal(world.fountain.startWork(), work, "started once");
    world.fountain.close();
    await work.settled();
    assert.equal(world.fountain.worker, null);
  });
});
