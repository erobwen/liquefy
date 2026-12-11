import assert from "assert";
import { MemoryStore } from "@liquefy/aquifer";
import { open } from "@liquefy/deepwell";
import { createFountain, Session, classesDigest, PROTOCOL, Scheduler } from "../index.js";
import { SCRYPT } from "./harness.js";

// The time, as the scheduler sees it: each call of work() costs what it is told to.
let clock = 0;
const done = []; // the calls taken, in order: "<client>:<n>"

class BusySession extends Session {
  work(client, n, cost = 2) {
    clock += cost;
    done.push(client + ":" + n);
    return n;
  }
}

const opened = [];
afterEach(() => {
  while (opened.length) {
    const { well, fountain } = opened.pop();
    fountain.close();
    well.close();
  }
});

/** A server whose scheduler counts the fake clock: `schedule` as createFountain takes it. */
function busyServer(schedule = {}, options = {}) {
  clock = 0;
  done.length = 0;
  const well = open({ store: new MemoryStore() });
  const errors = [];
  const fountain = createFountain({
    well, Session: BusySession, superUser: { name: "admin", password: "secret" }, scrypt: SCRYPT, asyncPasswords: false,
    schedule: { budget: 10, now: () => clock, ...schedule }, onError: (error) => errors.push(error), ...options,
  });
  opened.push({ well, fountain });
  return { well, fountain, errors };
}

/** A client of a priority class, connected and welcomed: `call(n, cost)` sends a call; `answers` are what came back. */
function client(fountain, name, priority) {
  const answers = [];
  const connection = fountain.connect((message) => {
    if (message.type === "result" || message.type === "error") answers.push(message);
  }, { priority });
  connection.receive({ type: "hello", protocol: PROTOCOL, classes: classesDigest(), client: name });
  let next = 1;
  return {
    connection, answers,
    call: (n, cost) => connection.receive({ type: "call", call: next++, method: "work", args: cost === undefined ? [name, n] : [name, n, cost] }),
  };
}

/** Lets the event loop come round until nothing waits. */
async function drained(fountain) {
  for (let i = 0; i < 10000 && fountain.scheduler.waits(); i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fountain.scheduler.waits(), false, "drained");
}

