// Queries (documents/queries.md): a range of an index, filtered, as a volatile object whose
// items follow the data, computed again in the transactions that touch it.
import assert from "assert";
import { transaction, Synchronized, synchronized, registerClasses, model, Index } from "@liquefy/deepwell";
import { Session, RemoteError } from "../index.js";
import { server, link, pump, newClient, signIn, random } from "./harness.js";

class QItem extends Synchronized {
  constructor(name, rank) {
    super();
    this.name = name;
    this.rank = rank;
    this.owner = null; // when set, only the owner may read it
  }
  canRead(user) { return this.owner === null || this.owner === user; }
  canWrite() { return true; }
}

class QItemsByRank extends Index {
  static order = 4;
  keyOf(item) { return item.rank; }
}

registerClasses({ QItem, QItemsByRank });

class QuerySession extends Session {
  top(limit) { return this.fountain.query(this, this.fountain.well.root.byRank, { limit }); }
  between(from, to, limit) { return this.fountain.query(this, this.fountain.well.root.byRank, { from, to, limit }); }
  named(prefix, limit) {
    return this.fountain.query(this, this.fountain.well.root.byRank, { limit }, { filter: (item) => item.name.startsWith(prefix), keys: true });
  }
}

const id = (object) => model.identityOf(object);
const names = (items) => [...items].map((item) => item.name);

const opened = [];
afterEach(() => {
  while (opened.length) {
    const { well, fountain } = opened.pop();
    fountain.close();
    well.close();
  }
});

/** A server with an index of items, and two users. */
function started(count = 20, rankOf = (i) => i) {
  const world = server({ Session: QuerySession });
  opened.push(world);
  transaction(() => {
    const root = world.well.root;
    root.byRank = new QItemsByRank();
    root.items = synchronized([]);
    for (let i = 0; i < count; i++) {
      const item = new QItem("item" + i, rankOf(i));
      root.items.push(item);
      root.byRank.add(item);
    }
  });
  const admin = world.fountain.sessionFor(world.fountain.superUser);
  const ann = world.fountain.call(admin, "createUser", [{ name: "ann", password: "a" }]);
  const bob = world.fountain.call(admin, "createUser", [{ name: "bob", password: "b" }]);
  const session = world.fountain.sessionFor(ann);
  return { ...world, ann, bob, session, root: world.well.root };
}

