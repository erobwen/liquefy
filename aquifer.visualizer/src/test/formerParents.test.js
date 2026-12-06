import assert from "node:assert/strict";
import { scenarios, recordScenario } from "../recording/scenarios.js";
import { describe as describeFrame } from "../view/describe.js";
import { formerParentsOf } from "../view/formerParents.js";
import { treeLayout } from "../view/treeLayout.js";

describe("formerParentsOf", () => {
  for (const scenario of scenarios) {
    it(`${scenario.key}: each object without a tree parent has the last one it had`, () => {
      const { timeline } = recordScenario(scenario.key, scenario.key === "random" ? { transactions: 120 } : {}, {});
      const former = formerParentsOf(timeline);
      assert.equal(former.length, timeline.length);
      // The same, found the slow way: from the whole state after every frame.
      const last = new Map();
      let cuts = 0;
      let kept = 0;
      for (let i = 0; i < timeline.length; i++) {
        const state = timeline.stateAt(i);
        const expected = new Map();
        const present = new Set();
        for (const [key, value] of state) {
          if (!key.startsWith("g/")) continue;
          const id = key.slice(2);
          present.add(id);
          if (value.treeParent) last.set(id, value.treeParent);
          else if (last.has(id)) expected.set(id, last.get(id));
        }
        // What this frame reclaimed is kept for the frame, as a ghost.
        for (const [key, value] of timeline.frame(i).writes) {
          if (key.startsWith("g/") && value === null && last.has(key.slice(2))) expected.set(key.slice(2), last.get(key.slice(2)));
        }
        for (const id of [...last.keys()]) if (!present.has(id)) last.delete(id);
        assert.deepEqual(new Map([...former[i]].sort()), new Map([...expected].sort()), `frame ${i}`);
        cuts += expected.size;

        // In the tree layout, what was cut from an object on the tree is still placed under it.
        const view = describeFrame(state, timeline.stateAt(i - 1), timeline.frame(i));
        const shown = new Set(view.objects.map((object) => object.id));
        for (const object of view.objects) {
          const parent = object.treeParent ? null : former[i].get(object.id) ?? null;
          object.formerParent = parent !== null && shown.has(parent) ? parent : null;
        }
        const { positions } = treeLayout(view.objects);
        for (const object of view.objects) {
          if (object.formerParent !== null && positions.has(object.formerParent)) {
            assert.ok(positions.has(object.id), `frame ${i}: ${object.id} stays under ${object.formerParent}`);
            kept++;
          }
        }
      }
      if (["delete-document", "suspension", "random"].includes(scenario.key)) assert.ok(cuts > 0 && kept > 0, "the scenario cuts objects, and they are kept in place");
    });
  }
});
