import assert from "node:assert/strict";
import { scenarios, recordScenario } from "../recording/scenarios.js";
import { describe as describeFrame } from "../view/describe.js";
import { treeLayout, layoutSignature, LEVEL_GAP, SIBLING_GAP } from "../view/treeLayout.js";

const object = (id, treeParent, region = "r0", display = "stable") => ({ id, treeParent, region, display });

describe("treeLayout", () => {
  it("puts the root at the top, children a level below, and a parent centred over them", () => {
    const { positions, hanging } = treeLayout([
      object("root", null, "r0", "root"), object("a", "root"), object("b", "root"), object("a1", "a"), object("a2", "a"), object("a3", "a"),
    ]);
    assert.deepEqual(positions.get("root"), { x: 0, y: 0 });
    assert.equal(positions.get("a").y, LEVEL_GAP);
    assert.equal(positions.get("a2").y, 2 * LEVEL_GAP);
    assert.equal(positions.get("a").x, positions.get("a2").x, "centred over its three children");
    assert.equal(positions.get("a2").x - positions.get("a1").x, SIBLING_GAP);
    assert.ok(positions.get("b").x > positions.get("a3").x, "a sibling's subtree is beside, not under");
    assert.deepEqual(hanging, []);
  });

  it("keeps a parent's own region's children together, and leaves what is not under the root to float", () => {
    const { positions, hanging, rows } = treeLayout([
      object("root", null, "r0", "root"), object("x", "root", "r2"), object("y", "root", "r0"), object("z", "root", "r2"),
      object("cut", null, "r3", "unstable"), object("c1", "cut", "r3", "suspended"), object("c2", "cut", "r3", "suspended"), object("c11", "c1", "r3", "suspended"),
      object("gone", "root", "r0", "reclaimed"),
      { ...object("was", null, "r0", "unstable"), formerParent: "y" }, object("under", "was", "r0", "suspended"),
    ]);
    const order = ["x", "y", "z"].sort((a, b) => positions.get(a).x - positions.get(b).x);
    assert.deepEqual(order, ["y", "x", "z"], "the root's own region first, then the others together");
    assert.ok(!positions.has("cut") && !positions.has("c1"));
    // What was cut stays where it hung, with what hangs from it; so does a ghost.
    assert.equal(positions.get("was").y, positions.get("y").y + LEVEL_GAP);
    assert.equal(positions.get("under").y, positions.get("was").y + LEVEL_GAP);
    assert.equal(positions.get("gone").y, LEVEL_GAP);
    assert.deepEqual(hanging, [{ top: "cut", bottom: "c1" }, { top: "c1", bottom: "c11" }, { top: "cut", bottom: "c2" }]);
    assert.deepEqual(rows, [["c1", "c2"]]);
  });

  it("gives no constraints for parents that form a loop", () => {
    const { positions, hanging } = treeLayout([object("root", null, "r0", "root"), object("a", "b"), object("b", "a")]);
    assert.equal(positions.size, 1);
    assert.deepEqual(hanging, []);
  });

  for (const scenario of scenarios) {
    it(`${scenario.key}: every frame is a strict tree, and the rest hangs without loops`, () => {
      const { timeline } = recordScenario(scenario.key, {}, {});
      const signatures = new Set();
      for (let i = 0; i < timeline.length; i++) {
        const view = describeFrame(timeline.stateAt(i), timeline.stateAt(i - 1), timeline.frame(i));
        const layout = treeLayout(view.objects);
        signatures.add(layoutSignature(layout));
        const byId = new Map(view.objects.map((each) => [each.id, each]));
        const taken = new Set();
        for (const [id, { x, y }] of layout.positions) {
          const key = `${x},${y}`;
          assert.ok(!taken.has(key), `frame ${i}: two objects at ${key}`);
          taken.add(key);
          const parent = byId.get(id).treeParent ?? byId.get(id).formerParent;
          if (byId.get(id).display === "root") continue;
          assert.ok(layout.positions.has(parent), `frame ${i}: ${id} is under the root through its parent`);
          assert.equal(y, layout.positions.get(parent).y + LEVEL_GAP, `frame ${i}: ${id} is one level below its parent`);
        }
        // Subtrees of siblings do not overlap: at each level, the order of the objects is the order of their parents.
        const levels = new Map();
        for (const [id, { x, y }] of layout.positions) {
          if (!levels.has(y)) levels.set(y, []);
          levels.get(y).push({ id, x });
        }
        for (const level of levels.values()) {
          level.sort((a, b) => a.x - b.x);
          const parents = level.map(({ id }) => byId.get(id).treeParent ?? byId.get(id).formerParent).filter((parent) => layout.positions.has(parent)).map((parent) => layout.positions.get(parent).x);
          for (let k = 1; k < parents.length; k++) assert.ok(parents[k] >= parents[k - 1], `frame ${i}: tree edges cross`);
        }
        // Each hanging child has one parent, and is not on the tree.
        const bottoms = new Set();
        for (const { top, bottom } of layout.hanging) {
          assert.ok(!layout.positions.has(bottom) && !layout.positions.has(top), `frame ${i}: a hanging edge on the tree`);
          assert.ok(!bottoms.has(bottom), `frame ${i}: ${bottom} hangs twice`);
          bottoms.add(bottom);
        }
      }
      assert.ok(signatures.size > 1, "the layout changes over the recording");
    });
  }
});
