import assert from "assert";
import { Synchronized, synchronized, registerClasses, model } from "@liquefy/deepwell";
import { Session, Presence } from "../index.js";
import { createClientStore } from "../client/store.js";
import { server, link, pump, cut } from "./harness.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LmdbStore } from "@liquefy/aquifer/lmdb";

// The server's classes. A note is at version 1: version 0 kept its text as `body`.
class Shelf extends Synchronized {
  constructor(name) {
    super();
    this.name = name;
    this.notes = synchronized([]);
  }
}
class Note extends Synchronized {
  static version = 1;
  static migrations = { 0: (note) => { note.text = note.body; delete note.body; } };
  constructor(text) {
    super();
    this.text = text;
  }
}
class Marker extends Presence {}
registerClasses({ VersionShelf: Shelf, VersionNote: Note, VersionMarker: Marker });

class VersionSession extends Session {
  signedIn() { this.home = this.fountain.well.root.shelf || null; }
}
const selectors = { notes: { VersionShelf: (shelf, selection) => selection.add(...shelf.notes) } };

/** A client store with its own copy of the classes: `old` has notes at version 0, as code before the deploy. */
function clientStore(options = {}, { old = false } = {}) {
  const store = createClientStore(options);
  class ClientShelf extends store.Synchronized {}
  class ClientNote extends store.Synchronized {
    constructor(text) {
      super();
      if (old) this.body = text;
      else this.text = text;
    }
  }
  if (!old) ClientNote.version = 1;
  class ClientMarker extends store.Presence {}
  store.registerClasses({ VersionShelf: ClientShelf, VersionNote: ClientNote, VersionMarker: ClientMarker });
  store.Note = ClientNote;
  store.Marker = ClientMarker;
  return store;
}

const opened = [];
afterEach(() => {
  while (opened.length) {
    const { well, fountain } = opened.pop();
    fountain.close();
    well.close();
  }
});
function started(options = {}) {
  const world = server({ Session: VersionSession, selectors, code: "1", ...options });
  opened.push(world);
  return world;
}

function stocked(world) {
  const { fountain, well } = world;
  const admin = fountain.sessionFor(fountain.superUser);
  fountain.call(admin, "createUser", [{ name: "alice", password: "a" }]);
  const shelf = well.root.shelf = new Shelf("Shelf");
  shelf.notes.push(new Note("first"), new Note("second"));
  return shelf;
}

/** A store of alice, connected, signed in, and subscribed to the shelf. */
async function member(world, options = {}, kind = {}) {
  const store = clientStore({ code: "1", ...options }, kind);
  const channel = link(world, store);
  pump([channel]);
  if (store.token === null) {
    const signedIn = store.session.signIn("alice", "a");
    pump([channel]);
    store.token = await signedIn;
  }
  let arrived = false;
  store.subscribe(store.session.home, "notes", () => { arrived = true; });
  pump([channel]);
  assert.ok(arrived, "the subscription's action ran");
  return { store, channel, shelf: store.session.home };
}

function converged(world, { store, channel }) {
  const server = world.fountain.clientView(channel.connection);
  assert.deepEqual(new Map([...store.view()].sort()), new Map([...server].sort()));
  assert.deepEqual(store.pending, []);
}

const texts = (shelf) => [...shelf.notes].map((note) => note.text);

