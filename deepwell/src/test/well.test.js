import assert from "assert";
import { MemoryStore, checkIntegrity, reachableFromRoot } from "@liquefy/aquifer";
import { open, transaction, Synchronized, synchronized, weak, Index, model, world, DataModelError } from "../index.js";

let constructed = 0;
class Document extends Synchronized {
  title = "Untitled";
  chapters = synchronized([]);
  constructor() {
    super();
    constructed++;
  }
  describe() { return this.title + " (" + this.chapters.length + " chapters)"; }
}
class Chapter extends Synchronized {
  title = "";
  document = null;
}
class ByTitle extends Index {
  keyOf(document) { return document.title; }
}
const classes = { Document, Chapter, WellByTitle: ByTitle };

const wells = [];
function openWell(store = new MemoryStore()) {
  const well = open({ store, classes });
  wells.push(well);
  return well;
}
afterEach(() => { while (wells.length) wells.pop().close(); });

/** Opens the same store again, as a new process would: nothing in memory is shared. */
function reopen(well) {
  well.close();
  wells.splice(wells.indexOf(well), 1);
  return openWell(well.db.store);
}

function recordsRead(store, action) {
  const read = new Set();
  const stop = store.observe({ read: (key) => { if (key.startsWith("o/")) read.add(key.slice(2)); } });
  try { action(); } finally { stop(); }
  return read;
}

describe("objects over records: writing and reading back", function () {

  it("stores what is written to the root, and reads it back after reopening", function () {
    const well = openWell();
    well.root.title = "Library";
    well.root.count = 3;
    well.root.settings = Object.freeze({ margin: 20 });
    well.root.when = new Date(1000);
    const again = reopen(well);
    assert.equal(again.root.title, "Library");
    assert.equal(again.root.count, 3);
    assert.equal(again.root.settings.margin, 20);
    assert.equal(again.root.when.getTime(), 1000);
  });

  it("writes one Aquifer transaction per Cascade transaction", function () {
    const well = openWell();
    const before = well.lastCommit;
    transaction(() => {
      well.root.a = 1;
      well.root.b = 2;
      well.root.c = 3;
    });
    assert.equal(well.lastCommit, before + 1);
    well.root.d = 4; // a bare write is a transaction of its own
    assert.equal(well.lastCommit, before + 2);
  });

  it("stores class instances, and makes them again without running the constructor", function () {
    const well = openWell();
    transaction(() => {
      const document = new Document();
      document.title = "Novel";
      const chapter = new Chapter();
      chapter.title = "One";
      chapter.document = document;
      document.chapters.push(chapter);
      well.root.document = document;
    });
    const before = constructed;
    const again = reopen(well);
    const document = again.root.document;
    assert.ok(document instanceof Document);
    assert.equal(document.describe(), "Novel (1 chapters)");
    assert.equal(constructed, before, "K1: a constructor runs once, where the object is made");
    assert.strictEqual(document.chapters[0].document, document, "a reference back finds the same object");
  });

  it("deletes fields", function () {
    const well = openWell();
    well.root.gone = "soon";
    delete well.root.gone;
    const again = reopen(well);
    assert.ok(!("gone" in again.root));
    assert.deepEqual(Object.keys(again.root), []);
  });

  it("keeps maps, sets and weak references, with objects in them", function () {
    const well = openWell();
    transaction(() => {
      const target = new Chapter();
      target.title = "Target";
      well.root.target = target;
      well.root.byName = new Map([["t", target]]);
      well.root.tags = new Set(["a", target]);
      well.root.loose = weak(target);
    });
    const again = reopen(well);
    const target = again.root.target;
    assert.strictEqual(again.root.byName.get("t"), target);
    assert.ok([...again.root.tags].includes(target));
    assert.strictEqual(again.root.loose.deref(), target);
  });

  it("says a target is gone once it is reclaimed, also through a weak reference made before it was stored (V4)", function () {
    const well = openWell();
    const target = new Chapter();
    const early = weak(target); // made while the target is local: it knows no identity yet
    transaction(() => {
      well.root.target = target;
      well.root.holder = synchronized({ loose: early }); // written once: nothing encodes the reference again
    });
    // Nothing reads it before the target is reclaimed, which would make it learn the identity.
    transaction(() => { delete well.root.target; });
    well.workUntilIdle();
    assert.equal(model.identityOf(target), undefined, "reclaimed, and still in memory");
    assert.strictEqual(early.deref(), undefined);
    assert.strictEqual(well.root.holder.loose.deref(), undefined);
  });

  it("finds a target that is stored but freed from memory, through a weak reference made before it was stored (V4)", async function () {
    if (typeof(global.gc) !== "function") this.skip(); // run with --expose-gc
    let well = openWell();
    transaction(() => { well.root.holder = new Chapter(); well.root.weakly = new Chapter(); });
    well = reopen(well); // what the root refers to is read from records, and not kept by it
    const weakly = well.root.weakly;
    const id = (() => {
      const holder = well.root.holder;
      let target;
      transaction(() => {
        target = new Chapter();
        target.title = "Target";
        weakly.loose = weak(target); // made while the target is local: it knows no identity yet
        holder.target = target;
      });
      return model.identityOf(target);
    })();
    let freed = false;
    for (let attempt = 0; attempt < 20 && !freed; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      global.gc();
      const entry = well.objects.get(id);
      freed = entry === undefined || entry.deref() === undefined;
    }
    assert.ok(freed, "the target was freed from memory");
    assert.equal(weakly.loose.id, id, "given the identity it was written with");
    assert.equal(weakly.loose.deref().title, "Target", "found again from its record");
    weakly.title = "written again"; // the reference is encoded again with the record
    assert.equal(reopen(well).root.weakly.loose.deref().title, "Target");
  });
});

