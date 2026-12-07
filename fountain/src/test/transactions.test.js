import assert from "assert";
import { MemoryStore, checkIntegrity } from "@liquefy/aquifer";
import { transaction, Synchronized, synchronized, registerClasses, model } from "@liquefy/deepwell";
import { Session, classesDigest, PROTOCOL } from "../index.js";
import { transformSplice } from "../transactions.js";
import { server, link, pump, cut, newClient, signIn, random } from "./harness.js";

class Board extends Synchronized {
  constructor(name) {
    super();
    this.name = name;
    this.cards = synchronized([]); // anchored: synchronized objects, each once
    this.tags = synchronized([]); // positional: strings
  }
}
class Card extends Synchronized {
  constructor(owner, text) {
    super();
    this.owner = owner;
    this.text = text;
    this.isPublic = true;
    this.count = 0;
  }
  canRead(user) { return this.isPublic || this.owner === user; }
  canWrite(user, property, value) {
    if (property === "text" && typeof(value) !== "string") return false;
    return this.owner === null || this.owner === user;
  }
}
/** A note that only its author makes, and anyone who holds it writes. */
class Note extends Synchronized {
  constructor(author = null) {
    super();
    this.author = author;
    this.text = "";
  }
  canCreate(user) { return this.author === user; }
}
registerClasses({ TxBoard: Board, TxCard: Card, TxNote: Note });

class TxSession extends Session {
  signedIn() { this.home = this.fountain.well.root.board || null; }
}
const selectors = {
  board: {
    TxBoard: (board, selection) => selection.add(...board.cards),
  },
};

const opened = [];
afterEach(() => {
  while (opened.length) {
    const { well, fountain } = opened.pop();
    fountain.close();
    well.close();
  }
});
function started(options = {}) {
  const world = server({ Session: TxSession, selectors, ...options });
  opened.push(world);
  return world;
}
function restarted(world) {
  world.fountain.close();
  world.well.close();
  opened.splice(opened.indexOf(world), 1);
  return started({ store: world.store, superUser: undefined });
}

/** A world with a board, two users, and a card of each. */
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
  board.tags.push("a", "b", "c");
  return { alice, bob, board, aliceCard, bobCard, shared };
}

/** A client of a user, signed in and subscribed to the board: `{ client, channel, home }`. */
function member(world, name, password) {
  const client = newClient();
  const channel = link(world, client);
  pump([channel]);
  signIn(channel, name, password);
  const home = client.objects.get(client.session).home.$ref;
  client.subscribe(1, "board", home);
  pump([channel]);
  return { client, channel, home };
}

const id = (object) => model.identityOf(object);
const answered = (client) => client.pending.length === 0;

