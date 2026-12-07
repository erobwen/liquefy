import assert from "node:assert/strict";
import { Database, ROOT } from "../Database.js";
import { ref } from "../model.js";
import { reachableFromRoot, checkIntegrity } from "../oracle.js";
import { GcState } from "../gc/GcState.js";
import { MemoryStore } from "../store/MemoryStore.js";

/**
 * Bounds on what the collector costs. The fuzzer checks that it is right; these check that it
 * stays cheap in the cases that once were not (documents/backlog.md).
 */

/** Runs the collector to idle. Returns its number of steps and the most keys one step wrote. */
function collect(db) {
  let largest = 0;
  const stop = db.store.observe({ commit: (writes) => (largest = Math.max(largest, writes.length)) });
  const steps = db.collector.runUntilIdle();
  stop();
  assert.deepEqual(checkIntegrity(db.store, { quiescent: true }), []);
  assert.equal(db.objectIds().length, reachableFromRoot(db.store).size);
  return { steps, largest };
}

/** ROOT.library → documents of 5 paragraphs of 5 runs. Returns the document ids. */
function library(db, documents) {
  const docs = [];
  db.transaction((tx) => {
    for (let d = 0; d < documents; d++) {
      const paragraphs = [];
      for (let p = 0; p < 5; p++) {
        const runs = [];
        for (let r = 0; r < 5; r++) runs.push(ref(tx.create({ text: `${d}.${p}.${r}` })));
        paragraphs.push(ref(tx.create({ runs })));
      }
      docs.push(tx.create({ paragraphs }));
    }
    tx.set(ROOT, "library", ref(tx.create({ docs: docs.map(ref) })));
  });
  collect(db);
  return docs;
}

describe("Collector cost", () => {
  it("deletes an object with many leaf children in steps that follow the budget, not the count", () => {
    const db = new Database({ options: { deferral: 0, stepBudget: 100, reclaimBudget: 50 } });
    db.transaction((tx) => {
      const items = [];
      for (let i = 0; i < 1000; i++) items.push(ref(tx.create({ i })));
      tx.set(ROOT, "list", ref(tx.create({ items })));
    });
    collect(db);
    db.transaction((tx) => tx.delete(ROOT, "list"));
    const { steps, largest } = collect(db);
    assert.equal(db.objectIds().length, 1);
    assert.ok(steps <= 80, `${steps} steps for 1,000 leaves`);
    // The one big step deletes the list object itself, with its 1,000 edge keys: one object
    // with a thousand references is one unit (the design chunks big collections, §5.4).
    // Six keys per deleted object: its record, metadata, version (v/), region membership, edge
    // key and tree key. Two for each of the list's edges: the edge index in both orders (Y2).
    assert.ok(largest <= 100 * 6 + 2 * 1000, `the largest step wrote ${largest} keys, for a budget of 100 objects`);
  });

  it("does nothing after an edit that leaves its region within bounds", () => {
    const db = new Database({ options: { deferral: 0, regionCap: 100 } });
    const docs = library(db, 12);
    for (const doc of docs.slice(0, 4)) {
      db.transaction((tx) => tx.set(doc, "note", ref(tx.create({ text: "a note" }))));
      assert.equal(db.collector.step(), false, "no collector work");
    }
  });

  it("deletes a document as one suspended region: few steps, and no object marked singly", () => {
    const db = new Database({ options: { deferral: 0, regionCap: 100 } });
    const docs = library(db, 12);
    const before = { ...db.collector.stats };
    db.transaction((tx) => {
      const lib = tx.get(ROOT).library.$ref;
      tx.set(lib, "docs", tx.get(lib).docs.filter((doc) => doc.$ref !== docs[3]));
    });
    collect(db);
    const cohortSteps = (stats) => stats.expand + stats.mark + stats.check + stats.reclaim;
    const steps = cohortSteps(db.collector.stats) - cohortSteps(before);
    assert.ok(!db.get(docs[3]));
    assert.equal(db.collector.stats.reclaimed - before.reclaimed, 31);
    assert.equal(db.collector.stats.detached - before.detached, 0, "nothing was made unstable one by one");
    assert.ok(steps <= 3, `${steps} cohort steps for a 31-object document`);
  });

  it("reads nothing but the dead document's own region to delete it", () => {
    const db = new Database({ options: { deferral: 0, regionCap: 100 } });
    const docs = library(db, 12);
    const scanned = new Set();
    const stop = db.store.observe({ read: (key) => key.startsWith("y/") && scanned.add(key.split("/")[1]) });
    db.transaction((tx) => {
      const lib = tx.get(ROOT).library.$ref;
      tx.set(lib, "docs", tx.get(lib).docs.filter((doc) => doc.$ref !== docs[5]));
    });
    db.collector.runUntilIdle();
    stop();
    assert.ok(scanned.size <= 3, `edges of ${scanned.size} regions were read, of ${db.store.keys("r/").length}`);
  });
});

