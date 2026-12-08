import assert from "assert";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "@liquefy/aquifer";
import { Synchronized, synchronized, registerClasses } from "@liquefy/deepwell";
import { Session, Job, runProcess } from "../index.js";
import { createClientStore } from "../client/store.js";
import { server, link, pump } from "./harness.js";

// Pictures in an album, each with the job that is working on it, if any.
class Album extends Synchronized {
  constructor() {
    super();
    this.pictures = synchronized([]);
  }
}
class Picture extends Synchronized {
  constructor(name) {
    super();
    this.name = name;
    this.job = null;
    this.result = null;
  }
}
registerClasses({ JobAlbum: Album, JobPicture: Picture });

class JobSession extends Session {
  signedIn() { this.home = this.fountain.well.root.album; }
  /** Queues work on the first `count` pictures, and answers at once. */
  work(kind, count) {
    const pictures = this.fountain.well.root.album.pictures;
    for (const picture of [...pictures].slice(0, count)) {
      picture.job = this.fountain.enqueue(new Job(kind, { target: picture }));
    }
    return count;
  }
  cancel(picture) { this.fountain.cancelJob(picture.job); }
  ping() { return "pong"; }
}
const selectors = { album: { JobAlbum: (album, selection) => selection.add(...album.pictures), JobPicture: (picture, selection) => { if (picture.job) selection.add(picture.job); } } };

