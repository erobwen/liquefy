import assert from "assert";
import { Synchronized, synchronized, registerClasses } from "@liquefy/deepwell";
import { Session } from "../index.js";
import { createClientStore } from "../client/store.js";
import { server, link, pump } from "./harness.js";

// Gated synchronization (whitepaper section 3.10; protocol sections 7.4 and 7.5): G1 to G3, and drafts.

class File extends Synchronized {
  constructor(title) {
    super();
    this.title = title;
    this.status = "open";
    this.parts = synchronized([]); // objects: changed by anchors
    this.tags = synchronized(["a"]); // strings: changed by position
  }
}
class Part extends Synchronized {
  constructor(text) {
    super();
    this.text = text;
  }
}
registerClasses({ GatedFile: File, GatedPart: Part });

class GatedSession extends Session {
  signedIn() { this.file = this.fountain.well.root.file || null; }
}
const selectors = { file: { GatedFile: (file, selection) => selection.add(...file.parts) } };

function clientStore() {
  const store = createClientStore();
  class ClientFile extends store.Synchronized {}
  class ClientPart extends store.Synchronized {
    constructor(text) {
      super();
      this.text = text;
    }
  }
  store.registerClasses({ GatedFile: ClientFile, GatedPart: ClientPart });
  store.Part = ClientPart;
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

function started() {
  const world = server({ Session: GatedSession, selectors });
  opened.push(world);
  const { fountain, well } = world;
  const admin = fountain.sessionFor(fountain.superUser);
  fountain.call(admin, "createUser", [{ name: "alice", password: "a" }]);
  fountain.call(admin, "createUser", [{ name: "bob", password: "b" }]);
  const file = well.root.file = new File("Case 1");
  file.parts.push(new Part("one"), new Part("two"));
  return world;
}

async function client(world, name, password, options = null) {
  const store = clientStore();
  const channel = link(world, store);
  pump([channel]);
  const signedIn = store.session.signIn(name, password);
  pump([channel]);
  store.token = await signedIn;
  pump([channel]);
  const subscription = options === null ? store.subscribe(store.session.file, "file") : store.subscribe(store.session.file, "file", options);
  pump([channel]);
  return { store, channel, subscription, file: store.session.file, world };
}

/** Alice, gated as given, and bob, who is not: both hold the file. */
async function two(options) {
  const world = started();
  const alice = await client(world, "alice", "a", options);
  const bob = await client(world, "bob", "b");
  return { world, alice, bob, channels: [alice.channel, bob.channel], file: world.well.root.file };
}

/** The client holds what the server would send it, value for value. */
const inStep = (who) => assert.deepEqual(who.store.view(), who.world.fountain.clientView(who.channel.connection));
const meta = (who, object, field) => who.store.world.meta(object, field);
const sync = (who, object) => who.store.world.meta(object).sync;

describe("gated synchronization", function () {

  it("refuses a write over a value its writer had not seen, and keeps the writer's work, out of sync (G1)", async function () {
    const { alice, bob, channels, file } = await two({ gated: true });
    assert.equal(sync(alice, alice.file).gated, true);
    assert.equal(sync(bob, bob.file).gated, false);

    bob.file.title = "Bob's title";
    pump([bob.channel]); // the server has it; alice has not seen it
    alice.file.title = "Alice's title";
    pump(channels);

    assert.equal(file.title, "Bob's title", "the server keeps what alice had not seen");
    assert.equal(alice.store.refusals.at(-1).reason, "gated");
    assert.equal(alice.file.title, "Alice's title", "alice's work stays");
    assert.equal(meta(alice, alice.file, "title").outOfSync, true);
    assert.equal(meta(alice, alice.file, "title").saved, "Bob's title");
    assert.equal(meta(alice, alice.file, "title").saving, undefined, "nothing is on its way");
    assert.equal(sync(alice, alice.file).outOfSync, true);
    assert.equal(alice.subscription.progress.outOfSync, 1);
    assert.deepEqual(alice.store.outOfSync(), [{ object: alice.file, field: "title" }]);

    // More typing in the field stays here.
    alice.file.title = "Alice's title, again";
    pump(channels);
    assert.equal(file.title, "Bob's title");

    // Force: written over the server's value, knowingly.
    assert.equal(alice.store.force(alice.file, "title"), 1);
    pump(channels);
    assert.equal(file.title, "Alice's title, again");
    assert.equal(bob.file.title, "Alice's title, again");
    assert.equal(meta(alice, alice.file, "title").outOfSync, undefined);
    assert.equal(meta(alice, alice.file, "title").saved, undefined);
    assert.equal(sync(alice, alice.file).outOfSync, false);
    assert.equal(alice.subscription.progress.outOfSync, 0);
    assert.equal(alice.store.pending.length, 0);
  });

  it("gives up the local value for the server's on pull (G3)", async function () {
    const { alice, bob, channels, file } = await two({ gated: true });
    bob.file.title = "Bob's title";
    pump([bob.channel]);
    alice.file.title = "Alice's title";
    pump(channels);
    assert.equal(meta(alice, alice.file, "title").outOfSync, true);

    assert.equal(alice.store.pull(alice.file), 1);
    assert.equal(alice.file.title, "Bob's title");
    assert.equal(meta(alice, alice.file, "title").outOfSync, undefined);
    assert.equal(alice.store.pending.length, 0);
    pump(channels);
    assert.equal(file.title, "Bob's title");
    inStep(alice);

    // In sync again: the next write is an ordinary one.
    alice.file.title = "Alice's, having seen bob's";
    pump(channels);
    assert.equal(file.title, "Alice's, having seen bob's");
  });

  it("checks each field by itself: writers of different fields do not stop each other (G1)", async function () {
    const { alice, bob, channels, file } = await two({ gated: true });
    bob.file.title = "Bob's title";
    pump([bob.channel]);
    alice.file.status = "closed";
    pump(channels);
    assert.equal(file.title, "Bob's title");
    assert.equal(file.status, "closed");
    assert.equal(alice.store.refusals.length, 0);
    assert.equal(alice.file.title, "Bob's title");
  });

  it("does not refuse a client its own quick writes to one field, and takes a field that was absent (G1)", async function () {
    const { alice, channels, file } = await two({ gated: true });
    alice.file.title = "first";
    alice.file.title = "second";
    alice.file.note = "new";
    pump(channels);
    alice.file.title = "third";
    delete alice.file.note;
    pump(channels);
    assert.equal(file.title, "third");
    assert.equal(file.note, undefined);
    assert.equal(alice.store.refusals.length, 0);
  });

  it("refuses the whole transaction, and marks what it wrote that differs (protocol 7.4)", async function () {
    const { alice, bob, channels, file } = await two({ gated: true });
    bob.file.title = "Bob's title";
    pump([bob.channel]);
    alice.store.world.transaction(() => {
      alice.file.title = "Alice's title";
      alice.file.status = "closed";
    });
    pump(channels);
    assert.equal(file.status, "open", "all or nothing");
    assert.equal(alice.file.status, "closed");
    assert.equal(meta(alice, alice.file, "status").outOfSync, true);
    assert.equal(alice.subscription.progress.outOfSync, 2);
    assert.equal(alice.subscription.force(), 2);
    pump(channels);
    assert.equal(file.title, "Alice's title");
    assert.equal(file.status, "closed");
    inStep(alice);
  });

  it("refuses a change of an array that another has changed since, and resolves it whole (G1, G3)", async function () {
    const { world, alice, bob, channels, file } = await two({ gated: true });
    bob.file.parts.push(new bob.store.Part("bob's"));
    bob.file.tags.push("b");
    pump([bob.channel]);
    alice.file.parts.push(new alice.store.Part("alice's"));
    alice.file.tags.push("x");
    pump(channels);
    assert.equal(alice.store.refusals.at(-1).reason, "gated");
    assert.deepEqual(file.parts.map((part) => part.text), ["one", "two", "bob's"]);
    assert.deepEqual([...file.tags], ["a", "b"]);
    assert.equal(sync(alice, alice.file.parts).outOfSync, true);
    assert.equal(sync(alice, alice.file.tags).outOfSync, true);
    assert.ok(alice.file.tags.includes("x"), "alice's change stays here");

    // The tags: alice's, forced. The parts: the server's, pulled.
    const tags = [...alice.file.tags];
    alice.store.force(alice.file.tags);
    alice.store.pull(alice.file.parts);
    pump(channels);
    assert.deepEqual([...file.tags], tags);
    assert.deepEqual(alice.file.parts.map((part) => part.text), ["one", "two", "bob's"]);
    assert.equal(sync(alice, alice.file.tags).outOfSync, false);
    assert.deepEqual(alice.store.view(), world.fountain.clientView(alice.channel.connection));
    inStep(alice);

    // And the array can be changed again, by position: the refusal is behind it.
    alice.file.tags.push("y");
    pump(channels);
    assert.deepEqual([...file.tags], [...tags, "y"]);
    assert.equal(alice.store.refusals.length, 2, "the two that were refused before, and no more");
  });

  it("keeps a draft until it is sent, as one transaction (drafts)", async function () {
    const { world, alice, bob, channels, file } = await two({ send: "explicit" });
    assert.equal(alice.subscription.gated, true, "a draft is gated");
    const before = world.well.lastCommit;
    alice.file.title = "Draft";
    alice.file.title = "Draft 2";
    alice.file.status = "closed";
    alice.file.parts.push(new alice.store.Part("three"));
    alice.file.parts[2].text = "three, edited";
    pump(channels);
    assert.equal(world.well.lastCommit, before, "nothing was sent");
    assert.equal(file.title, "Case 1");
    assert.equal(meta(alice, alice.file, "title").draft, true);
    assert.equal(meta(alice, alice.file, "title").saved, "Case 1");
    assert.equal(alice.subscription.progress.unsent, true);

    // What bob writes elsewhere arrives meanwhile.
    bob.file.parts[0].text = "bob's one";
    pump(channels);
    assert.equal(alice.file.parts[0].text, "bob's one");
    assert.equal(alice.subscription.progress.outOfSync, 0);

    const commits = world.well.lastCommit;
    assert.equal(alice.subscription.send(), true);
    pump(channels);
    assert.equal(world.well.lastCommit, commits + 1, "one transaction");
    assert.equal(file.title, "Draft 2");
    assert.equal(file.status, "closed");
    assert.deepEqual(file.parts.map((part) => part.text), ["bob's one", "two", "three, edited"]);
    assert.equal(meta(alice, alice.file, "title").draft, undefined);
    assert.equal(alice.subscription.progress.unsent, false);
    assert.equal(alice.store.pending.length, 0);
    inStep(alice);
  });

  it("holds back the server's change to a field of a draft, and does not send over it (G2)", async function () {
    const { alice, bob, channels, file } = await two({ send: "explicit" });
    alice.file.title = "Alice's draft";
    alice.file.status = "closed";
    bob.file.title = "Bob's title";
    pump(channels);
    assert.equal(alice.file.title, "Alice's draft", "the local value stands");
    assert.equal(meta(alice, alice.file, "title").outOfSync, true);
    assert.equal(meta(alice, alice.file, "title").saved, "Bob's title");
    assert.equal(meta(alice, alice.file, "status").outOfSync, undefined);

    assert.equal(alice.subscription.send(), false, "not while something is out of sync");
    pump(channels);
    assert.equal(file.title, "Bob's title");
    assert.equal(file.status, "open");

    alice.store.force(alice.file, "title");
    pump(channels);
    assert.equal(file.title, "Bob's title", "forced in a draft: it goes with the draft");
    assert.equal(alice.subscription.send(), true);
    pump(channels);
    assert.equal(file.title, "Alice's draft");
    assert.equal(file.status, "closed");
    inStep(alice);
  });

  it("has nothing left to send of a field the server gave the same value", async function () {
    const { alice, bob, channels } = await two({ send: "explicit" });
    alice.file.title = "Same";
    bob.file.title = "Same";
    pump(channels);
    assert.equal(meta(alice, alice.file, "title").outOfSync, undefined);
    assert.equal(meta(alice, alice.file, "title").draft, undefined);
    assert.equal(alice.subscription.progress.unsent, false);
    assert.equal(alice.store.pending.length, 0);
  });

  it("returns a draft that was refused to the draft, with what was written since", async function () {
    const { alice, bob, channels, file } = await two({ send: "explicit" });
    alice.file.title = "Alice's draft";
    bob.file.title = "Bob's title";
    pump([bob.channel]); // alice has not seen it when she sends
    assert.equal(alice.subscription.send(), true);
    alice.file.status = "closed"; // a new draft, on top
    pump(channels);
    assert.equal(alice.store.refusals.at(-1).reason, "gated");
    assert.equal(file.title, "Bob's title");
    assert.equal(alice.file.title, "Alice's draft");
    assert.equal(meta(alice, alice.file, "title").outOfSync, true);
    assert.equal(alice.subscription.progress.unsent, true);
    assert.equal(alice.subscription.pull(), 1);
    assert.equal(alice.file.title, "Bob's title");
    assert.equal(alice.subscription.send(), true);
    pump(channels);
    assert.equal(file.status, "closed");
    inStep(alice);
  });

  it("is taken up again as gated after a cut, without sending the draft", async function () {
    const { world, alice, file } = await two({ send: "explicit" });
    alice.file.title = "Draft";
    alice.channel.connection.close();
    alice.store.disconnected();
    const again = link(world, alice.store);
    pump([again]);
    assert.equal(file.title, "Case 1");
    assert.equal(alice.file.title, "Draft");
    assert.equal(alice.subscription.send(), true);
    pump([again]);
    assert.equal(file.title, "Draft");
  });
});
