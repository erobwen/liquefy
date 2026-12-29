import assert from "assert";
import { MemoryStore } from "@liquefy/aquifer";
import { open, load, transaction, Synchronized, synchronized, model, registerClasses, DataModelError } from "../index.js";
import { RuleLoad } from "../ruleLoad.js";
import { validateWell } from "../validate.js";

class Node extends Synchronized {
  key = 0;
  left = null;
  right = null;
  note = null;
}
class Note extends Synchronized {
  text = "";
  published = false;
}

const selectTree = {
  RuleNode: (node, selection) => selection.add(node.left, node.right),
};
function selectTreeWhole(node, selection) {
  if (!node) return;
  selection.add(node);
  selectTreeWhole(node.left, selection);
  selectTreeWhole(node.right, selection);
}

const wells = [];
function openWell(store = new MemoryStore(), options = {}) {
  const well = open({ store, classes: { RuleNode: Node, RuleNote: Note }, options });
  wells.push(well);
  return well;
}
afterEach(() => { while (wells.length) wells.pop().close(); });

function reopen(well, options) {
  well.close();
  wells.splice(wells.indexOf(well), 1);
  return openWell(well.db.store, options);
}

/** A full binary tree of the given depth, keys in search order. */
function tree(depth, low = 0, high = 2 ** depth - 1) {
  if (low >= high) return null;
  const node = new Node();
  const middle = (low + high - 1) / 2;
  node.key = middle;
  node.note = new Note();
  node.left = tree(depth - 1, low, middle);
  node.right = tree(depth - 1, middle + 1, high);
  return node;
}

function withTree(depth) {
  const well = openWell();
  transaction(() => { well.root.tree = tree(depth); });
  return well;
}

function keys(selection) {
  return [...selection].map((node) => node.key).sort((a, b) => a - b);
}

/** Counts the reads of the store, single and in batches. */
function countReads(well) {
  const counts = { get: 0, getMany: 0 };
  const { get, getMany } = well.db;
  well.db.getMany = function (ids) {
    counts.getMany++;
    const before = counts.get;
    const result = getMany.call(this, ids);
    counts.get = before; // the reads a batch makes are the batch's
    return result;
  };
  well.db.get = function (id) { counts.get++; return get.call(this, id); };
  return counts;
}