describe("client writes: the transaction message", function () {

  it("sets a field, which the server stores and others are sent, and is confirmed without its own value", function () {
    const world = started();
    const { aliceCard } = stocked(world);
    const alice = member(world, "alice", "a");
    const bob = member(world, "bob", "b");
    const sent = [];
    const receive = alice.client.receive.bind(alice.client);
    alice.client.receive = (message) => { sent.push(message); receive(message); };
    const tx = alice.client.transaction((t) => t.set(id(aliceCard), { text: "edited" }));
    assert.equal(alice.client.objects.get(id(aliceCard)).text, "edited", "applied at once, locally");
    pump([alice.channel, bob.channel]);
    assert.equal(aliceCard.text, "edited");
    assert.equal(bob.client.objects.get(id(aliceCard)).text, "edited");
    const answer = sent.find((message) => message.tx === tx);
    assert.equal(answer.type, "commit");
    assert.deepEqual(answer.changes, [], "its own field is not sent back (C2)");
    assert.ok(answered(alice.client));
    assert.equal(alice.client.saved.get(id(aliceCard)).text, "edited");
  });

  it("makes objects, gives them identities, and resolves temporary identities across transactions", function () {
    const world = started();
    const { board } = stocked(world);
    const alice = member(world, "alice", "a");
    let made;
    alice.client.transaction((t) => {
      made = t.create({ $class: "TxCard", $version: 0, owner: null, text: "new", isPublic: true, count: 0 });
      t.insert(id(board.cards), [made], { after: id(board.cards[2]) });
    });
    // A second transaction, sent before the first is answered, refers to the same object.
    alice.client.transaction((t) => t.set(made.$temp, { text: "renamed while pending" }));
    alice.client.transaction((t) => t.insert(id(board.cards), [made], { before: id(board.cards[0]) }));
    pump([alice.channel]);
    assert.equal(board.cards.length, 4);
    assert.equal(board.cards[0].text, "renamed while pending", "renamed by the second transaction, moved to the front by the third");
    const newId = alice.client.created[made.$temp];
    assert.equal(newId, id(board.cards[0]));
    assert.ok(alice.client.objects.has(newId), "it joined the selection");
    assert.ok(answered(alice.client));
    assert.deepEqual(alice.client.refusals, [], "the second and third resolved the temporary identity (W2)");
  });

  it("refuses an earlier temporary identity of an object the client no longer knows of (Z4)", function () {
    const world = started();
    const { board } = stocked(world);
    const alice = member(world, "alice", "a");
    let made;
    alice.client.transaction((t) => {
      made = t.create({ $class: "TxCard", $version: 0, owner: null, text: "new", isPublic: true, count: 0 });
      t.insert(id(board.cards), [made], { after: null });
    });
    pump([alice.channel]);
    const card = board.cards.find((each) => each.text === "new");
    // The server takes it out of everything she holds.
    transaction(() => {
      board.cards.splice(board.cards.indexOf(card), 1);
      world.well.root.elsewhere = card;
    });
    pump([alice.channel]);
    const before = board.cards.length;
    alice.client.transaction((t) => {
      const wrapper = t.create({ $class: "TxCard", $version: 0, owner: null, text: "wrapper", isPublic: true, count: 0, link: made });
      t.insert(id(board.cards), [wrapper], { after: null });
    });
    pump([alice.channel]);
    assert.equal(board.cards.length, before, "nothing was stored");
    assert.equal(alice.client.refusals.at(-1).reason, "missing");
  });

  it("refuses an object the user may not make, as it is made (Z8)", function () {
    const world = started();
    const { board, alice, bob } = stocked(world);
    const member_ = member(world, "alice", "a");
    const before = board.cards.length;
    const make = (record) => {
      member_.client.transaction((t) => t.insert(id(board.cards), [t.create(record)], { after: null }));
      pump([member_.channel]);
      return member_.client.refusals.length;
    };
    const card = (owner) => ({ $class: "TxCard", $version: 0, owner, text: "new", isPublic: true, count: 0 });
    // canWrite, asked of each field the client set, on the card as made.
    assert.equal(make(card({ $ref: id(bob) })), 1, "a card that names someone else as its owner");
    assert.equal(member_.client.refusals.at(-1).reason, "authorization");
    assert.equal(make({ $class: "Fountain.User", $version: 0, name: "made up", disabled: false, account: null }), 2, "a user");
    assert.equal(make({ $class: "Fountain.Job", $version: 0, kind: "anything", state: "queued", sequence: 1 }), 3, "a job, which only the server writes");
    assert.deepEqual(member_.client.refusals.map((refusal) => refusal.reason), ["authorization", "authorization", "authorization"]);
    assert.equal(board.cards.length, before, "nothing was stored");
    assert.equal(make(card({ $ref: id(alice) })), 3, "her own");
    assert.equal(make(card(null)), 3, "anyone's");
    // canCreate, where the class defines it.
    assert.equal(make({ $class: "TxNote", $version: 0, author: null, text: "" }), 4);
    assert.equal(make({ $class: "TxNote", $version: 0, author: { $ref: id(alice) }, text: "" }), 4);
    assert.equal(board.cards.length, before + 3);
  });

  it("removes an element by its identity, and inserts by anchors", function () {
    const world = started();
    const { board, bobCard, aliceCard } = stocked(world);
    const alice = member(world, "alice", "a");
    alice.client.transaction((t) => t.remove(id(board.cards), id(bobCard)));
    // Moving a card it holds, with both anchors gone: at its position, limited to the length.
    alice.client.transaction((t) => t.insert(id(board.cards), [{ $ref: id(aliceCard) }], { after: id(bobCard), before: "gone", at: 99 }));
    pump([alice.channel]);
    assert.deepEqual(alice.client.refusals, []);
    assert.equal(board.cards.length, 2);
    assert.equal(board.cards.at(-1), aliceCard);
    assert.deepEqual(alice.client.objects.get(id(board.cards)), alice.client.saved.get(id(board.cards)));
  });
});

