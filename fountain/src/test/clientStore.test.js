import assert from "assert";
import { checkIntegrity } from "@liquefy/aquifer";
import { transaction, Synchronized, synchronized, registerClasses, model } from "@liquefy/deepwell";
import { Session } from "../index.js";
import { createClientStore } from "../client/store.js";
import { server, link, pump, pumpResumed, cut, random } from "./harness.js";

// The server's classes.
class Board extends Synchronized {
  constructor(name) {
    super();
    this.name = name;
    this.cards = synchronized([]);
    this.tags = synchronized([]);
  }
}
class Card extends Synchronized {
  constructor(owner, text) {
    super();
    this.owner = owner;
    this.text = text;
    this.isPublic = true;
  }
  canRead(user) { return this.isPublic || this.owner === user; }
  canWrite(user) { return this.owner === null || this.owner === user; }
}
registerClasses({ StoreBoard: Board, StoreCard: Card });

class StoreSession extends Session {
  signedIn() { this.home = this.fountain.well.root.board || null; }
  shout(card) { card.text = card.text.toUpperCase(); return card.text; }
}
const selectors = { board: { StoreBoard: (board, selection) => selection.add(...board.cards) } };

/** A client store, with the same classes as the server's, defined in its own world. */
function clientStore(options = {}) {
  const store = createClientStore(options);
  class ClientBoard extends store.Synchronized {
    constructor(name) {
      super();
      this.name = name;
      this.cards = store.synchronized([]);
      this.tags = store.synchronized([]);
    }
  }
  class ClientCard extends store.Synchronized {
    constructor(owner, text) {
      super();
      this.owner = owner;
      this.text = text;
      this.isPublic = true;
    }
  }
  store.registerClasses({ StoreBoard: ClientBoard, StoreCard: ClientCard });
  store.Card = ClientCard;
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
  return startedWith(options);
}
function startedWith(options = {}) {
  const world = server({ Session: StoreSession, selectors, ...options });
  opened.push(world);
  return world;
}
function restarted(world) {
  world.fountain.close();
  world.well.close();
  opened.splice(opened.indexOf(world), 1);
  return started({ store: world.store, superUser: undefined });
}

function stocked(world) {
  const { fountain, well } = world;
  const admin = fountain.sessionFor(fountain.superUser);
  const alice = fountain.call(admin, "createUser", [{ name: "alice", password: "a" }]);
  const bob = fountain.call(admin, "createUser", [{ name: "bob", password: "b" }]);
  const board = well.root.board = new Board("Board");
  const aliceCard = new Card(alice, "alice's");
  const bobCard = new Card(bob, "bob's");
  const shared = new Card(null, "anyone's");
  board.cards.push(aliceCard, bobCard, shared);
  board.tags.push("a", "b");
  return { alice, bob, board, aliceCard, bobCard, shared };
}

/** A client store of a user, connected, signed in, and subscribed to the board. */
async function member(world, name, password) {
  const store = clientStore();
  const channel = link(world, store);
  pump([channel]);
  const signedIn = store.session.signIn(name, password);
  pump([channel]);
  store.token = await signedIn;
  let arrived = false;
  store.subscribe(store.session.home, "board", () => { arrived = true; });
  pump([channel]);
  // Records announced and not yet sent, when the selection arrives gradually (whitepaper 8.18).
  while (world.fountain.unsentViews.size > 0 || world.well.growing.size > 0) {
    world.well.grow();
    world.fountain.sendUnsent();
    pump([channel]);
  }
  assert.ok(arrived, "the subscription's action ran");
  return { store, channel, board: store.session.home };
}

const id = (object) => model.identityOf(object);

