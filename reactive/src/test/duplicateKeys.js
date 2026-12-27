import { getWorld } from "../cascade.js";
import assert from "assert";

// One object per key and build: a second one with the same key would
// silently take the first one's place.
describe("duplicate keys in one build", function () {
  const { temporal, repeat } = getWorld({ name: "duplicateKeys" });

  it("throws - naming the key", function () {
    assert.throws(() => repeat(() => {
      temporal({ label: "first" }, "item");
      temporal({ label: "second" }, "item");
    }), /Duplicate key "item"/);
  });

  it("the same key in two builds is fine, and so is it again in the next run of one", function () {
    const data = temporal({ run: 1 });
    repeat(() => { temporal({ label: "a" }, "item"); });
    repeat(() => { data.run; temporal({ label: "b" }, "item"); });
    data.run = 2;
  });
});

// A build that threw on a duplicate key keeps no keys: the next run, without
// the duplicate, builds - its first key not taken for a second one.
describe("a build that threw on a duplicate key", function () {
  const { temporal, repeat } = getWorld({ name: "duplicateKeysAfterThrow" });

  it("runs again without the duplicate", function () {
    const data = temporal({ twice: true });
    const built = [];
    assert.throws(() => repeat(() => {
      built.push(temporal({ label: "first" }, "item"));
      if (data.twice) temporal({ label: "second" }, "item");
    }), /Duplicate key "item"/);
    data.twice = false;
    assert.equal(built.length, 2);
    assert.equal(built[1].label, "first");
  });
});