describe("client writes: refusals", function () {

  it("refuses a write that canWrite refuses, takes the transaction back, and sends the current values", function () {
    const world = started();
    const { aliceCard } = stocked(world);
    const bob = member(world, "bob", "b");
    bob.client.transaction((t) => t.set(id(aliceCard), { text: "bob was here" }));
    assert.equal(bob.client.objects.get(id(aliceCard)).text, "bob was here", "applied locally, for now");
    pump([bob.channel]);
    assert.equal(aliceCard.text, "alice's");
    assert.deepEqual(bob.client.refusals.map((refusal) => [refusal.reason, refusal.at]), [["authorization", { id: id(aliceCard), field: "text" }]]);
    assert.equal(bob.client.objects.get(id(aliceCard)).text, "alice's", "taken back");
  });

  it("refuses a value that the class or the data model refuses", function () {
    const world = started();
    const { shared, board } = stocked(world);
    const alice = member(world, "alice", "a");
    alice.client.transaction((t) => t.set(id(shared), { text: 7 }));
    alice.client.transaction((t) => t.create({ $class: "NoSuchClass", $version: 0 }));
    alice.client.transaction((t) => t.create({ $class: "Fountain.Account", $version: 0 }));
    alice.client.transaction((t) => t.splice(id(board.tags), 0, 0, [{ $nonsense: 1 }]));
    pump([alice.channel]);
    assert.deepEqual(alice.client.refusals.map((refusal) => refusal.reason), ["authorization", "value", "value", "value"]);
  });

  it("refuses identities the client was never given, without saying whether they exist (P10)", function () {
    const world = started();
    const { board } = stocked(world);
    const closed = new Card(null, "hidden");
    closed.isPublic = false;
    world.well.root.hidden = closed;
    const alice = member(world, "alice", "a");
    alice.client.transaction((t) => t.set("n99999", { text: "x" }));
    alice.client.transaction((t) => t.set(id(closed), { text: "x" }));
    alice.client.transaction((t) => t.insert(id(board.cards), [{ $ref: id(closed) }], { at: 0 }));
    alice.client.transaction((t) => t.set(id(world.fountain.superUser), { name: "mine" }));
    alice.client.transaction((t) => t.set("tunknown", { text: "x" }));
    pump([alice.channel]);
    assert.deepEqual(alice.client.refusals.map((refusal) => refusal.reason), ["missing", "missing", "missing", "missing", "missing"]);
    assert.equal(closed.text, "hidden");
    assert.equal(board.cards.length, 3);
  });

  it("is all or nothing: a refused write takes back the ones before it (W4)", function () {
    const world = started();
    const { shared, aliceCard, board } = stocked(world);
    const bob = member(world, "bob", "b");
    bob.client.transaction((t) => {
      t.set(id(shared), { text: "first" });
      t.splice(id(board.tags), 0, 0, ["z"]);
      t.set(id(aliceCard), { text: "refused" });
    });
    pump([bob.channel]);
    assert.equal(shared.text, "anyone's");
    assert.deepEqual([...board.tags], ["a", "b", "c"]);
    assert.equal(bob.client.objects.get(id(shared)).text, "anyone's");
    assert.deepEqual(bob.client.objects.get(id(board.tags)).$elements, ["a", "b", "c"]);
  });

  it("refuses a later transaction that refers to a temporary identity of a refused one", function () {
    const world = started();
    const { aliceCard, board } = stocked(world);
    const bob = member(world, "bob", "b");
    let made;
    bob.client.transaction((t) => {
      made = t.create({ $class: "TxCard", $version: 0, owner: null, text: "new", isPublic: true, count: 0 });
      t.insert(id(board.cards), [made], { at: 0 });
      t.set(id(aliceCard), { text: "refused" });
    });
    bob.client.transaction((t) => t.set(made.$temp, { text: "depends on it" }));
    pump([bob.channel]);
    assert.deepEqual(bob.client.refusals.map((refusal) => refusal.reason), ["authorization", "missing"]);
    assert.equal(board.cards.length, 3);
  });
});

