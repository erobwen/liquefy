import assert from "assert";
import { Synchronized, synchronized, registerClasses, model } from "@liquefy/deepwell";
import { Session, Presence } from "../index.js";
import { createClientStore } from "../client/store.js";
import { server, link, pump, cut, random } from "./harness.js";

// The server's classes.
class Board extends Synchronized {
  constructor(name) {
    super();
    this.name = name;
    this.cards = synchronized([]);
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
class Cursor extends Presence {
  constructor(at, offset = 0) {
    super(at);
    this.offset = offset;
  }
}
registerClasses({ PresenceBoard: Board, PresenceCard: Card, Cursor });

class PresenceSession extends Session {
  signedIn() { this.home = this.fountain.well.root.board || null; }
}
const selectors = { cards: { PresenceBoard: (board, selection) => selection.add(...board.cards) } };

function clientStore() {
  const store = createClientStore();
  class ClientBoard extends store.Synchronized {}
  class ClientCard extends store.Synchronized {}
  class ClientCursor extends store.Presence {
    constructor(at, offset = 0) {
      super(at);
      this.offset = offset;
    }
  }
  store.registerClasses({ PresenceBoard: ClientBoard, PresenceCard: ClientCard, Cursor: ClientCursor });
  store.Cursor = ClientCursor;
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
  const world = server({ Session: PresenceSession, selectors, ...options });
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
  return { alice, bob, board, aliceCard, bobCard, shared };
}

async function member(world, name, password) {
  const store = clientStore();
  const channel = link(world, store);
  pump([channel]);
  const signedIn = store.session.signIn(name, password);
  pump([channel]);
  store.token = await signedIn;
  store.subscribe(store.session.home, "cards");
  pump([channel]);
  return { store, channel, board: store.session.home };
}

const id = (object) => model.identityOf(object);
const clientId = (store, object) => store.model.identityOf(object);
const cardWith = (store, text) => store.session.home.cards.find((card) => card.text === text);

/** The identities of the presence objects a store holds, sorted. */
function presenceIn(store) {
  return [...store.objects.values()].filter((object) => object instanceof store.Presence && store.held.has(clientId(store, object))).map((object) => clientId(store, object)).sort();
}

/** The store holds what the server says it holds, its presence among it (CS12). */
function converged(world, member) {
  const server = world.fountain.clientView(member.channel.connection);
  const client = member.store.view();
  assert.deepEqual(new Map([...client].sort()), new Map([...server].sort()));
}

describe("presence", function () {

  it("gives each client its connection, with an empty list of presence objects", async function () {
    const world = started();
    stocked(world);
    const alice = await member(world, "alice", "a");
    const connection = alice.store.connection;
    assert.ok(connection instanceof alice.store.Connection);
    assert.equal(connection.session, alice.store.session);
    assert.deepEqual([...connection.presence], []);
    converged(world, alice);
  });

  it("shows a client's cursor to every client that holds where it is, with whose it is", async function () {
    const world = started();
    const { aliceCard, shared, alice: aliceUser } = stocked(world);
    const alice = await member(world, "alice", "a");
    const bob = await member(world, "bob", "b");
    const channels = [alice.channel, bob.channel];

    const cursor = new alice.store.Cursor(cardWith(alice.store, "anyone's"), 3);
    alice.store.connection.presence.push(cursor);
    assert.equal(clientId(alice.store, cursor), undefined, "local until the server names it");
    pump(channels);

    const named = clientId(alice.store, cursor);
    assert.ok(named.startsWith("v"), "a volatile identity");
    assert.equal(alice.store.connection.presence[0], cursor, "the same object");
    assert.equal(cursor.user, alice.store.session.user, "whose it is, set by the server");
    assert.equal(alice.store.world.meta(cursor, "offset").saving, undefined);

    const seen = bob.store.objects.get(named);
    assert.ok(seen instanceof bob.store.Cursor);
    assert.equal(seen.at, cardWith(bob.store, "anyone's"));
    assert.equal(seen.offset, 3);
    assert.equal(clientId(bob.store, seen.user), id(aliceUser));
    assert.deepEqual(world.fountain.presenceOf(bob.channel.connection).map(id), [named]);

    // Its changes reach the others, observably.
    const offsets = [];
    bob.store.world.repeat(() => offsets.push(seen.offset));
    cursor.offset = 7;
    pump(channels);
    assert.deepEqual(offsets, [3, 7]);
    converged(world, alice);
    converged(world, bob);
    assert.ok(shared && aliceCard);
  });

  it("is held only by clients that hold where it is, and follows it as it moves", async function () {
    const world = started();
    const { aliceCard } = stocked(world);
    world.well.atomic(() => { aliceCard.isPublic = false; }); // bob does not hold alice's card
    const alice = await member(world, "alice", "a");
    const bob = await member(world, "bob", "b");
    const channels = [alice.channel, bob.channel];
    assert.equal(cardWith(bob.store, "alice's"), undefined);

    const cursor = new alice.store.Cursor(cardWith(alice.store, "alice's"));
    alice.store.connection.presence.push(cursor);
    pump(channels);
    const named = clientId(alice.store, cursor);
    assert.deepEqual(presenceIn(bob.store), [], "bob does not see a cursor in what he cannot read");

    cursor.at = cardWith(alice.store, "anyone's");
    pump(channels);
    assert.deepEqual(presenceIn(bob.store), [named], "it joins as it moves to what bob holds");

    cursor.at = cardWith(alice.store, "alice's");
    pump(channels);
    assert.deepEqual(presenceIn(bob.store), [], "and leaves as it moves away");

    // When bob comes to hold where it is, he holds it; when he no longer does, he does not.
    world.well.atomic(() => { aliceCard.isPublic = true; });
    pump(channels);
    assert.deepEqual(presenceIn(bob.store), [named]);
    world.well.atomic(() => { aliceCard.isPublic = false; });
    pump(channels);
    assert.deepEqual(presenceIn(bob.store), []);
    assert.deepEqual(presenceIn(alice.store), [named], "its own client holds it wherever it is");
    converged(world, alice);
    converged(world, bob);
  });

  it("ends when it is taken out of the list, and when its connection closes (VO5)", async function () {
    const world = started();
    stocked(world);
    const alice = await member(world, "alice", "a");
    const bob = await member(world, "bob", "b");
    const channels = [alice.channel, bob.channel];
    const first = new alice.store.Cursor(cardWith(alice.store, "anyone's"));
    const second = new alice.store.Cursor(cardWith(alice.store, "bob's"));
    alice.store.connection.presence.push(first, second);
    pump(channels);
    assert.equal(presenceIn(bob.store).length, 2);
    assert.equal(bob.store.presence.length, 2, "the observable list of presence held");
    assert.equal(alice.store.presence.length, 2);

    alice.store.connection.presence.splice(0, 1);
    pump(channels);
    assert.deepEqual(presenceIn(bob.store), [clientId(alice.store, second)]);
    converged(world, alice);
    converged(world, bob);

    cut(alice.channel);
    pump([bob.channel]);
    assert.deepEqual(presenceIn(bob.store), [], "gone with the connection");
    assert.deepEqual([...bob.store.presence], [], "and from the observable list");
    assert.equal(world.fountain.presenceOwner.size, 0);
    converged(world, bob);
  });

  it("ends when the session signs out", async function () {
    const world = started();
    stocked(world);
    const alice = await member(world, "alice", "a");
    const bob = await member(world, "bob", "b");
    const channels = [alice.channel, bob.channel];
    const cursor = new alice.store.Cursor(cardWith(alice.store, "anyone's"));
    alice.store.connection.presence.push(cursor);
    pump(channels);
    assert.equal(presenceIn(bob.store).length, 1);
    alice.store.session.signOut();
    pump(channels);
    assert.deepEqual(presenceIn(bob.store), []);
    assert.deepEqual([...alice.store.connection.presence], []);
    converged(world, alice);
    converged(world, bob);

    // The same object is local again, with its fields, and can be put in the list again.
    assert.equal(clientId(alice.store, cursor), undefined);
    assert.ok(cursor.at !== undefined);
    const signedIn = alice.store.session.signIn("alice", "a");
    pump(channels);
    await signedIn;
    alice.store.subscribe(alice.store.session.home, "cards");
    pump(channels);
    alice.store.connection.presence.push(cursor);
    pump(channels);
    assert.deepEqual(presenceIn(bob.store), [clientId(alice.store, cursor)]);
    assert.deepEqual(alice.store.refusals, []);
    converged(world, alice);
    converged(world, bob);
  });

  it("is made again, the same objects, after reconnecting, also across a restart", async function () {
    let world = started();
    stocked(world);
    const alice = await member(world, "alice", "a");
    const bob = await member(world, "bob", "b");
    const cursor = new alice.store.Cursor(cardWith(alice.store, "anyone's"), 2);
    alice.store.connection.presence.push(cursor);
    pump([alice.channel, bob.channel]);
    const before = clientId(alice.store, cursor);

    cut(alice.channel);
    cursor.offset = 5; // while disconnected
    pump([bob.channel]);
    alice.channel = link(world, alice.store);
    pump([alice.channel, bob.channel]);
    const after = clientId(alice.store, cursor);
    assert.ok(after !== undefined && after !== before, "a new identity: " + before + " → " + after);
    assert.equal(alice.store.connection.presence[0], cursor);
    assert.equal(bob.store.objects.get(after).offset, 5);
    assert.deepEqual(presenceIn(bob.store), [after]);
    converged(world, alice);
    converged(world, bob);

    cut(alice.channel);
    cut(bob.channel);
    world = restarted(world);
    alice.channel = link(world, alice.store);
    bob.channel = link(world, bob.store);
    pump([alice.channel, bob.channel]);
    pump([alice.channel, bob.channel]);
    const again = clientId(alice.store, cursor);
    assert.deepEqual(presenceIn(bob.store), [again]);
    assert.equal(bob.store.objects.get(again).offset, 5);
    converged(world, alice);
    converged(world, bob);
  });

  it("refuses writes that are not the client's to make", async function () {
    const world = started();
    stocked(world);
    const alice = await member(world, "alice", "a");
    const bob = await member(world, "bob", "b");
    const channels = [alice.channel, bob.channel];
    const cursor = new alice.store.Cursor(cardWith(alice.store, "anyone's"));
    alice.store.connection.presence.push(cursor);
    pump(channels);
    const seen = bob.store.objects.get(clientId(alice.store, cursor));

    const refusals = (store) => store.refusals.map(({ reason }) => reason);
    seen.offset = 9; // another's presence
    pump(channels);
    assert.deepEqual(refusals(bob.store), ["authorization"]);
    assert.equal(seen.offset, 0);

    cursor.user = null; // whose it is, which the server says
    pump(channels);
    assert.deepEqual(refusals(alice.store), ["authorization"]);
    assert.equal(cursor.user, alice.store.session.user);

    bob.store.connection.presence.push(seen); // another's, into one's own list
    pump(channels);
    assert.deepEqual(refusals(bob.store), ["authorization", "authorization"]);

    alice.store.connection.presence.push(cardWith(alice.store, "anyone's")); // not a presence object
    pump(channels);
    assert.equal(refusals(alice.store).length, 2);

    alice.store.session.home.cards[2].text = cursor; // a stored object cannot refer to it (VO2)
    pump(channels);
    assert.deepEqual(refusals(alice.store).slice(2), ["value"]);
    converged(world, alice);
    converged(world, bob);
  });

  it("converges with cursors moving, connections cut, and the server restarting", async function () {
    this.timeout(20000); // about a second; more on a busy machine
    for (const seed of [71, 72, 73]) {
      const next = random(seed);
      let world = started();
      const { aliceCard, bobCard } = stocked(world);
      const members = [await member(world, "alice", "a"), await member(world, "bob", "b"), await member(world, "alice", "a")];
      let serverCards = { aliceCard, bobCard };
      let cuts = 0;
      let restarts = 0;
      let moves = 0;
      for (let step = 0; step < 120; step++) {
        const roll = next();
        const m = members[Math.floor(next() * members.length)];
        if (roll < 0.55 && m.store.open) {
          const cards = [...m.store.session.home.cards];
          const list = m.store.connection.presence;
          if (list.length === 0 || next() < 0.2) list.push(new m.store.Cursor(cards[Math.floor(next() * cards.length)], 0));
          else if (next() < 0.15) list.splice(0, 1);
          else {
            const cursor = list[Math.floor(next() * list.length)];
            m.store.world.transaction(() => {
              cursor.at = cards[Math.floor(next() * cards.length)];
              cursor.offset = Math.floor(next() * 10);
            });
          }
          moves++;
        } else if (roll < 0.7) {
          const card = next() < 0.5 ? serverCards.aliceCard : serverCards.bobCard;
          world.well.atomic(() => { card.isPublic = !card.isPublic; });
        } else if (roll < 0.82 && m.store.open) {
          cut(m.channel);
          cuts++;
        } else if (roll < 0.86) {
          for (const other of members) if (!other.channel.cut) cut(other.channel);
          world = restarted(world);
          const cards = world.well.root.board.cards;
          serverCards = { aliceCard: cards[0], bobCard: cards[1] };
          restarts++;
        }
        for (const other of members) {
          if (other.channel.cut && next() < 0.6) other.channel = link(world, other.store);
        }
        if (next() < 0.7) pump(members.map((other) => other.channel).filter((channel) => !channel.cut), next);
        if (step % 10 === 9) {
          for (const other of members) if (other.channel.cut) other.channel = link(world, other.store);
          pump(members.map((other) => other.channel), next);
          pump(members.map((other) => other.channel), next);
          for (const other of members) {
            converged(world, other);
            // Each holds exactly the presence objects at what it holds, and its own (VO4).
            const view = other.channel.connection.view;
            for (const presence of world.fountain.presenceOwner.keys()) {
              const expected = world.fountain.presenceOwner.get(presence) === view || view.holders.has(presence.at);
              assert.equal(view.volatileHeld.has(presence), expected, "seed " + seed + ": " + id(presence));
            }
            assert.deepEqual(other.store.pending, [], "seed " + seed + ": nothing pending");
          }
        }
      }
      assert.ok(cuts >= 5 && restarts >= 1 && moves >= 40, "seed " + seed + ": " + cuts + " cuts, " + restarts + " restarts, " + moves + " moves");
    }
  });
});