describe("selectors as local rules (design section 3.7)", function () {

  it("apply the rule transitively, and run the action with the selection held and pinned", function () {
    const well = reopen(withTree(3));
    let seen = null;
    const handle = load(well.root.tree, selectTree, (selection) => { seen = selection; });
    assert.strictEqual(seen, handle.selection);
    assert.ok(handle.loaded);
    assert.deepEqual(keys(handle.selection), [0, 1, 2, 3, 4, 5, 6]);
    for (const node of handle.selection) {
      assert.equal(well.holdsOf(node), 1);
      assert.ok(well.isPinned(node));
    }
    assert.equal(well.inMemory(model.identityOf(well.root.tree)).note instanceof Note, true, "a note can be followed, but was not selected");
    assert.ok(![...handle.selection].some((object) => object instanceof Note));
    const nodes = [...handle.selection];
    handle.release();
    assert.ok(nodes.every((node) => well.holdsOf(node) === 0 && !well.isPinned(node)));
  });

  it("select what the whole-function selector selects", function () {
    const well = reopen(withTree(4));
    const byRules = load(well.root.tree, selectTree);
    const whole = load(well.root.tree, selectTreeWhole);
    assert.deepEqual(keys(byRules.selection), keys(whole.selection));
    assert.equal(byRules.selection.size, 15);
  });

  it("ask the store once for each level, not once for each object", function () {
    const well = reopen(withTree(4));
    const start = well.root.tree;
    const counts = countReads(well);
    const handle = load(start, selectTree);
    assert.equal(handle.selection.size, 15);
    assert.equal(counts.getMany, 3, "three levels below the starting object");
    assert.equal(counts.get, 0, "no object was read by itself");
  });

  it("run the rule of the changed object only", function () {
    const well = reopen(withTree(3));
    const runs = [];
    const handle = load(well.root.tree, {
      RuleNode: (node, selection) => { runs.push(node.key); selection.add(node.left, node.right); },
    });
    assert.equal(runs.length, 7);
    runs.length = 0;
    const node = [...handle.selection].find((each) => each.key === 1);
    node.left = null;
    assert.deepEqual(runs, [1]);
    assert.deepEqual(keys(handle.selection), [1, 2, 3, 4, 5, 6]);
    runs.length = 0;
    node.key = 100; // not a field the rule's result depends on, but one it read
    assert.ok(runs.length <= 1);
    assert.equal(handle.selection.size, 6);
  });

  it("follow the graph: what joins is held and pinned, what leaves is let go", function () {
    const well = withTree(2);
    const top = well.root.tree;
    const handle = load(top, selectTree);
    assert.equal(handle.selection.size, 3);
    const left = top.left;
    const added = tree(2);
    left.left = added;
    assert.ok(handle.selection.has(added) && handle.selection.has(added.right), "a whole structure joined");
    assert.ok(well.isStored(added) && well.isPinned(added.right), "stored and pinned in the same transaction");
    top.left = null;
    assert.deepEqual(keys(handle.selection), [1, 2]);
    assert.equal(well.holdsOf(left), 0);
    assert.equal(well.holdsOf(added.right), 0);
    assert.ok(!well.isPinned(added));
  });

  it("let go of a cycle that is cut off, which counting references would keep", function () {
    const well = openWell();
    const a = new Node(), b = new Node(), c = new Node();
    transaction(() => {
      a.left = b; b.left = c; c.left = b; // b and c refer to each other
      well.root.tree = a;
    });
    const handle = load(a, selectTree);
    assert.equal(handle.selection.size, 3);
    a.left = null;
    assert.equal(handle.selection.size, 1);
    assert.equal(well.holdsOf(b), 0);
    assert.equal(well.holdsOf(c), 0);
  });

  it("can depend on data: the path to a key, one read for each level", function () {
    const well = reopen(withTree(5));
    const start = well.root.tree;
    const counts = countReads(well);
    const wanted = 22;
    const handle = load(start, {
      RuleNode: (node, selection) => {
        if (wanted < node.key) selection.add(node.left);
        else if (wanted > node.key) selection.add(node.right);
      },
    });
    assert.equal(handle.selection.size, 5, "one node on each level");
    assert.ok(keys(handle.selection).includes(22));
    assert.equal(counts.getMany, 4);
    assert.equal(counts.get, 0);
  });

  it("run a rule again when it read into an object that had not arrived", function () {
    const well = reopen((() => {
      const s = withTree(2);
      s.root.tree.left.note.published = true;
      return s;
    })());
    let runs = 0;
    const handle = load(well.root.tree, {
      RuleNode: (node, selection) => {
        runs++;
        selection.add(node.left, node.right);
        if (node.note.published) selection.add(node.note); // decides by a neighbour's contents
      },
    });
    const notes = [...handle.selection].filter((object) => object instanceof Note);
    assert.equal(notes.length, 1);
    assert.ok(notes[0].published);
    assert.equal(handle.selection.size, 4);
    assert.ok(runs > 3, "the rules that were stopped ran again");
    // And it is reactive, like any other read of the rule.
    well.root.tree.right.note.published = true;
    assert.equal(handle.selection.size, 5);
  });

  it("select arrays and classless objects by the rules named Array and Object", function () {
    const well = openWell();
    transaction(() => {
      well.root.shelf = synchronized({ books: synchronized([new Note(), new Note()]) });
    });
    const again = reopen(well);
    const handle = load(again.root, {
      Object: (object, selection) => selection.add(object.shelf, object.books),
      Array: (array, selection) => selection.add(...array),
    });
    assert.equal(handle.selection.size, 5, "the root, the shelf, the list, two notes");
  });

  it("pass only through what the filter lets through", function () {
    const well = reopen(withTree(3));
    const allowed = synchronized({ below: 5 });
    const handle = load(well.root.tree, selectTree, { filter: (node) => node.key < allowed.below });
    assert.deepEqual(keys(handle.selection), [0, 1, 2, 3], "5 is refused, and 4 and 6 are only reached through it");
    allowed.below = 6; // the filter is reactive too
    assert.deepEqual(keys(handle.selection), [0, 1, 2, 3, 4, 5]);
    allowed.below = 3;
    assert.deepEqual(keys(handle.selection), [], "the starting object itself is refused");
  });

  it("refuse a rule that selects something that is not a synchronized object", function () {
    const well = withTree(1);
    assert.throws(() => load(well.root, { Object: (root, selection) => selection.add({}) }), DataModelError);
    assert.throws(() => load(well.root, "selectTree"), /table of rules/);
  });

  it("stay equal to the whole-function selector under random changes", function () {
    const well = openWell();
    let seed = 12345;
    const random = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    const nodes = [];
    transaction(() => {
      for (let i = 0; i < 12; i++) { const node = new Node(); node.key = i; nodes.push(node); }
      well.root.tree = nodes[0];
      well.root.all = synchronized([...nodes]); // keeps every node stored
    });
    const byRules = load(nodes[0], selectTree);
    const whole = load(nodes[0], function select(node, selection) {
      if (!node || selection.has(node)) return;
      selection.add(node);
      select(node.left, selection);
      select(node.right, selection);
    });
    for (let step = 0; step < 300; step++) {
      const node = nodes[random(nodes.length)];
      const target = random(4) === 0 ? null : nodes[random(nodes.length)];
      if (random(2) === 0) node.left = target;
      else node.right = target;
      assert.deepEqual(keys(byRules.selection), keys(whole.selection), "step " + step);
      for (const each of nodes) {
        assert.equal(well.holdsOf(each), byRules.selection.has(each) ? 2 : 0, "step " + step);
      }
    }
  });
});