describe("Collector cost: cuts that come due together", () => {
  it("are resolved a budget at a step, and still start one cohort", () => {
    const db = new Database({ options: { deferral: 0, regionCap: 64, clusterCap: 8, deferralBudget: 50 } });
    let items;
    db.transaction((tx) => {
      items = [];
      for (let i = 0; i < 150; i++) items.push(tx.create({ i }));
      tx.set(ROOT, "list", ref(tx.create({ items: items.map(ref) })));
    });
    collect(db);
    // Cut every item from the list in one transaction: 150 cuts, due together.
    db.transaction((tx) => tx.set(tx.get(ROOT).list.$ref, "items", []));
    const deferralSteps = [];
    for (let step = 0; step < 100000 && db.collector.step({ flush: true }); step++) {
      const last = db.collector.lastStep;
      if (last && last.kind === "deferral") deferralSteps.push(last);
    }
    assert.ok(deferralSteps.length >= 3, "a budget a step: " + deferralSteps.length);
    assert.ok(deferralSteps.every((step) => step.ids.length <= 50));
    const cohorts = new Set(deferralSteps.map((step) => step.cohort).filter(Boolean));
    assert.equal(cohorts.size, 1, "one cohort for what was cut together: " + [...cohorts].join(", "));
    assert.deepEqual(checkIntegrity(db.store, { quiescent: true }), []);
    assert.equal(db.objectIds().length, reachableFromRoot(db.store).size);
  });
});

describe("Collector cost: a large cohort", () => {
  /**
   * Cuts a document of `leaves` leaves and 20 small subtrees, and collects it. Returns the keys
   * read by the steps that check, suspend and reclaim, those that read the worklists and the
   * members of the cohort.
   */
  function cohortReads(leaves) {
    const store = new MemoryStore();
    const db = new Database({ store });
    let doc;
    db.transaction((tx) => {
      doc = tx.create({ leaves: [], subs: [] });
      tx.set(ROOT, "doc", ref(doc));
    });
    for (let p = 0; p < leaves; p += 200) {
      db.transaction((tx) => {
        const list = [...tx.get(doc).leaves];
        for (let i = 0; i < 200 && p + i < leaves; i++) list.push(ref(tx.create({ i })));
        tx.set(doc, "leaves", list);
      });
    }
    for (let s = 0; s < 20; s++) {
      db.transaction((tx) => {
        const make = (depth) => {
          const kids = [];
          if (depth > 0) for (let i = 0; i < 4; i++) kids.push(ref(make(depth - 1)));
          return tx.create({ kids });
        };
        tx.set(doc, "subs", [...tx.get(doc).subs, ref(make(2))]);
      });
    }
    db.collector.runUntilIdle();
    db.transaction((tx) => tx.delete(ROOT, "doc"));
    let reads = 0;
    const stop = store.observe({ read: () => reads++ });
    let total = 0;
    while (!db.collector.isIdle()) {
      reads = 0;
      db.collector.step({ flush: true });
      const kind = db.collector.lastStep?.kind;
      if (kind === "check" || kind === "reclaim" || db.collector.lastStep?.suspended) total += reads;
    }
    stop();
    assert.deepEqual(checkIntegrity(db.store, { quiescent: true }), []);
    assert.equal(db.objectIds().length, 1);
    return total;
  }

  it("is checked, suspended and deleted with reads in proportion to its size", function () {
    this.timeout(60000);
    // Each check batch read the whole check list, each reclaim step every member left, and each
    // suspension both lists: four times the leaves read about four times as much again.
    const small = cohortReads(1000);
    const large = cohortReads(4000);
    assert.ok(large < small * 6, `${small} keys read for 1,000 leaves, ${large} for 4,000`);
  });
});

describe("Merging cohorts", () => {
  it("keeps the one with more work queued, and moves the worklists of the other", () => {
    const store = new MemoryStore();
    store.transaction((tx) => {
      const gc = new GcState(tx);
      const big = gc.newCohort();
      const small = gc.newCohort();
      for (let i = 0; i < 50; i++) gc.push(big, "check", "b" + i);
      gc.push(small, "check", "s");
      gc.push(small, "mark", "m");
      const writes = tx.writes.size;
      assert.equal(gc.merge(small, big), big, "the small one is absorbed, though it came first");
      assert.ok(tx.writes.size - writes < 10, "the big one's items were not moved");
      assert.equal(gc.findCohort(small), big);
      assert.deepEqual(gc.cohort(big).pending, { expand: 0, mark: 1, check: 51 });
      assert.deepEqual(gc.queued(big, "mark"), ["m"]);
      assert.equal(gc.queued(small, "check").length, 0);
    });
  });
});