function clientStore() {
  const store = createClientStore();
  class ClientAlbum extends store.Synchronized {}
  class ClientPicture extends store.Synchronized {}
  store.registerClasses({ JobAlbum: ClientAlbum, JobPicture: ClientPicture });
  return store;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A program that takes a while, writes a file into a directory, and can be told to fail. */
const PROGRAM = `
const [, name, directory, ms, fail] = process.argv; // with -e, the arguments follow node itself
setTimeout(() => {
  if (fail === "fail") { console.error("cannot convert " + name); process.exit(3); }
  require("node:fs").writeFileSync(require("node:path").join(directory, name + ".out"), "converted " + name);
  console.log("ok " + name);
}, Number(ms));
`;

describe("jobs", function () {
  this.timeout(20000);
  let world;
  let base;

  beforeEach(function () {
    base = mkdtempSync(join(tmpdir(), "fountain-jobs-"));
  });
  afterEach(function () {
    world.fountain.close();
    world.well.close();
    rmSync(base, { recursive: true, force: true });
  });

  function started(count, store = new MemoryStore()) {
    const fresh = store.first("o/") === undefined;
    world = server({ store, Session: JobSession, selectors, ...(fresh ? {} : { superUser: undefined }) });
    const { fountain, well } = world;
    if (fresh) {
      const admin = fountain.sessionFor(fountain.superUser);
      fountain.call(admin, "createUser", [{ name: "alice", password: "a" }]);
      well.atomic(() => {
        well.root.album = new Album();
        for (let i = 0; i < count; i++) well.root.album.pictures.push(new Picture("p" + i));
      });
    }
    return world;
  }

  async function member() {
    const store = clientStore();
    const channel = link(world, store);
    pump([channel]);
    const signedIn = store.session.signIn("alice", "a");
    pump([channel]);
    await signedIn;
    store.subscribe(store.session.home, "album");
    pump([channel]);
    return { store, channel, pictures: store.session.home.pictures };
  }

  it("queues work in a call that is answered at once, and shows clients how it goes", async function () {
    started(2);
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const runner = world.fountain.startJobs({
      handlers: {
        develop: async (job, { update }) => {
          update(() => { job.progress = 0.5; });
          await gate;
          update(() => { job.target.result = "developed " + job.target.name; });
        },
      },
    });
    const { store, channel, pictures } = await member();
    const seen = [];
    store.world.repeat(() => { seen.push(pictures[0].job ? pictures[0].job.state + ":" + pictures[0].job.progress : "none"); });

    const answered = store.session.work("develop", 1);
    pump([channel]);
    assert.equal(await answered, 1, "answered while the job has not run");
    assert.ok(pictures[0].job instanceof store.Job);
    assert.equal(pictures[0].job.state, "queued");
    assert.equal(pictures[0].job.kind, "develop");

    await sleep(20);
    pump([channel]);
    assert.equal(pictures[0].job.state, "running");
    assert.equal(pictures[0].job.progress, 0.5);
    assert.equal(pictures[0].result, null);

    release();
    await runner.settled();
    pump([channel]);
    assert.equal(pictures[0].job.state, "done");
    assert.equal(pictures[0].result, "developed p0");
    assert.deepEqual(seen, ["none", "queued:0", "running:0", "running:0.5", "done:1"]);
    assert.equal(pictures[1].job, null);
    assert.equal(world.fountain.state.jobs.first(), undefined, "nothing left in the queue");
  });

  it("runs jobs in the order they were queued, a bounded number at once", async function () {
    started(10);
    const changes = [];
    const startedOrder = [];
    let running = 0;
    let most = 0;
    const runner = world.fountain.startJobs({
      concurrency: 3,
      onChange: (job, from, to) => changes.push(from + ">" + to),
      handlers: {
        develop: async (job) => {
          startedOrder.push(job.target.name);
          running++;
          most = Math.max(most, running);
          await sleep(15);
          running--;
        },
      },
    });
    world.fountain.call(world.fountain.sessionFor(world.fountain.superUser), "work", ["develop", 10]);
    await runner.settled();
    assert.deepEqual(startedOrder, ["p0", "p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8", "p9"]);
    assert.equal(most, 3);
    assert.equal(changes.filter((change) => change === "queued>running").length, 10, "told of each change of state");
    assert.equal(changes.filter((change) => change === "running>done").length, 10);
    for (const picture of world.well.root.album.pictures) {
      assert.equal(picture.job.state, "done");
      assert.equal(picture.job.attempts, 1);
    }
  });

  it("runs an external program for each job, and fails the job when the program does", async function () {
    started(3);
    const errors = [];
    const runner = world.fountain.startJobs({
      onError: (error, job) => errors.push(job.target.name),
      handlers: {
        convert: async (job, { signal, update }) => {
          const name = job.target.name;
          const { stdout } = await runProcess(process.execPath, ["-e", PROGRAM, name, base, "20", name === "p1" ? "fail" : "ok"], { signal });
          update(() => { job.target.result = stdout.trim(); });
        },
      },
    });
    world.fountain.call(world.fountain.sessionFor(world.fountain.superUser), "work", ["convert", 3]);
    await runner.settled();
    const [first, second, third] = world.well.root.album.pictures;
    assert.equal(first.job.state, "done", first.job.error);
    assert.equal(first.result, "ok p0");
    assert.equal(readFileSync(join(base, "p0.out"), "utf8"), "converted p0");
    assert.equal(second.job.state, "failed");
    assert.match(second.job.error, /cannot convert p1 \(exit code 3\)/);
    assert.equal(second.result, null);
    assert.ok(!existsSync(join(base, "p1.out")));
    assert.equal(third.job.state, "done", "the jobs after a failed one run");
    assert.deepEqual(errors, ["p1"]);
  });

  it("fails a job of a kind that has no handler", async function () {
    started(1);
    const runner = world.fountain.startJobs({ handlers: {} });
    world.fountain.call(world.fountain.sessionFor(world.fountain.superUser), "work", ["unknown", 1]);
    await runner.settled();
    const job = world.well.root.album.pictures[0].job;
    assert.equal(job.state, "failed");
    assert.match(job.error, /No handler for jobs of kind "unknown"/);
  });

  it("cancels a job that is queued, and stops the program of one that is running", async function () {
    started(3);
    const runner = world.fountain.startJobs({
      concurrency: 1,
      handlers: { convert: (job, { signal }) => runProcess(process.execPath, ["-e", PROGRAM, job.target.name, base, "5000", "ok"], { signal }) },
    });
    const { store, channel, pictures } = await member();
    store.session.work("convert", 3);
    pump([channel]);
    await sleep(100);
    pump([channel]);
    assert.deepEqual(pictures.map((picture) => picture.job.state), ["running", "queued", "queued"]);
    const before = Date.now();
    store.session.cancel(pictures[1]);
    store.session.cancel(pictures[0]);
    pump([channel]);
    await sleep(100);
    pump([channel]);
    assert.deepEqual(pictures.map((picture) => picture.job.state).slice(0, 2), ["cancelled", "cancelled"]);
    assert.ok(Date.now() - before < 3000, "the program was stopped, not waited for");
    assert.ok(!existsSync(join(base, "p0.out")));
    assert.equal(pictures[2].job.state, "running", "the next one runs");
    store.session.cancel(pictures[2]);
    pump([channel]);
    await runner.settled();
  });

  it("queues again, after a restart, the jobs that were running", async function () {
    const store = new MemoryStore();
    started(3, store);
    let ran = [];
    const slow = { develop: async (job) => { ran.push(job.target.name); await sleep(10000); } };
    world.fountain.startJobs({ concurrency: 2, handlers: slow });
    world.fountain.call(world.fountain.sessionFor(world.fountain.superUser), "work", ["develop", 3]);
    await sleep(50);
    assert.deepEqual(ran, ["p0", "p1"]);
    assert.deepEqual(world.well.root.album.pictures.map((picture) => picture.job.state), ["running", "running", "queued"]);
    // The server stops in the middle.
    world.fountain.close();
    world.well.close();

    started(3, store);
    ran = [];
    const runner = world.fountain.startJobs({ concurrency: 2, handlers: { develop: async (job) => { ran.push(job.target.name); } } });
    await runner.settled();
    assert.deepEqual(ran, ["p0", "p1", "p2"], "from the first again, in order");
    const jobs = world.well.root.album.pictures.map((picture) => picture.job);
    assert.deepEqual(jobs.map((job) => job.state), ["done", "done", "done"]);
    assert.deepEqual(jobs.map((job) => job.attempts), [2, 2, 1]);
  });

  it("answers clients while a batch of two hundred runs, and tells them of every one", async function () {
    started(200);
    const runner = world.fountain.startJobs({
      concurrency: 8,
      handlers: { develop: async (job, { update }) => { await sleep(5); update(() => { job.target.result = "done"; }); } },
    });
    const { store, channel, pictures } = await member();
    const begun = Date.now();
    const queued = store.session.work("develop", 200);
    pump([channel]);
    await queued;
    assert.ok(Date.now() - begun < 1000, "queuing two hundred is answered at once: " + (Date.now() - begun) + " ms");
    let slowest = 0;
    let calls = 0;
    let settled = false;
    runner.settled().then(() => { settled = true; });
    while (!settled) {
      const before = Date.now();
      const answer = store.session.ping();
      pump([channel]);
      assert.equal(await answer, "pong");
      slowest = Math.max(slowest, Date.now() - before);
      calls++;
      await sleep(5);
    }
    pump([channel]);
    assert.ok(calls > 5, "calls were made meanwhile: " + calls);
    assert.ok(slowest < 150, "the slowest call took " + slowest + " ms");
    assert.equal(pictures.filter((picture) => picture.result === "done" && picture.job.state === "done").length, 200);
    assert.deepEqual(store.errors, []);
  });
  it("fails a job of a kind that runs longer than its timeout, and stops its program (J9)", async function () {
    started(2);
    const errors = [];
    const runner = world.fountain.startJobs({
      timeouts: { convert: 200 },
      onError: (error) => errors.push(error.message),
      handlers: { convert: (job, { signal }) => runProcess(process.execPath, ["-e", PROGRAM, job.target.name, base, job.target.name === "p0" ? "5000" : "10", "ok"], { signal }) },
    });
    const before = Date.now();
    world.fountain.call(world.fountain.sessionFor(world.fountain.superUser), "work", ["convert", 2]);
    await runner.settled();
    const [slow, quick] = world.well.root.album.pictures.map((picture) => picture.job);
    assert.equal(slow.state, "failed");
    assert.equal(slow.error, "Timed out after 200 ms.");
    assert.ok(Date.now() - before < 3000, "its program was stopped");
    assert.ok(!existsSync(join(base, "p0.out")));
    assert.equal(quick.state, "done");
    assert.ok(errors.includes("Timed out after 200 ms."));
  });

  it("fails, rather than runs again, a job found running at start more often than bootRestarts (J4)", async function () {
    const store = new MemoryStore();
    const hangs = { develop: () => sleep(10000) };
    for (let start = 0; start < 3; start++) {
      started(1, store);
      world.fountain.startJobs({ handlers: hangs, bootRestarts: 2 });
      if (start === 0) world.fountain.call(world.fountain.sessionFor(world.fountain.superUser), "work", ["develop", 1]);
      await sleep(50);
      const job = world.well.root.album.pictures[0].job;
      if (start < 2) assert.equal(job.state, "running", "start " + start);
      world.fountain.close();
      world.well.close();
    }
    started(1, store);
    const runner = world.fountain.startJobs({ handlers: hangs, bootRestarts: 2 });
    await runner.settled();
    const job = world.well.root.album.pictures[0].job;
    assert.equal(job.state, "failed");
    assert.equal(job.restarts, 3);
    assert.match(job.error, /Running when the server stopped, 3 times: not run again/);
  });
});

describe("runProcess", function () {
  this.timeout(20000);
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it("gives a program's lines as it writes them, each stream's, and the last one unfinished", async function () {
    const seen = [];
    const started = Date.now();
    const program = `console.log("one"); console.error("warned"); setTimeout(() => { process.stdout.write("two\\r\\nthree"); }, 400);`;
    const done = runProcess(process.execPath, ["-e", program], { onLine: (line, stream) => seen.push([line, stream, Date.now() - started]) });
    const result = await done;
    assert.deepEqual(seen.map(([line, stream]) => [line, stream]).sort(), [["one", "stdout"], ["three", "stdout"], ["two", "stdout"], ["warned", "stderr"]]);
    const one = seen.find(([line]) => line === "one");
    const three = seen.find(([line]) => line === "three");
    assert.ok(three[2] - one[2] >= 300, "the first line came as it was written, not at the end");
    assert.equal(result.stdout, "one\ntwo\r\nthree");
  });

  it("says how a program ended: its code on the error, or, with anyExit, as the answer", async function () {
    const failing = ["-e", `console.log("out"); console.error("bad"); process.exit(3)`];
    await assert.rejects(runProcess(process.execPath, failing), (error) => error.code === 3 && error.stdout === "out\n" && /bad \(exit code 3\)/.test(error.message));
    const answer = await runProcess(process.execPath, failing, { anyExit: true });
    assert.equal(answer.code, 3);
    assert.equal(answer.stderr, "bad\n");
  });

  it("stops a program with every process it started (killTree)", async function () {
    if (process.platform === "win32") this.skip();
    const controller = new AbortController();
    let grandchild = null;
    const program = `const c = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" }); console.log(c.pid); setTimeout(() => {}, 30000);`;
    const done = runProcess(process.execPath, ["-e", program], { signal: controller.signal, killTree: true, onLine: (line) => { grandchild = Number(line); } });
    for (let i = 0; i < 100 && grandchild === null; i++) await sleep(50);
    assert.ok(alive(grandchild));
    controller.abort();
    await assert.rejects(done, /Cancelled/);
    for (let i = 0; i < 50 && alive(grandchild); i++) await sleep(50);
    assert.equal(alive(grandchild), false, "the grandchild went too");
  });

  it("kills a program that will not stop, once its grace is over (stopGrace)", async function () {
    if (process.platform === "win32") this.skip();
    const controller = new AbortController();
    let pid = null;
    const program = `process.on("SIGTERM", () => console.log("not stopping")); console.log(process.pid); setInterval(() => {}, 1000);`;
    const done = runProcess(process.execPath, ["-e", program], { signal: controller.signal, stopGrace: 300, onLine: (line) => { if (pid === null) pid = Number(line); } });
    for (let i = 0; i < 100 && pid === null; i++) await sleep(50);
    const before = Date.now();
    controller.abort();
    await assert.rejects(done, /Cancelled/);
    await sleep(100);
    assert.ok(alive(pid), "SIGTERM did not stop it");
    for (let i = 0; i < 50 && alive(pid); i++) await sleep(50);
    assert.equal(alive(pid), false);
    assert.ok(Date.now() - before >= 280, "not before its grace");
  });
});