describe("the client store: reading", function () {

  it("connects, and holds its session, with a method for each remote method", async function () {
    const world = started();
    const store = clientStore();
    const channel = link(world, store);
    pump([channel]);
    assert.ok(store.session instanceof store.SessionClass);
    assert.equal(store.session.user, null);
    assert.equal(typeof(store.session.shout), "function");
    stocked(world);
    const signedIn = store.session.signIn("alice", "a");
    pump([channel]);
    assert.equal(typeof(await signedIn), "string");
    assert.ok(store.session.user instanceof store.User, "a stub of the user, of the built-in class");
    assert.equal(store.world.meta(store.session.user).sync.loaded, "unloaded");
  });

  it("makes objects of the client's classes, and keeps them up to date, observably", async function () {
    const world = started();
    const { aliceCard, board: serverBoard } = stocked(world);
    const { store, channel, board } = await member(world, "alice", "a");
    assert.equal(board.name, "Board");
    assert.equal(board.cards.length, 3);
    const card = board.cards[0];
    assert.ok(card instanceof store.Card);
    assert.equal(store.model.identityOf(card), id(aliceCard));
    assert.equal(store.world.meta(card).sync.subscriptions, 1);
    assert.equal(store.world.meta(card).sync.loaded, "loaded");
    const seen = [];
    store.world.repeat(() => seen.push(card.text + "/" + board.cards.length));
    transaction(() => {
      aliceCard.text = "changed on the server";
      serverBoard.cards.push(new Card(null, "added on the server"));
    });
    pump([channel]);
    assert.deepEqual(seen, ["alice's/3", "changed on the server/4"], "one update, for one commit");
    assert.equal(board.cards[0], card, "the same object (O4)");
  });

  it("turns what leaves into a stub, and fills the same object when it is back", async function () {
    const world = started();
    const { aliceCard } = stocked(world);
    const { store, channel, board } = await member(world, "bob", "b");
    const card = board.cards[0];
    aliceCard.isPublic = false;
    pump([channel]);
    assert.equal(store.world.meta(card).sync.loaded, "unloaded");
    assert.equal(card.text, undefined, "its fields are removed (S5)");
    assert.equal(board.cards[0], card, "still referred to");
    aliceCard.isPublic = true;
    pump([channel]);
    assert.equal(card.text, "alice's");
    assert.equal(board.cards[0], card);
  });
});

