import assert from "node:assert/strict";
import { Database, ROOT, PINS_FIELD } from "../Database.js";
import { MemoryStore } from "../store/MemoryStore.js";
import { ref, weak } from "../model.js";
import { reachableFromRoot, checkIntegrity } from "../oracle.js";

// The interface upward (documents/backlog.md): volatile roots, commit numbers, the commit that
// last changed each object, notification after reclaim, and the collector's backlog.

function setup(store = new MemoryStore()) {
  const reclaimed = [];
  const db = new Database({
    store,
    onReclaimed: (ids) => {
      // Called after the step has committed: the objects are gone from committed state.
      for (const id of ids) assert.equal(db.get(id), undefined, `${id} is reported reclaimed but still stored`);
      reclaimed.push(...ids);
    },
  });
  return { db, reclaimed };
}

function collectAll(db) {
  db.collector.run(Infinity, { flush: true });
}

function assertIntegrity(db) {
  const problems = checkIntegrity(db.store);
  assert.deepEqual(problems, []);
}

describe("volatile roots (pin, unpin)", function () {

  it("keeps a pinned object, and what it refers to, though nothing else refers to it", function () {
    const { db, reclaimed } = setup();
    let document, chapter;
    db.transaction((tx) => {
      chapter = tx.create({ title: "One" });
      document = tx.create({ chapter: ref(chapter) });
      tx.set(ROOT, "document", ref(document));
    });
    db.transaction((tx) => {
      tx.pin(document);
      tx.delete(ROOT, "document");
    });
    collectAll(db);
    assert.ok(db.get(document) && db.get(chapter), "pinned and kept");
    assert.deepEqual(reclaimed, []);
    assertIntegrity(db);

    db.transaction((tx) => tx.unpin(document));
    collectAll(db);
    assert.equal(db.get(document), undefined);
    assert.equal(db.get(chapter), undefined);
    assert.deepEqual(new Set(reclaimed), new Set([document, chapter]));
    assertIntegrity(db);
  });

  it("can be linked in again after being pinned, and unpinned without loss", function () {
    const { db } = setup();
    let item;
    db.transaction((tx) => {
      item = tx.create({});
      tx.set(ROOT, "here", ref(item));
    });
    db.transaction((tx) => { tx.pin(item); tx.delete(ROOT, "here"); });
    collectAll(db);
    db.transaction((tx) => { tx.set(ROOT, "there", ref(item)); tx.unpin(item); });
    collectAll(db);
    assert.ok(db.get(item));
    assert.ok(reachableFromRoot(db.store).has(item));
    assertIntegrity(db);
  });

  it("pinning twice and unpinning what is not pinned do nothing", function () {
    const { db } = setup();
    let item;
    db.transaction((tx) => { item = tx.create({}); tx.set(ROOT, "item", ref(item)); });
    db.transaction((tx) => {
      assert.equal(tx.isPinned(item), false);
      tx.unpin(item);
      tx.pin(item);
      tx.pin(item);
      assert.equal(tx.isPinned(item), true);
    });
    db.transaction((tx) => { tx.unpin(item); assert.equal(tx.isPinned(item), false); });
    assertIntegrity(db);
  });

  it("refuses to pin what does not exist", function () {
    const { db } = setup();
    assert.throws(() => db.transaction((tx) => tx.pin("n999")), /No object n999/);
  });

  it("ends when the database is opened again", function () {
    const store = new MemoryStore();
    const first = setup(store);
    let item;
    first.db.transaction((tx) => { item = tx.create({}); tx.set(ROOT, "item", ref(item)); });
    first.db.transaction((tx) => { tx.pin(item); tx.delete(ROOT, "item"); });
    collectAll(first.db);
    assert.ok(first.db.get(item));

    const second = setup(store); // a new process
    second.db.transaction((tx) => assert.equal(tx.isPinned(item), false));
    collectAll(second.db);
    assert.equal(second.db.get(item), undefined);
    assertIntegrity(second.db);
  });

  it("hides ROOT's pins field from the layer above, and keeps it from being written", function () {
    const { db } = setup();
    let item;
    db.transaction((tx) => { item = tx.create({}); tx.set(ROOT, "item", ref(item)); tx.pin(item); });
    assert.equal(db.get(ROOT)[PINS_FIELD], undefined);
    db.transaction((tx) => {
      assert.equal(tx.get(ROOT)[PINS_FIELD], undefined);
      assert.throws(() => tx.set(ROOT, PINS_FIELD, 1), /Aquifer/);
      assert.throws(() => tx.delete(ROOT, PINS_FIELD), /Aquifer/);
      assert.throws(() => tx.replace(ROOT, { [PINS_FIELD]: 1 }), /Aquifer/);
      tx.replace(ROOT, { item: ref(item) });
      assert.equal(tx.isPinned(item), true, "replace() keeps the pins");
    });
    assertIntegrity(db);
  });

  it("spreads many pins over buckets", function () {
    const { db } = setup();
    const ids = [];
    db.transaction((tx) => {
      for (let i = 0; i < 500; i++) ids.push(tx.create({ i }));
      const list = tx.create({});
      tx.set(ROOT, "list", ref(list));
      ids.forEach((id, i) => tx.set(list, "k" + i, ref(id)));
    });
    db.transaction((tx) => { for (const id of ids) tx.pin(id); tx.delete(ROOT, "list"); });
    collectAll(db);
    assert.ok(ids.every((id) => db.get(id)));
    // Groups of buckets under the pins object: each bucket holds few.
    const read = (id) => db.store.get("o/" + id);
    const pins = read(read(ROOT)[PINS_FIELD].$ref);
    const buckets = Object.values(pins).flatMap((group) => Object.values(read(group.$ref)));
    const largest = Math.max(...buckets.map((bucket) => Object.keys(read(bucket.$ref)).length));
    assert.ok(largest < 30, `the largest bucket holds ${largest} pins`);
    db.transaction((tx) => { for (const id of ids) tx.unpin(id); });
    collectAll(db);
    assert.ok(ids.every((id) => db.get(id) === undefined));
    assertIntegrity(db);
  });
});