describe("client writes: concurrent changes", function () {

  it("moves a positional splice past splices committed since its base", function () {
    assert.deepEqual(transformSplice({ at: 5, remove: 1, insert: 0 }, { at: 1, remove: 0, insert: 2 }), { at: 7, remove: 1 });
    assert.deepEqual(transformSplice({ at: 1, remove: 1, insert: 0 }, { at: 5, remove: 2, insert: 0 }), { at: 1, remove: 1 });
    assert.deepEqual(transformSplice({ at: 2, remove: 2, insert: 0 }, { at: 1, remove: 2, insert: 0 }), { at: 1, remove: 1 }, "what the other removed is not removed again");
    assert.deepEqual(transformSplice({ at: 1, remove: 0, insert: 1 }, { at: 1, remove: 0, insert: 1 }), { at: 2, remove: 0 }, "the server's order breaks the tie");
  });

  it("converges when two clients splice the same array at once", function () {
    const world = started();
    const { board } = stocked(world);
    const alice = member(world, "alice", "a");
    const bob = member(world, "bob", "b");
    alice.client.transaction((t) => t.splice(id(board.tags), 0, 0, ["alice"]));
    bob.client.transaction((t) => t.splice(id(board.tags), 3, 0, ["bob"]));
    bob.client.transaction((t) => t.splice(id(board.tags), 1, 1, []));
    pump([alice.channel, bob.channel]);
    assert.deepEqual([...board.tags], ["alice", "a", "c", "bob"], "both inserts kept, bob's removal of b moved past alice's insert");
    for (const { client } of [alice, bob]) assert.deepEqual(client.objects.get(id(board.tags)).$elements, [...board.tags]);
  });

  it("keeps a pending value over an older one from the server, until it is confirmed (A1)", function () {
    const world = started();
    const { shared } = stocked(world);
    const alice = member(world, "alice", "a");
    const bob = member(world, "bob", "b");
    bob.client.transaction((t) => t.set(id(shared), { text: "bob's" }));
    alice.client.transaction((t) => t.set(id(shared), { text: "alice's" }));
    pump([bob.channel]); // bob's is committed first
    alice.channel.connection.receive(alice.channel.toServer.shift()); // then alice's, last write wins
    // alice receives bob's commit before her own answer: her pending value stays.
    alice.client.receive(alice.channel.toClient.shift());
    assert.equal(alice.client.objects.get(id(shared)).text, "alice's");
    assert.equal(alice.client.saved.get(id(shared)).text, "bob's");
    pump([alice.channel, bob.channel]);
    assert.equal(shared.text, "alice's");
    for (const { client } of [alice, bob]) assert.equal(client.objects.get(id(shared)).text, "alice's");
  });
});