describe("the client store: writing", function () {

  it("sends a transaction for the application's writes, and tracks them in metadata until confirmed", async function () {
    const world = started();
    const { shared } = stocked(world);
    const alice = await member(world, "alice", "a");
    const bob = await member(world, "bob", "b");
    const card = alice.board.cards[2];
    card.text = "edited by alice";
    const meta = alice.store.world.meta(card, "text");
    assert.equal(meta.saving, 1);
    assert.equal(meta.saved, "anyone's");
    assert.equal(alice.channel.toServer.at(-1).type, "transaction");
    pump([alice.channel, bob.channel]);
    assert.equal(shared.text, "edited by alice");
    assert.equal(meta.saving, undefined, "confirmed");
    assert.equal(meta.saved, undefined);
    assert.equal(bob.board.cards[2].text, "edited by alice");
  });

  it("says which answers it has, so that the server forgets them (protocol O2)", async function () {
    const world = started();
    stocked(world);
    const alice = await member(world, "alice", "a");
    const card = alice.board.cards[2];
    card.text = "first";
    const first = alice.channel.toServer.at(-1);
    card.text = "second, before the first is answered";
    assert.equal(alice.channel.toServer.at(-1).answered ?? 0, Number(first.tx.split(".")[1]) - 1, "not the first's");
    pump([alice.channel]);
    assert.ok(world.fountain.appliedTransaction(first.tx), "kept: no transaction has said its answer is had");
    card.text = "third";
    const third = alice.channel.toServer.at(-1);
    assert.equal(third.answered, Number(third.tx.split(".")[1]) - 1);
    pump([alice.channel]);
    assert.equal(world.fountain.state.applied.get(first.tx).length, 0, "forgotten");
  });

  it("makes objects that the server names, and that stay the same objects", async function () {
    const world = started();
    const { board: serverBoard } = stocked(world);
    const alice = await member(world, "alice", "a");
    const bob = await member(world, "bob", "b");
    const made = new alice.store.Card(null, "made by alice");
    alice.board.cards.push(made);
    assert.equal(alice.store.model.identityOf(made), undefined, "not named yet");
    pump([alice.channel, bob.channel]);
    assert.equal(typeof(alice.store.model.identityOf(made)), "string", "named, the same object (O5)");
    assert.equal(alice.board.cards[3], made);
    assert.equal(serverBoard.cards[3].text, "made by alice");
    assert.equal(bob.board.cards[3].text, "made by alice");
    assert.deepEqual(alice.store.refusals, []);
  });

  it("keeps fields named as the protocol names identities (id, temp): an object's own, not its identity (protocol E1)", async function () {
    // Made on the server: its fields, and its identity, both as they are
    const world = started();
    const { board: serverBoard, shared } = stocked(world);
    transaction(() => { shared.id = "the application's id"; shared.temp = "the application's temp"; });
    const alice = await member(world, "alice", "a");
    const card = alice.board.cards[2];
    assert.equal(alice.store.model.identityOf(card), id(shared));
    assert.deepEqual([card.id, card.temp, card.text], ["the application's id", "the application's temp", "anyone's"]);
    // Made on the client: the same, on the server and for everyone else
    const bob = await member(world, "bob", "b");
    const made = new alice.store.Card(null, "made by alice");
    made.id = "its own id";
    made.temp = "its own temp";
    alice.board.cards.push(made);
    pump([alice.channel, bob.channel]);
    assert.deepEqual(alice.store.refusals, []);
    assert.deepEqual([serverBoard.cards[3].id, serverBoard.cards[3].temp], ["its own id", "its own temp"]);
    assert.equal(alice.store.model.identityOf(made), id(serverBoard.cards[3]));
    assert.deepEqual([bob.board.cards[3].id, bob.store.model.identityOf(bob.board.cards[3])], ["its own id", id(serverBoard.cards[3])]);
  });

  it("takes back a refused write, and says why in metadata", async function () {
    const world = started();
    const { aliceCard } = stocked(world);
    const bob = await member(world, "bob", "b");
    const card = bob.board.cards[0];
    card.text = "bob was here";
    pump([bob.channel]);
    assert.equal(aliceCard.text, "alice's");
    assert.equal(card.text, "alice's", "taken back");
    assert.equal(bob.store.world.meta(card, "text").error, "authorization");
    assert.equal(bob.store.world.meta(card, "text").saving, undefined);
  });

  it("keeps a pending value over an older one from the server (A1)", async function () {
    const world = started();
    const { shared } = stocked(world);
    const alice = await member(world, "alice", "a");
    const card = alice.board.cards[2];
    card.text = "alice's pending";
    shared.text = "the server's, older"; // committed before alice's arrives
    pump([alice.channel]);
    assert.equal(card.text, "alice's pending", "last write wins: hers came after");
    assert.equal(shared.text, "alice's pending");
  });

  it("moves and removes elements of an array of objects, anchored, and splices one of values", async function () {
    const world = started();
    const { board: serverBoard } = stocked(world);
    const alice = await member(world, "alice", "a");
    const bob = await member(world, "bob", "b");
    alice.store.world.transaction(() => {
      const [first] = alice.board.cards.splice(0, 1);
      alice.board.cards.push(first);
      alice.board.tags.splice(1, 0, "alice");
    });
    bob.board.tags.push("bob");
    const writes = alice.channel.toServer.at(-1).writes;
    assert.ok(writes.some((write) => write.remove) && writes.some((write) => write.insert) && writes.some((write) => write.splice));
    pump([alice.channel, bob.channel]);
    assert.deepEqual(serverBoard.cards.map((card) => card.text), ["bob's", "anyone's", "alice's"]);
    assert.deepEqual([...serverBoard.tags], ["a", "alice", "b", "bob"]);
    for (const { board } of [alice, bob]) {
      assert.deepEqual(board.cards.map((card) => card.text), ["bob's", "anyone's", "alice's"]);
      assert.deepEqual([...board.tags], ["a", "alice", "b", "bob"]);
    }
  });

  it("calls a remote method, whose effect is there when it resolves", async function () {
    const world = started();
    stocked(world);
    const alice = await member(world, "alice", "a");
    const card = alice.board.cards[2];
    const result = alice.store.session.shout(card);
    pump([alice.channel]);
    assert.equal(await result, "ANYONE'S");
    assert.equal(card.text, "ANYONE'S");
  });

  it("says, of an argument a call can't send, that it is the call's argument (not a field)", async function () {
    // An array not frozen: what a field couldn't hold either, but no field is written
    const world = started();
    stocked(world);
    const alice = await member(world, "alice", "a");
    assert.throws(() => alice.store.session.shout([1, 2]), /^DataModelError: A call's argument cannot hold an array that is neither synchronized nor frozen/);
    assert.throws(() => alice.store.session.shout(new Set([undefined])), /^DataModelError: A set element cannot be undefined/);
  });

  it("shows its own write again on an object that left every selection while the write was pending, and came back", async function () {
    // Found by the full-stack simulation (simulation.js): the object became a stub, and when its
    // record came again, the written field stayed missing, also once the write was confirmed.
    const world = started();
    stocked(world);
    const alice = await member(world, "alice", "a");
    const card = alice.board.cards[2];
    for (const subscription of [...alice.store.subscriptions.values()]) subscription.release();
    alice.store.subscribe(alice.store.session.home, "board");
    card.text = "written while away";
    const next = random(3);
    for (let i = 0; i < 1000 && (alice.channel.toServer.length > 0 || alice.channel.toClient.length > 0); i++) {
      // The release first, so that the card leaves before the write is confirmed.
      if (alice.channel.toServer.length > 0 && (alice.channel.toClient.length === 0 || next() < 0.3)) alice.channel.connection.receive(alice.channel.toServer.shift());
      else alice.store.receive(alice.channel.toClient.shift());
    }
    assert.equal(alice.store.world.meta(card).sync.loaded, "loaded");
    assert.equal(card.text, "written while away");
    assert.deepEqual(alice.store.view(), world.fountain.clientView(alice.channel.connection));
  });
});

describe("the client store: arrays and stubs", function () {

  it("sends a write of an array's length as a splice, which every client is sent", async function () {
    const world = started();
    const { board } = stocked(world);
    const alice = await member(world, "alice", "a");
    const bob = await member(world, "bob", "b");
    alice.store.world.transaction(() => {
      alice.board.tags.length = 0; // clear and fill again
      alice.board.tags.push("x");
    });
    pump([alice.channel, bob.channel]);
    assert.deepEqual([...board.tags], ["x"]);
    assert.deepEqual([...bob.board.tags], ["x"]);
    assert.deepEqual([...alice.board.tags], ["x"]);
  });

  it("leaves a stub empty when its writes are taken back, and whole when it comes back", async function () {
    const world = started();
    const { board } = stocked(world);
    const alice = await member(world, "alice", "a");
    const [subscription] = [...alice.store.subscriptions.values()];
    const tags = alice.board.tags;
    const meta = (object) => alice.store.world.meta(object).sync;
    subscription.release();
    alice.store.world.transaction(() => { tags.push("c"); alice.board.name = "renamed"; });
    pump([alice.channel]); // the release, then the transaction, refused: it names what it no longer holds
    assert.equal(alice.store.refusals.length, 1);
    assert.deepEqual([...tags], [], "a stub, without elements");
    assert.equal(alice.board.name, undefined, "and without fields");
    assert.equal(meta(tags).left, false, "nothing is pending on it any more");
    assert.equal(meta(alice.board).left, false);
    alice.store.subscribe(alice.board, "board");
    pump([alice.channel]);
    assert.deepEqual([...tags], [...board.tags]);
    assert.equal(alice.board.name, "Board");
  });
});

describe("the client store: reconnecting", function () {

  it("sends what was written while away when it is back, and converges", async function () {
    let world = started();
    const { shared } = stocked(world);
    const alice = await member(world, "alice", "a");
    cut(alice.channel);
    alice.board.cards[2].text = "written while away";
    shared.isPublic = true;
    world.well.root.board.tags.push("while away");
    world = restarted(world);
    const channel = link(world, alice.store);
    pumpResumed(world, [channel]);
    assert.equal(world.well.root.board.cards[2].text, "written while away");
    assert.deepEqual([...alice.board.tags], ["a", "b", "while away"]);
    assert.equal(alice.store.pending.length, 0);
    assert.deepEqual(alice.store.view(), world.fountain.clientView(channel.connection));
  });

  it("resumes from the commit it has, not from the welcome's, when it is cut off again before the selections come", async function () {
    // Found by the full-stack simulation (simulation.js): the client took the welcome's commit
    // as its own, and resumed from it, and the server did not send what had changed before it.
    const world = started();
    const { shared } = stocked(world);
    const alice = await member(world, "alice", "a");
    cut(alice.channel);
    transaction(() => { shared.text = "changed while away"; });
    const first = link(world, alice.store);
    first.connection.receive(first.toServer.shift()); // hello
    alice.store.receive(first.toClient.shift()); // welcome, and nothing after it
    cut(first);
    const second = link(world, alice.store);
    pump([second]);
    assert.equal(alice.board.cards[2].text, "changed while away");
    assert.deepEqual(alice.store.view(), world.fountain.clientView(second.connection));
  });

  it("has what it made named before records of it arrive, when the answer was lost", async function () {
    // Found by the full-stack simulation: the resumed selection held records of what the
    // client had made, before the answer that named its objects; it made objects of its own for
    // them, and its own objects, named afterwards, took their place without what had changed.
    const world = started();
    const { board } = stocked(world);
    const alice = await member(world, "alice", "a");
    const card = new alice.store.Card(null, "made by alice");
    alice.board.cards.push(card);
    alice.channel.connection.receive(alice.channel.toServer.shift()); // applied; its answer is lost
    cut(alice.channel);
    transaction(() => { board.cards.at(-1).text = "changed by the server"; });
    const channel = link(world, alice.store);
    pump([channel]);
    assert.equal(alice.store.pending.length, 0);
    assert.notEqual(alice.store.model.identityOf(card), undefined, "her own object is named");
    assert.equal(alice.board.cards.at(-1), card, "and it is the one in the board");
    assert.equal(card.text, "changed by the server");
    assert.deepEqual(alice.store.view(), world.fountain.clientView(channel.connection));
  });

  it("sends a subscription made between hello and welcome once welcomed, and goes on", async function () {
    // Found by review: it was never sent, and the store waited for its answer for ever, with its
    // commit standing still and what left its selections kept.
    const world = started();
    const { shared, board, aliceCard } = stocked(world);
    const alice = await member(world, "alice", "a");
    cut(alice.channel);
    const channel = link(world, alice.store); // hello is on its way
    let arrived = false;
    const subscription = alice.store.subscribe(alice.board.cards[2], "board", () => { arrived = true; });
    pump([channel]);
    assert.ok(arrived && subscription.answered, "answered, and its action ran");
    assert.equal(alice.store.resuming.size, 0);
    const before = alice.store.lastCommit;
    transaction(() => { shared.text = "server write"; });
    pump([channel]);
    assert.ok(alice.store.lastCommit > before, "its commit goes on");
    transaction(() => { board.cards.splice(board.cards.indexOf(aliceCard), 1); });
    pump([channel]);
    assert.equal(alice.store.held.has(id(aliceCard)), false, "what left its selections leaves");
    assert.deepEqual(alice.store.view(), world.fountain.clientView(channel.connection));
  });

  it("keeps a write made after a reload over the recovered transaction's, which the server applied first", async function () {
    // Found by review: the recovered transaction's commit set the field, though a later write
    // was pending, and the client was left with the older value.
    const world = started();
    const { shared } = stocked(world);
    const alice = await member(world, "alice", "a");
    alice.store.world.transaction(() => { alice.board.cards[2].text = "old page"; });
    alice.channel.toServer.length = 0; // lost in flight; the page reloads
    const state = JSON.parse(JSON.stringify(alice.store.saveState({})));
    cut(alice.channel);
    const store = clientStore({ recover: state });
    const channel = link(world, store);
    while (channel.toServer.length) channel.connection.receive(channel.toServer.shift());
    let message;
    do { message = channel.toClient.shift(); store.receive(message); } while (message.type !== "selection");
    const card = store.objects.get(id(shared));
    store.world.transaction(() => { card.text = "new page"; });
    pump([channel]);
    assert.equal(shared.text, "new page");
    assert.equal(card.text, "new page");
    assert.equal(store.pending.length, 0);
    assert.deepEqual(store.view(), world.fountain.clientView(channel.connection));
  });
});

describe("the client store: releasing a subscription while away", function () {

  it("ends it at once, and does not take it up when the connection is back", async function () {
    const world = started();
    stocked(world);
    const alice = await member(world, "alice", "a");
    const [subscription] = [...alice.store.subscriptions.values()];
    const card = alice.board.cards[0];
    assert.equal(alice.store.world.meta(card).sync.loaded, "loaded");
    cut(alice.channel);
    subscription.release();
    assert.equal(alice.store.subscriptions.size, 0, "the subscription is gone");
    assert.equal(alice.store.world.meta(card).sync.loaded, "unloaded", "and what it held is a stub");
    const channel = link(world, alice.store);
    pump([channel]);
    assert.equal(world.fountain.subscriptionsOf(channel.connection).length, 0, "the server has none for it");
    assert.deepEqual(alice.store.view(), world.fountain.clientView(channel.connection));
  });

  it("tells the server when hello had gone out with it already", async function () {
    const world = started();
    stocked(world);
    const alice = await member(world, "alice", "a");
    const [subscription] = [...alice.store.subscriptions.values()];
    cut(alice.channel);
    const channel = link(world, alice.store); // hello is on its way, with the subscription
    subscription.release();
    pump([channel]);
    assert.equal(alice.store.subscriptions.size, 0);
    assert.equal(world.fountain.subscriptionsOf(channel.connection).length, 0, "the server let it go");
    assert.deepEqual(alice.store.view(), world.fountain.clientView(channel.connection));
  });

  it("takes the selection of one released after hello went out with it, for what other subscriptions hold", async function () {
    // Found by review: the server sends a changed record once, in the first selection it joins;
    // that was the released subscription's, which the client dropped unread.
    const world = started();
    const { shared } = stocked(world);
    const alice = await member(world, "alice", "a");
    const [first] = [...alice.store.subscriptions.values()];
    alice.store.subscribe(alice.store.session.home, "board"); // a second one, holding the same
    pump([alice.channel]);
    cut(alice.channel);
    transaction(() => { shared.text = "changed while away"; });
    const channel = link(world, alice.store); // hello takes up both
    first.release();
    pump([channel]);
    assert.equal(alice.board.cards[2].text, "changed while away");
    assert.equal(alice.store.subscriptions.size, 1);
    assert.equal(world.fountain.subscriptionsOf(channel.connection).length, 1);
    assert.deepEqual(alice.store.view(), world.fountain.clientView(channel.connection));
  });

  it("does not take up a released subscription whose answer the lost connection did not bring, nor keep it across a reload", async function () {
    const world = started();
    stocked(world);
    const alice = await member(world, "alice", "a");
    const [subscription] = [...alice.store.subscriptions.values()];
    const card = alice.board.cards[0];
    subscription.release(); // sent; the connection is lost before the answer
    assert.equal(alice.store.saveState().subscriptions.length, 0, "a reload would not take it up");
    cut(alice.channel);
    const channel = link(world, alice.store);
    pump([channel]);
    assert.equal(alice.store.subscriptions.size, 0);
    assert.equal(world.fountain.subscriptionsOf(channel.connection).length, 0, "the server has none");
    assert.equal(alice.store.world.meta(card).sync.loaded, "unloaded");
    assert.equal(alice.store.pending.length, 0, "and what left is not written");
    assert.deepEqual(alice.store.view(), world.fountain.clientView(channel.connection));
  });
});

describe("the client store: the simulator", function () {

  // Seeds 64 and 65 deliver every selection gradually, a record at a time, with the server's
  // turns that send them coming between everything else (whitepaper 8.18).
  for (const seed of [61, 62, 63, 64, 65]) {
    const gradual = seed >= 64 ? { threshold: 0, batch: 1, select: 2 } : undefined;
    it("keeps client stores converged, with the application writing objects, through cuts and restarts (seed " + seed + (gradual ? ", gradually" : "") + ")", async function () {
      this.timeout(60000);
      const next = random(seed);
      const pick = (list) => (list.length === 0 ? null : list[Math.floor(next() * list.length)]);
      const started = (options = {}) => startedWith({ ...options, ...(gradual ? { gradual } : {}) });
      const restarted = (old) => {
        old.fountain.close();
        old.well.close();
        opened.splice(opened.indexOf(old), 1);
        return started({ store: old.store, superUser: undefined });
      };
      let world = started();
      stocked(world);
      const members = [];
      for (const [name, password] of [["alice", "a"], ["bob", "b"], ["alice", "a"]]) members.push(await member(world, name, password));
      const channels = members.map((m) => m.channel);
      const done = { writes: 0, cuts: 0, restarts: 0 };
      const reconnect = (i) => {
        members[i].store.disconnected();
        channels[i] = link(world, members[i].store);
      };

      for (let step = 0; step < 150; step++) {
        const choice = next();
        if (gradual && next() < 0.08) {
          // Subscribes again: the selection is computed, and delivered, a little at a time,
          // while everything else goes on.
          const { store } = members[pick([0, 1, 2])];
          if (store.open && store.session && store.session.home) {
            for (const subscription of [...store.subscriptions.values()]) subscription.release();
            store.subscribe(store.session.home, "board");
            done.resubscribed = (done.resubscribed || 0) + 1;
          }
        }
        if (choice < 0.6) {
          // The application writes its objects, as it would in a component.
          const { store, board } = members[pick([0, 1, 2])];
          if (store.world.meta(board).sync.loaded !== "loaded") continue;
          store.world.transaction(() => {
            const cards = [...board.cards].filter((card) => store.world.meta(card).sync && store.world.meta(card).sync.loaded === "loaded" || store.model.identityOf(card) === undefined);
            const card = pick(cards);
            const what = next();
            if (what < 0.3 && card) card.text = "c" + step;
            else if (what < 0.45) board.tags.splice(Math.floor(next() * (board.tags.length + 1)), 0, "g" + step);
            else if (what < 0.55 && board.tags.length > 0) board.tags.splice(Math.floor(next() * board.tags.length), 1);
            else if (what < 0.7) board.cards.splice(Math.floor(next() * (board.cards.length + 1)), 0, new store.Card(null, "new" + step));
            else if (what < 0.8 && card) board.cards.splice(board.cards.indexOf(card), 1);
            else if (what < 0.9 && card) {
              board.cards.splice(board.cards.indexOf(card), 1);
              board.cards.splice(Math.floor(next() * (board.cards.length + 1)), 0, card);
            } else if (card) card.isPublic = next() < 0.7;
          });
          done.writes++;
        } else if (choice < 0.75) {
          const board = world.well.root.board;
          transaction(() => {
            const card = board.cards.length > 0 ? board.cards[Math.floor(next() * board.cards.length)] : null;
            if (card && next() < 0.6) card.text = "server" + step;
            else board.tags.push("s" + step);
          });
        } else if (choice < 0.9) {
          const i = Math.floor(next() * members.length);
          cut(channels[i]);
          done.cuts++;
          if (next() < 0.5) pump(channels, next);
          reconnect(i);
        } else {
          pump(channels, next);
          for (const channel of channels) cut(channel);
          world = restarted(world);
          members.forEach((m, i) => reconnect(i));
          done.restarts++;
        }
        // The server's turn that sends announced records, now and then, as its timer would.
        if (gradual && next() < 0.5) {
          if (next() < 0.5) world.well.grow(); // a slice of what is still being selected
          world.fountain.sendUnsent();
          done.turns = (done.turns || 0) + 1;
        }
        if (next() < 0.4) continue; // not quiet: messages stay in flight while the application goes on
        pumpResumed(world, channels, next);

        if (gradual && world.well.growing.size > 0) done.checkedGrowing = (done.checkedGrowing || 0) + 1;
        if (gradual && world.fountain.unsentViews.size > 0) done.checkedUnsent = (done.checkedUnsent || 0) + 1;
        for (let i = 0; i < members.length; i++) {
          const { store } = members[i];
          const connection = channels[i].connection;
          const where = "store " + i + ", step " + step;
          assert.equal(store.pending.length, 0, "answered, " + where);
          const view = world.fountain.clientView(connection);
          const mine = store.view();
          assert.deepEqual(new Set(mine.keys()), new Set(view.keys()), "what it holds (P1), " + where);
          for (const [objectId, record] of view) assert.deepEqual(mine.get(objectId), record, "the record of " + objectId + " (P1), " + where);
          assert.equal(store.savedFields.size + store.savedArrays.size, 0, "nothing saved apart, " + where);
          for (const [objectId, subs] of world.fountain.membershipsOf(connection)) {
            assert.equal(store.world.meta(store.objects.get(objectId)).sync.subscriptions, subs.length, "counts (P5), " + where);
          }
          assert.deepEqual(store.errors, [], where);
        }
      }
      world.well.workUntilIdle();
      assert.deepEqual(checkIntegrity(world.store, { quiescent: true }), []);
      assert.ok(done.writes >= 50 && done.cuts >= 5 && done.restarts >= 2, "the simulation did what it is for: " + JSON.stringify(done));
      if (gradual) assert.ok(done.checkedUnsent >= 10 && done.checkedGrowing >= 3, "checked while records were still to be sent, and while selections grew: " + JSON.stringify(done));
    });
  }
});