describe("a store that waits (design section 3.7)", function () {

  const selectFromRoot = { Object: (root, selection) => selection.add(root.tree), ...selectTree };

  function waiting(well) {
    const reads = [];
    const again = reopen(well, { wait: (arrive) => reads.push(arrive) });
    return { well: again, reads, arrive: () => reads.shift()() };
  }

  it("runs the action when the selection has arrived, one read for each level", function () {
    const { well, reads, arrive } = waiting(withTree(3));
    let seen = null;
    const handle = load(well.root, selectFromRoot, (selection) => { seen = keys(selection); });
    assert.equal(seen, null, "the action has not run when load returns");
    assert.ok(!handle.loaded);
    assert.equal(handle.selection.size, 1, "only the root so far");
    let rounds = 0;
    while (reads.length > 0) {
      assert.equal(reads.length, 1, "one read at a time");
      assert.equal(seen, null);
      arrive();
      rounds++;
    }
    assert.equal(rounds, 3);
    assert.ok(handle.loaded);
    assert.equal(seen.length, 8, "the root and seven nodes");
    for (const object of handle.selection) assert.ok(well.isPinned(object));
  });

  it("tells whoever watches of each whole walk after a load's first, and why (onWholeWalk)", function () {
    const { well, reads, arrive } = waiting(withTree(3));
    const told = [];
    well.onWholeWalk = (walk) => told.push(walk);
    const handle = load(well.root, selectFromRoot);
    assert.deepEqual(told, [], "the first walk is the load's own");
    while (reads.length > 0) arrive();
    assert.ok(handle.loaded);
    // What arrived was taken up by whole walks: one for each level read.
    assert.equal(told.length, 3);
    for (const walk of told) {
      assert.match(walk.why, /not in memory/);
      assert.equal(typeof(walk.needs), "string");
      assert.strictEqual(walk.rules, selectFromRoot);
      assert.strictEqual(walk.start, well.root);
      assert.ok(walk.size >= 1 && walk.ms >= 0);
    }
    // A change that is taken up from its object tells nothing, and a watcher that throws breaks nothing.
    told.length = 0;
    well.onWholeWalk = () => { throw new Error("watching failed"); };
    const tree = [...handle.selection].find((object) => object instanceof Node && object.key === 3);
    transaction(() => { tree.left = null; });
    assert.equal(handle.selection.size, 1 + 4);
    assert.deepEqual(told, []);
    handle.release();
  });

  it("follows no reference to what is not in memory, outside a rule", function () {
    const { well, reads, arrive } = waiting(withTree(2));
    assert.throws(() => well.root.tree, /not loaded/);
    const handle = load(well.root, selectFromRoot);
    while (reads.length > 0) arrive();
    const top = well.root.tree; // loaded now
    assert.equal(top.left.key, 0);
    assert.throws(() => top.note, /not loaded/, "the note was not selected");
    handle.release();
  });

  it("says that a selection is incomplete while what a write made it reach is on its way", function () {
    const { well, reads, arrive } = waiting(withTree(3));
    const want = synchronized({ key: 0 });
    const handle = load(well.root, {
      Object: (root, selection) => selection.add(root.tree),
      RuleNode: (node, selection) => {
        if (want.key < node.key) selection.add(node.left);
        else if (want.key > node.key) selection.add(node.right);
      },
    });
    while (reads.length > 0) arrive();
    assert.ok(handle.loaded);
    assert.deepEqual(keys(handle.selection).filter((key) => key !== undefined), [0, 1, 3]);
    want.key = 6; // the path now goes the other way, to nodes that were never read
    assert.ok(!handle.loaded);
    assert.equal(reads.length, 1);
    while (reads.length > 0) arrive();
    assert.ok(handle.loaded);
    assert.deepEqual(keys(handle.selection).filter((key) => key !== undefined), [3, 5, 6]);
  });

  it("makes an array with its elements, which are asked for before it is made", function () {
    const well = openWell();
    transaction(() => { well.root.list = synchronized([new Note(), new Note()]); });
    const { well: again, reads, arrive } = waiting(well);
    const handle = load(again.root, { Object: (root, selection) => selection.add(root.list) });
    arrive(); // the list's record
    assert.ok(!handle.loaded, "the list is not made before its elements have arrived");
    arrive(); // its elements
    assert.ok(handle.loaded);
    assert.equal(again.root.list.length, 2);
    assert.ok(again.root.list[1] instanceof Note);
    assert.equal(reads.length, 0);
  });

  it("drops a read that arrives after the load was released", function () {
    const { well, reads, arrive } = waiting(withTree(3));
    let acted = false;
    const handle = load(well.root, selectFromRoot, () => { acted = true; });
    arrive();
    handle.release();
    while (reads.length > 0) arrive();
    assert.ok(!acted);
    assert.equal(handle.selection.size, 0);
    assert.equal(well.holdsOf(well.root), 0);
  });
});

