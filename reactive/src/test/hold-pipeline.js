import { getWorld } from "../cascade.js";
import assert from "assert";

// Holding a pipeline (holdRepeater/releaseRepeater): a root repeater and
// everything run within it do none of their work while held - what changes
// meanwhile waits, still subscribed, keeping what it wrote - and, released,
// only what changed runs, in order. For a page kept built while another is
// shown (cascade.dom's kept()): shown again, it is brought up to date without
// running what didn't change - unlike retraction, which runs all of it again.
describe("holding a pipeline", function () {
  function world() {
    return getWorld({ name: "hold-pipeline-" + Math.random() });
  }

  // A page: a root rendering one row per item, each reading its own item
  function page({ observable, repeat }) {
    const items = observable([observable({ label: "a" }), observable({ label: "b" }), observable({ label: "c" })]);
    const runs = { root: 0, rows: [] };
    const shown = {};
    const root = repeat(() => {
      runs.root++;
      items.forEach((item, index) => {
        repeat(() => {
          runs.rows.push(index);
          shown[index] = item.label;
        });
      });
    }, { independent: true });
    return { items, runs, shown, root };
  }

  it("runs nothing while held, and only what changed once released", function () {
    const { observable, repeat, holdRepeater, releaseRepeater } = world();
    const { items, runs, shown, root } = page({ observable, repeat });
    runs.rows.length = 0;

    holdRepeater(root);
    items[1].label = "B";
    items[1].label = "BB";
    assert.deepStrictEqual(runs.rows, [], "nothing ran while held");
    assert.strictEqual(shown[1], "b", "what it shows is as it was");

    releaseRepeater(root);
    assert.deepStrictEqual(runs.rows, [1], "only the row that changed ran - once");
    assert.strictEqual(shown[1], "BB");
    assert.strictEqual(runs.root, 1, "the root didn't run again");
  });

  it("keeps following while held: a change after release runs as ever", function () {
    const { observable, repeat, holdRepeater, releaseRepeater } = world();
    const { items, runs, shown, root } = page({ observable, repeat });
    holdRepeater(root);
    releaseRepeater(root);
    runs.rows.length = 0;

    items[2].label = "C";
    assert.deepStrictEqual(runs.rows, [2]);
    assert.strictEqual(shown[2], "C");
  });

  it("the root itself changed while held: run once released, its rows kept", function () {
    const { observable, repeat, holdRepeater, releaseRepeater } = world();
    const { items, runs, shown, root } = page({ observable, repeat });
    runs.rows.length = 0;

    holdRepeater(root);
    items.push(observable({ label: "d" }));
    assert.strictEqual(runs.root, 1);

    releaseRepeater(root);
    assert.strictEqual(runs.root, 2);
    assert.strictEqual(shown[3], "d");
  });

  it("what was queued already when it was held waits too", function () {
    const { observable, repeat, holdRepeater, releaseRepeater, transaction } = world();
    const { items, runs, shown, root } = page({ observable, repeat });
    runs.rows.length = 0;

    // Changed within a transaction - queued, not run yet - and held before it ends
    transaction(() => {
      items[0].label = "A";
      holdRepeater(root);
    });
    assert.deepStrictEqual(runs.rows, [], "held before it ran: it waits");
    assert.strictEqual(shown[0], "a");

    releaseRepeater(root);
    assert.deepStrictEqual(runs.rows, [0]);
    assert.strictEqual(shown[0], "A");
  });

  it("holds only its own pipeline: another goes on", function () {
    const { observable, repeat, holdRepeater, releaseRepeater } = world();
    const { items, root } = page({ observable, repeat });
    const elsewhere = [];
    repeat(() => { elsewhere.push(items[0].label); }, { independent: true });

    holdRepeater(root);
    items[0].label = "A";
    assert.deepStrictEqual(elsewhere, ["a", "A"]);
    releaseRepeater(root);
  });

  it("released from within another pipeline's work, runs right there - before it goes on", function () {
    const { observable, repeat, holdRepeater, releaseRepeater } = world();
    const { items, runs, shown, root } = page({ observable, repeat });
    runs.rows.length = 0;
    holdRepeater(root);
    items[1].label = "B";
    // A frame showing the page again: releases it, then reads what it shows
    const view = observable({ shown: false });
    const seen = [];
    repeat(() => {
      if (!view.shown) return;
      releaseRepeater(root);
      seen.push(shown[1]);
    }, { independent: true });

    view.shown = true;
    assert.deepStrictEqual(seen, ["B"], "up to date by the time it went on");
    assert.deepStrictEqual(runs.rows, [1]);
  });

  it("released within a transaction, runs at its end", function () {
    const { observable, repeat, holdRepeater, releaseRepeater, transaction } = world();
    const { items, runs, shown, root } = page({ observable, repeat });
    runs.rows.length = 0;
    holdRepeater(root);
    items[1].label = "B";

    transaction(() => {
      releaseRepeater(root);
      assert.deepStrictEqual(runs.rows, [], "not within it");
    });
    assert.deepStrictEqual(runs.rows, [1]);
    assert.strictEqual(shown[1], "B");
  });
});
