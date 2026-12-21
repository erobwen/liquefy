import assert from "node:assert/strict";
import { Database, ROOT } from "../Database.js";
import { ref } from "../model.js";
import { reachableFromRoot, checkIntegrity } from "../oracle.js";
import { random } from "../fuzz/fuzz.js";

function setup(options = {}) {
  let db;
  db = new Database({
    options: { deferral: 0, regionCap: 30, clusterCap: 8, sweepInterval: 20, ...options },
    onReclaim: (ids) => {
      const reachable = reachableFromRoot(db.store);
      for (const id of ids) assert.ok(!reachable.has(id), `reclaimed reachable object ${id}`);
    },
  });
  return db;
}

function settle(db) {
  db.collector.runUntilIdle();
  assert.deepEqual(checkIntegrity(db.store, { quiescent: true }), []);
}

/** ROOT → a library of documents of paragraphs. Returns the paragraphs. */
function library(db, documents = 40) {
  const paragraphs = [];
  db.transaction((tx) => {
    const docs = [];
    for (let d = 0; d < documents; d++) {
      const own = [];
      for (let p = 0; p < 6; p++) {
        const id = tx.create({ text: `${d}.${p}` });
        own.push(ref(id));
        paragraphs.push(id);
      }
      docs.push(ref(tx.create({ paragraphs: own })));
    }
    tx.set(ROOT, "library", ref(tx.create({ docs })));
  });
  settle(db);
  return paragraphs;
}

/** A chain through every paragraph in shuffled order, a link a transaction: across nearly every region. */
function grandTour(db, paragraphs) {
  const rng = random(7);
  const order = [...paragraphs];
  for (let i = order.length - 1; i > 0; i--) {
    const j = rng.int(i + 1);
    [order[i], order[j]] = [order[j], order[i]];
  }
  for (let i = 0; i + 1 < order.length; i++) db.transaction((tx) => tx.set(order[i], "next", ref(order[i + 1])));
  settle(db);
  for (const id of order) db.transaction((tx) => tx.delete(id, "next"));
}

const level = (db, cluster) => db.store.get(`r/${cluster}`)?.level;

/** The level-0 possible references, and those of them under which no edge exists. */
function possibleReferences(db) {
  const all = [];
  const stale = [];
  for (const key of db.store.keys("e/")) {
    const [, target, source] = key.split("/");
    if (level(db, target) !== 0 || level(db, source) !== 0) continue;
    all.push(key);
    const members = db.store.keys(`m/${target}/`).map((member) => member.split("/")[2]);
    if (!members.some((member) => db.store.first(`Y/${source}/${member}/`) !== undefined)) stale.push(key);
  }
  return { all, stale };
}

const regionOf = (db, id) => db.store.get(`g/${id}`).region;

/** Two paragraphs in different regions, with no possible reference between their regions yet. */
function pairWithoutPossibleReference(db, paragraphs) {
  for (const a of paragraphs) {
    for (const b of paragraphs) {
      const from = regionOf(db, a);
      const to = regionOf(db, b);
      if (from === to) continue;
      // No possible reference on `to` naming `from` or one of its containers.
      const chain = [];
      for (let id = from; id !== null; id = db.store.get(`r/${id}`).container) chain.push(id);
      if (chain.every((source) => db.store.get(`e/${to}/${source}`) === undefined)) return { a, b, from, to };
    }
  }
  throw new Error("no such pair");
}