describe("client writes: once only", function () {

  it("applies a transaction sent again after a cut once, and answers it the same (O1, P6)", function () {
    const world = started();
    const { board } = stocked(world);
    const alice = member(world, "alice", "a");
    const tx = alice.client.transaction((t) => t.splice(id(board.tags), 0, 0, ["once"]));
    alice.channel.connection.receive(alice.channel.toServer.shift()); // applied
    cut(alice.channel); // and the answer lost
    assert.equal(alice.client.pending.length, 1);
    const again = link(world, alice.client);
    pump([again]);
    assert.deepEqual([...board.tags], ["once", "a", "b", "c"], "not twice");
    assert.ok(answered(alice.client));
    assert.equal(alice.client.answers.get(tx), 1, "one answer (P4)");
    assert.deepEqual(alice.client.objects.get(id(board.tags)).$elements, [...board.tags]);
  });

  it("stores the record that a transaction was applied with the transaction: one commit for both (O1)", function () {
    const world = started();
    const { board } = stocked(world);
    const alice = member(world, "alice", "a");
    const before = world.well.lastCommit;
    const tx = alice.client.transaction((t) => {
      const card = t.create({ $class: "TxCard", $version: 0, owner: null, text: "new", isPublic: true, count: 0 });
      t.insert(id(board.cards), [card], { at: 99 });
    });
    alice.channel.connection.receive(alice.channel.toServer.shift());
    // A crash here loses nothing of the two, or both: they are one commit.
    assert.equal(world.well.lastCommit, before + 1, "the writes and the record are one commit");
    const applied = world.fountain.appliedTransaction(tx);
    assert.ok(applied, "the record is there");
    assert.equal(world.fountain.appliedCommit(applied), before + 1);
    const made = board.cards[board.cards.length - 1];
    assert.deepEqual(Object.values(applied.created), [id(made)], "with the identity the new card was given");
    cut(alice.channel);
    const again = link(world, alice.client);
    pump([again]);
    assert.equal(world.well.lastCommit, before + 1, "sent again, it writes nothing");
    assert.equal(board.cards.filter((card) => card.text === "new").length, 1);
    assert.ok(answered(alice.client));
  });

  it("remembers what it applied across a restart", function () {
    let world = started();
    const { board } = stocked(world);
    const alice = member(world, "alice", "a");
    alice.client.transaction((t) => t.splice(id(board.tags), 0, 0, ["once"]));
    alice.channel.connection.receive(alice.channel.toServer.shift());
    cut(alice.channel);
    world = restarted(world);
    const again = link(world, alice.client);
    pump([again]);
    assert.deepEqual([...world.well.root.board.tags], ["once", "a", "b", "c"]);
    assert.ok(answered(alice.client));
    assert.deepEqual(alice.client.objects.get(id(world.well.root.board.tags)).$elements, ["once", "a", "b", "c"]);
  });
});

