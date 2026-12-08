import assert from "assert";
import { MemoryStore, checkIntegrity } from "@liquefy/aquifer";
import { open, Synchronized, synchronized, Index } from "../index.js";

class Item extends Synchronized {
  constructor(name, price, currency = null) {
    super();
    this.name = name;
    this.price = price;
    this.currency = currency;
  }
}
class Rate extends Synchronized {
  constructor(rate) {
    super();
    this.rate = rate;
  }
}
const released = [];
class Folder extends Synchronized {
  constructor(name, price) {
    super();
    this.name = name;
    this.price = price;
  }
  static release(fields) { released.push(fields.name); }
}
// Small nodes, so that a few dozen members make a tree several levels deep.
class ItemsByPrice extends Index {
  static order = 4;
  keyOf(item) { return item.price; }
}
class ItemsByPriceWeakly extends Index {
  static order = 4;
  static weak = true;
  keyOf(item) { return item.price; }
}
class ItemsByRateWeakly extends Index {
  static order = 4;
  static weak = true;
  keyOf(item) { return item.currency === null ? item.price : item.price * item.currency.rate; }
}
const classes = { Item, Rate, Folder, ItemsByPrice, ItemsByPriceWeakly, ItemsByRateWeakly };

const wells = [];
function openWell(store = new MemoryStore()) {
  const well = open({ store, classes });
  wells.push(well);
  return well;
}
function reopen(well) {
  well.close();
  wells.splice(wells.indexOf(well), 1);
  return openWell(well.db.store);
}
afterEach(() => { while (wells.length) wells.pop().close(); released.length = 0; });

const names = (items) => items.map((item) => item.name);

/** A well with `count` items, kept by root.all, and in a weak index by price. */
function withItems(count, Weak = ItemsByPriceWeakly) {
  const well = openWell();
  well.atomic(() => {
    well.root.all = synchronized([]);
    well.root.byPrice = new Weak();
    for (let i = 0; i < count; i++) {
      const item = new Item("i" + i, i);
      well.root.all.push(item);
      well.root.byPrice.add(item);
    }
  });
  return well;
}