describe("rule loads that share their rules", function () {

  it("run each rule once for all the loads with the same table, and filter each on its own", function () {
    const well = reopen(withTree(3));
    const runs = [];
    const rules = { RuleNode: (node, selection) => { runs.push(node.key); selection.add(node.left, node.right); } };
    const all = load(well.root.tree, rules);
    const odd = load(well.root.tree, rules, { filter: (node) => node.key % 2 === 1 });
    assert.deepEqual(keys(all.selection), [0, 1, 2, 3, 4, 5, 6]);
    assert.deepEqual(keys(odd.selection), [1, 3, 5], "what the filter excludes is not followed");
    assert.equal(runs.length, 7, "each node's rule ran once, for both loads");

    // A change runs the rule of the changed object once, and each load takes up what it gives.
    runs.length = 0;
    const node = [...all.selection].find((each) => each.key === 5);
    transaction(() => { node.right = null; });
    assert.deepEqual(runs, [5]);
    assert.deepEqual(keys(all.selection), [0, 1, 2, 3, 4, 5]);
    assert.deepEqual(keys(odd.selection), [1, 3, 5]);

    // When one load is released, the other keeps the applications.
    all.release();
    runs.length = 0;
    transaction(() => { node.right = new Node(); node.right.key = 7; });
    assert.deepEqual(runs, [5, 7]);
    assert.deepEqual(keys(odd.selection), [1, 3, 5, 7]);
    odd.release();
    assert.equal(well.ruleTables.size, 0, "no application outlives the loads that used it");
  });
});

describe("rule loads that take up removals without walking whole", function () {

  /** What is reachable from a node over left and right, computed from nothing. */
  function reachable(start) {
    const seen = new Set();
    const stack = [start];
    while (stack.length > 0) {
      const node = stack.pop();
      if (!node || seen.has(node)) continue;
      seen.add(node);
      stack.push(node.left, node.right);
    }
    return seen;
  }

  it("lets go of a subtree, keeps what is still selected from elsewhere, and of a cycle that nothing selects", function () {
    const well = openWell();
    const make = (key) => { const node = new Node(); node.key = key; return node; };
    let a, b, c, d;
    transaction(() => {
      a = well.root.graph = make(1);
      b = make(2); c = make(3); d = make(4);
      a.left = b; a.right = c;
      b.left = d; c.left = d; // d selected twice
      d.left = b;             // a cycle b → d → b
    });
    const runs = [];
    const handle = load(a, { RuleNode: (node, selection) => { runs.push(node.key); selection.add(node.left, node.right); } });
    assert.deepEqual(keys(handle.selection), [1, 2, 3, 4]);
    runs.length = 0;
    transaction(() => { a.left = null; });
    assert.deepEqual(keys(handle.selection), [1, 2, 3, 4], "b is still selected by d, which c selects");
    assert.deepEqual(runs, [1], "only a's rule ran");
    transaction(() => { c.left = null; });
    assert.deepEqual(keys(handle.selection), [1, 3], "the cycle b ↔ d, which nothing outside selects, left whole");
    assert.equal(well.holdsOf(b), 0);
    assert.equal(well.holdsOf(d), 0);
    transaction(() => { a.left = d; });
    assert.deepEqual(keys(handle.selection), [1, 2, 3, 4], "and came back");
    handle.release();
  });

  for (const seed of [1, 2, 3, 4, 5]) {
    it("equal what is reachable after every one of random changes, cycles among them (seed " + seed + ")", function () {
      let state = seed * 7919;
      const random = () => { state = (state * 1103515245 + 12345) % 2147483648; return state / 2147483648; };
      const well = openWell();
      const nodes = [];
      transaction(() => {
        for (let i = 0; i < 40; i++) { const node = new Node(); node.key = i; nodes.push(node); }
        well.root.graph = nodes[0];
        for (const node of nodes) {
          if (random() < 0.6) node.left = nodes[Math.floor(random() * nodes.length)];
          if (random() < 0.6) node.right = nodes[Math.floor(random() * nodes.length)];
        }
      });
      const close = RuleLoad.prototype.close;
      let walks = 0;
      RuleLoad.prototype.close = function () { walks++; return close.call(this); };
      const handle = load(nodes[0], selectTree);
      try {
      for (let step = 0; step < 300; step++) {
        transaction(() => {
          for (let k = 0; k < 1 + Math.floor(random() * 3); k++) {
            const node = nodes[Math.floor(random() * nodes.length)];
            const field = random() < 0.5 ? "left" : "right";
            node[field] = random() < 0.4 ? null : nodes[Math.floor(random() * nodes.length)];
          }
        });
        const expected = reachable(nodes[0]);
        assert.deepEqual(keys(handle.selection), keys(expected), "step " + step);
        for (const node of nodes) assert.equal(well.holdsOf(node), expected.has(node) ? 1 : 0, "held, step " + step);
      }
      } finally {
        RuleLoad.prototype.close = close;
      }
      assert.equal(walks, 1, "walked whole once, at the start: every removal was pruned");
      handle.release();
      assert.ok(nodes.every((node) => well.holdsOf(node) === 0));
    });
  }
});

