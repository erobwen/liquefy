// Worker clients (whitepaper section 8.21): a child process that connects to the server as a
// client of the protocol, over its IPC channel, and works in parallel with it on shared objects.
import assert from "assert";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
        const end = await handle.exited;
        assert.equal(end.code, 0);
        assert.equal(end.reason, "done");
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

const ENDING = fileURLToPath(new URL("./fixtures/endingWorker.js", import.meta.url));
const FORKING_SERVER = fileURLToPath(new URL("./fixtures/forkingServer.js", import.meta.url));

/** Whether a process is there. */
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

async function until(condition, what, ms = 5000) {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error("Timed out waiting for " + what + ".");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("how a worker ends (workers.md)", function () {
  this.timeout(30000);
  let base;
  beforeEach(function () { base = mkdtempSync(join(tmpdir(), "fountain-workers-")); });
  afterEach(function () { rmSync(base, { recursive: true, force: true }); });

  /** Forks the ending worker, signed in as a user of its own, and says what is left of it once it ends. */
  function ending(way, options = {}) {
    const world = started(1);
    const ends = [];
    world.fountain.onWorkerEnd = (end, { user }) => ends.push({ end, user });
    const handle = world.fountain.fork(options.module || ENDING, { user: world.worker, env: { WORKER_END: way, WORKER_PIDFILE: join(base, "pid") }, stderr: 4096, ...options });
    const leftover = () => {
      assert.equal(world.fountain.workerTokens.size, 0, "no token of the worker is left");
      assert.equal(world.worker.account.tokens.length, 0, "and none was ever stored");
      assert.equal(world.fountain.sessionsOf(world.worker).length, 0, "its sign-in ended");
      assert.equal(ends.length, 1, "onWorkerEnd was told, once");
      assert.equal(ends[0].user, world.worker);
    };
    return { world, handle, leftover, ends };
  }

  for (const thread of [false, true]) {
    describe(thread ? "in a worker thread" : "in a child process", function () {
      it("that ends of itself is done, with its code", async function () {
        const { handle, leftover } = ending("done", { thread });
        const end = await handle.exited;
        assert.equal(end.reason, "done");
        assert.equal(end.code, 0);
        leftover();
      });

      it("that throws has crashed, with the error's message", async function () {
        const { handle, leftover } = ending("throw", { thread });
        const end = await handle.exited;
        assert.equal(end.reason, "crashed", JSON.stringify(end));
        assert.match(end.error, /A bad book/);
        leftover();
      });

      it("that exits with a code of its own has failed, with the end of its stderr", async function () {
        const { handle, leftover } = ending("exit3", { thread });
        const end = await handle.exited;
        assert.equal(end.reason, "failed", JSON.stringify(end));
        assert.equal(end.code, 3);
        assert.match(end.stderr, /cannot convert book 17/);
        leftover();
      });

      it("that answers no heartbeat is killed, as unresponsive", async function () {
        const { handle, leftover } = ending("busy", { thread, heartbeat: { every: 50, missed: 3 } });
        const end = await handle.exited;
        assert.equal(end.reason, "unresponsive", JSON.stringify(end));
        if (!thread) assert.equal(alive(handle.pid), false, "and is gone");
        leftover();
      });

      it("that lives longer than its timeout is stopped, as timeout", async function () {
        const { handle, leftover } = ending("hold", { thread, timeout: 300 });
        const end = await handle.exited;
        assert.equal(end.reason, "timeout");
        leftover();
      });

      it("that is stopped says so", async function () {
        const { handle, leftover } = ending("hold", { thread });
        await until(() => existsSync(join(base, "pid")), "the worker to sign in");
        const end = await handle.stop();
        assert.equal(end.reason, "stopped");
        leftover();
      });

      it("whose module is not there failed to start, and exited settles", async function () {
        const { handle, leftover } = ending("done", { thread, module: join(base, "no-such-worker.js") });
        const end = await handle.exited;
        assert.equal(end.reason, "spawn-failed");
        assert.match(end.error, /no module at/);
        leftover();
      });
    });
  }

  it("answers the heartbeat by itself, and the job that started it shows when it was last heard from", async function () {
    const world = started(1);
    const seen = [];
    let handle = null;
    // Pinged often, to see pongs soon. Missed: 50 gives a slow machine 2 s to start the worker,
    // which is not what is tested: at 3, a busy machine had it ended as unresponsive first.
    const jobs = world.fountain.startJobs({
      handlers: { hold: async (job, { fork }) => { handle = fork(ENDING, { user: world.worker, env: { WORKER_END: "hold" }, heartbeat: { every: 40, missed: 50 } }); await handle.exited; } },
    });
    const job = world.well.atomic(() => world.fountain.enqueue(new Job("hold")));
    world.well.onCommit(() => { if (job.worker) seen.push(job.worker.lastSeen); });
    await until(() => handle !== null && job.worker !== null && job.worker.lastSeen > job.worker.started, "a heartbeat on the job", 8000);
    assert.equal(job.worker.pid, handle.pid);
    assert.ok(Object.isFrozen(job.worker));
    world.fountain.cancelJob(job);
    const end = await handle.exited;
    assert.equal(end.reason, "stopped");
    await jobs.settled();
    assert.equal(job.state, "cancelled");
    assert.equal(job.worker, null, "gone with the worker");
    await jobs.stop();
  });

  it("ignoring SIGTERM, is killed when stopGrace is over", async function () {
    const { handle, leftover } = ending("ignore-term", { stopGrace: 300 });
    await until(() => existsSync(join(base, "pid")), "the worker to sign in");
    const asked = Date.now();
    const end = await handle.stop();
    assert.equal(end.reason, "stopped");
    if (process.platform !== "win32") {
      // On Windows a process is ended at once, whatever the signal.
      assert.equal(end.signal, "SIGKILL");
      assert.ok(Date.now() - asked >= 250, "after the grace");
    }
    assert.equal(alive(handle.pid), false);
    leftover();
  });

  it("with killTree, takes the programs it started with it", async function () {
    const { handle, leftover } = ending("grandchild", { killTree: true, stopGrace: 300 });
    await until(() => existsSync(join(base, "pid")), "the grandchild to start");
    const grandchild = Number(readFileSync(join(base, "pid"), "utf8"));
    assert.equal(alive(grandchild), true);
    await handle.stop();
    await until(() => !alive(grandchild), "the grandchild to be gone");
    leftover();
  });

  it("started outside a job, is stopped when the Fountain closes", async function () {
    const { world, handle } = ending("hold");
    await until(() => existsSync(join(base, "pid")), "the worker to sign in");
    world.fountain.close();
    const end = await handle.exited;
    assert.equal(end.reason, "stopped");
  });

  it("does not outlive a server that is killed", async function () {
    const pidfile = join(base, "pid");
    const server = spawn(process.execPath, [FORKING_SERVER, pidfile], { stdio: ["ignore", "pipe", "inherit"] });
    await until(() => existsSync(pidfile), "the worker to sign in", 10000);
    const worker = Number(readFileSync(pidfile, "utf8"));
    assert.equal(alive(worker), true);
    server.kill("SIGKILL");
    await until(() => !alive(worker), "the worker to see its server gone", 10000);
  });
});
