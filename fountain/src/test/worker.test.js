// Worker clients (whitepaper section 8.21): a child process that connects to the server as a
// client of the protocol, over its IPC channel, and works in parallel with it on shared objects.
import assert from "assert";
import { fileURLToPath } from "node:url";
import { transaction, Synchronized, synchronized, registerClasses, model } from "@liquefy/deepwell";
import { Session, Job } from "../index.js";
import { server } from "./harness.js";
import { defineMatchClasses, matchSelectors } from "./fixtures/matchClasses.js";

const { MatchTable, MatchRow, MatchResult } = defineMatchClasses({ Synchronized, synchronized });
registerClasses({ MatchTable, MatchRow, MatchResult });
const WORKER = fileURLToPath(new URL("./fixtures/matchWorker.js", import.meta.url));

class WorkerSession extends Session {}

const opened = [];
afterEach(() => {
  while (opened.length) {
    const { well, fountain } = opened.pop();
    fountain.close();
    well.close();
  }
});

/** A server with two tables of rows with random keys, an empty result, and a user for the worker. */
function started(rows = 300) {
  const world = server({ Session: WorkerSession, selectors: matchSelectors });
  opened.push(world);
  let seed = 7;
  const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  transaction(() => {
    const root = world.well.root;
    root.left = new MatchTable("left");
    root.right = new MatchTable("right");
    root.result = new MatchResult();
    for (let i = 0; i < rows; i++) root.left.rows.push(new MatchRow(Math.floor(random() * 1000), "l" + i));
    for (let i = 0; i < rows; i++) root.right.rows.push(new MatchRow(Math.floor(random() * 1000), "r" + i));
  });
  const admin = world.fountain.sessionFor(world.fountain.superUser);
  const worker = world.fountain.call(admin, "createUser", [{ name: "matcher", password: "m" }]);
  return { ...world, worker };
}

/** The pairs of rows with the same key, as the texts of their rows. */
function expectedPairs(left, right) {
  const pairs = [];
  for (const a of left.rows) for (const b of right.rows) if (a.key === b.key) pairs.push(a.text + "-" + b.text);
  return pairs.sort();
}

describe("worker clients (whitepaper section 8.21)", function () {
  this.timeout(60000);

  for (const thread of [false, true]) {
    describe(thread ? "in a worker thread" : "in a child process", function () {
      it("work on shared objects, and their results grow for everyone as they are written", async function () {
        const world = started();
        const { left, right, result } = world.well.root;
        const sizes = [];
        world.well.onCommit(() => {
          if (sizes.at(-1) !== result.matches.length) sizes.push(result.matches.length);
        });
        const handle = world.fountain.fork(WORKER, { user: world.worker, give: { left, right, result }, env: { MATCH_BATCH: "20" }, thread });
        assert.equal(world.fountain.sessionsOf(world.worker).length, 1, "signed in as its user");
        const code = await handle.exited;
        assert.equal(code, 0);
        assert.equal(result.done, true);
        assert.equal(result.compared, left.rows.length);
        const found = result.matches.map((match) => match.left.text + "-" + match.right.text).sort();
        assert.deepEqual(found, expectedPairs(left, right));
        assert.ok(found.length > 40, "the example has something to find: " + found.length);
        assert.ok(sizes.length >= 3, "the result grew in steps, as the worker wrote: " + sizes.join(", "));
        assert.ok(model.identityOf(result.matches[0]) !== undefined, "what it wrote is stored");
        assert.equal(world.fountain.sessionsOf(world.worker).length, 0, "its sign-in ended with it");
      });

      it("can be stopped, and its sign-in and token end with it", async function () {
        const world = started(20);
        const { left, right, result } = world.well.root;
        const handle = world.fountain.fork(WORKER, { user: world.worker, give: { left, right, result }, env: { MATCH_HOLD: "1" }, thread });
        // Until it has subscribed: the server holds what it selected.
        const views = () => [...world.fountain.views].filter((view) => view.session === handle.session);
        for (let wait = 0; wait < 400 && !(views().some((view) => view.subscriptions.size === 3)); wait++) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.ok(views().some((view) => view.subscriptions.size === 3), "subscribed to both tables and the result");
        await handle.stop();
        assert.equal(world.fountain.sessionsOf(world.worker).length, 0);
        assert.equal(views().every((view) => view.subscriptions.size === 0), true, "its subscriptions ended");
        assert.equal(result.matches.length, 0);
      });

      it("started by a job, is stopped when the job is cancelled", async function () {
        const world = started(20);
        const { left, right, result } = world.well.root;
        let handle = null;
        const jobs = world.fountain.startJobs({
          handlers: {
            match: async (job, { fork }) => {
              handle = fork(WORKER, { user: world.worker, give: { left, right, result }, env: { MATCH_HOLD: "1" }, thread });
              await handle.exited;
            },
          },
        });
        const job = world.well.atomic(() => world.fountain.enqueue(new Job("match")));
        for (let wait = 0; wait < 400 && !(handle && world.fountain.sessionsOf(world.worker).length === 1); wait++) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.equal(job.state, "running");
        world.fountain.cancelJob(job);
        await handle.exited;
        assert.notEqual(result.done, true, "stopped before it was done");
        await jobs.settled();
        assert.equal(job.state, "cancelled");
        assert.equal(world.fountain.sessionsOf(world.worker).length, 0);
        await jobs.stop();
      });

      it("started by jobs, are stopped with the jobs", async function () {
        const world = started(20);
        const { left, right, result } = world.well.root;
        let handle = null;
        const jobs = world.fountain.startJobs({
          handlers: { match: async (job, { fork }) => { handle = fork(WORKER, { user: world.worker, give: { left, right, result }, env: { MATCH_HOLD: "1" }, thread }); await handle.exited; } },
        });
        world.well.atomic(() => world.fountain.enqueue(new Job("match")));
        for (let wait = 0; wait < 400 && handle === null; wait++) await new Promise((resolve) => setTimeout(resolve, 10));
        await jobs.stop(); // resolves once the worker has exited
        assert.notEqual(await Promise.race([handle.exited, "running"]), "running", "it has exited");
        assert.equal(world.fountain.sessionsOf(world.worker).length, 0);
      });
    });
  }

  it("is refused a user without an account, and objects that are not stored", function () {
    const world = started(1);
    assert.throws(() => world.fountain.fork(WORKER, { user: null }), /signs in as a user with an account/);
    assert.throws(() => world.fountain.fork(WORKER, { user: world.worker, give: { loose: new MatchResult() } }), /not one/);
    assert.equal(world.fountain.sessionsOf(world.worker).length, 0, "nothing was left signed in");
  });
});