describe("queries (queries.md)", function () {
  this.timeout(30000);

  it("give the range of an index, in order, with whether there is more (Q1)", function () {
    const world = started(20, (i) => 19 - i); // item0 has rank 19
    const query = world.fountain.call(world.session, "top", [5]);
    assert.deepEqual(names(query.items), ["item19", "item18", "item17", "item16", "item15"]);
    assert.equal(query.more, true);
    assert.deepEqual(query.start, { key: 0, sequence: 19 });
    assert.deepEqual(query.end, { key: 4, sequence: 15 });
    const all = world.fountain.call(world.session, "between", [10, 30, 50]);
    assert.equal(all.items.length, 10);
    assert.equal(all.more, false);
    assert.ok(world.fountain.queries.isLive(query));
  });

  it("are computed again in the transaction that touches them, in one commit (Q2)", function () {
    const world = started(10);
    const query = world.fountain.call(world.session, "top", [3]);
    assert.deepEqual(names(query.items), ["item0", "item1", "item2"]);
    const commits = [];
    world.well.onCommit((change) => commits.push(change));
    world.well.atomic(() => { world.root.items[7].rank = -1; }); // moves to the front
    assert.deepEqual(names(query.items), ["item7", "item0", "item1"]);
    assert.equal(commits.length, 1, "the new order is in the commit that moved the item");
    assert.ok(commits[0].volatileChanged.includes(query.items));
    world.well.atomic(() => {
      const added = new QItem("new", 0.5);
      world.root.items.push(added);
      world.root.byRank.add(added);
    });
    assert.deepEqual(names(query.items), ["item7", "item0", "new"]);
    world.well.atomic(() => world.root.byRank.delete(world.root.items[7]));
    assert.deepEqual(names(query.items), ["item0", "new", "item1"]);
    // A write that changes no key, to an item the query does not read, touches nothing.
    const before = commits.length;
    world.well.atomic(() => { world.root.items[9].name = "renamed"; });
    assert.equal(commits.length, before + 1);
    assert.deepEqual(names(query.items), ["item0", "new", "item1"]);
  });

  it("read a range of the tree: a write at the other end of the index does not compute them again (Q3)", function () {
    const world = started(2000);
    const low = world.fountain.call(world.session, "between", [0, 9, 10]);
    const high = world.fountain.call(world.session, "between", [1990, 1999, 10]);
    const computed = [];
    const compute = world.fountain.queries.compute.bind(world.fountain.queries);
    world.fountain.queries.compute = (definition) => { computed.push(definition.query); compute(definition); };
    world.well.atomic(() => { world.root.items[1995].rank = 1995.5; });
    assert.deepEqual(computed, [high], "only the query at that end");
    world.well.atomic(() => { world.root.items[5].rank = 1990.5; }); // from one end to the other
    assert.deepEqual(new Set(computed), new Set([low, high]));
    assert.deepEqual(names(low.items), ["item0", "item1", "item2", "item3", "item4", "item6", "item7", "item8", "item9"]);
    assert.equal(high.items[1].name, "item5");
  });

  it("examine a bounded number of entries (Q4)", function () {
    const world = started(100);
    const query = world.fountain.query(world.session, world.root.byRank, { limit: 2 }, { filter: (item) => item.rank >= 50, scan: 10 });
    assert.deepEqual(names(query.items), []);
    assert.equal(query.more, true, "not all was examined");
    const wide = world.fountain.query(world.session, world.root.byRank, { limit: 2 }, { filter: (item) => item.rank >= 50, scan: 100 });
    assert.deepEqual(names(wide.items), ["item50", "item51"]);
  });

  it("read as their user: a member leaves when the right to read it is taken away (Q5)", function () {
    const world = started(5);
    const query = world.fountain.call(world.session, "top", [3]);
    world.well.atomic(() => { world.root.items[1].owner = world.bob; });
    assert.deepEqual(names(query.items), ["item0", "item2", "item3"]);
    world.well.atomic(() => { world.root.items[1].owner = world.ann; });
    assert.deepEqual(names(query.items), ["item0", "item1", "item2"]);
  });

  it("filter, and give keys when asked (section 2)", function () {
    const world = started(30);
    const query = world.fountain.call(world.session, "named", ["item2", 5]);
    assert.deepEqual(names(query.items), ["item2", "item20", "item21", "item22", "item23"]);
    assert.deepEqual([...query.keys], [2, 20, 21, 22, 23]);
    world.well.atomic(() => { world.root.items[22].name = "other"; }); // a field the filter read
    assert.deepEqual(names(query.items), ["item2", "item20", "item21", "item23", "item24"]);
  });

  it("are paged by the client of their session, by writing the range, also through equal keys (Q7)", function () {
    const world = started(23, (i) => Math.floor(i / 7)); // runs of seven equal keys
    const query = world.fountain.call(world.session, "top", [5]);
    world.fountain.subscribe(world.session, query, "query"); // a client writes only what it holds
    const seen = [...names(query.items)];
    while (query.more) {
      world.fountain.as(world.session, () => { query.pageAfter = query.end; });
      seen.push(...names(query.items));
    }
    assert.deepEqual(seen, names(world.root.byRank.members()), "each item once, in order");
    // Back: the page that ends before the first item.
    world.fountain.as(world.session, () => { query.pageBefore = query.start; query.pageAfter = null; });
    assert.deepEqual(names(query.items), names(world.root.byRank.members()).slice(15, 20));
    // Within bounds, back and forth: the cursors leave the range's own bounds as they are.
    const bounded = world.fountain.call(world.session, "between", [1, 2, 4]); // items 7 to 20
    world.fountain.subscribe(world.session, bounded, "query");
    const inRange = names(world.root.byRank.members()).slice(7, 21);
    const page = (cursor) => world.fountain.as(world.session, () => {
      if (cursor === "next") { bounded.pageAfter = bounded.end; bounded.pageBefore = null; }
      else { bounded.pageBefore = bounded.start; bounded.pageAfter = null; }
    });
    assert.deepEqual(names(bounded.items), inRange.slice(0, 4));
    page("next");
    page("next");
    assert.deepEqual(names(bounded.items), inRange.slice(8, 12));
    page("back");
    assert.deepEqual(names(bounded.items), inRange.slice(4, 8));
    page("next");
    page("next");
    assert.deepEqual(names(bounded.items), inRange.slice(12, 14), "the last page, within the upper bound");
    assert.equal(bounded.more, false);
    // A reversed query pages from the end.
    const reversed = world.fountain.query(world.session, world.root.byRank, { limit: 6, reverse: true });
    world.fountain.subscribe(world.session, reversed, "query");
    const backwardsAll = names(world.root.byRank.members()).reverse();
    world.fountain.as(world.session, () => { reversed.pageAfter = reversed.end; });
    assert.deepEqual(names(reversed.items), backwardsAll.slice(6, 12));
    world.fountain.as(world.session, () => { reversed.pageBefore = reversed.start; reversed.pageAfter = null; });
    assert.deepEqual(names(reversed.items), backwardsAll.slice(0, 6));
    // What may not be written: other fields, a limit above the largest, another session's query.
    assert.throws(() => world.fountain.as(world.session, () => { query.more = false; }), /may not write/);
    assert.throws(() => world.fountain.as(world.session, () => { query.limit = 1000; }), /may not write/);
    const other = world.fountain.sessionFor(world.bob);
    world.fountain.give(other, query);
    assert.throws(() => world.fountain.as(other, () => { query.limit = 2; }), /may not write|holds/);
  });

  it("live while a subscription holds them, and stop when the last is released (Q8)", function () {
    const world = started(10);
    const query = world.fountain.call(world.session, "top", [3]);
    const watched = world.fountain.queries.watched;
    assert.ok(watched > 0);
    const subscription = world.fountain.subscribe(world.session, query, "query");
    const held = world.fountain.clientView(world.session);
    assert.ok(held.has(id(query)) && held.has(id(world.root.items[0])), "the query and its items are held");
    subscription.release();
    assert.equal(world.fountain.queries.isLive(query), false);
    assert.equal(world.fountain.queries.watched, 0);
    world.well.atomic(() => { world.root.items[5].rank = -1; });
    assert.deepEqual(names(query.items), ["item0", "item1", "item2"], "a stopped query is not computed");
  });

  it("keep their result when the filter throws, and say what was thrown, if it is meant for clients (Q9)", function () {
    const world = started(10);
    const logged = [];
    world.fountain.onError = (error, { what, query }) => logged.push([error.message, what, query !== undefined]);
    const query = world.fountain.query(world.session, world.root.byRank, { limit: 3 }, { filter: (item) => {
      if (item.name === "boom") throw new RemoteError("Cannot filter this one.");
      if (item.name === "internal") throw new Error("A secret of the server's.");
      return true;
    } });
    world.well.atomic(() => { world.root.items[0].name = "boom"; });
    assert.equal(world.root.items[0].name, "boom", "the transaction was stored");
    assert.equal(query.error, "Cannot filter this one.");
    assert.deepEqual(names(query.items), ["item0", "item1", "item2"].map((name, i) => (i === 0 ? "boom" : name)));
    world.well.atomic(() => { world.root.items[0].name = "internal"; });
    assert.equal(query.error, "The query could not be computed.", "an error not meant for clients is not told (protocol M3)");
    assert.deepEqual(logged.at(-1), ["A secret of the server's.", "a query could not be computed", true], "but given to the server's onError");
    assert.ok(logged.every(([message]) => message !== "Cannot filter this one."), "what clients are told is not");
    world.well.atomic(() => { world.root.items[0].name = "fine"; });
    assert.equal(query.error, null);
  });

  it("are delivered to a client as a selection, the new order with the change that caused it (Q6)", function () {
    const world = started(10);
    const client = newClient();
    const channel = link(world, client);
    pump([channel]);
    signIn(channel, "ann", "a");
    let queryId = null;
    client.call("top", [3], (error, value) => { queryId = value.$ref; });
    pump([channel]);
    client.subscribe(1, "query", queryId);
    pump([channel]);
    const itemsOf = () => {
      const record = client.objects.get(queryId);
      const array = client.objects.get(record.items.$ref);
      return array.$elements.map((element) => client.objects.get(element.$ref).name);
    };
    assert.deepEqual(itemsOf(), ["item0", "item1", "item2"]);
    const commitsBefore = client.commits.length;
    world.well.atomic(() => { world.root.items[8].rank = -1; });
    pump([channel]);
    assert.equal(client.commits.length, commitsBefore + 1, "one delivery");
    assert.deepEqual(itemsOf(), ["item8", "item0", "item1"]);
    // The client pages, by writing the range.
    client.transaction((tx) => tx.set(queryId, { pageAfter: client.objects.get(queryId).end }));
    pump([channel]);
    assert.deepEqual(itemsOf(), ["item2", "item3", "item4"]);
    assert.deepEqual(client.refusals, []);
    assert.deepEqual(client.unresolved(), []);
  });

  it("are what a query computed from nothing gives, after every step of random work (Q10)", function () {
    for (const seed of [1, 2, 3]) {
      const next = random(seed);
      const world = started(40, (i) => Math.floor(next() * 20));
      const order = new Map(); // item → when it was last added, as the index orders equal keys
      let added = 0;
      for (const item of world.root.items) order.set(item, added++); // added in this order, as their sequence numbers say
      const queries = [];
      const makeQuery = () => {
        const limit = 1 + Math.floor(next() * 8);
        const filtered = next() < 0.3;
        const from = next() < 0.5 ? Math.floor(next() * 20) : null;
        const range = from === null ? { limit } : { from, limit };
        const query = world.fountain.query(world.session, world.root.byRank, range, filtered ? { filter: (item) => item.name.length % 2 === 0 } : {});
        world.fountain.subscribe(world.session, query, "query");
        queries.push({ query, filtered });
      };
      for (let i = 0; i < 4; i++) makeQuery();
      const expected = ({ query, filtered }) => {
        const members = world.root.items.filter((item) => world.root.byRank.has(item))
          .filter((item) => (query.pageAfter !== null ? (item.rank > query.pageAfter.key || (item.rank === query.pageAfter.key && order.get(item) > query.pageAfter.sequence)) : query.from === null || item.rank >= query.from))
          .filter((item) => !filtered || item.name.length % 2 === 0)
          .filter((item) => item.owner === null || item.owner === world.ann)
          .sort((a, b) => a.rank - b.rank || order.get(a) - order.get(b));
        return names(members.slice(0, query.limit));
      };
      for (let step = 0; step < 300; step++) {
        const items = world.root.items;
        const item = items[Math.floor(next() * items.length)];
        const choice = next();
        world.well.atomic(() => {
          if (choice < 0.4) item.rank = Math.floor(next() * 20);
          else if (choice < 0.5) item.name = item.name + "x";
          else if (choice < 0.6) item.owner = next() < 0.5 ? null : (next() < 0.5 ? world.ann : world.bob);
          else if (choice < 0.7) {
            if (world.root.byRank.delete(item)) order.delete(item);
            else { world.root.byRank.add(item); order.set(item, added++); }
          } else if (choice < 0.8) {
            const fresh = new QItem("n" + step, Math.floor(next() * 20));
            items.push(fresh);
            world.root.byRank.add(fresh);
            order.set(fresh, added++);
          }
        });
        if (choice >= 0.8 && choice < 0.9) {
          const { query } = queries[Math.floor(next() * queries.length)];
          world.fountain.as(world.session, () => {
            if (query.end !== null && next() < 0.7) query.pageAfter = query.end;
            else { query.pageAfter = null; query.limit = 1 + Math.floor(next() * 8); }
          });
        } else if (choice >= 0.9 && next() < 0.3) {
          makeQuery();
        }
        const held = world.fountain.clientView(world.session);
        for (const entry of queries) {
          assert.deepEqual(names(entry.query.items), expected(entry), "seed " + seed + ", step " + step);
          assert.equal(entry.query.error, null);
          // What the result holds, the session holds: its selection follows it (Q6).
          for (const item of entry.query.items) assert.ok(held.has(id(item)), "held: " + item.name + ", seed " + seed + ", step " + step);
        }
      }
    }
  });
});