describe("Possible references marked as edges go (G9)", () => {
  it("scrubs the possible reference a removed reference leaves", () => {
    const db = setup({ sweep: false });
    const { a, b, from, to } = pairWithoutPossibleReference(db, library(db));
    db.transaction((tx) => tx.set(a, "see", ref(b)));
    settle(db);
    assert.equal(db.store.get(`e/${to}/${from}`), true, "the reference has a possible reference");
    db.transaction((tx) => tx.delete(a, "see"));
    assert.equal(db.store.get(`e/${to}/${from}`), "copy", "marked by the barrier");
    assert.equal(db.store.get(`z/${to}`), true, "and its target scheduled for a scrub");
    settle(db);
    assert.equal(db.store.get(`e/${to}/${from}`), undefined, "deleted by the scrub");
  });

  it("keeps the possible reference while another reference between the regions is left", () => {
    const db = setup({ sweep: false });
    const paragraphs = library(db);
    const { a, b, from, to } = pairWithoutPossibleReference(db, paragraphs);
    const other = paragraphs.find((id) => id !== a && regionOf(db, id) === from);
    db.transaction((tx) => {
      tx.set(a, "see", ref(b));
      tx.set(other, "see", ref(b));
    });
    settle(db);
    db.transaction((tx) => tx.delete(a, "see"));
    settle(db);
    assert.equal(db.store.get(`e/${to}/${from}`), true, "verified by the scrub");
  });

  it("scrubs the possible reference of a reference from a reclaimed object", () => {
    const db = setup({ sweep: false });
    const { a, b, from, to } = pairWithoutPossibleReference(db, library(db));
    db.transaction((tx) => tx.set(a, "extra", ref(tx.create({ see: ref(b) }))));
    settle(db);
    const extra = db.get(a).extra.$ref;
    assert.equal(regionOf(db, extra), from, "placed next to its parent");
    assert.equal(db.store.get(`e/${to}/${from}`), true);
    db.transaction((tx) => tx.delete(a, "extra"));
    settle(db);
    assert.equal(db.get(extra), undefined, "reclaimed");
    assert.equal(db.store.get(`e/${to}/${from}`), undefined, "and its possible reference scrubbed");
  });
});

describe("The background sweep of possible references (G8)", () => {
  it("deletes the stale possible references a removed grand tour leaves, which nothing else meets", () => {
    const without = setup({ sweep: false });
    grandTour(without, library(without));
    settle(without);
    const left = possibleReferences(without);
    assert.ok(left.stale.length > 0, "the marking leaves some: the possible references on regions that objects moved out of");

    const db = setup();
    grandTour(db, library(db));
    settle(db);
    const { all, stale } = possibleReferences(db);
    assert.deepEqual(stale, [], "no stale possible reference is left");
    assert.ok(all.length < left.all.length, `${all.length} possible references with the sweep, ${left.all.length} without`);
    assert.ok(db.collector.stats.sweep["possible reference removed"] > 0);
  });

  it("keeps every possible reference that covers an edge", () => {
    const db = setup({ sweepInterval: 1 });
    const paragraphs = library(db);
    // Every paragraph references the first: possible references on its region from every other region.
    for (const id of paragraphs.slice(1)) db.transaction((tx) => tx.set(id, "see", ref(paragraphs[0])));
    settle(db);
    assert.ok(db.collector.stats.sweep["possible reference verified"] > 0);
    assert.deepEqual(possibleReferences(db).stale, []);
    // checkIntegrity (in settle) checked that every edge is still covered (G2).
  });

  it("runs only when there is nothing else to do, and leaves the collector idle after a round", () => {
    const db = setup({ sweepInterval: 5 });
    library(db);
    const steps = [];
    for (let i = 0; i < 10; i++) db.transaction((tx) => tx.set(ROOT, `n${i}`, i));
    db.collector.run(Infinity, { flush: true });
    for (let i = 0; i < 3; i++) db.transaction((tx) => tx.set(ROOT, `m${i}`, i));
    // Fewer transactions than the interval since the round ended: no step.
    assert.equal(db.collector.step(), false);
    db.transaction((tx) => tx.set(ROOT, "detached", ref(tx.create({ text: "garbage soon" }))));
    db.transaction((tx) => tx.delete(ROOT, "detached"));
    // Due now, but the cut comes first: no sweep step while a cohort is active or a task pending.
    let sawCohort = false;
    while (db.collector.step({ flush: true })) {
      steps.push(db.collector.lastStep.kind);
      if (db.store.first("k/") !== undefined || db.store.first("s/") !== undefined) sawCohort = true;
      if (db.collector.lastStep.kind === "sweep") assert.equal(db.store.first("k/"), undefined, "no active cohort during a sweep step");
    }
    assert.ok(sawCohort);
    assert.ok(steps.includes("sweep"), `steps: ${steps.join(", ")}`);
    assert.ok(steps.lastIndexOf("sweep") > steps.findLastIndex((kind) => kind !== "sweep"), "the sweep came last");
    assert.ok(db.collector.isIdle());
    const { sweep } = db.collector.backlog();
    assert.equal(sweep.underWay, false, "between rounds");
    assert.equal(sweep.lastEnded, db.lastCommit, "the round ended after the last transaction");
  });
});