describe("the scheduler: the order in which clients' messages are taken", function () {

  it("takes a message at once while the server keeps up", function () {
    const { fountain } = busyServer();
    const ann = client(fountain, "ann", "interactive");
    ann.call(1);
    ann.call(2);
    assert.deepEqual(done, ["ann:1", "ann:2"], "taken as they came, before receive returned");
    assert.equal(ann.answers.length, 2);
    assert.equal(fountain.scheduler.stats().taken.queued, 0);
  });

  it("lets a person's message ahead of a backlog of workers' messages", async function () {
    const { fountain } = busyServer();
    const workers = [1, 2, 3, 4].map((i) => client(fountain, "w" + i, "worker"));
    const ann = client(fountain, "ann", "interactive");
    // A burst: each worker sends 50 calls of 2 ms, all in one turn of the event loop, then ann one.
    for (let n = 1; n <= 50; n++) for (const worker of workers) worker.call(n);
    ann.call(1);
    const queued = fountain.scheduler.stats();
    assert.ok(queued.classes.worker.messages > 150, "the workers' messages wait");
    assert.equal(queued.classes.interactive.messages, 1);

    await drained(fountain);
    const at = done.indexOf("ann:1");
    assert.ok(at >= 0);
    // Taken at once: 5 calls fill the budget of 10 ms; of what waited, ann's is the first.
    const takenFirst = done.slice(0, at).length;
    assert.ok(takenFirst <= 6, "ann waited for " + takenFirst + " calls, not for the 200 of the workers");
    assert.equal(done.length, 201, "everything is taken");
  });

  it("keeps each client's messages in the order it sent them", async function () {
    const { fountain } = busyServer({ budget: 3 });
    const one = client(fountain, "one", "worker");
    const two = client(fountain, "two", "worker");
    const ann = client(fountain, "ann", "interactive");
    for (let n = 1; n <= 30; n++) {
      one.call(n);
      two.call(n);
      if (n % 3 === 0) ann.call(n / 3);
    }
    await drained(fountain);
    for (const name of ["one", "two", "ann"]) {
      const own = done.filter((entry) => entry.startsWith(name + ":")).map((entry) => Number(entry.split(":")[1]));
      assert.deepEqual(own, [...own].sort((a, b) => a - b), name + "'s in order");
      assert.equal(own.length, name === "ann" ? 10 : 30);
    }
    for (const each of [one, two, ann]) assert.deepEqual(each.answers.map((answer) => answer.call), each.answers.map((_, i) => i + 1));
  });

  it("gives each class its share, and shuts none out", async function () {
    const { fountain } = busyServer({ budget: 1 }); // one call a turn
    const ann = client(fountain, "ann", "interactive");
    const worker = client(fountain, "w", "worker");
    const batch = client(fountain, "b", "background");
    // Each fills the budget alone: everything after the first call waits.
    for (let n = 1; n <= 200; n++) {
      ann.call(n);
      worker.call(n);
      batch.call(n);
    }
    await drained(fountain);
    // Of the first 110 taken, by the weights 8 : 2 : 1: about 80, 20 and 10.
    const first = done.slice(0, 110);
    const count = (name) => first.filter((entry) => entry.startsWith(name + ":")).length;
    assert.ok(Math.abs(count("ann") - 80) <= 3, "ann: " + count("ann"));
    assert.ok(Math.abs(count("w") - 20) <= 3, "worker: " + count("w"));
    assert.ok(Math.abs(count("b") - 10) <= 3, "background: " + count("b"));
    assert.equal(done.length, 600);
  });

  it("takes turns between the clients of a class", async function () {
    const { fountain } = busyServer({ budget: 1 });
    const one = client(fountain, "one", "worker");
    const two = client(fountain, "two", "worker");
    for (let n = 1; n <= 20; n++) one.call(n);
    for (let n = 1; n <= 20; n++) two.call(n);
    await drained(fountain);
    const firstOfTwo = done.indexOf("two:1");
    assert.ok(firstOfTwo <= 3, "two does not wait for all of one's: " + firstOfTwo);
  });

  it("does not save up a share for a class that was idle", async function () {
    const { fountain } = busyServer({ budget: 1 });
    const worker = client(fountain, "w", "worker");
    const batch = client(fountain, "b", "background");
    // The worker is busy alone for a while, and its pass grows.
    for (let n = 1; n <= 100; n++) worker.call(n);
    await drained(fountain);
    done.length = 0;
    for (let n = 1; n <= 30; n++) {
      worker.call(n);
      batch.call(n);
    }
    await drained(fountain);
    const first = done.slice(0, 20);
    assert.ok(first.filter((entry) => entry.startsWith("w:")).length >= 12, "the worker keeps its share against the one that was idle: " + first.join(" "));
  });

  it("names classes of the application's, and falls back to the least for a name it does not have", async function () {
    const { fountain, errors } = busyServer({ weights: { people: 10, batch: 1 } });
    const ann = client(fountain, "ann", "people");
    assert.equal(ann.connection.priority, "people");
    const stray = client(fountain, "stray", "interactive");
    assert.equal(stray.connection.priority, "batch", "not refused, and not raised above others");
    assert.match(errors[0].message, /No priority class "interactive"/);
    assert.throws(() => createFountain({ well: open({ store: new MemoryStore() }), schedule: { weights: { a: 0 } } }), /above 0/);
    assert.throws(() => new Scheduler({ budget: 0 }), /budget/);
  });

  it("refuses a fork of a class that is not one, before it starts anything", function () {
    const { fountain } = busyServer();
    assert.throws(() => fountain.fork("./nothing.js", { user: fountain.superUser, priority: "urgent" }), /No priority class "urgent"/);
  });

  it("drops what a closed connection had waiting", async function () {
    const { fountain } = busyServer({ budget: 1 });
    const one = client(fountain, "one", "worker");
    const two = client(fountain, "two", "worker");
    for (let n = 1; n <= 10; n++) {
      one.call(n);
      two.call(n);
    }
    one.connection.close();
    await drained(fountain);
    assert.equal(done.filter((entry) => entry.startsWith("one:")).length, 1, "only the one taken before it closed");
    assert.equal(done.filter((entry) => entry.startsWith("two:")).length, 10);
  });

  it("says what waits, by class, and for how long", function () {
    const { fountain } = busyServer();
    const worker = client(fountain, "w", "worker");
    for (let n = 1; n <= 10; n++) worker.call(n);
    clock += 30;
    const stats = fountain.scheduler.stats();
    assert.deepEqual(stats.classes.worker.connections, 1);
    assert.equal(stats.classes.worker.messages, 5);
    assert.equal(stats.classes.worker.longestWait, 30);
    assert.deepEqual(stats.classes.interactive, { connections: 0, messages: 0, longestWait: 0 });
    assert.deepEqual(stats.taken, { direct: 6, queued: 0 }, "the hello and five calls");
  });

  it("takes every message at once with schedule: false", function () {
    const { fountain } = busyServer({}, { schedule: false });
    assert.equal(fountain.scheduler, null);
    const worker = client(fountain, "w", "worker");
    for (let n = 1; n <= 50; n++) worker.call(n);
    assert.equal(done.length, 50);
  });

  it("stops with the server", function () {
    const { fountain } = busyServer();
    const worker = client(fountain, "w", "worker");
    for (let n = 1; n <= 50; n++) worker.call(n);
    fountain.close();
    assert.equal(fountain.scheduler.waits(), false);
    assert.equal(fountain.scheduler.tick, null);
  });
});