describe("code versions", function () {

  it("tells clients of other code to reload when new code is deployed (V2)", async function () {
    const world = started();
    stocked(world);
    const reloads = [];
    const before = await member(world, { onReload: (store) => reloads.push(store.closedWith.reason) });
    world.fountain.setCode("2");
    pump([before.channel]);
    assert.deepEqual(reloads, ["code"]);
    assert.equal(before.store.closedWith.code, "2", "it is told which version the server wants");
    assert.equal(before.channel.connection.phase, "closed");
    assert.equal(world.fountain.connections.size, 0, "its subscriptions ended with it");

    // A client with the new code connects; one with the old is told to reload at hello (V1).
    const after = await member(world, { code: "2" });
    assert.equal(after.store.closedWith, null);
    const late = clientStore({ code: "1" });
    const channel = link(world, late);
    pump([channel]);
    assert.deepEqual(late.closedWith, { type: "reload", reason: "code", code: "2" });
  });

  it("recovers subscriptions, unconfirmed writes and the application's state across a reload (V3, V4)", async function () {
    const world = started();
    const serverShelf = stocked(world);
    const before = await member(world);
    before.shelf.notes[0].text = "changed";
    before.shelf.notes.push(new before.store.Note("made"));
    before.store.connection.presence.push(new before.store.Marker(before.shelf.notes[1]));
    // The deploy comes before the writes reach the server.
    world.fountain.setCode("2");
    before.channel.toServer.length = 0;
    pump([before.channel]);
    assert.equal(before.store.closedWith.reason, "code");
    const state = JSON.parse(JSON.stringify(before.store.saveState({ page: "shelf" })));
    assert.equal(state.pending.length, 2, "the two transactions, without the presence object");

    const after = clientStore({ code: "2", recover: state });
    assert.deepEqual(after.recovered, { page: "shelf" });
    after.channel = link(world, after);
    pump([after.channel]);
    // The application asks for its subscription again, and is given the one taken up.
    let ran = 0;
    const subscription = after.subscribe(after.session.home, "notes", () => ran++);
    pump([after.channel]);
    assert.equal(ran, 1);
    assert.equal(after.subscriptions.size, 1);
    assert.equal(subscription.sub, state.subscriptions[0].sub);
    const shelf = after.session.home;
    assert.deepEqual(texts(shelf), ["changed", "second", "made"]);
    assert.deepEqual([...serverShelf.notes].map((note) => note.text), ["changed", "second", "made"]);
    converged(world, { store: after, channel: after.channel });

    // Objects made after the reload do not take the identities of those made before it.
    shelf.notes.push(new after.Note("later"));
    pump([after.channel]);
    assert.deepEqual([...serverShelf.notes].map((note) => note.text), ["changed", "second", "made", "later"]);
    converged(world, { store: after, channel: after.channel });
  });

  it("applies a transaction once, when it was applied before the reload and its answer lost", async function () {
    const world = started();
    const serverShelf = stocked(world);
    const before = await member(world);
    before.shelf.notes.push(new before.store.Note("once"));
    // The server applies it, and the answer is lost with the connection.
    before.channel.connection.receive(before.channel.toServer.shift());
    cut(before.channel);
    const state = before.store.saveState();
    assert.equal(state.pending.length, 1);

    const after = clientStore({ code: "1", recover: state });
    after.channel = link(world, after);
    pump([after.channel]);
    after.subscribe(after.session.home, "notes");
    pump([after.channel]);
    assert.deepEqual([...serverShelf.notes].map((note) => note.text), ["first", "second", "once"]);
    assert.deepEqual(texts(after.session.home), ["first", "second", "once"]);
    converged(world, { store: after, channel: after.channel });
  });

  it("migrates what older code made, in a transaction recovered across a deploy (V5)", async function () {
    const world = started();
    const serverShelf = stocked(world);
    const before = await member(world);
    // Code older than the server's classes: notes at version 0, which the server refuses at hello.
    const old = clientStore({ code: "1", client: before.store.client, token: before.store.token }, { old: true });
    const channel = link(world, old);
    pump([channel]);
    assert.deepEqual(old.closedWith, { type: "reload", reason: "classes" });
    // What it had made before it was told is taken up by the new code, and migrated.
    const shelfId = before.store.model.identityOf(before.shelf);
    const arrayId = before.store.model.identityOf(before.shelf.notes);
    const firstId = before.store.model.identityOf(before.shelf.notes[1]);
    const state = before.store.saveState();
    state.nextTx = 50;
    state.pending.push({
      type: "transaction", tx: before.store.client + ".49", base: state.lastCommit,
      create: [{ $temp: "t-old-1", $class: "VersionNote", $version: 0, body: "from old code" }],
      writes: [{ id: arrayId, insert: { after: firstId, before: null, at: 2, elements: [{ $temp: "t-old-1" }] } }],
    });
    assert.ok(shelfId);
    before.store.disconnected();
    cut(before.channel);

    const after = clientStore({ code: "1", recover: state });
    after.channel = link(world, after);
    pump([after.channel]);
    after.subscribe(after.session.home, "notes");
    pump([after.channel]);
    const made = serverShelf.notes[2];
    assert.equal(made.text, "from old code");
    assert.equal(made.body, undefined);
    assert.equal(model.identityOf(made) !== undefined, true);
    assert.deepEqual(texts(after.session.home), ["first", "second", "from old code"]);
    converged(world, { store: after, channel: after.channel });
  });

  it("tells a client to start over when the database is restored from a backup", async function () {
    const directory = mkdtempSync(join(tmpdir(), "fountain-restore-"));
    try {
      const live = new LmdbStore(join(directory, "db"), { noSync: true });
      const world = server({ store: live, Session: VersionSession, selectors, code: "1" });
      stocked(world);
      const reloads = [];
      const before = await member(world, { onReload: (store) => reloads.push(store.saveState({ page: "shelf" })) });
      assert.equal(before.store.database, world.well.db.identity, "welcome names the database");
      await world.well.db.backup(join(directory, "backup"));
      // Written after the backup: lost with the restore.
      before.shelf.notes[0].text = "after the backup";
      pump([before.channel]);
      assert.deepEqual(before.store.pending, []);
      const kept = before.store.saveState(); // as a reload before the restore would have kept it
      cut(before.channel);
      world.fountain.close();
      world.well.close();
      await live.close();

      // The database is restored from the backup, and the server started on it.
      const copy = new LmdbStore(join(directory, "backup"), { noSync: true });
      const restored = server({ store: copy, Session: VersionSession, selectors, code: "1" });
      assert.notEqual(restored.well.db.identity, world.well.db.identity);
      before.channel = link(restored, before.store);
      pump([before.channel]);
      assert.deepEqual(before.store.closedWith, { type: "reload", reason: "database", database: restored.well.db.identity });
      assert.equal(restored.fountain.connections.size, 0);
      // What it saves for the reload names nothing of the database it knew.
      assert.equal(reloads.length, 1);
      assert.deepEqual([reloads[0].subscriptions, reloads[0].pending, reloads[0].lastCommit, reloads[0].local], [[], [], 0, { page: "shelf" }]);
      assert.equal(reloads[0].database, restored.well.db.identity);

      // A state saved before it knew of databases, ahead of the restored one's commits, is told the same.
      const old = clientStore({ code: "1", recover: { ...kept, database: undefined } });
      pump([link(restored, old)]);
      assert.equal(old.closedWith && old.closedWith.reason, "database");

      // Reloaded, it starts over: signed in by its token, which the backup has, it subscribes again.
      // The restored database is read from disk as it is asked for, so the selection arrives gradually.
      const after = clientStore({ code: "1", recover: reloads[0] });
      const channel = link(restored, after);
      pump([channel]);
      assert.equal(after.closedWith, null);
      let arrived = false;
      after.subscribe(after.session.home, "notes", () => { arrived = true; });
      for (let turn = 0; !arrived && turn < 200; turn++) {
        pump([channel]);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.ok(arrived, "the subscription's action ran");
      assert.deepEqual(texts(after.session.home), ["first", "second"]);
      converged(restored, { store: after, channel });
      restored.fountain.close();
      restored.well.close();
      await copy.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