describe("persistence by reachability (data model O2)", function () {

  it("stores a local object, and what it refers to, when a stored object comes to refer to it", function () {
    const well = openWell();
    const document = new Document();
    const chapter = new Chapter();
    document.chapters.push(chapter);
    assert.equal(model.identityOf(document), undefined, "local where it was made");
    well.root.document = document;
    assert.ok(well.owns(document) && well.owns(document.chapters) && well.owns(chapter));
    const again = reopen(well);
    assert.equal(again.root.document.chapters.length, 1);
  });

  it("does not store a local object that nothing stored refers to", function () {
    const well = openWell();
    const loose = synchronized({ never: "stored" });
    loose.more = 1;
    well.root.other = 1;
    assert.equal(model.identityOf(loose), undefined);
    assert.equal(well.db.objectIds().filter((id) => id !== "root").length, 0);
  });

  it("stores what a field holds at the end of the transaction, not what it held before, nor fields not written", function () {
    const well = openWell();
    const document = new Document();
    well.root.document = document;
    const before = well.db.objectIds().length;
    const first = new Chapter();
    const last = new Chapter();
    well.atomic(() => {
      document.title = "Two writes";
      document.draft = first; // and then another: only the last is reachable
      document.draft = last;
      delete document.title;
    });
    assert.equal(model.identityOf(first), undefined, "the object the field held for a while is not stored");
    assert.ok(well.owns(last));
    assert.equal(well.db.objectIds().length, before + 1);
    // A local object reached through an array that was written is stored, with what it refers to.
    const nested = new Chapter();
    const inner = new Chapter();
    nested.next = inner;
    well.atomic(() => { document.chapters.push(nested); });
    assert.ok(well.owns(nested) && well.owns(inner));
    const again = reopen(well);
    assert.ok(again.root.document.draft instanceof Chapter);
    assert.ok(again.root.document.chapters[0].next instanceof Chapter);
  });

  it("stores later writes to an object that became stored", function () {
    const well = openWell();
    const chapter = new Chapter();
    well.root.chapter = chapter;
    chapter.title = "Changed afterwards";
    assert.equal(reopen(well).root.chapter.title, "Changed afterwards");
  });

  it("refuses a weak reference to an object that will not be stored", function () {
    const well = openWell();
    assert.throws(() => { well.root.loose = weak(new Chapter()); }, /not stored/);
  });
});