describe("rule loads that take up filters and reads without walking whole", function () {

  /** Counts the whole walks made while `action` runs. */
  function wholeWalks(action) {
    const close = RuleLoad.prototype.close;
    let walks = 0;
    RuleLoad.prototype.close = function () { walks++; return close.call(this); };
    try { action(); } finally { RuleLoad.prototype.close = close; }
    return walks;
  }
  // A node with a note is hidden: not selected, and what it selects is not followed.
  const shown = (node) => node.note === null;
  function reachableShown(start) {
    const seen = new Set();
    const stack = [start];
    while (stack.length > 0) {
      const node = stack.pop();
      if (!node || seen.has(node) || !shown(node)) continue;
      seen.add(node);
      stack.push(node.left, node.right);
    }
    return seen;
  }

  it("lets a member that its filter excludes leave with what only it selects, and lets it back", function () {
    const well = openWell();
    const make = (key) => { const node = new Node(); node.key = key; return node; };
    let a, b, c, d, e;
    transaction(() => {
      a = well.root.graph = make(1);
      b = make(2); c = make(3); d = make(4); e = make(5);
      a.left = b; a.right = c;
      b.left = d; c.left = d; // d selected twice
      b.right = e;            // e by b alone
    });
    const told = [];
    let handle;
    assert.equal(wholeWalks(() => { handle = load(a, selectTree, { filter: shown, onChange: (joined, left) => told.push([keys(joined), keys(left)]) }); }), 1);
    assert.deepEqual(keys(handle.selection), [1, 2, 3, 4, 5]);
    told.length = 0;
    const walks = wholeWalks(() => {
      transaction(() => { b.note = new Note(); });
      assert.deepEqual(keys(handle.selection), [1, 3, 4], "b left with e; d is still selected by c");
      assert.equal(well.holdsOf(b), 0);
      assert.equal(well.holdsOf(e), 0);
      transaction(() => { b.note = null; });
      assert.deepEqual(keys(handle.selection), [1, 2, 3, 4, 5], "and came back, with e");
      transaction(() => { d.note = new Note(); c.left = null; });
      assert.deepEqual(keys(handle.selection), [1, 2, 3, 5]);
      transaction(() => { b.left = null; });
      transaction(() => { d.note = null; });
      assert.deepEqual(keys(handle.selection), [1, 2, 3, 5], "let through, but no member selects it any longer");
      transaction(() => { a.note = new Note(); });
      assert.deepEqual(keys(handle.selection), [], "the start itself");
      transaction(() => { a.note = null; });
      assert.deepEqual(keys(handle.selection), [1, 2, 3, 5]);
    });
    assert.equal(walks, 0, "none of it walked the selection whole");
    assert.deepEqual(told.slice(0, 2), [[[], [2, 5]], [[2, 5], []]]);
    handle.release();
    for (const node of [a, b, c, d, e]) assert.equal(well.holdsOf(node), 0);
  });

  for (const seed of [1, 2, 3, 4, 5]) {
    it("equal what the filter lets through after every one of random changes of filters and references (seed " + seed + ")", function () {
      let state = seed * 104729;
      const random = () => { state = (state * 1103515245 + 12345) % 2147483648; return state / 2147483648; };
      const well = openWell();
      const nodes = [];
      transaction(() => {
        for (let i = 0; i < 40; i++) { const node = new Node(); node.key = i; nodes.push(node); }
        well.root.graph = nodes[0];
        for (const node of nodes) {
          if (random() < 0.7) node.left = nodes[Math.floor(random() * nodes.length)];
          if (random() < 0.7) node.right = nodes[Math.floor(random() * nodes.length)];
        }
      });
      const members = new Set();
      const onChange = (joined, left) => {
        for (const node of joined) { assert.ok(!members.has(node), "joined twice"); members.add(node); }
        for (const node of left) { assert.ok(members.has(node), "left without being a member"); members.delete(node); }
      };
      let handle;
      const walks = wholeWalks(() => {
        handle = load(nodes[0], selectTree, { filter: shown, onChange });
        for (let step = 0; step < 300; step++) {
          transaction(() => {
            for (let k = 0; k < 1 + Math.floor(random() * 3); k++) {
              const node = nodes[Math.floor(random() * nodes.length)];
              const what = random();
              if (what < 0.4) node.note = node.note === null ? new Note() : null;
              else node[what < 0.7 ? "left" : "right"] = random() < 0.3 ? null : nodes[Math.floor(random() * nodes.length)];
            }
          });
          const expected = reachableShown(nodes[0]);
          assert.deepEqual(keys(handle.selection), keys(expected), "step " + step);
          assert.deepEqual(keys(members), keys(expected), "as onChange told it, step " + step);
          for (const node of nodes) assert.equal(well.holdsOf(node), expected.has(node) ? 1 : 0, "held, step " + step);
          // And as a load made now has it.
          if (step % 50 === 0) {
            const fresh = load(nodes[0], selectTree, { filter: shown });
            assert.deepEqual(keys(handle.selection), keys(fresh.selection));
            fresh.release();
          }
        }
      });
      assert.equal(walks, 1 + 6, "walked whole at the start only (and by the six loads made to compare)");
      handle.release();
      assert.ok(nodes.every((node) => well.holdsOf(node) === 0));
    });
  }

  for (const [name, hide] of [["filters exclude", true], ["rules select, not in memory", false]]) {
    it("settles a flush step's writes, each a transaction of its own, at the cost of what each changed: what " + name, function () {
      let well = openWell();
      const count = 300;
      transaction(() => {
        well.root.items = synchronized([]);
        for (let n = 0; n < count; n++) {
          const node = new Node();
          node.key = n;
          node.left = new Node(); // selected once the step has marked the node
          node.left.key = -1;
          well.root.items.push(node);
        }
      });
      well = reopen(well); // nothing in memory
      const root = well.root;
      const rules = {
        Object: (object, selection) => { for (const item of object.items ?? []) selection.add(item); },
        RuleNode: (node, selection) => { if (node.right !== null) selection.add(node.left); },
      };
      const handle = well.load(root, rules, hide ? { filter: (object) => !(object instanceof Node) || object.note === null } : {});
      assert.equal(handle.selection.size, 1 + count);
      const mark = new Note();
      well.addFlushStep((events) => {
        if (!events.some((event) => event.object === root && event.property === "trigger")) return;
        for (const item of root.items) {
          if (hide) item.note = mark;
          else item.right = item;
        }
      });
      const walks = wholeWalks(() => { well.atomic(() => { root.trigger = 1; }); });
      assert.equal(walks, 0, "the selection was not walked whole for any of the " + count + " writes");
      assert.equal(handle.selection.size, hide ? 1 : 1 + 2 * count);
      assert.ok(handle.loaded);
      if (!hide) assert.ok(root.items.every((item) => handle.selection.has(item.left) && well.holdsOf(item.left) === 1));
      handle.release();
    });
  }
});

