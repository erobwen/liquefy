// Gradual delivery (whitepaper 8.18, observation.md D10, protocol S1): a large selection's members are
// named at once, and their records follow a batch at a time.
import assert from "assert";
import { transaction, Synchronized, synchronized, registerClasses, model } from "@liquefy/deepwell";
import { Session } from "../index.js";
import { createClientStore } from "../client/store.js";
import { server, link, pump, cut, newClient, signIn } from "./harness.js";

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

// Resuming (protocol section 11.2): a client that connects again is answered a slice at a time.
describe("a client resumed gradually (protocol section 11.2)", function () {

  /** A client store that holds a shelf of `count` items, walked 4 at a time; growth is the test's to take. */
  async function holding(count) {
    const world = started(count, { threshold: 10, batch: 4, select: 4 });
    world.well.scheduleGrowth = () => {};
    transaction(() => { world.well.root.shelf.numbers = synchronized([1, 2, 3]); });
    const store = createClientStore();
    class ClientShelf extends store.Synchronized {}
    class ClientItem extends store.Synchronized {}
    store.registerClasses({ GradualShelf: ClientShelf, GradualItem: ClientItem });
    store.resumePart = 7;
    const all = { world, store, sent: [], channel: null };
    all.link = () => (all.channel = link(world, store, (_, message) => all.sent.push(message)));
    all.finish = () => {
      for (let turn = 0; turn < 1000; turn++) {
        pump([all.channel]);
        if (world.well.growing.size === 0 && world.fountain.unsentViews.size === 0) return;
        world.well.grow();
        world.fountain.sendUnsent();
      }
      assert.fail("never finished");
    };
    all.same = () => assert.deepEqual(store.view(), world.fountain.clientView(all.channel.connection));
    all.link();
    pump([all.channel]);
    const signedIn = store.session.signIn("admin", "secret");
    pump([all.channel]);
    store.token = await signedIn;
    store.subscribe(store.session.home, "shelf");
    all.finish();
    all.shelf = store.session.home;
    all.sent.length = 0;
    all.records = () => all.sent.flatMap((message) => (message.type === "selection" || message.type === "commit" ? message.objects ?? [] : [])).map((record) => record.$id);
    return all;
  }

  it("is sent only what changed, in slices, keeps what it had meanwhile, and says what it holds in parts", async function () {
    const all = await holding(60);
    const { world, store } = all;
    const shelf = world.well.root.shelf;
    const items = [...shelf.items];
    const [changed, removed, last] = [items[50], items[40], items[59]];
    cut(all.channel);
    transaction(() => {
      changed.text = "changed while away";
      shelf.items.splice(shelf.items.indexOf(removed), 1);
      shelf.items.push(new Item("new"));
    });
    all.link();
    assert.ok(all.channel.toServer.filter((message) => message.type === "resume").length > 5, "what it holds is said in parts");
    assert.deepEqual(all.channel.toServer[0].resume.held, []);
    pump([all.channel]);
    assert.ok(world.well.growing.size > 0, "the walk is not done in one turn");
    assert.equal(store.resuming.size, 1);
    assert.ok(store.held.has(id(last)) && store.held.has(id(removed)), "nothing leaves before the server has said it all");
    const commit = store.lastCommit;
    all.finish();
    assert.ok(store.lastCommit > commit, "and only then does its commit go on");
    assert.equal(store.held.has(id(removed)), false);
    assert.deepEqual(all.records().sort(), [id(changed), id(shelf.items), id(shelf.items.at(-1))].sort());
    all.same();
  });

  it("holds what the client sends until its selections are complete, and answers pings", async function () {
    const all = await holding(60);
    const { world, store } = all;
    const last = world.well.root.shelf.items.at(-1);
    cut(all.channel);
    all.link();
    pump([all.channel]);
    assert.ok(world.well.growing.size > 0);
    store.world.transaction(() => { store.objects.get(id(last)).text = "written while resumed"; });
    all.channel.toServer.push({ type: "ping" });
    pump([all.channel]);
    assert.equal(last.text, "item 59", "what it names is not reached yet: held, not refused");
    assert.ok(all.sent.some((message) => message.type === "pong"));
    all.finish();
    assert.equal(last.text, "written while resumed");
    assert.equal(store.pending.length, 0);
    all.same();
  });

  it("converges when it is cut off while it is resumed, with changes between", async function () {
    const all = await holding(60);
    const { world } = all;
    const items = [...world.well.root.shelf.items];
    for (let round = 0; round < 6; round++) {
      cut(all.channel);
      transaction(() => { items[59 - round].text = "away " + round; });
      all.link();
      pump([all.channel]);
      for (let turn = 0; turn < round; turn++) {
        world.well.grow();
        pump([all.channel]);
      }
      transaction(() => { items[round].text = "meanwhile " + round; });
      pump([all.channel]);
    }
    cut(all.channel);
    all.link();
    all.finish();
    all.same();
  });

  it("places a change by position from the array as it was then, not as it was when the client left", async function () {
    const all = await holding(60);
    const { world, store } = all;
    const numbers = world.well.root.shelf.numbers;
    // The array is the client's too, by a subscription that is resumed before the long one ends
    transaction(() => { world.well.root.shelf.items[0].numbers = numbers; });
    world.fountain.registerSelector("numbers", { GradualShelf: (shelf, selection) => selection.add(shelf.numbers) });
    store.subscribe(all.shelf, "numbers");
    all.finish();
    cut(all.channel);
    transaction(() => { numbers.unshift(-1, 0); });
    all.link();
    pump([all.channel]);
    assert.ok(store.resuming.size > 0, "still being resumed");
    assert.deepEqual([...all.shelf.numbers], [-1, 0, 1, 2, 3]);
    all.shelf.numbers.splice(3, 0, 1.5);
    all.finish();
    assert.deepEqual([...numbers], [-1, 0, 1, 1.5, 2, 3]);
    all.same();
  });

  it("makes a subscription that starts from what another reaches late", async function () {
    const all = await holding(60);
    const { world, store } = all;
    const last = world.well.root.shelf.items.at(-1);
    transaction(() => { last.items = synchronized([new Item("under the last")]); });
    world.fountain.registerSelector("under", { GradualItem: (item, selection) => selection.add(...(item.items ?? [])) });
    store.subscribe(store.objects.get(id(last)), "under");
    all.finish();
    cut(all.channel);
    all.sent.length = 0;
    all.link();
    all.finish();
    assert.equal(all.sent.some((message) => message.type === "subscribeRefused"), false);
    assert.equal(store.resuming.size, 0);
    assert.equal(store.objects.get(id(last.items[0])).text, "under the last");
    all.same();
  });
});