describe("references are resolved when they are read (data model K7)", function () {

  it("makes the root without reading what it refers to", function () {
    const well = openWell();
    transaction(() => {
      well.root.documents = synchronized([]);
      for (let i = 0; i < 5; i++) well.root.documents.push(new Document());
      well.root.big = new Document();
    });
    const store = well.db.store;
    well.close();
    wells.pop();
    let again;
    const read = recordsRead(store, () => { again = openWell(store); });
    assert.deepEqual([...read], ["root"], "opening reads the root, nothing else");
    const onFirstUse = recordsRead(store, () => again.root.big.title);
    assert.equal(onFirstUse.size, 1, "reading a field loads the one object it names");
  });

  it("writes a field before it was ever read, as an ordinary change", function () {
    const well = openWell();
    well.root.chapter = new Chapter();
    const again = reopen(well);
    const replacement = new Chapter();
    replacement.title = "New";
    again.root.chapter = replacement;
    assert.equal(reopen(again).root.chapter.title, "New");
  });

  it("writes an object without loading its unread references", function () {
    const well = openWell();
    transaction(() => {
      well.root.a = new Chapter();
      well.root.b = new Chapter();
    });
    const again = reopen(well);
    again.root.title = "touched";
    assert.deepEqual([...again.objects.keys()], ["root"], "only the root is in memory: its unread references were copied");
    const third = reopen(again);
    assert.ok(third.root.a instanceof Chapter && third.root.b instanceof Chapter);
  });

  it("gives one object per identity, however it is reached (O4)", function () {
    const well = openWell();
    transaction(() => {
      const chapter = new Chapter();
      well.root.first = chapter;
      well.root.second = chapter;
      well.root.list = synchronized([chapter]);
    });
    const again = reopen(well);
    assert.strictEqual(again.root.first, again.root.second);
    assert.strictEqual(again.root.list[0], again.root.first);
  });
});

