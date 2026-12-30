import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database, ROOT } from "../Database.js";
import { ref } from "../model.js";
import { LmdbStore } from "../store/LmdbStore.js";
import { runSeed } from "../fuzz/fuzz.js";
import { reachableFromRoot, checkIntegrity } from "../oracle.js";

describe("A database on LMDB", () => {
  let path;
  const stores = [];
  const open = () => {
    const store = new LmdbStore(path, { noSync: true });
    stores.push(store);
    return store;
  };
  beforeEach(() => (path = mkdtempSync(join(tmpdir(), "aquifer-db-"))));
  afterEach(() => {
    for (const store of stores.splice(0)) store.close();
    rmSync(path, { recursive: true, force: true });
  });

  const options = { deferral: 0, regionCap: 12, clusterCap: 3, stepBudget: 5 };

  it("keeps its objects when closed and opened again", () => {
    let store = open();
    let db = new Database({ store, options });
    let doc;
    db.transaction((tx) => {
      doc = tx.create({ title: "Hello", sections: [ref(tx.create({ text: "one" })), ref(tx.create({ text: "two" }))] });
      tx.set(ROOT, "doc", ref(doc));
    });
    db.collector.runUntilIdle();
    store.close();
    stores.length = 0;

    store = open();
    db = new Database({ store, options });
    assert.equal(db.get(doc).title, "Hello");
    assert.equal(db.get(db.get(doc).sections[1].$ref).text, "two");
    assert.deepEqual(checkIntegrity(store, { quiescent: true }), []);
  });

  it("keeps its identity when opened again, and a backup of it opened has another", async () => {
    let store = open();
    let db = new Database({ store, options });
    const identity = db.identity;
    assert.match(identity, /^[0-9a-f]{24}$/);
    let doc;
    db.transaction((tx) => tx.set(ROOT, "doc", ref(doc = tx.create({ title: "before" }))));
    const backupPath = join(path, "backup");
    await db.backup(backupPath);
    await assert.rejects(db.backup(backupPath), /already/);
    db.transaction((tx) => tx.set(doc, "title", "after"));
    const commit = db.lastCommit;
    store.close();
    stores.length = 0;

    store = open();
    assert.equal(new Database({ store, options }).identity, identity);
    store.close();
    stores.length = 0;

    // Restored: the copy has what was committed before it was made, under another identity,
    // and hands out the commit numbers that the database went on to hand out.
    const copy = new LmdbStore(backupPath, { noSync: true });
    stores.push(copy);
    const restored = new Database({ store: copy, options });
    assert.notEqual(restored.identity, identity);
    assert.equal(restored.get(doc).title, "before");
    assert.ok(restored.lastCommit < commit);
    copy.close();
    stores.length = 0;
    const again = new LmdbStore(backupPath, { noSync: true });
    stores.push(again);
    assert.equal(new Database({ store: again, options }).identity, restored.identity, "renewed once, as it is opened first");
  });

  it("continues a collection that was interrupted by closing the database", () => {
    let store = open();
    let db = new Database({ store, options });
    db.transaction((tx) => {
      const documents = [];
      for (let d = 0; d < 6; d++) {
        const paragraphs = [];
        for (let p = 0; p < 8; p++) paragraphs.push(ref(tx.create({ text: `${d}.${p}` })));
        documents.push(ref(tx.create({ paragraphs })));
      }
      tx.set(ROOT, "library", ref(tx.create({ documents })));
      tx.set(ROOT, "kept", ref(tx.create({ text: "stays" })));
    });
    db.collector.runUntilIdle();
    db.transaction((tx) => tx.delete(ROOT, "library"));
    // Stop in the middle: some cohort is active, or being reclaimed a few objects at a time.
    db.collector.run(6);
    assert.ok(store.keys("c/").length > 0, "a cohort is still at work");
    assert.ok(db.objectIds().length > 2, "garbage is still stored");
    assert.deepEqual(checkIntegrity(store), []);
    store.close();
    stores.length = 0;

    // A new process: nothing but the files.
    store = open();
    db = new Database({ store, options });
    assert.deepEqual(checkIntegrity(store), []);
    db.collector.runUntilIdle();
    assert.deepEqual(checkIntegrity(store, { quiescent: true }), []);
    assert.deepEqual(new Set(db.objectIds()), reachableFromRoot(store));
    assert.equal(db.objectIds().length, 2, "only ROOT and the kept object are left");
  });

  it("passes the fuzzer", function () {
    this.timeout(60_000);
    for (const seed of [1, 2, 3, 4, 5, 6]) {
      const store = open();
      runSeed(seed, { transactions: 150, store });
      store.transaction((tx) => {
        for (const key of store.keys("")) tx.delete(key);
      });
      store.close();
      stores.length = 0;
    }
  });

  it("shares one commit among the transactions of a batch, and aborts all of them if one throws", () => {
    const store = open();
    const before = store.db.transactions; // lmdb's count of the write transactions it commits
    store.batch(() => {
      for (let i = 0; i < 10; i++) store.transaction((tx) => tx.put("t/" + i, { i }));
    });
    assert.equal(store.db.transactions - before, 1);
    assert.equal(store.keys("t/").length, 10);
    // A transaction that throws aborts the whole batch, even when what it threw is caught: its
    // transactions are not child transactions of LMDB's, which would cost more than the commit.
    assert.throws(() => store.batch(() => {
      store.transaction((tx) => tx.put("u/1", { i: 1 }));
      assert.throws(() => store.transaction((tx) => { tx.put("u/2", { i: 2 }); throw new Error("refused"); }), /refused/);
      store.transaction((tx) => tx.put("u/3", { i: 3 }));
    }), /the batch is aborted/);
    assert.deepEqual(store.keys("u/"), []);
    assert.throws(() => store.batch(() => store.transaction(() => { throw new Error("refused"); })), /refused/);
    store.batch(() => store.transaction((tx) => tx.put("u/4", { i: 4 })));
    assert.deepEqual(store.keys("u/"), ["u/4"], "a batch after one that was aborted");
    assert.throws(() => store.read((view) => view.put("v/1", {})), /writes nothing/);
    assert.equal(store.read((view) => view.keys("t/").length), 10);
  });

  it("runs the collector's steps of a turn in one commit, and reports what they reclaimed once it is made", () => {
    const store = open();
    const reported = [];
    const onReclaimed = (ids) => {
      assert.equal(store.batchTransaction, null, "after the batch has committed");
      for (const id of ids) assert.equal(store.get(id), undefined);
      reported.push(...ids);
    };
    const db = new Database({ store, options, onReclaimed });
    db.transaction((tx) => {
      const items = [];
      for (let i = 0; i < 30; i++) items.push(ref(tx.create({ i })));
      tx.set(ROOT, "list", ref(tx.create({ items })));
    });
    db.transaction((tx) => tx.delete(ROOT, "list"));
    const before = store.db.transactions;
    const steps = db.collector.run(Infinity, { flush: true });
    const commits = store.db.transactions - before;
    assert.ok(steps > 3, "steps: " + steps);
    assert.ok(commits < steps, steps + " steps in " + commits + " commits");
    assert.deepEqual(checkIntegrity(store, { quiescent: true }), []);
    assert.equal(db.collector.backlog().cohorts, 0);
    assert.equal(reported.length, 31, "the list and its items");
  });

  it("counts its commits and what they took, a batch as one, and tells the database's size in pages", () => {
    const store = open();
    store.commitTiming();
    store.transaction((tx) => { for (let i = 0; i < 50; i++) tx.put("k" + i, { text: "x".repeat(200) }); });
    store.batch(() => {
      store.transaction((tx) => tx.put("a", 1));
      store.transaction((tx) => tx.delete("k0"));
    });
    assert.throws(() => store.transaction(() => { throw new Error("no"); }), /no/);
    const timing = store.commitTiming();
    assert.equal(timing.commits, 3, "the two, the batch, and the one that threw");
    assert.equal(timing.puts, 51);
    assert.equal(timing.deletes, 1);
    assert.ok(timing.commitMs >= 0 && timing.workMs > 0 && timing.longestMs <= timing.commitMs + 1e-9);
    assert.ok(timing.ms >= timing.commitMs + timing.workMs - 1e-6);
    assert.equal(store.commitTiming().commits, 0, "counted anew");
    const pages = store.pages();
    assert.equal(pages.pageSize, 4096);
    assert.ok(pages.entries >= 50, "the 49 left and the one put, and what LMDB keeps of its own");
    assert.ok(pages.pages >= 4 && pages.depth >= 1 && pages.freeRecords >= 0 && pages.freeListPages >= 0);
  });
});