describe("rule loads that grow gradually (design section 3.7)", function () {

  /** Runs the slices of growing loads until none grows. */
  function growAll(well) {
    let turns = 0;
    while (well.growing.size > 0) {
      well.grow();
      turns++;
    }
    return turns;
  }

  it("walk a slice at a time, breadth first, and end where a whole load is", function () {
    const well = withTree(5); // 31 nodes, in memory
    const progress = [];
    let acted = 0;
    const handle = load(well.root.tree, selectTree, () => { acted++; }, {
      gradual: { batch: 4 },
      onProgress: (h) => progress.push([h.selection.size, h.selected]),
    });
    assert.equal(handle.selected, false);
    assert.equal(handle.selection.size, 4, "the first slice at once");
    assert.deepEqual(keys(handle.selection), [7, 15, 23, 3].sort((a, b) => a - b), "breadth first: the root, then its children's level");
    assert.equal(acted, 0);
    const turns = growAll(well);
    assert.ok(turns >= 6, "in slices: " + turns);
    assert.equal(handle.selected, true);
    assert.equal(handle.loaded, true);
    assert.equal(acted, 1, "the action ran once, when whole");
    assert.equal(handle.selection.size, 31);
    assert.deepEqual(progress.at(-1), [31, true]);
    for (const node of handle.selection) assert.equal(well.holdsOf(node), 1);
    const whole = load(well.root.tree, selectTreeWhole);
    assert.deepEqual(keys(handle.selection), keys(whole.selection));
  });

  it("take up what changes while they grow: additions in a slice, removals once whole", function () {
    const well = withTree(5);
    const handle = load(well.root.tree, selectTree, { gradual: { batch: 3 } });
    const root = well.root.tree;
    // Taken away while growing: a subtree that was already reached, and one that was not.
    transaction(() => { root.left.left = null; });
    const extra = new Node();
    extra.key = 100;
    transaction(() => { root.right.right.right.right.right = extra; });
    growAll(well);
    const whole = load(root, selectTreeWhole);
    assert.deepEqual(keys(handle.selection), keys(whole.selection));
    assert.ok(handle.selection.has(extra));
    handle.release();
    whole.release();
  });

  it("read what is not in memory a level at a time, at the end of each slice", function () {
    const well = reopen(withTree(5)); // none in memory
    const start = well.root.tree;
    const counts = countReads(well);
    const handle = load(start, selectTree, { gradual: { batch: 100 } });
    assert.equal(handle.selection.size, 1, "the root; its children are read at the end of the slice");
    growAll(well);
    assert.equal(handle.selection.size, 31);
    assert.equal(counts.getMany, 4, "one read for each level below the root");
    assert.equal(counts.get, 0);
  });

  it("stop when released while growing, holding nothing", function () {
    const well = withTree(5);
    const handle = load(well.root.tree, selectTree, { gradual: { batch: 3 } });
    well.grow();
    const held = [...handle.selection];
    assert.ok(held.length > 3 && held.length < 31);
    handle.release();
    assert.equal(well.growing.size, 0);
    assert.ok(held.every((node) => well.holdsOf(node) === 0));
  });

  it("apply a rule again that, applied again, stops at another object not in memory", function () {
    // The rule reads into the node's note, then into its right child: neither is in memory. The
    // first slice stops it at the note; read, the rule is applied again and stops at the child.
    // Found by Webarch Studio, where such a rule waited for good and the selection stayed short.
    const well = reopen(withTree(3)); // none in memory
    const rules = {
      RuleNode: (node, selection) => {
        void node.note?.text;
        void node.right?.key;
        selection.add(node.left);
      },
    };
    const start = well.root.tree;
    const handle = load(start, rules, { gradual: { batch: 100 } });
    growAll(well);
    assert.equal(handle.selected, true);
    assert.deepEqual(keys(handle.selection), [0, 1, 3], "the root and its left children, as the rule gives");
    handle.release();
  });

  // A rule that stops three times for each node (its note, then its children), none of them in
  // memory: how many times the selection is walked whole, and how much a turn walks.
  const stopping = {
    RuleNode: (node, selection) => {
      void node.note?.text;
      void node.left?.key;
      void node.right?.key;
      selection.add(node.left, node.right);
    },
  };
  const countingWalks = (action) => {
    const close = RuleLoad.prototype.close;
    let walks = 0;
    RuleLoad.prototype.close = function () { walks++; return close.call(this); };
    try { action(); } finally { RuleLoad.prototype.close = close; }
    return walks;
  };

  it("stay gradual when their rules stop at one object after another: never walked whole", function () {
    const well = reopen(withTree(6));
    const slices = [];
    let handle;
    const walks = countingWalks(() => {
      handle = load(well.root.tree, stopping, { gradual: { batch: 4 }, onChange: (joined) => slices.push(joined.length) });
      assert.equal(handle.selected, false, "the first slice is a slice");
      growAll(well);
    });
    assert.equal(handle.selected, true);
    assert.equal(handle.selection.size, 63);
    assert.ok(slices.every((count) => count <= 4), "a slice walks no more than its batch: " + slices);
    assert.equal(walks, 0);
    handle.release();
  });

  it("not gradual, are walked once, however often their rules stop at what is not in memory", function () {
    const well = reopen(withTree(6));
    let handle;
    assert.equal(countingWalks(() => { handle = load(well.root.tree, stopping); }), 1);
    assert.equal(handle.selection.size, 63);
    // And stay right after it: what leaves, leaves.
    const root = well.root.tree;
    transaction(() => { root.left = null; });
    assert.equal(handle.selection.size, 32);
    handle.release();
  });

  it("let what is reclaimed while they grow stay out", function () {
    const well = openWell();
    transaction(() => {
      const a = new Node(), b = new Node(), c = new Node();
      a.key = 1;
      b.key = 2;
      c.key = 3;
      a.left = b;
      b.left = c;
      well.root.tree = a;
    });
    const start = well.root.tree;
    const told = [];
    const handle = load(start, selectTree, {
      gradual: { batch: 1 },
      onChange: (joined, left) => told.push({ joined: joined.map((node) => model.identityOf(node) ?? "none"), left: left.map((node) => model.identityOf(node) ?? "none") }),
    });
    const b = start.left; // queued, not yet walked
    start.left = null; // b and c are unreachable, and not held
    well.workUntilIdle();
    assert.equal(model.identityOf(b), undefined, "reclaimed");
    growAll(well);
    assert.deepEqual(keys(handle.selection), [1]);
    assert.ok(told.every(({ joined, left }) => !joined.includes("none") && !left.includes("none")), JSON.stringify(told));
    handle.release();
  });
});

