// Gradual delivery (whitepaper 8.18, observation.md D10, protocol S1): a large selection's members are
// named at once, and their records follow a batch at a time.
import assert from "assert";
import { transaction, Synchronized, synchronized, registerClasses, model } from "@liquefy/deepwell";
import { Session } from "../index.js";
import { createClientStore } from "../client/store.js";
import { server, link, pump, newClient, signIn } from "./harness.js";

class Shelf extends Synchronized {
  constructor() {
    super();
    this.items = synchronized([]);
  }
}
class Item extends Synchronized {
  constructor(text) {
    super();
    this.text = text;
  }
}
registerClasses({ GradualShelf: Shelf, GradualItem: Item });

class GradualSession extends Session {
  signedIn() { this.home = this.fountain.well.root.shelf || null; }
}
const selectors = { shelf: { GradualShelf: (shelf, selection) => selection.add(...shelf.items) } };

const opened = [];
afterEach(() => {
  while (opened.length) {
    const { well, fountain } = opened.pop();
    fountain.close();
    well.close();
  }
});

/** A server with a shelf of `count` items, which sends records 4 at a time above 10. */
function started(count, gradual = { threshold: 10, batch: 4 }) {
  const world = server({ Session: GradualSession, selectors, gradual });
  opened.push(world);
  transaction(() => {
    const shelf = world.well.root.shelf = new Shelf();
    for (let i = 0; i < count; i++) shelf.items.push(new Item("item " + i));
  });
  return world;
}

/** A plain client, signed in as the super user, that records every message it is sent. */
function plainClient(world) {
  const client = newClient();
  const messages = [];
  const channel = link(world, client, (_, message) => messages.push(message));
  pump([channel]);
  signIn(channel, "admin", "secret");
  return { client, channel, messages };
}

const id = (object) => model.identityOf(object);
/** The turns of the server's loop that sends announced records, run at once. */
function sendTurns(world, channels) {
  let turns = 0;
  while (world.fountain.unsentViews.size > 0) {
    world.fountain.sendUnsent();
    pump(channels);
    turns++;
  }
  return turns;
}