describe("weak indexes", function () {
  it("do not keep their members: one that nothing else keeps is reclaimed, and leaves the index (W1, W2)", function () {
    const well = withItems(3);
    const kept = openWell();
    kept.atomic(() => {
      kept.root.byPrice = new ItemsByPrice();
      kept.root.byPrice.add(new Item("strong", 1));
    });
    const middle = well.root.all[1];
    well.atomic(() => { well.root.all.splice(1, 1); });
    assert.equal(well.whyAlive(middle), null, "nothing keeps it, the index included");
    well.workUntilIdle();
    assert.deepEqual(names(well.root.byPrice.members()), ["i0", "i2"]);
    assert.equal(well.root.byPrice.size, 2);
    assert.equal(well.root.byPrice.has(middle), false);
    assert.deepEqual(well.root.byPrice.check(), []);
    assert.equal(well.db.tombstoneCount(), 0, "the tombstone that said where it was filed is cleared");
    assert.deepEqual(checkIntegrity(well.db.store, { quiescent: true }), []);
    // A strong index keeps what is in it.
    const strong = kept.root.byPrice.first();
    assert.equal(kept.whyAlive(strong)[0].field, "byPrice");
    kept.workUntilIdle();
    assert.deepEqual(names(kept.root.byPrice.members()), ["strong"]);
  });

  it("take out what keys read of a member that is reclaimed (W2)", function () {
    const well = openWell();
    well.atomic(() => {
      well.root.rate = new Rate(2);
      well.root.all = synchronized([]);
      well.root.byRate = new ItemsByRateWeakly();
      for (let i = 0; i < 20; i++) {
        const item = new Item("i" + i, i, i % 2 === 0 ? well.root.rate : null);
        well.root.all.push(item);
        well.root.byRate.add(item);
      }
    });
    well.atomic(() => { well.root.all.splice(0, 10); });
    well.workUntilIdle();
    assert.equal(well.root.byRate.size, 10);
    assert.deepEqual(well.root.byRate.check(), []);
    well.atomic(() => { well.root.rate.rate = 3; });
    assert.deepEqual(well.root.byRate.keys(), [11, 13, 15, 17, 19, 30, 36, 42, 48, 54]);
    assert.deepEqual(well.root.byRate.check(), []);
    const again = reopen(well);
    assert.deepEqual(again.root.byRate.check(), []);
  });

  it("give full pages, in a tree several levels deep, while members are reclaimed a step at a time (W3)", function () {
    const well = withItems(200);
    well.atomic(() => {
      const keep = well.root.all.filter((item, i) => i % 3 === 0);
      well.root.all.splice(0, well.root.all.length, ...keep);
    });
    let passedOver = 0;
    for (let step = 0; step < 1000; step++) {
      if (well.root.byPrice.keys().length < well.root.byPrice.size) passedOver++;
      const page = well.root.byPrice.entries({ from: 10, limit: 10 });
      assert.equal(page.length, 10, "a full page at step " + step);
      // Members that are unreachable and not yet reclaimed are members still.
      for (const entry of page) assert.ok(entry.member !== undefined, "no member that is gone, at step " + step);
      assert.equal(well.root.byPrice.keys({ limit: 5 }).length, 5);
      if (!well.work(1, { flush: true }).remaining) break;
    }
    assert.ok(passedOver > 0, "members were passed over while they were being reclaimed");
    assert.equal(well.root.byPrice.size, 67);
    assert.deepEqual(well.root.byPrice.keys({ limit: 4 }), [0, 3, 6, 9]);
    assert.deepEqual(well.root.byPrice.check(), []);
    const again = reopen(well);
    assert.equal(again.root.byPrice.size, 67);
    assert.deepEqual(again.root.byPrice.check(), []);
  });

  it("take out what a store that stopped after the collector's step left, when opened again (W2)", function () {
    const well = withItems(10);
    well.atomic(() => { well.root.all.splice(0, 5); });
    well.db.collector.run(Infinity, { flush: true }); // reclaimed, and not yet taken out
    assert.equal(well.db.tombstoneCount(), 5);
    assert.equal(well.root.byPrice.size, 10, "counted until they are taken out");
    assert.deepEqual(names(well.root.byPrice.members()), ["i5", "i6", "i7", "i8", "i9"], "and passed over meanwhile");
    assert.equal(well.pendingReleases, 0, "which are no releases");
    const again = reopen(well);
    assert.equal(again.work(1).indexing, false);
    assert.equal(again.root.byPrice.size, 5);
    assert.deepEqual(again.root.byPrice.check(), []);
    assert.equal(again.db.tombstoneCount(), 0);
  });

  it("take out a member that has something to release, and leave its release to happen (W2)", async function () {
    const well = openWell();
    well.atomic(() => {
      well.root.all = synchronized([new Folder("a", 1), new Folder("b", 2)]);
      well.root.byPrice = new ItemsByPriceWeakly();
      for (const folder of well.root.all) well.root.byPrice.add(folder);
    });
    well.atomic(() => { well.root.all.splice(0, 1); });
    well.workUntilIdle();
    assert.deepEqual(names(well.root.byPrice.members()), ["b"]);
    assert.equal(well.pendingReleases, 1);
    assert.equal(await well.releaseAll(), 1);
    assert.deepEqual(released, ["a"]);
    assert.equal(well.db.tombstoneCount(), 0);
    assert.deepEqual(well.root.byPrice.check(), []);
  });

  it("leave nothing to take out when the index goes with its members, strong or weak", function () {
    for (const Kind of [ItemsByPrice, ItemsByPriceWeakly]) {
      const well = openWell();
      well.atomic(() => {
        well.root.byPrice = new Kind();
        well.root.all = synchronized([]);
        for (let i = 0; i < 50; i++) {
          const item = new Item("i" + i, i);
          well.root.all.push(item);
          well.root.byPrice.add(item);
        }
      });
      well.atomic(() => {
        delete well.root.byPrice;
        delete well.root.all;
      });
      well.db.collector.run(Infinity, { flush: true });
      assert.equal(well.db.tombstoneCount(), 0, Kind.name);
      assert.deepEqual(checkIntegrity(well.db.store, { quiescent: true }), []);
    }
  });

  it("are not what keeps a member stored: one that nothing else keeps leaves at the end of the transaction (W4)", function () {
    const well = openWell();
    well.atomic(() => {
      well.root.all = synchronized([]);
      well.root.byPrice = new ItemsByPriceWeakly();
    });
    const alone = new Item("alone", 1);
    const kept = new Item("kept", 2);
    const dropped = new Item("dropped", 3);
    well.atomic(() => {
      well.root.byPrice.add(alone);
      well.root.byPrice.add(kept);
      well.root.byPrice.add(dropped);
      well.root.all.push(kept, dropped);
      well.root.all.pop();
    });
    assert.deepEqual(names(well.root.byPrice.members()), ["kept"]);
    assert.equal(well.root.byPrice.has(alone), false);
    assert.equal(well.model.identityOf(alone), undefined, "not stored");
    assert.deepEqual(well.root.byPrice.check(), []);
    // An index that is not stored holds what it is given.
    const local = new ItemsByPriceWeakly();
    local.add(alone);
    assert.deepEqual(names(local.members()), ["alone"]);
  });

  it("read whether they are weak as they file an entry: an index made weak lets go once rebuilt (W6)", function () {
    const well = withItems(2, ItemsByPrice);
    const first = well.root.all[0];
    try {
      ItemsByPrice.weak = true;
      well.atomic(() => { well.root.all.splice(0, 1); });
      well.workUntilIdle();
      assert.equal(well.root.byPrice.has(first), true, "kept by the entry it had");
      assert.equal(well.whyAlive(first)[0].field, "byPrice");
      well.atomic(() => { well.root.byPrice.rebuild(); });
      well.workUntilIdle();
      assert.deepEqual(names(well.root.byPrice.members()), ["i1"]);
      assert.deepEqual(well.root.byPrice.check(), []);
    } finally {
      ItemsByPrice.weak = false;
    }
  });

  /** A small deterministic random number generator, so that a failing run can be repeated. */
  function random(seed) {
    let state = seed >>> 0;
    return () => {
      state = (state + 0x6D2B79F5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  for (const seed of [1, 2, 3, 4, 5, 6]) {
    it("hold what is kept and in them, through random adds, writes, deletes and reclaims (seed " + seed + ")", function () {
      this.timeout(20000);
      const next = random(seed);
      const pick = (list) => list[Math.floor(next() * list.length)];
      let well = openWell();
      well.atomic(() => {
        well.root.rate = new Rate(2);
        well.root.all = synchronized([]);
        well.root.byRate = new ItemsByRateWeakly();
      });
      let made = 0;
      const keyOf = (item) => item.currency === null ? item.price : item.price * item.currency.rate;
      for (let step = 0; step < 300; step++) {
        well.atomic(() => {
          const { all, byRate, rate } = well.root;
          for (let n = 1 + Math.floor(next() * 4); n > 0; n--) {
            const choice = next();
            if (choice < 0.4 || all.length === 0) {
              const item = new Item("i" + made++, Math.floor(next() * 40), next() < 0.5 ? rate : null);
              all.push(item);
              if (next() < 0.8) byRate.add(item);
            } else if (choice < 0.65) {
              all.splice(Math.floor(next() * all.length), 1 + Math.floor(next() * 3)); // left to the collector
            } else if (choice < 0.85) {
              pick(all).price = Math.floor(next() * 40);
            } else if (choice < 0.9) {
              rate.rate = 1 + Math.floor(next() * 4);
            } else {
              const item = pick(all);
              if (!byRate.add(item)) byRate.delete(item);
            }
          }
        });
        well.work(Math.floor(next() * 4), { flush: true });
        if (step % 25 === 24) {
          well.workUntilIdle();
          const wanted = well.root.all.filter((item) => well.root.byRate.has(item)).map(keyOf).sort((a, b) => a - b);
          assert.deepEqual(well.root.byRate.keys(), wanted, "step " + step);
          assert.equal(well.root.byRate.size, wanted.length);
          assert.deepEqual(well.root.byRate.check(), [], "step " + step);
          assert.equal(well.db.tombstoneCount(), 0);
        }
        if (step % 100 === 99) {
          assert.deepEqual(checkIntegrity(well.db.store, { quiescent: true }), []);
          well = reopen(well);
          assert.deepEqual(well.root.byRate.check(), [], "after reopening at step " + step);
        }
      }
      assert.ok(made > 200);
    });
  }
});