describe("a load that holds what nothing else does", function () {
  it("leaves a store that validates: the pins in the root's record are Aquifer's", function () {
    const well = withTree(2);
    const handle = load(well.root.tree, selectTree);
    transaction(() => { well.root.tree = null; });
    well.workUntilIdle(); // unreachable, but held: pinned
    assert.equal(handle.selection.size, 3);
    assert.deepEqual(validateWell(well).findings, []);
    handle.release();
  });
});

describe("rule loads with a fixed filter", function () {

  it("decide once what fixedFilter settles, and watch only the rest", function () {
    const well = reopen(withTree(3));
    const watched = [];
    // Keys below 3 are settled; the others are decided by their note, which can change.
    const handle = load(well.root.tree, selectTree, {
      fixedFilter: (node) => (node.key < 3 ? node.key !== 0 : undefined),
      filter: (node) => { watched.push(node.key); return node.key < 3 ? node.key !== 0 : node.note.published || node.key === 3; },
    });
    assert.deepEqual(keys(handle.selection), [1, 2, 3]);
    assert.deepEqual([...new Set(watched)].sort((a, b) => a - b), [3, 5], "the filter ran only for what fixedFilter left open, and was reached");
    const five = well.inMemory(model.identityOf(well.root.tree)).right;
    transaction(() => { five.note.published = true; });
    assert.deepEqual(keys(handle.selection), [1, 2, 3, 5], "what the filter read changed: it ran again, and 4 and 6 are filtered in turn");
    assert.deepEqual([...new Set(watched)].sort((a, b) => a - b), [3, 4, 5, 6]);
    handle.release();
  });
});