describe("gradual delivery (whitepaper 8.18)", function () {

  it("names every member at once, and sends the records a batch at a time", function () {
    const world = started(30);
    const { client, channel, messages } = plainClient(world);
    const shelf = world.well.root.shelf;
    messages.length = 0;
    client.subscribe(1, "shelf", id(shelf));
    pump([channel]);
    const selection = messages.find((message) => message.type === "selection");
    assert.equal(selection.members.length, 32, "the shelf, its array, and 30 items");
    assert.equal(selection.objects.length, 4, "the first batch");
    assert.equal(Object.keys(selection.pending).length, 28, "the rest, announced");
    assert.ok(Object.values(selection.pending).every((name) => name === "GradualItem" || name === "Array"));

    const turns = sendTurns(world, [channel]);
    assert.equal(turns, 7, "28 records, 4 a turn");
    const commits = messages.filter((message) => message.type === "commit");
    assert.ok(commits.every((message) => message.objects.length <= 4 && message.changes.length === 0));
    for (const item of shelf.items) assert.equal(client.objects.get(id(item)).text, item.text);
    const view = world.fountain.clientView(channel.connection.view);
    for (const [held, record] of view) {
      if (held.startsWith("v")) continue; // volatile objects: the session, the connection
      assert.deepEqual(client.objects.get(held), record, "the client holds what the server says it should: " + held);
    }
  });

  it("sends a member that changed before its turn as it is then, and tells of one that left", function () {
    const world = started(30);
    const { client, channel, messages } = plainClient(world);
    const shelf = world.well.root.shelf;
    client.subscribe(1, "shelf", id(shelf));
    pump([channel]);
    const last = shelf.items[29];
    const gone = shelf.items[28];
    assert.equal(client.objects.get(id(last)), undefined, "not yet sent");
    messages.length = 0;
    transaction(() => {
      last.text = "changed";
      shelf.items.splice(28, 1);
    });
    pump([channel]);
    const commit = messages.find((message) => message.type === "commit");
    assert.ok(!commit.changes.some((change) => change.id === id(last)), "no change to what was not sent");
    assert.deepEqual(commit.left["1"].filter((left) => left === id(gone)), [id(gone)], "what left before its turn, left");
    sendTurns(world, [channel]);
    assert.equal(client.objects.get(id(last)).text, "changed");
    assert.equal(client.objects.get(id(gone)), undefined, "never sent");
    const sent = messages.flatMap((message) => message.objects || []).map((object) => object.$id);
    assert.equal(sent.filter((each) => each === id(last)).length, 1, "sent once");
  });

  it("sends a selection whole below the threshold, and when the client asks for it", function () {
    const small = started(8);
    const first = plainClient(small);
    first.client.subscribe(1, "shelf", id(small.well.root.shelf));
    pump([first.channel]);
    const selection = first.messages.find((message) => message.type === "selection");
    assert.equal(selection.objects.length, 10);
    assert.equal(selection.pending, undefined);

    const large = started(30);
    const second = plainClient(large);
    second.client.send({ type: "subscribe", sub: 1, selector: "shelf", start: id(large.well.root.shelf), whole: true });
    pump([second.channel]);
    const whole = second.messages.find((message) => message.type === "selection");
    assert.equal(whole.objects.length, 32);
    assert.equal(whole.pending, undefined);
  });

  it("gives the client store's subscription its progress, objects that are loading, and the action when whole", async function () {
    const world = started(30);
    const store = createClientStore();
    class ClientShelf extends store.Synchronized {}
    class ClientItem extends store.Synchronized {}
    store.registerClasses({ GradualShelf: ClientShelf, GradualItem: ClientItem });
    const channel = link(world, store);
    pump([channel]);
    store.token = await (() => { const signed = store.session.signIn("admin", "secret"); pump([channel]); return signed; })();
    let acted = 0;
    const subscription = store.subscribe(store.session.home, "shelf", () => { acted++; });
    pump([channel]);
    const seen = [];
    store.world.repeat(() => seen.push(subscription.progress.arrived + "/" + subscription.progress.total + (subscription.progress.whole ? " whole" : "")));
    assert.equal(acted, 0, "not whole yet");
    assert.equal(subscription.progress.whole, false);
    assert.equal(subscription.progress.total, 32);
    const shelf = store.session.home;
    assert.equal(shelf.items.length, 30, "the list is there at once");
    const pendingItem = shelf.items[29];
    assert.ok(pendingItem instanceof ClientItem, "an object of its class, not yet loaded");
    assert.equal(store.world.meta(pendingItem).sync.loaded, "loading");
    sendTurns(world, [channel]);
    assert.equal(acted, 1, "the action ran once, when whole");
    assert.equal(subscription.progress.whole, true);
    assert.equal(store.world.meta(pendingItem).sync.loaded, "loaded");
    assert.equal(pendingItem.text, "item 29");
    assert.equal(seen[0], "4/32");
    assert.equal(seen.at(-1), "32/32 whole");
    assert.ok(seen.length >= 7, "progress, observably: " + seen.join(", "));
  });

  it("computes a client's selection a slice at a time, and says when it is whole", async function () {
    const world = started(30, { threshold: 10, batch: 4, select: 8 });
    const store = createClientStore();
    class ClientShelf extends store.Synchronized {}
    class ClientItem extends store.Synchronized {}
    store.registerClasses({ GradualShelf: ClientShelf, GradualItem: ClientItem });
    const messages = [];
    const channel = link(world, store, (_, message) => messages.push(message));
    pump([channel]);
    store.token = await (() => { const signed = store.session.signIn("admin", "secret"); pump([channel]); return signed; })();
    let acted = 0;
    const subscription = store.subscribe(store.session.home, "shelf", () => { acted++; });
    pump([channel]);
    const selection = messages.find((message) => message.type === "selection");
    assert.equal(selection.selecting, true, "still being computed");
    assert.equal(selection.members.length, 8, "the first slice");
    assert.equal(subscription.progress.whole, false);
    let slices = 0;
    while (world.well.growing.size > 0 || world.fountain.unsentViews.size > 0) {
      world.well.grow();
      world.fountain.sendUnsent();
      pump([channel]);
      slices++;
    }
    assert.ok(slices >= 3, "32 members, 8 a turn, the first at once: " + slices);
    const selected = messages.filter((message) => message.type === "selected");
    assert.equal(selected.length, 1);
    const at = messages.indexOf(selected[0]);
    assert.ok(messages.slice(at + 1).every((message) => message.type !== "commit" || Object.keys(message.joined).length === 0), "no member joins after selected");
    assert.equal(acted, 1, "the action ran once, when computed and arrived whole");
    assert.equal(subscription.progress.total, 32);
    assert.equal(subscription.progress.whole, true);
    assert.equal(store.session.home.items.length, 30);
    assert.ok(store.session.home.items.every((item) => item.text !== undefined));
  });
});
