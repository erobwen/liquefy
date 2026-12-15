import assert from "assert";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "@liquefy/aquifer";
import { open, registerClasses, Synchronized, synchronized, Index, model } from "@liquefy/deepwell";
import { fileRoot } from "@liquefy/deepwell/files";
import { Blob } from "@liquefy/deepwell/blobs";
import { createFountain, Job } from "../index.js";

class Shelf extends Synchronized {
  constructor(name) {
    super();
    this.name = name;
    this.books = synchronized([]);
  }
}
class ShelvesByName extends Index {
  keyOf(shelf) { return shelf.name; }
}
registerClasses({ ValidatedShelf: Shelf, ValidatedShelvesByName: ShelvesByName });

const SCRYPT = { N: 1 << 10, r: 8, p: 1 };

describe("validation of every layer (fountain.validate)", function () {
  this.timeout(30000);
  let temp;
  const opened = [];

  beforeEach(() => { temp = mkdtempSync(join(tmpdir(), "validate-")); });
  afterEach(() => {
    while (opened.length) {
      const { fountain, well } = opened.pop();
      fountain.close();
      well.close();
    }
    rmSync(temp, { recursive: true, force: true });
  });

  /** A server over a store, with a file root: made, or opened again over the same store. */
  function start(store) {
    const well = open({ store });
    const fountain = createFountain({ well, superUser: { name: "admin", password: "secret" }, scrypt: SCRYPT });
    const files = fileRoot(well, join(temp, "work"));
    opened.push({ fountain, well });
    return { well, fountain, files };
  }

  function stop() {
    const { fountain, well } = opened.pop();
    fountain.close();
    well.close();
  }

  /** A healthy system: shelves in an index, a directory on disk, a blob, a token, a job, an applied transaction, a subscription. */
  function healthy() {
    const store = new MemoryStore();
    const { well, fountain, files } = start(store);
    well.atomic(() => {
      const byName = well.root.shelves = new ShelvesByName();
      for (const name of ["a", "b", "c"]) byName.add(new Shelf(name));
      well.root.work = files.directory("work");
      well.root.cover = new Blob("a cover", { type: "text/plain" });
    });
    files.ensure(well.root.work);
    const session = fountain.createSession();
    fountain.call(session, "signIn", ["admin", "secret"]);
    fountain.enqueue(new Job("convert"));
    fountain.recordApplied("c1.1", "c1", null, {}, new Map(), { reason: "conflict", at: null });
    fountain.registerSelector("shelf", { ValidatedShelf: (shelf, selection) => selection.add(shelf.books) });
    const shelf = well.root.shelves.members()[0];
    fountain.give(session, shelf);
    fountain.subscribe(session, shelf, "shelf");
    return { store, well, fountain, files };
  }

  const errorsOf = (report) => report.findings.filter((each) => each.severity === "error");
  const rules = (report) => report.findings.map((each) => each.layer + " " + each.rule);

  it("finds nothing wrong with a healthy system, and says how much it looked at", async function () {
    const { fountain } = healthy();
    const phases = [];
    const report = await fountain.validate({ onProgress: (phase) => phases.push(phase) });
    assert.deepEqual(report.findings, [], "not even a warning");
    assert.equal(report.ok, true);
    assert.equal(report.settled, false);
    assert.deepEqual(phases, ["store", "fountain", "selections"]);
    assert.ok(report.counts.objects > 10 && report.counts.indexes >= 5 && report.counts.accounts === 1 && report.counts.tokens === 1);
    assert.equal(report.counts.jobs, 1);
    assert.equal(report.counts.subscriptions, 1);
    assert.equal(report.counts.applied, 1);
    assert.ok(report.counts.values > 10 && report.counts.inMemory > 5);
    assert.equal(report.counts.tombstones, 0);

    // Settled: the collector is run until it is idle, and nothing has leaked.
    const settled = await fountain.validate({ settle: true, bytes: true });
    assert.equal(settled.settled, true);
    assert.deepEqual(errorsOf(settled), []);
    assert.equal(settled.counts.leaked, 0);
  });

  it("finds what is wrong in each layer, by the rule it breaks", async function () {
    const { store, well, fountain } = healthy();
    const shelves = model.identityOf(well.root.shelves);
    well.atomic(() => { well.root.note = new Shelf("will lose its class"); });
    const note = model.identityOf(well.root.note);
    stop();

    // Faults written under the layers, as a bug or a hand would leave them.
    store.transaction((tx) => {
      const root = tx.get("o/0") || tx.get("o/root");
      assert.ok(root, "the root's record");
      tx.put(tx.get("o/0") ? "o/0" : "o/root", { ...root, ghost: { $ref: "nothere" } }); // a dangling reference
      tx.put("o/" + shelves, { ...tx.get("o/" + shelves), size: 99 }); // an index that miscounts
      tx.put("o/" + note, { ...tx.get("o/" + note), $class: "ValidatedGone" }); // a class no longer registered
    });
    const { well: again, fountain: server, files } = start(store);
    // A token filed by its hash and not by when it expires; a job that is queued and not in the queue.
    const token = server.state.tokens.members()[0];
    again.atomic(() => {
      server.state.tokensByExpiry.delete(token);
      again.root.stray = new Job("forgotten");
    });
    // A directory with a fresh name that nothing stands for, and one copied in by hand.
    mkdirSync(join(files.root, "left-0123456789abcdef01234567"));
    mkdirSync(join(files.root, "Copied in"));

    const report = await server.validate();
    const found = rules(report);
    if (process.env.SHOW_FINDINGS) for (const each of report.findings) console.log(each.severity, each.layer, each.rule, each.message, each.ids);
    assert.equal(report.ok, false);
    for (const rule of ["aquifer lost", "deepwell C4", "deepwell index I6", "fountain A4", "fountain jobs", "deepwell unowned"]) {
      assert.ok(found.includes(rule), "found " + rule + ", among " + found.join(", "));
    }
    const lost = report.findings.find((each) => each.rule === "lost");
    assert.ok(lost.ids.includes("nothere"));
    const unowned = report.findings.filter((each) => each.rule === "unowned");
    assert.ok(unowned.some((each) => each.severity === "error" && each.message.includes("left-0123456789abcdef01234567")));
    assert.ok(unowned.some((each) => each.severity === "warning" && each.message.includes("Copied in")));
  });

  it("finds values, notes of indexes, objects in memory, tombstones, blobs and tables that disagree", async function () {
    const { store, well, fountain } = healthy();
    const shelves = model.identityOf(well.root.shelves);
    const [, b, c] = well.root.shelves.members().map((shelf) => model.identityOf(shelf));
    const cover = model.identityOf(well.root.cover);
    well.atomic(() => { well.root.loose = new Shelf("on no shelf"); });
    const loose = model.identityOf(well.root.loose);
    stop();

    store.transaction((tx) => {
      tx.put("o/" + loose, { ...tx.get("o/" + loose), width: { $number: "wide" } }); // a value the data model does not have
      const record = tx.get("o/" + b);
      tx.put("o/" + b, { ...record, $indexes: record.$indexes.map(([index, key]) => [index, key, 999]) }); // an entry the index does not hold
      tx.put("b/gone1x", { record: { $class: "ValidatedGoneToo", path: "x" } }); // a release no class gives
      tx.delete("a/" + cover); // a blob without its bytes
    });
    const { well: again, fountain: server, files } = start(store);
    // An object in memory that its record no longer says; a record of an applied transaction
    // that the table by time does not hold; a directory left in .removed/ by a root without a grace period.
    const shelf = again.objectFor(c);
    assert.equal(shelf.name, "c");
    store.transaction((tx) => { tx.put("o/" + c, { ...tx.get("o/" + c), name: "changed under it" }); });
    const applied = server.state.applied.members()[0];
    again.atomic(() => { server.state.appliedByTime.delete(applied); });
    mkdirSync(join(files.root, ".removed", "20200101T000000000Z+old"), { recursive: true });

    const report = await server.validate();
    if (process.env.SHOW_FINDINGS) for (const each of report.findings) console.log(each.severity, each.layer, each.rule, each.message, each.ids);
    const found = rules(report);
    for (const rule of ["deepwell values", "deepwell index M1", "deepwell memory", "deepwell releases", "deepwell blobs", "fountain O1", "deepwell removed"]) {
      assert.ok(found.includes(rule), "found " + rule + ", among " + found.join(", "));
    }
    const of = (rule) => report.findings.filter((each) => each.rule === rule);
    assert.ok(of("values")[0].ids.includes(loose));
    assert.ok(!found.includes("deepwell index"), "the index's own check is not disturbed");
    assert.ok(of("index M1").some((each) => each.message.includes("says it is in the index " + shelves) && each.ids.includes(b)));
    assert.ok(of("memory")[0].ids.includes(c) && of("memory")[0].message.includes("name"));
    assert.ok(of("releases").some((each) => each.ids.includes("gone1x") && each.severity === "error"));
    assert.ok(of("blobs")[0].ids.includes(cover));
    assert.equal(of("removed")[0].severity, "warning");
  });
});