describe("client writes: how long applied transactions are remembered", function () {
  const day = 24 * 60 * 60 * 1000;
  const counter = (tx) => Number(tx.slice(tx.lastIndexOf(".") + 1));

  /** Alice makes a card, and the transaction's message, as sent, is kept to send again. */
  function makeCard(world, alice, board) {
    const tx = alice.client.transaction((t) => {
      const card = t.create({ $class: "TxCard", $version: 0, owner: null, text: "new", isPublic: true, count: 0 });
      t.insert(id(board.cards), [card], { at: 99 });
    });
    const message = structuredClone(alice.channel.toServer[alice.channel.toServer.length - 1]);
    pump([alice.channel]);
    return { tx, message };
  }

  /** Sends a transaction again, as from an old copy of the client's state: what is it answered? */
  function sendAgain(alice, message) {
    alice.channel.connection.receive(message);
    return alice.channel.toClient.pop();
  }

  it("forgets a transaction once its client says it has the answer, and does not apply it again", function () {
    const world = started();
    const { board } = stocked(world);
    const alice = member(world, "alice", "a");
    const state = world.fountain.state;
    const first = makeCard(world, alice, board);
    assert.ok(world.fountain.appliedTransaction(first.tx));
    assert.equal(state.temps.members().length, 1, "with the temporary identity of what it made");
    const second = alice.client.transaction((t) => t.splice(id(board.tags), 0, 0, ["x"]));
    assert.equal(alice.channel.toServer[0].answered, counter(first.tx), "the client says which answers it has");
    pump([alice.channel]);
    assert.equal(state.applied.get(first.tx).length, 0, "forgotten");
    assert.equal(state.temps.members().length, 0, "and the temporary identity with it");
    assert.ok(world.fountain.appliedTransaction(second.tx ?? second), "not the one whose answer it has not said it has");
    const cards = board.cards.length;
    const answer = sendAgain(alice, first.message);
    assert.equal(board.cards.length, cards, "not applied twice (O1)");
    assert.deepEqual([answer.type, answer.reason], ["refused", "forgotten"]);
  });

  it("forgets the transactions a resuming client does not list as unanswered", function () {
    const world = started();
    const { board } = stocked(world);
    const alice = member(world, "alice", "a");
    const state = world.fountain.state;
    const first = makeCard(world, alice, board);
    // The second is applied, and its answer lost.
    const second = alice.client.transaction((t) => t.splice(id(board.tags), 0, 0, ["x"]));
    alice.channel.connection.receive(alice.channel.toServer.shift());
    cut(alice.channel);
    const resume = (pending) => {
      const connection = world.fountain.connect(() => {});
      connection.receive({ type: "hello", protocol: PROTOCOL, classes: classesDigest(), client: alice.client.client, token: alice.client.token,
        resume: { commit: 0, held: [], stubs: [], subscriptions: [], pending } });
      connection.close();
    };
    resume([second]);
    assert.equal(state.applied.get(first.tx).length, 0, "answered before the first it lists");
    assert.equal(state.applied.get(second).length, 1, "kept: its answer is lost");
    resume([]);
    assert.equal(state.applied.get(second).length, 0, "it lists none: every answer is had");
    assert.equal(state.appliedClients.get(alice.client.client)[0].forgotten, counter(second));
  });

  it("forgets a transaction whose answer is never acknowledged after a while, and the client after longer", function () {
    let now = 1000;
    const world = started({ now: () => now });
    const { board } = stocked(world);
    const alice = member(world, "alice", "a");
    const state = world.fountain.state;
    const first = makeCard(world, alice, board);
    now += 29 * day;
    assert.equal(world.fountain.forgetApplied(), 0);
    now += 2 * day;
    assert.equal(world.fountain.forgetApplied(), 1);
    assert.equal(state.applied.get(first.tx).length, 0);
    assert.equal(state.temps.members().length, 0);
    const answer = sendAgain(alice, first.message);
    assert.deepEqual([answer.type, answer.reason], ["refused", "forgotten"], "not applied again");
    now += 366 * day;
    assert.equal(world.fountain.forgetApplied(), 1, "what was remembered of the client");
    assert.equal(state.appliedClients.members().length, 0);
  });

  it("keeps every transaction for as long as it is told, or always", function () {
    let now = 1000;
    for (const keep of [60000, Infinity]) {
      const world = started({ now: () => now, appliedTransactions: { keep } });
      const { board } = stocked(world);
      const alice = member(world, "alice", "a");
      const first = makeCard(world, alice, board);
      const second = makeCard(world, alice, board);
      assert.ok(world.fountain.appliedTransaction(first.tx), "an answer the client has is kept");
      now += 59000;
      assert.equal(world.fountain.forgetApplied(), 0);
      now += 2000;
      assert.equal(world.fountain.forgetApplied(), keep === Infinity ? 0 : 2);
      const answer = sendAgain(alice, second.message);
      if (keep === Infinity) assert.equal(answer.type, "commit", "answered as before");
      else assert.deepEqual([answer.type, answer.reason], ["refused", "forgotten"]);
      now += 10 * 365 * day;
      assert.equal(world.fountain.forgetApplied(), keep === Infinity ? 0 : 1, "and the client, a year after");
      assert.ok(keep !== Infinity || world.fountain.appliedTransaction(first.tx));
    }
  });

  it("forgets in the background", async function () {
    let now = 1000;
    const world = started({ now: () => now });
    const { board } = stocked(world);
    const alice = member(world, "alice", "a");
    const first = makeCard(world, alice, board);
    now += 31 * day;
    await world.fountain.startWork().settled();
    assert.equal(world.fountain.state.applied.get(first.tx).length, 0);
  });
});