describe("reclaimed records (data model O3)", function () {

  it("makes an object in memory local again when its record is reclaimed, and stores it anew if it is linked in", function () {
    const well = openWell();
    const chapter = new Chapter();
    well.root.chapter = chapter;
    const id = model.identityOf(chapter);
    delete well.root.chapter;
    well.workUntilIdle();
    assert.equal(well.db.get(id), undefined, "reclaimed");
    assert.equal(model.identityOf(chapter), undefined, "local again");
    assert.ok(!well.owns(chapter));
    chapter.title = "still usable";
    well.root.again = chapter;
    assert.ok(well.owns(chapter));
    assert.notEqual(model.identityOf(chapter), id, "a new identity");
    assert.equal(reopen(well).root.again.title, "still usable");
  });

  it("clears weak references to what was reclaimed", function () {
    const well = openWell();
    transaction(() => {
      well.root.target = new Chapter();
      well.root.loose = weak(well.root.target);
    });
    const loose = well.root.loose;
    assert.ok(loose.deref());
    delete well.root.target;
    well.workUntilIdle();
    assert.strictEqual(loose.deref(), undefined);
    assert.strictEqual(reopen(well).root.loose.deref(), undefined);
  });

  it("keeps Aquifer's invariants, and stores exactly what is reachable", function () {
    const well = openWell();
    for (let i = 0; i < 20; i++) {
      transaction(() => {
        const document = new Document();
        for (let j = 0; j < 3; j++) document.chapters.push(new Chapter());
        well.root["d" + (i % 5)] = document;
      });
    }
    well.workUntilIdle();
    assert.deepEqual(checkIntegrity(well.db.store, { quiescent: true }), []);
    assert.equal(well.db.objectIds().length, reachableFromRoot(well.db.store).size);
  });

  it("resolves the fields a reclaimed object never read, so that it is stored whole if it is linked in again", function () {
    const first = openWell();
    transaction(() => {
      const document = new Document();
      const chapter = new Chapter();
      chapter.title = "kept";
      document.kept = chapter;
      document.lost = new Chapter();
      first.root.document = document;
      first.root.chapter = chapter;
    });
    const well = reopen(first);
    const document = well.root.document; // its fields "kept" and "lost" are never read
    const chapter = well.root.chapter; // in memory by another way
    transaction(() => {
      delete well.root.document;
      delete well.root.chapter;
    });
    well.workUntilIdle();
    assert.equal(model.identityOf(document), undefined, "local again");
    assert.equal(model.identityOf(chapter), undefined, "local again");
    well.root.again = document;
    assert.strictEqual(document.kept, chapter, "what was in memory is the object itself");
    assert.strictEqual(document.lost, null, "what was reclaimed with it, and not in memory, is gone");
    assert.deepEqual(checkIntegrity(well.db.store, { quiescent: true }), []);
    assert.equal(reopen(well).root.again.kept.title, "kept");
  });

  it("takes an object whose cohort is being deleted as gone, and stores it anew if it is linked in again", function () {
    const well = openWell();
    transaction(() => {
      const document = new Document();
      for (let i = 0; i < 300; i++) {
        const chapter = new Chapter();
        chapter.title = "c" + i;
        document.chapters.push(chapter);
      }
      well.root.document = document;
      well.root.loose = weak(document.chapters[0]);
    });
    const document = well.root.document;
    const chapters = [...document.chapters];
    const loose = well.root.loose;
    delete well.root.document;
    // The collector deletes the cohort a step's budget at a time: in between, part of it is dead
    // and still stored, and its objects in memory still have their identities.
    let dead = null;
    for (let step = 0; step < 500 && dead === null; step++) {
      well.db.collector.run(1, { flush: true });
      dead = chapters.find((chapter) => {
        const id = model.identityOf(chapter);
        return id !== undefined && well.db.isDead(id);
      }) ?? null;
    }
    assert.ok(dead !== null, "a step found the cohort being deleted");
    if (dead === chapters[0]) assert.strictEqual(loose.deref(), undefined, "a weak reference finds nothing");
    well.root.rescued = dead;
    assert.ok(well.isStored(dead), "stored anew");
    well.workUntilIdle();
    assert.deepEqual(checkIntegrity(well.db.store, { quiescent: true }), []);
    assert.equal(reopen(well).root.rescued.title, dead.title);
  });
});

describe("refusals", function () {

  it("refuses what the data model refuses, before anything is stored", function () {
    const well = openWell();
    const before = well.lastCommit;
    assert.throws(() => { well.root.bad = { plain: true }; }, DataModelError);
    assert.equal(well.lastCommit, before);
  });

  it("refuses a class that is not registered, and returns the objects in memory to what is stored", function () {
    const well = openWell();
    class Unregistered extends Synchronized {}
    well.root.list = synchronized([1, 2]);
    well.root.kept = "before";
    assert.throws(() => transaction(() => {
      well.root.kept = "changed";
      delete well.root.list;
      well.root.x = new Unregistered();
    }), /not registered/);
    assert.equal(well.root.kept, "before");
    assert.ok(!("x" in well.root));
    assert.deepEqual([...well.root.list], [1, 2]);
    assert.throws(() => transaction(() => {
      well.root.list.push(3);
      well.root.list.splice(0, 1, new Unregistered());
    }), /not registered/);
    assert.deepEqual([...well.root.list], [1, 2]);
    well.root.after = "fine";
    const again = reopen(well);
    assert.equal(again.root.kept, "before");
    assert.equal(again.root.after, "fine");
    assert.deepEqual([...again.root.list], [1, 2]);
  });
});

