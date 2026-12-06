import { getWorld, newWorld } from "../cascade.js";
import assert from "assert";

// A world of its own, made without onEventGlobal: listeners are added afterwards.
const { observable, transaction, onEvent } = getWorld({ name: "on-event test" });

describe("onEvent()", function () {

  it("calls its listeners with every set, delete and array change, until removed", function () {
    const object = observable({ a: 1, list: observable([]) });
    const seen = [];
    const other = [];
    const remove = onEvent((event) => seen.push(event.type + ":" + String(event.property ?? event.index)));
    const removeOther = onEvent((event) => other.push(event.type));
    transaction(() => {
      object.a = 2;
      delete object.a;
      object.list.push("x");
    });
    assert.deepEqual(seen, ["set:a", "delete:a", "splice:0"]);
    assert.deepEqual(other, ["set", "delete", "splice"]);
    remove();
    object.b = 3;
    assert.equal(seen.length, 3);
    assert.deepEqual(other, ["set", "delete", "splice", "set"]);
    removeOther();
  });

  it("gives the event's object, and its old and new values", function () {
    const object = observable({ a: 1 });
    const events = [];
    const remove = onEvent((event) => events.push(event));
    object.a = 5;
    remove();
    assert.equal(events.length, 1);
    assert.equal(events[0].object, object);
    assert.equal(events[0].oldValue, 1);
    assert.equal(events[0].newValue, 5);
  });
});

describe("newWorld()", function () {

  it("gives a world of its own each time, apart from those of getWorld()", function () {
    const first = newWorld({ name: "same name" });
    const second = newWorld({ name: "same name" });
    assert.notEqual(first, second);
    assert.notEqual(getWorld({ name: "same name" }), first);
    assert.equal(getWorld({ name: "same name" }), getWorld({ name: "same name" }));
    // They work, and do not see each other.
    const object = first.observable({ a: 1 });
    const seen = [];
    second.onEvent((event) => seen.push(event));
    let runs = 0;
    first.repeat(() => { runs++; return object.a; });
    object.a = 2;
    assert.equal(runs, 2);
    assert.deepEqual(seen, []);
  });
});