describe("client writes: the simulator", function () {

  for (const seed of [51, 52, 53, 54]) {
    it("keeps writing clients converged through cuts and restarts (seed " + seed + ")", function () {
      this.timeout(60000);
      const next = random(seed);
      const pick = (list) => (list.length === 0 ? null : list[Math.floor(next() * list.length)]);
      let world = started();
      stocked(world);
      const names = [["alice", "a"], ["bob", "b"], ["alice", "a"]];
      const members = names.map(([name, password]) => member(world, name, password));
      const channels = members.map((m) => m.channel);
      const done = { transactions: 0, refused: 0, cuts: 0, restarts: 0 };

      const reconnect = (i) => {
        members[i].client.disconnected();
        channels[i] = link(world, members[i].client);
      };

      for (let step = 0; step < 150; step++) {
        const choice = next();
        if (choice < 0.65) {
          // A client writes what it sees.
          const i = Math.floor(next() * members.length);
          const client = members[i].client;
          if (!client.open) continue;
          const boardRecord = client.objects.get(members[i].home);
          if (!boardRecord) continue;
          const cardsId = boardRecord.cards.$ref;
          const tagsId = boardRecord.tags.$ref;
          const cards = (client.objects.get(cardsId) || { $elements: [] }).$elements.map((element) => element.$ref).filter(Boolean);
          client.transaction((t) => {
            for (let k = 0; k < 1 + Math.floor(next() * 2); k++) {
              const what = next();
              const card = pick(cards);
              if (what < 0.35 && card !== null) t.set(card, { text: "c" + step + "." + k });
              else if (what < 0.5) {
                const tags = (client.objects.get(tagsId) || { $elements: [] }).$elements;
                const at = Math.floor(next() * (tags.length + 1));
                if (tags.length > 0 && next() < 0.4) t.splice(tagsId, Math.min(at, tags.length - 1), 1, []);
                else t.splice(tagsId, at, 0, ["g" + step]);
              } else if (what < 0.65) {
                const made = t.create({ $class: "TxCard", $version: 0, owner: null, text: "new" + step, isPublic: true, count: 0 });
                t.insert(cardsId, [made], { after: pick(cards), at: 0 });
              } else if (what < 0.75 && card !== null) t.remove(cardsId, card);
              else if (what < 0.9 && card !== null) t.insert(cardsId, [{ $ref: card }], { before: pick(cards), at: 0 });
              else if (card !== null) t.set(card, { isPublic: next() < 0.7 });
            }
          });
          done.transactions++;
        } else if (choice < 0.8) {
          // The server's own writes go on meanwhile.
          const board = world.well.root.board;
          transaction(() => {
            const card = board.cards.length > 0 ? board.cards[Math.floor(next() * board.cards.length)] : null;
            if (card && next() < 0.5) card.text = "server" + step;
            else board.tags.push("s" + step);
          });
        } else if (choice < 0.93) {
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
        if (next() < 0.6) {
          pump(channels, next);
        } else {
          // Not quiet: deliver some messages only, and go on writing.
          for (let k = 0; k < 3; k++) {
            const channel = pick(channels.filter((c) => !c.cut && (c.toClient.length || c.toServer.length)));
            if (!channel) break;
            if (channel.toServer.length) channel.connection.receive(channel.toServer.shift());
            else channel.client.receive(channel.toClient.shift());
          }
          continue;
        }

        // A quiet point: nothing in flight, nothing pending.
        for (let i = 0; i < members.length; i++) {
          const client = members[i].client;
          const connection = channels[i].connection;
          const where = "client " + i + ", step " + step;
          assert.equal(client.pending.length, 0, "answered (P4), " + where);
          const view = world.fountain.clientView(connection);
          assert.deepEqual(new Set(client.objects.keys()), new Set(view.keys()), "what it holds (P1), " + where);
          for (const [objectId, record] of view) assert.deepEqual(client.objects.get(objectId), record, "the record of " + objectId + " (P1), " + where);
          assert.deepEqual(client.unresolved(), [], "references resolve (S2), " + where);
        }
      }
      pump(channels, next);
      for (const { client } of members) {
        assert.equal(client.pending.length, 0);
        for (const [tx, count] of client.answers) assert.ok(count === 1, tx + " was answered " + count + " times (P4)");
        done.refused += client.refusals.length;
      }
      world.well.workUntilIdle();
      assert.deepEqual(checkIntegrity(world.store, { quiescent: true }), []);
      assert.ok(done.transactions >= 50 && done.cuts >= 3 && done.restarts >= 1, "the simulation did what it is for: " + JSON.stringify(done));
    });
  }
});