describe("change notification", function () {

  it("reports each commit, with what was created and what changed", function () {
    const well = openWell();
    const changes = [];
    well.onCommit((change) => changes.push(change));
    const chapter = new Chapter();
    well.root.chapter = chapter;
    chapter.title = "x";
    assert.equal(changes.length, 2);
    assert.deepEqual(changes[0].created, [chapter]);
    assert.deepEqual(changes[0].changed, [well.root]);
    assert.deepEqual(changes[1].changed, [chapter]);
    assert.equal(changes[1].events[0].type, "set");
    assert.ok(world.isObservable(changes[1].changed[0]));
  });

  it("tells every listener of a stored commit, and gives what one throws to onError, not to the transaction", function () {
    const store = new MemoryStore();
    const errors = [];
    const well = open({ store, classes, onError: (error) => errors.push(error) });
    wells.push(well);
    const heard = [];
    well.onCommit(() => { throw new Error("A listener's bug."); });
    well.onCommit((change) => heard.push(change.commit));
    well.atomic(() => { well.root.title = "kept"; }); // does not throw
    assert.deepEqual(errors.map((error) => error.message), ["A listener's bug."]);
    assert.deepEqual(heard, [well.lastCommit], "the listener after it is told");
    assert.equal(reopen(well).root.title, "kept");
  });
});

describe("atomic transactions", function () {

  it("are made whole or not at all: a transaction that throws leaves nothing written", function () {
    const well = openWell();
    well.root.title = "Before";
    well.root.list = synchronized([1]);
    const before = well.lastCommit;
    assert.throws(() => well.atomic(() => {
      well.root.title = "During";
      well.root.list.push(2);
      well.root.added = new Document();
      throw new Error("No.");
    }), /No\./);
    assert.equal(well.root.title, "Before");
    assert.deepEqual([...well.root.list], [1]);
    assert.equal(well.root.added, undefined);
    assert.equal(well.lastCommit, before, "nothing was stored");
    assert.equal(reopen(well).root.title, "Before");
  });

  it("are stored as one transaction when they do not throw, and return what the action returns", function () {
    const well = openWell();
    const before = well.lastCommit;
    const result = well.atomic(() => {
      well.root.a = 1;
      well.atomic(() => { well.root.b = 2; }); // inside another, a part of it
      return "done";
    });
    assert.equal(result, "done");
    assert.equal(well.lastCommit, before + 1);
    assert.equal(reopen(well).root.b, 2);
  });

  it("take back a write of an array's length, and one past its end", function () {
    // Found by review: shortening was taken back with holes, and a write past the end could not
    // be taken back at all, and left what it wrote in memory.
    const well = openWell();
    well.root.list = synchronized([1, 2, 3, 4]);
    for (const write of [
      (list) => { list.length = 1; },
      (list) => { list[list.length] = 7; },
      (list) => { list.length = 0; list.push(9); },
    ]) {
      assert.throws(() => well.atomic(() => {
        write(well.root.list);
        throw new Error("No.");
      }), /No\./);
      assert.deepEqual([...well.root.list], [1, 2, 3, 4]);
    }
    well.root.title = "written again"; // a later write stores what is in memory
    assert.deepEqual([...reopen(well).root.list], [1, 2, 3, 4]);
  });
});