describe("rule loads: onChange", function () {

  it("is told what joins and leaves the selection, and everything as left on release", function () {
    const well = open({ store: new MemoryStore() });
    try {
      class Link extends Synchronized {
        constructor(name) { super(); this.name = name; this.next = null; }
      }
      registerClasses({ OnChangeLink: Link });
      const a = new Link("a");
      const b = new Link("b");
      const c = new Link("c");
      a.next = b;
      well.root.chain = a;
      const seen = [];
      const handle = well.load(a, { OnChangeLink: (link, selection) => selection.add(link.next) }, {
        onChange: (joined, left) => seen.push([joined.map((link) => link.name).sort(), left.map((link) => link.name).sort()]),
      });
      assert.deepEqual(seen, [[["a", "b"], []]]);
      b.next = c;
      assert.deepEqual(seen[1], [["c"], []]);
      a.next = c;
      assert.deepEqual(seen[2], [[], ["b"]]);
      handle.release();
      assert.deepEqual(seen[3], [[], ["a", "c"]]);
    } finally {
      well.close();
    }
  });

  it("follows the changes of an object that joined when a rule ran again", function () {
    // Its rule repeater was made while the load settled from inside another rule, where
    // recording was once paused: it read nothing, and never ran again.
    const well = open({ store: new MemoryStore() });
    try {
      class Step extends Synchronized {
        constructor(name) { super(); this.name = name; this.next = null; }
      }
      registerClasses({ JoinedStep: Step });
      const first = well.root.first = new Step("first");
      const handle = well.load(first, { JoinedStep: (step, selection) => selection.add(step.next) });
      const second = new Step("second");
      first.next = second; // joins on a rerun of the first rule
      const third = new Step("third");
      second.next = third; // its own rule must see this
      assert.equal(handle.selection.has(third), true);
      second.next = null;
      assert.equal(handle.selection.has(third), false);
    } finally {
      well.close();
    }
  });

  it("is told the same by a load with a whole selector", function () {
    const well = open({ store: new MemoryStore() });
    try {
      well.root.items = synchronized([synchronized({ name: "a" }), synchronized({ name: "b" })]);
      const seen = [];
      const handle = well.load(well.root, (root, selection) => { selection.add(root.items, ...root.items); }, {
        onChange: (joined, left) => seen.push([joined.length, left.length]),
      });
      assert.deepEqual(seen, [[3, 0]]);
      well.root.items.splice(0, 1);
      assert.deepEqual(seen[1], [0, 1]);
      handle.release();
      assert.deepEqual(seen[2], [0, 2]);
    } finally {
      well.close();
    }
  });
});
