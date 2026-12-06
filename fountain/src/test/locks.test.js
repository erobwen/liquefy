import assert from "assert";
import { Synchronized, synchronized, registerClasses, model } from "@liquefy/deepwell";
import { Session } from "../index.js";
import { createClientStore } from "../client/store.js";
import { server, link, pump, cut } from "./harness.js";

// Locked subscriptions (whitepaper section 3.12): L1 to L5.

class Desk extends Synchronized {
  constructor(name) {
    super();
    this.name = name;
    this.notes = synchronized([]);
  }
}
class Note extends Synchronized {
  constructor(owner, text) {
    super();
    this.owner = owner;
    this.text = text;
  }
  canWrite(user) { return this.owner === null || this.owner === user; }
}
registerClasses({ LockDesk: Desk, LockNote: Note });

class LockSession extends Session {
  signedIn() {
    this.desk = this.fountain.well.root.desk || null;
    this.other = this.fountain.well.root.other || null;
    this.third = this.fountain.well.root.third || null;
  }
  retitle(desk, name) { desk.name = name; return name; }
}
const selectors = { desk: { LockDesk: (desk, selection) => selection.add(...desk.notes) } };

function clientStore() {
  const store = createClientStore();
  class ClientDesk extends store.Synchronized {
    constructor(name) {
      super();
      this.name = name;
      this.notes = store.synchronized([]);
    }
  }
  class ClientNote extends store.Synchronized {
    constructor(owner, text) {
      super();
      this.owner = owner;
      this.text = text;
    }
  }
  store.registerClasses({ LockDesk: ClientDesk, LockNote: ClientNote });
  store.Note = ClientNote;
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

/** A server with a desk of two notes anyone may write, and another desk with a note that is bob's. */
function started() {
  const world = server({ Session: LockSession, selectors });
  opened.push(world);
  const { fountain, well } = world;
  const admin = fountain.sessionFor(fountain.superUser);
  fountain.call(admin, "createUser", [{ name: "alice", password: "a" }]);
  const bob = fountain.call(admin, "createUser", [{ name: "bob", password: "b" }]);
  const desk = well.root.desk = new Desk("Desk");
  desk.notes.push(new Note(null, "one"), new Note(null, "two"));
  const other = well.root.other = new Desk("Other");
  other.notes.push(new Note(bob, "bob's"));
  well.root.third = new Desk("Third");
  return world;
}

/** A client store of a user, connected and signed in. */
async function client(world, name, password) {
  const store = clientStore();
  const channel = link(world, store);
  pump([channel]);
  const signedIn = store.session.signIn(name, password);
  pump([channel]);
  store.token = await signedIn;
  pump([channel]);
  return { store, channel };
}

const sync = (store, object) => store.world.meta(object).sync;
const id = (object) => model.identityOf(object);

describe("locked subscriptions", function () {

  it("locks what the subscription selects: the holder writes, another client is refused, and both see it (L1, L2, L4)", async function () {
    const world = started();
    const alice = await client(world, "alice", "a");
    const bob = await client(world, "bob", "b");
    const channels = [alice.channel, bob.channel];
    bob.store.subscribe(bob.store.session.desk, "desk");
    pump(channels);
    const subscription = alice.store.subscribe(alice.store.session.desk, "desk", { lock: "write" });
    pump(channels);
    assert.equal(subscription.progress.locked, true, "alice has the lock");
    const aliceDesk = alice.store.session.desk;
    const bobDesk = bob.store.session.desk;
    assert.equal(sync(alice.store, aliceDesk).locked, "mine");
    assert.equal(sync(alice.store, aliceDesk.notes[0]).locked, "mine");
    assert.equal(sync(alice.store, aliceDesk.notes).locked, "mine", "the array too: it came along");
    assert.equal(sync(bob.store, bobDesk).locked, "other");
    assert.equal(sync(bob.store, bobDesk.notes[1]).locked, "other");
    assert.deepEqual(world.fountain.lockOf(world.well.root.desk).sub, subscription.sub);

    // Bob's write is refused, whole, and taken back.
    bobDesk.notes[0].text = "bob was here";
    pump(channels);
    assert.equal(world.well.root.desk.notes[0].text, "one");
    assert.equal(bobDesk.notes[0].text, "one", "taken back");
    assert.equal(bob.store.refusals.at(-1).reason, "locked");

    // Alice's is applied, and bob sees it.
    aliceDesk.notes[0].text = "alice's edit";
    pump(channels);
    assert.equal(world.well.root.desk.notes[0].text, "alice's edit");
    assert.equal(bobDesk.notes[0].text, "alice's edit");
  });

  it("is had on all of the selection or not at all (L1)", async function () {
    const world = started();
    const alice = await client(world, "alice", "a");
    const bob = await client(world, "bob", "b");
    const channels = [alice.channel, bob.channel];
    alice.store.subscribe(alice.store.session.desk, "desk", { lock: "write" });
    pump(channels);
    let ran = false;
    const second = bob.store.subscribe(bob.store.session.desk, "desk", { lock: "write" }, () => { ran = true; });
    pump(channels);
    assert.equal(second.progress.refused, "locked");
    assert.equal(ran, false);
    assert.equal(bob.store.subscriptions.size, 0, "there is no subscription");
    assert.equal(world.fountain.subscriptionsOf(bob.channel.connection).length, 0);
    assert.equal(sync(bob.store, bob.store.session.desk).loaded, "unloaded", "and nothing was loaded for it");
    assert.deepEqual(bob.store.view(), world.fountain.clientView(bob.channel.connection));
  });

  it("covers only what the user may write (L1)", async function () {
    const world = started();
    const alice = await client(world, "alice", "a");
    const refused = alice.store.subscribe(alice.store.session.other, "desk", { lock: "write" });
    pump([alice.channel]);
    assert.equal(refused.progress.refused, "lock", "the other desk holds a note that is bob's");
    assert.equal(world.fountain.lockOf(world.well.root.other), null);
  });

  it("ends when the subscription is released, and when the connection closes (L5)", async function () {
    const world = started();
    const alice = await client(world, "alice", "a");
    const bob = await client(world, "bob", "b");
    const channels = [alice.channel, bob.channel];
    bob.store.subscribe(bob.store.session.desk, "desk");
    const subscription = alice.store.subscribe(alice.store.session.desk, "desk", { lock: "write" });
    pump(channels);
    const bobDesk = bob.store.session.desk;
    assert.equal(sync(bob.store, bobDesk).locked, "other");

    subscription.release();
    pump(channels);
    assert.equal(sync(bob.store, bobDesk).locked, false, "bob is told it is free");
    assert.equal(world.fountain.lockOf(world.well.root.desk), null);
    bobDesk.notes[0].text = "bob's edit";
    pump(channels);
    assert.equal(world.well.root.desk.notes[0].text, "bob's edit");

    // Bob locks it now; when his connection is cut, it is free again.
    const bobs = bob.store.subscribe(bobDesk, "desk", { lock: "write" });
    pump(channels);
    assert.equal(bobs.progress.locked, true);
    cut(bob.channel);
    assert.equal(world.fountain.lockOf(world.well.root.desk), null, "the lock went with the connection");
  });

  it("follows the selection: what joins is locked, what leaves is free (L3)", async function () {
    const world = started();
    const alice = await client(world, "alice", "a");
    const bob = await client(world, "bob", "b");
    const channels = [alice.channel, bob.channel];
    bob.store.subscribe(bob.store.session.desk, "desk");
    alice.store.subscribe(alice.store.session.desk, "desk", { lock: "write" });
    pump(channels);
    const aliceDesk = alice.store.session.desk;
    const bobDesk = bob.store.session.desk;

    aliceDesk.notes.push(new alice.store.Note(null, "three"));
    pump(channels);
    assert.equal(world.well.root.desk.notes.length, 3);
    assert.ok(world.fountain.lockOf(world.well.root.desk.notes[2]), "the new note is locked");
    assert.equal(sync(alice.store, aliceDesk.notes[2]).locked, "mine");
    assert.equal(sync(bob.store, bobDesk.notes[2]).locked, "other");

    const removed = world.well.root.desk.notes[0];
    aliceDesk.notes.splice(0, 1);
    pump(channels);
    assert.equal(world.fountain.lockOf(removed), null, "what left the selection is free");
  });

  it("waits for what another lock has, and has it when that lock ends (L3)", async function () {
    const world = started();
    const alice = await client(world, "alice", "a");
    const bob = await client(world, "bob", "b");
    const channels = [alice.channel, bob.channel];
    const alices = alice.store.subscribe(alice.store.session.desk, "desk", { lock: "write" });
    bob.store.subscribe(bob.store.session.third, "desk", { lock: "write" });
    pump(channels);
    const { well, fountain } = world;
    const shared = well.root.desk.notes[0];
    // The server's code puts a note alice has locked on the desk bob has locked.
    well.atomic(() => well.root.third.notes.push(shared));
    pump(channels);
    const bobNote = bob.store.session.third.notes[0];
    assert.equal(fountain.lockOf(shared).session, alice.channel.connection.view.session, "it stays alice's");
    assert.equal(sync(bob.store, bobNote).locked, "other");
    bobNote.text = "bob's";
    pump(channels);
    assert.equal(shared.text, "one", "and bob cannot write it, though his subscription selects it");

    alices.release();
    pump(channels);
    assert.equal(fountain.lockOf(shared).session, bob.channel.connection.view.session, "handed over");
    assert.equal(sync(bob.store, bobNote).locked, "mine");
    bobNote.text = "bob's";
    pump(channels);
    assert.equal(shared.text, "bob's");
  });

  it("does not hold back the server's own code (L2)", async function () {
    const world = started();
    const alice = await client(world, "alice", "a");
    const bob = await client(world, "bob", "b");
    const channels = [alice.channel, bob.channel];
    alice.store.subscribe(alice.store.session.desk, "desk", { lock: "write" });
    pump(channels);
    // A session's method is the application's code on the server, and is trusted.
    const renamed = bob.store.session.retitle(bob.store.session.desk, "Renamed");
    pump(channels);
    assert.equal(await renamed, "Renamed");
    assert.equal(alice.store.session.desk.name, "Renamed");
  });

  it("can be broken by the server: the holder is told, and the subscription goes on (L5)", async function () {
    const world = started();
    const alice = await client(world, "alice", "a");
    const bob = await client(world, "bob", "b");
    const channels = [alice.channel, bob.channel];
    bob.store.subscribe(bob.store.session.desk, "desk");
    const subscription = alice.store.subscribe(alice.store.session.desk, "desk", { lock: "write" });
    pump(channels);
    assert.equal(world.fountain.breakLock(world.well.root.desk), true);
    pump(channels);
    assert.equal(subscription.progress.locked, false);
    assert.equal(alice.store.subscriptions.size, 1, "still subscribed");
    assert.equal(sync(alice.store, alice.store.session.desk).locked, false);
    assert.equal(sync(bob.store, bob.store.session.desk).locked, false);
    bob.store.session.desk.notes[0].text = "bob's";
    pump(channels);
    assert.equal(world.well.root.desk.notes[0].text, "bob's");
  });

  it("is taken up again after a cut, if it is still to be had (L5)", async function () {
    const world = started();
    const alice = await client(world, "alice", "a");
    const subscription = alice.store.subscribe(alice.store.session.desk, "desk", { lock: "write" });
    pump([alice.channel]);
    cut(alice.channel);
    assert.equal(world.fountain.lockOf(world.well.root.desk), null);
    const again = link(world, alice.store);
    pump([again]);
    assert.equal(subscription.progress.locked, true);
    assert.equal(sync(alice.store, alice.store.session.desk).locked, "mine");
    assert.ok(world.fountain.lockOf(world.well.root.desk));

    // Cut again, and bob takes the lock meanwhile: alice's subscription is refused when she is back.
    cut(again);
    const bob = await client(world, "bob", "b");
    bob.store.subscribe(bob.store.session.desk, "desk", { lock: "write" });
    pump([bob.channel]);
    const back = link(world, alice.store);
    pump([back, bob.channel]);
    assert.equal(subscription.progress.refused, "locked");
    assert.equal(alice.store.subscriptions.size, 0);
  });
});