describe("flush steps", function () {

  it("compute what follows from a transaction's writes, in that transaction", function () {
    const well = openWell();
    well.root.document = new Document();
    well.root.summary = "";
    const seen = [];
    const remove = well.addFlushStep((events) => {
      seen.push(events.length);
      const document = well.root.document;
      if (events.some((event) => event.object === document || event.object === document.chapters)) {
        well.root.summary = document.describe();
      }
    });
    const changes = [];
    well.onCommit((change) => changes.push(change));
    well.atomic(() => {
      well.root.document.title = "Notes";
      well.root.document.chapters.push(new Chapter());
    });
    assert.equal(well.root.summary, "Notes (1 chapters)");
    assert.equal(changes.length, 1, "one commit, with what the step wrote");
    assert.ok(changes[0].changed.includes(well.root));
    assert.equal(reopen(well).root.summary, "Notes (1 chapters)");
    remove();
  });

  it("are not called for a transaction that wrote nothing, and undo the transaction when they throw", function () {
    const well = openWell();
    well.root.title = "Before";
    let calls = 0;
    well.addFlushStep(() => {
      calls++;
      if (well.root.title === "Refused") throw new Error("No.");
    });
    well.atomic(() => {});
    assert.equal(calls, 0);
    assert.throws(() => well.atomic(() => { well.root.title = "Refused"; }), /No\./);
    assert.equal(well.root.title, "Before");
    assert.equal(reopen(well).root.title, "Before");
  });

  it("settle the indexes again after the selections that what they wrote made change", function () {
    const well = openWell();
    transaction(() => {
      well.root.document = new Document();
      well.root.flag = false;
      well.root.byTitle = new ByTitle();
      well.root.byTitle.add(well.root.document);
    });
    const document = well.root.document;
    // A step that a write sets off makes a rule select the document, and the selection's
    // onChange writes the document's title, which is its key in an index.
    const handle = well.load(well.root, { Object: (root, selection) => { if (root.flag) selection.add(root.document); } }, {
      onChange: (joined) => { if (joined.includes(document)) document.title = "Selected"; },
    });
    well.addFlushStep((events) => {
      if (events.some((event) => event.object === well.root && event.property === "trigger")) well.root.flag = true;
    });
    // After each commit, the store as it is then: the index agrees with its members in every one,
    // so that a crash between two commits leaves it right.
    const checks = [];
    well.onCommit(() => checks.push(reopen(well).root.byTitle.check()));
    well.root.trigger = 1;
    assert.equal(document.title, "Selected");
    assert.ok(checks.length > 0);
    for (const problems of checks) assert.deepEqual(problems, []);
    assert.deepEqual(well.root.byTitle.check(), []);
    const again = reopen(well);
    assert.equal(again.root.document.title, "Selected", "stored");
    assert.deepEqual(again.root.byTitle.check(), [], "with its index entry moved");
    handle.release();
  });

  it("settle the selections once after them, not once for each write they make", function () {
    const well = openWell();
    const count = 200;
    transaction(() => {
      well.root.items = synchronized([]);
      for (let n = 0; n < count; n++) {
        const chapter = new Chapter();
        chapter.mark = false;
        chapter.document = new Document();
        well.root.items.push(chapter);
      }
    });
    const root = well.root;
    // A selection whose rule reads what the step writes: each write asks for it to be settled.
    const handle = well.load(root, {
      Object: (object, selection) => { for (const item of object.items ?? []) selection.add(item); },
      Chapter: (chapter, selection) => { if (chapter.mark) selection.add(chapter.document); },
    });
    assert.ok(handle.loaded);
    let settled = 0;
    const settleLoads = well.settleLoads;
    well.settleLoads = function counted() {
      if (this.pendingSettles.size > 0) settled++;
      return settleLoads.call(this);
    };
    well.addFlushStep((events) => {
      if (events.some((event) => event.object === root && event.property === "trigger")) {
        for (const item of root.items) item.mark = true; // each write a transaction of its own
      }
    });
    well.atomic(() => { well.root.trigger = 1; }); // as Fountain applies a page's transaction
    well.settleLoads = settleLoads;
    assert.ok(root.items.every((item) => item.mark));
    assert.ok(settled <= 3, `settled ${settled} times for ${count} writes`);
    assert.ok(reopen(well).root.items.every((item) => item.mark), "stored");
    handle.release();
  });
});