describe("several writes to one object in a transaction", function () {

  it("patches fields in one write, deleting those given as undefined", function () {
    const { db } = setup();
    let item;
    db.transaction((tx) => {
      item = tx.create({});
      tx.replace(item, { name: "a", size: 1, gone: true });
      tx.set(ROOT, "item", ref(item));
    });
    db.transaction((tx) => tx.patch(item, { size: 2, gone: undefined, added: "x" }));
    assert.deepEqual(db.get(item), { name: "a", size: 2, added: "x" });
    assert.throws(() => db.transaction((tx) => tx.patch(ROOT, { [PINS_FIELD]: 1 })), /Aquifer's/);
  });

  it("takes each write from the one before, keeps the caller's record as it was, and sees the references of the last", function () {
    const { db } = setup();
    let first, second, holder;
    const given = { name: "holder" };
    db.transaction((tx) => {
      first = tx.create({ n: 1 });
      second = tx.create({ n: 2 });
      holder = tx.create({});
      tx.replace(holder, given);
      tx.set(holder, "child", ref(first)); // on top of what replace wrote
      tx.set(holder, "child", ref(second)); // and again: only the last reference counts
      tx.delete(holder, "name");
      tx.set(ROOT, "holder", ref(holder));
    });
    assert.deepEqual(given, { name: "holder" }, "the record given to replace is not changed by later writes");
    assert.deepEqual(db.get(holder), { child: ref(second) });
    assert.equal(db.get(first), undefined, "what was referred to for a while was never linked in");
    assert.ok(db.get(second));
    // A reference removed and another added, in two writes of one transaction.
    let third;
    db.transaction((tx) => {
      third = tx.create({ n: 3 });
      tx.delete(holder, "child");
      tx.set(holder, "other", ref(third));
    });
    collectAll(db);
    assert.equal(db.get(second), undefined);
    assert.ok(db.get(third));
    assertIntegrity(db);
  });

  it("counts the references written, though the caller changes its object afterwards", function () {
    const { db } = setup();
    let holder, x, y;
    db.transaction((tx) => {
      x = tx.create({ name: "x" });
      y = tx.create({ name: "y" });
      holder = tx.create({ a: ref(x) });
      tx.set(ROOT, "holder", ref(holder));
      tx.set(ROOT, "y", ref(y));
    });
    db.transaction((tx) => {
      const fields = { a: ref(x), list: [ref(x)] };
      tx.replace(holder, fields);
      fields.a = ref(y); // the caller uses its object again
      fields.list.push(ref(y));
    });
    collectAll(db);
    assert.deepEqual(db.get(holder), { a: ref(x), list: [ref(x)] });
    assert.ok(db.get(x), "what the stored record refers to is kept");
    assert.deepEqual(checkIntegrity(db.store, { quiescent: true }), []);
    assert.equal(db.objectIds().length, reachableFromRoot(db.store).size);
  });
});

describe("objects being reclaimed", function () {

  it("can be neither read nor written, and have no last change", function () {
    const options = { reclaimBudget: 1, stepBudget: 2, regionCap: 6, clusterCap: 4, deferral: 1 };
    const db = new Database({ options });
    const all = [];
    db.transaction((tx) => {
      const make = (depth) => {
        const kids = [];
        if (depth > 0) for (let i = 0; i < 3; i++) kids.push(ref(make(depth - 1)));
        const id = tx.create({ kids });
        all.push(id);
        return id;
      };
      tx.set(ROOT, "doc", ref(make(3)));
    });
    collectAll(db);
    db.transaction((tx) => tx.delete(ROOT, "doc"));
    // Step until a stored object with children is dead: its cohort is deleted over several steps.
    let dead;
    for (let i = 0; i < 2000 && !dead; i++) {
      db.collector.run(1, { flush: true });
      dead = all.find((id) => db.isDead(id) && db.store.get("o/" + id).kids.length > 0);
    }
    assert.ok(dead, "a cohort was being deleted");
    assert.equal(db.lastChanged(dead), undefined);
    db.transaction((tx) => {
      assert.equal(tx.exists(dead), false);
      assert.throws(() => tx.get(dead), /No object/);
      assert.throws(() => tx.lastChanged(dead), /No object/);
    });
    // Removing its references would take apart a cluster suspended in the cohort being deleted.
    assert.throws(() => db.transaction((tx) => tx.set(dead, "kids", [])), /No object/);
    assert.throws(() => db.transaction((tx) => tx.replace(dead, {})), /No object/);
    assertIntegrity(db);
    collectAll(db);
    assert.deepEqual(checkIntegrity(db.store, { quiescent: true }), []);
    assert.equal(db.objectIds().length, 1);
  });
});

describe("commit numbers, and the commit that last changed an object", function () {

  it("numbers every application transaction, in order", function () {
    const { db } = setup();
    const start = db.commit();
    let first, second;
    db.transaction((tx) => { tx.set(ROOT, "a", 1); first = tx; });
    db.transaction((tx) => { tx.set(ROOT, "a", 2); second = tx; });
    assert.equal(first.commit, start + 1);
    assert.equal(second.commit, start + 2);
    assert.equal(db.lastCommit, start + 2);
    assert.equal(db.commit(), start + 2);
  });

  it("does not number collector steps", function () {
    const { db } = setup();
    let item;
    db.transaction((tx) => { item = tx.create({}); tx.set(ROOT, "item", ref(item)); });
    db.transaction((tx) => tx.delete(ROOT, "item"));
    const before = db.commit();
    collectAll(db);
    assert.equal(db.commit(), before);
  });

  it("records, for each object, the commit that last changed it", function () {
    const { db } = setup();
    let a, b, created;
    db.transaction((tx) => {
      a = tx.create({ n: 1 });
      b = tx.create({ n: 1 });
      tx.set(ROOT, "a", ref(a));
      tx.set(ROOT, "b", ref(b));
      created = tx.commit;
    });
    created = db.lastCommit;
    assert.equal(db.lastChanged(a), created);
    assert.equal(db.lastChanged(b), created);
    db.transaction((tx) => tx.set(a, "n", 2));
    assert.equal(db.lastChanged(a), db.lastCommit);
    assert.equal(db.lastChanged(b), created, "an object that was not written keeps its commit");
    db.transaction((tx) => assert.equal(tx.lastChanged(b), created));
    assert.equal(db.lastChanged("n999"), undefined);
    assertIntegrity(db);
  });

  it("forgets it when the object is reclaimed", function () {
    const { db } = setup();
    let item;
    db.transaction((tx) => { item = tx.create({}); tx.set(ROOT, "item", ref(item)); });
    db.transaction((tx) => tx.delete(ROOT, "item"));
    collectAll(db);
    assert.equal(db.store.get("v/" + item), undefined);
    assertIntegrity(db);
  });

  it("does not record it for a new object that was never linked in", function () {
    const { db } = setup();
    let orphan;
    db.transaction((tx) => { orphan = tx.create({}); });
    assert.equal(db.get(orphan), undefined);
    assert.equal(db.store.get("v/" + orphan), undefined);
  });
});

describe("onReclaimed, and the collector's backlog", function () {

  it("is told what was reclaimed, after the step has committed, including weak targets", function () {
    const { db, reclaimed } = setup();
    let target, holder;
    db.transaction((tx) => {
      target = tx.create({});
      holder = tx.create({ loose: weak(target) });
      tx.set(ROOT, "target", ref(target));
      tx.set(ROOT, "holder", ref(holder));
    });
    db.transaction((tx) => tx.delete(ROOT, "target"));
    collectAll(db);
    assert.deepEqual(reclaimed, [target]);
    assert.equal(db.get(holder).loose.$weak, target, "the weak reference dangles, as it may");
  });

  it("reports pending work, and nothing when idle", function () {
    const { db } = setup();
    assert.deepEqual(db.collector.backlog(), { cohorts: 0, items: 0, structureTasks: 0, scrubs: 0, deferrals: 0, sweep: null });
    const ids = [];
    db.transaction((tx) => {
      const list = tx.create({});
      tx.set(ROOT, "list", ref(list));
      for (let i = 0; i < 50; i++) { const id = tx.create({}); ids.push(id); tx.set(list, "k" + i, ref(id)); }
    });
    db.transaction((tx) => tx.delete(ROOT, "list"));
    const busy = db.collector.backlog();
    assert.ok(busy.cohorts + busy.items + busy.structureTasks + busy.deferrals > 0, JSON.stringify(busy));
    collectAll(db);
    const idle = db.collector.backlog();
    assert.equal(idle.cohorts + idle.items + idle.deferrals, 0, JSON.stringify(idle));
  });
});

describe("reading many objects in one call", function () {

  it("gives the fields of each object that exists, and leaves out the others", function () {
    const { db } = setup();
    let a, b;
    db.transaction((tx) => {
      a = tx.create({ name: "a" });
      b = tx.create({ name: "b", other: ref(a) });
      tx.set(ROOT, "a", ref(a));
      tx.set(ROOT, "b", ref(b));
    });
    const records = db.getMany([a, b, "no-such-object", a, ROOT]);
    assert.deepEqual([...records.keys()], [a, b, ROOT]);
    assert.deepEqual(records.get(a), db.get(a));
    assert.deepEqual(records.get(b), db.get(b));
    assert.equal(records.get(ROOT)[PINS_FIELD], undefined, "the root's reserved field is left out, as by get");
  });
});

describe("tombstones", function () {

  it("are written as an object is reclaimed, with what the hook kept, and stay until cleared", function () {
    const store = new MemoryStore();
    const asked = [];
    const db = new Database({
      store,
      tombstone: (id, fields) => {
        asked.push(id);
        return fields.path === undefined ? undefined : { path: fields.path };
      },
    });
    let folder, plain, inner;
    db.transaction((tx) => {
      inner = tx.create({ path: "a/b" });
      folder = tx.create({ path: "a", inner: ref(inner) });
      plain = tx.create({ name: "no path" });
      tx.set(ROOT, "folder", ref(folder));
      tx.set(ROOT, "plain", ref(plain));
    });
    assert.deepEqual(db.tombstones(), []);
    db.transaction((tx) => {
      tx.delete(ROOT, "folder");
      tx.delete(ROOT, "plain");
    });
    collectAll(db);
    assert.deepEqual(asked.sort(), [folder, inner, plain].sort(), "asked about every reclaimed object");
    assert.deepEqual(db.tombstones().map(({ id, value }) => [id, value.path]).sort(), [[folder, "a"], [inner, "a/b"]].sort());
    assert.equal(db.get(folder), undefined);
    assert.equal(db.hasTombstones(), true);
    assert.equal(db.tombstoneCount(), 2);
    assertIntegrity(db);

    // They are in the store: a database opened on it again still has them.
    const again = new Database({ store });
    assert.equal(again.tombstones(1).length, 1);
    again.clearTombstone(folder);
    again.clearTombstone(inner);
    assert.deepEqual(again.tombstones(), []);
    assert.equal(again.hasTombstones(), false);
  });

  it("are written for the objects of a region reclaimed whole", function () {
    const paths = [];
    const db = new Database({ tombstone: (id, fields) => (fields.path ? fields.path : undefined), options: { regionCap: 6 } });
    let top;
    db.transaction((tx) => {
      top = tx.create({ path: "top" });
      tx.set(ROOT, "top", ref(top));
      for (let i = 0; i < 30; i++) {
        const child = tx.create({ path: "c" + i });
        tx.set(top, "c" + i, ref(child));
        for (let j = 0; j < 3; j++) tx.set(child, "g" + j, ref(tx.create({ path: "c" + i + "/g" + j })));
      }
    });
    collectAll(db);
    db.transaction((tx) => tx.delete(ROOT, "top"));
    collectAll(db);
    for (const { value } of db.tombstones()) paths.push(value);
    assert.equal(paths.length, 1 + 30 + 90, "one for every object that had a path");
    assert.ok(db.collector.stats.regionsReclaimed > 0, "some were reclaimed as whole regions");
    assertIntegrity(db);
  });
});

describe("the edge index in two orders", function () {

  it("is given to a store made before it had the second order, when the store is opened (Y2)", function () {
    const store = new MemoryStore();
    const db = new Database({ store, options: { regionCap: 6 } });
    db.transaction((tx) => {
      const shared = tx.create({ name: "shared" });
      for (let i = 0; i < 20; i++) tx.set(ROOT, "f" + i, ref(tx.create({ i, shared: ref(shared) })));
    });
    collectAll(db);
    const reverse = store.keys("Y/").length;
    assert.ok(reverse > 20);
    // As a store made before: no second order.
    for (const key of store.keys("Y/")) store.deleteCommitted(key);
    store.deleteCommitted("meta/reverseEdgeIndex");
    assert.ok(checkIntegrity(store).some((problem) => problem.startsWith("Y2")), "the oracle sees it missing");
    new Database({ store });
    assert.equal(store.keys("Y/").length, reverse);
    assert.equal(store.get("meta/reverseEdgeIndex"), true);
    assertIntegrity({ store });
  });
});

describe("lazy pins (H2)", function () {

  /** A database whose layer above holds the ids in `held`. */
  function heldSetup(options = {}) {
    const held = new Set();
    const reclaimed = [];
    const db = new Database({ isHeld: (id) => held.has(id), onReclaimed: (ids) => reclaimed.push(...ids), options });
    return { db, held, reclaimed };
  }

  /** ROOT.doc → a document of `sections` sections of `paragraphs` paragraphs. */
  function document(db, sections, paragraphs) {
    const ids = { doc: null, paragraphs: [] };
    db.transaction((tx) => {
      const list = [];
      for (let s = 0; s < sections; s++) {
        const items = [];
        for (let p = 0; p < paragraphs; p++) {
          const id = tx.create({ text: `${s}.${p}` });
          ids.paragraphs.push(id);
          items.push(ref(id));
        }
        list.push(ref(tx.create({ items })));
      }
      ids.doc = tx.create({ sections: list });
      tx.set(ROOT, "doc", ref(ids.doc));
    });
    return ids;
  }

  it("writes nothing for what is held and stays reachable", function () {
    const { db, held } = heldSetup();
    const ids = document(db, 3, 4);
    for (const id of ids.paragraphs) held.add(id);
    collectAll(db);
    assert.equal(db.get(ROOT)[PINS_FIELD], undefined);
    assert.equal(db.store.get("o/" + ROOT)[PINS_FIELD], undefined, "no pins object was made");
    assertIntegrity(db);
  });

  it("keeps a held object of a removed document, and lets it go when it is released", function () {
    const { db, held, reclaimed } = heldSetup({ deferral: 0 });
    const ids = document(db, 3, 4);
    const kept = ids.paragraphs[5];
    held.add(kept);
    db.transaction((tx) => tx.delete(ROOT, "doc"));
    collectAll(db);
    assert.ok(db.get(kept), "the held paragraph is still there");
    assert.ok(!db.get(ids.doc) && reclaimed.includes(ids.doc), "the rest of the document is reclaimed");
    assert.equal(ids.paragraphs.filter((id) => db.get(id)).length, 1);
    assert.ok(db.lazyPins.has(kept), "pinned when it would have been reclaimed");
    assertIntegrity(db);
    held.delete(kept);
    db.released(kept);
    db.releaseNow();
    collectAll(db);
    assert.ok(!db.get(kept), "reclaimed once it is no longer held");
    assert.equal(db.lazyPins.size, 0);
    assertIntegrity(db);
  });

  it("keeps a held object of a cohort that round robin reaches while due cuts are half resolved", function () {
    // A quiet step (flush) resolves part of a transaction's cuts before they are due; the busy
    // steps after it find none due, and reach the cohort they started by round robin.
    const { db, held, reclaimed } = heldSetup();
    const ids = [];
    db.transaction((tx) => {
      for (let i = 0; i < 25; i++) {
        ids.push(tx.create({ i }));
        tx.set(ROOT, "f" + i, ref(ids[i]));
      }
    });
    collectAll(db);
    const kept = ids[0];
    held.add(kept);
    db.transaction((tx) => { for (let i = 0; i < 25; i++) tx.delete(ROOT, "f" + i); });
    db.collector.run(1, { flush: true });
    for (let i = 0; i < 20; i++) db.collector.run(1);
    assert.ok(!reclaimed.includes(kept), "the held object was not reclaimed");
    assert.ok(db.get(kept));
    collectAll(db);
    assert.ok(db.get(kept), "pinned instead");
    assert.equal(ids.filter((id) => db.get(id)).length, 1, "the rest is reclaimed");
    assertIntegrity(db);
  });

  it("keeps held objects inside regions that are suspended and reclaimed whole", function () {
    const { db, held } = heldSetup({ deferral: 0, regionCap: 12 });
    const ids = document(db, 8, 6);
    collectAll(db);
    const kept = [ids.paragraphs[3], ids.paragraphs[30]];
    for (const id of kept) held.add(id);
    const before = db.collector.stats.suspended;
    db.transaction((tx) => tx.delete(ROOT, "doc"));
    collectAll(db);
    assert.ok(db.collector.stats.suspended > before, "regions were suspended");
    for (const id of kept) assert.ok(db.get(id), `held ${id} is kept`);
    assert.equal(ids.paragraphs.filter((id) => db.get(id)).length, 2, "and nothing else of the document");
    assertIntegrity(db);
  });

  it("keeps a held object that is cut directly, with cuts not deferred", function () {
    const { db, held } = heldSetup({ deferCuts: false });
    let note;
    db.transaction((tx) => {
      note = tx.create({ text: "held" });
      tx.set(ROOT, "note", ref(note));
    });
    held.add(note);
    db.transaction((tx) => tx.delete(ROOT, "note"));
    collectAll(db);
    assert.ok(db.get(note));
    assertIntegrity(db);
  });

  it("leaves the application's own pin of an object pinned lazily when the hold ends", function () {
    const { db, held } = heldSetup({ deferral: 0 });
    let note;
    db.transaction((tx) => {
      note = tx.create({ text: "held" });
      tx.set(ROOT, "note", ref(note));
    });
    held.add(note);
    db.transaction((tx) => tx.delete(ROOT, "note"));
    collectAll(db);
    assert.ok(db.lazyPins.has(note), "pinned lazily");
    db.transaction((tx) => tx.pin(note)); // pinned already: the pin becomes the application's
    held.delete(note);
    db.released(note);
    db.releaseNow();
    collectAll(db);
    assert.ok(db.get(note), "kept by the application's pin");
    db.transaction((tx) => assert.ok(tx.isPinned(note)));
    db.transaction((tx) => tx.unpin(note));
    collectAll(db);
    assert.equal(db.get(note), undefined);
    assertIntegrity(db);
  });

  it("unpins what was let go in a transaction after one that failed", function () {
    const { db, held } = heldSetup({ deferral: 0 });
    let note;
    db.transaction((tx) => {
      note = tx.create({ text: "held" });
      tx.set(ROOT, "note", ref(note));
    });
    held.add(note);
    db.transaction((tx) => tx.delete(ROOT, "note"));
    collectAll(db);
    held.delete(note);
    db.released(note);
    assert.throws(() => db.transaction((tx) => tx.set(ROOT, "bad", ref("nothing"))), /missing object/);
    assert.ok(db.pendingUnpins.has(note), "still to be unpinned");
    db.releaseNow();
    collectAll(db);
    assert.equal(db.get(note), undefined, "reclaimed, not kept until the database is opened again");
    assert.equal(db.lazyPins.size, 0);
    assertIntegrity(db);
  });
});

describe("what keeps an object alive (pathTo)", function () {
  it("gives a shortest path of strong references from ROOT, and null for what nothing keeps", function () {
    const { db } = setup();
    let shelf, book, note, loose;
    db.transaction((tx) => {
      book = tx.create({ title: "b" });
      shelf = tx.create({ books: [ref(book)] });
      note = tx.create({ about: weak(book) });
      loose = tx.create({ title: "loose" });
      tx.set(ROOT, "shelf", ref(shelf));
      tx.set(ROOT, "note", ref(note));
      tx.set(ROOT, "long", ref(tx.create({ next: ref(tx.create({ next: ref(book) })) })));
    });
    assert.deepEqual(db.pathTo(book), [{ id: ROOT, field: "shelf" }, { id: shelf, field: "books" }, { id: book }]);
    assert.deepEqual(db.pathTo(ROOT), [{ id: ROOT }]);
    assert.equal(db.pathTo(loose), null, "created, and referred to by nothing");
    assert.equal(db.pathTo("no-such-id"), null);
    db.transaction((tx) => tx.delete(ROOT, "shelf"));
    assert.equal(db.pathTo(book).length, 4, "the longer path, now that the short one is gone");
  });

  it("names the pins only when nothing else keeps the object", function () {
    const { db } = setup();
    let kept;
    db.transaction((tx) => {
      kept = tx.create({ title: "pinned" });
      tx.set(ROOT, "kept", ref(kept));
      tx.pin(kept);
    });
    assert.deepEqual(db.pathTo(kept), [{ id: ROOT, field: "kept" }, { id: kept }]);
    db.transaction((tx) => tx.delete(ROOT, "kept"));
    const path = db.pathTo(kept);
    assert.equal(path[0].field, PINS_FIELD);
    assert.equal(path[path.length - 1].id, kept);
  });
});

describe("content", function () {

  it("keeps bytes beside a record, which a read of the record does not bring", function () {
    const { db } = setup();
    const bytes = new Uint8Array([1, 2, 3, 250]);
    let cover;
    db.transaction((tx) => {
      cover = tx.create({ type: "image/jpeg" });
      tx.putContent(cover, bytes);
      tx.set(ROOT, "cover", ref(cover));
      assert.deepEqual([...tx.content(cover)], [1, 2, 3, 250], "read in the transaction that wrote it");
    });
    assert.deepEqual(db.get(cover), { type: "image/jpeg" });
    assert.deepEqual([...db.content(cover)], [1, 2, 3, 250]);
    assert.equal(db.content(ROOT), undefined, "an object without content");
    assert.equal(db.content("n999"), undefined, "no such object");
    // What is read is the caller's own: changing it changes nothing stored.
    db.content(cover)[0] = 9;
    assert.equal(db.content(cover)[0], 1);
    assertIntegrity(db);
  });

  it("refuses content that is not bytes, or of an object that does not exist", function () {
    const { db } = setup();
    assert.throws(() => db.transaction((tx) => tx.putContent(ROOT, "text")), /Uint8Array/);
    assert.throws(() => db.transaction((tx) => tx.putContent("n999", new Uint8Array(1))), /No object/);
  });

  it("deletes the content in the step that reclaims its object", function () {
    for (const regionCap of [undefined, 4]) {
      const store = new MemoryStore();
      const db = new Database({ store, options: regionCap === undefined ? {} : { regionCap } });
      const covers = [];
      db.transaction((tx) => {
        const shelf = tx.create({});
        for (let i = 0; i < 20; i++) {
          const cover = tx.create({ number: i });
          tx.putContent(cover, new Uint8Array(100).fill(i));
          tx.set(shelf, "cover" + i, ref(cover));
          covers.push(cover);
        }
        tx.set(ROOT, "shelf", ref(shelf));
      });
      assert.equal(store.keys("a/").length, 20);
      db.transaction((tx) => tx.delete(ROOT, "shelf"));
      collectAll(db);
      assert.equal(db.get(covers[0]), undefined);
      assert.deepEqual(store.keys("a/"), [], "no content is left of what was reclaimed");
      assertIntegrity(db);
    }
  });

  it("is reported by the oracle when it is left without its object", function () {
    const { db } = setup();
    db.store.transaction((tx) => tx.put("a/n999", new Uint8Array(1)));
    assert.ok(checkIntegrity(db.store).some((problem) => problem.startsWith("R7")));
  });
});
