import assert from "assert";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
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

const CRASHING_SERVER = fileURLToPath(new URL("./fixtures/crashingJobServer.js", import.meta.url));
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

  it("runs at most a kind's limit of its jobs at once, and those of other kinds queued after them go ahead (J13)", async function () {
    // Three slow jobs of a kind limited to one, then two of another kind: those two don't wait for the three
    started(3);
    const events = [];
    const runner = world.fountain.startJobs({
      concurrency: 4,
      limits: { convert: 1 },
      handlers: {
        convert: async (job) => { events.push("start convert " + job.target.name); await sleep(40); events.push("end convert " + job.target.name); },
        index: async (job) => { events.push("start index " + job.target.name); await sleep(5); events.push("end index " + job.target.name); },
      },
    });
    const admin = world.fountain.sessionFor(world.fountain.superUser);
    world.well.atomic(() => {
      for (const picture of world.well.root.album.pictures) world.fountain.enqueue(new Job("convert", { target: picture }));
    });
    world.fountain.call(admin, "work", ["index", 2]);
    await runner.settled();
    // One convert at a time, in order; the indexes done while the first convert ran
    assert.deepEqual(events.filter((event) => event.includes("convert")), ["start convert p0", "end convert p0", "start convert p1", "end convert p1", "start convert p2", "end convert p2"]);
    assert.ok(events.indexOf("end index p1") < events.indexOf("end convert p0"), events.join(", "));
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
});

describe("jobs that fail, hang, or stop their server", function () {
  this.timeout(30000);
  let world = null;
  let base;
  beforeEach(function () { base = mkdtempSync(join(tmpdir(), "fountain-jobs-end-")); });
  afterEach(function () {
    if (world !== null) {
      world.fountain.close();
      world.well.close();
      world = null;
    }
    rmSync(base, { recursive: true, force: true });
  });

  const queued = (kind, fields) => world.well.atomic(() => world.fountain.enqueue(new Job(kind, fields)));

  it("tries a failing job again, as retry says, and then fails it with how many attempts it had", async function () {
    world = server({ Session: JobSession });
    const due = [];
    const runner = world.fountain.startJobs({
      retry: { max: 3, backoff: (attempt) => attempt * 20 },
      handlers: { flaky: async (job) => { due.push(job.retryAt); throw new Error("the disk is full"); } },
    });
    const job = queued("flaky");
    await sleep(15);
    assert.equal(job.state, "queued", "waiting to be tried again");
    assert.equal(job.error, "the disk is full");
    assert.equal(typeof(job.retryAt), "number");
    await runner.settled();
    assert.equal(job.state, "failed");
    assert.equal(job.attempts, 3);
    assert.equal(job.error, "3 attempts; last: the disk is full");
    assert.equal(job.retryAt, null);
  });

  it("tries again only what retry.when says, and runs other jobs meanwhile", async function () {
    world = server({ Session: JobSession });
    const order = [];
    const runner = world.fountain.startJobs({
      concurrency: 1,
      retry: { max: 5, backoff: () => 100, when: (error) => error.message !== "a bad book" },
      handlers: {
        flaky: async (job) => { order.push("flaky"); if (job.attempts < 2) throw new Error("busy"); },
        bad: async () => { order.push("bad"); throw new Error("a bad book"); },
        quick: async () => { order.push("quick"); },
      },
    });
    const flaky = queued("flaky");
    const bad = queued("bad");
    const quick = queued("quick");
    await runner.settled();
    assert.deepEqual(order, ["flaky", "bad", "quick", "flaky"], "the others ran while it waited");
    assert.equal(flaky.state, "done");
    assert.equal(bad.state, "failed");
    assert.equal(bad.error, "a bad book");
    assert.equal(quick.state, "done");
  });

  it("fails a job that runs longer than its kind's timeout, and stops it through its signal", async function () {
    world = server({ Session: JobSession });
    let aborted = false;
    const runner = world.fountain.startJobs({
      timeout: { slow: 60 },
      handlers: {
        slow: (job, { signal }) => new Promise((resolve) => signal.addEventListener("abort", () => { aborted = true; resolve(); })),
        fast: async () => {},
      },
    });
    const slow = queued("slow");
    const fast = queued("fast");
    await runner.settled();
    assert.equal(aborted, true);
    assert.equal(slow.state, "failed");
    assert.equal(slow.error, "Timed out after 60 ms.");
    assert.equal(fast.state, "done");
  });

  it("queues its running jobs again when the server closes, without counting a restart", async function () {
    const store = new MemoryStore();
    world = server({ store, Session: JobSession });
    world.fountain.startJobs({ handlers: { slow: () => sleep(10000) } });
    const job = queued("slow");
    await sleep(30);
    assert.equal(job.state, "running");
    world.fountain.close();
    assert.equal(job.state, "queued");
    world.well.close();
    world = server({ store, Session: JobSession, superUser: undefined });
    let ran = 0;
    await world.fountain.startJobs({ handlers: { slow: async () => { ran++; } } }).settled();
    assert.equal(ran, 1);
    assert.equal(world.well.root.fountain.jobs.first(), undefined);
  });

  it("fails, not queues again, a running job of a kind that requeue refuses, when the server closes and when it is found running (J14)", async function () {
    // Closed with two jobs running: the one of a kind that may be run again queued, the other failed
    const store = new MemoryStore();
    world = server({ store, Session: JobSession });
    const changes = [];
    const options = { requeue: { convert: false }, onChange: (job, from, to) => changes.push([job.kind, from, to]) };
    world.fountain.startJobs({ ...options, handlers: { slow: () => sleep(10000), convert: () => sleep(10000) } });
    const [slow, convert] = [queued("slow"), queued("convert")];
    await sleep(30);
    world.fountain.close();
    assert.deepEqual([slow.state, convert.state], ["queued", "failed"]);
    assert.equal(convert.error, "Stopped with the server.");
    assert.deepEqual(changes.filter(([, from]) => from === "running"), [["slow", "running", "queued"], ["convert", "running", "failed"]]);
    // Started again: the queued one runs, the failed one doesn't
    world.well.close();
    world = server({ store, Session: JobSession, superUser: undefined });
    const ran = [];
    await world.fountain.startJobs({ ...options, handlers: { slow: async () => { ran.push("slow"); }, convert: async () => { ran.push("convert"); } } }).settled();
    assert.deepEqual(ran, ["slow"]);
    // A job found running, of a server that stopped without closing: failed at once, whatever bootRestarts says
    world.well.atomic(() => { const job = queued("convert"); job.state = "running"; });
    world.fountain.close();
    world.well.close();
    world = server({ store, Session: JobSession, superUser: undefined });
    await world.fountain.startJobs({ ...options, handlers: { convert: async () => { ran.push("convert"); } } }).settled();
    assert.deepEqual(ran, ["slow"]);
    assert.equal(world.well.root.fountain.jobs.first(), undefined);
  });

  it("fails a job found running at the start of a server, after bootRestarts, when it kills its server each time", async function () {
    const database = join(base, "db");
    const log = join(base, "log");
    for (let run = 0; run < 4; run++) {
      await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [CRASHING_SERVER, database, log], { stdio: ["ignore", "inherit", "inherit"] });
        child.on("exit", resolve);
        child.on("error", reject);
      });
    }
    const runs = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(runs.map((run) => [run.state, run.boots]), [["queued", 0], ["queued", 1], ["queued", 2], ["failed", 3]]);
    assert.match(runs[3].error, /running when the server stopped without closing, 3 times/);
  });

  it("tells onChange of a job cancelled while no runner runs", async function () {
    world = server({ Session: JobSession });
    const changes = [];
    const runner = world.fountain.startJobs({ onChange: (job, from, to) => changes.push(from + ">" + to), handlers: {} });
    await runner.stop();
    const job = queued("later");
    world.fountain.cancelJob(job);
    assert.equal(job.state, "cancelled");
    assert.deepEqual(changes, ["queued>cancelled"]);
  });

  it("stops the programs a program started, with killTree", async function () {
    const pidfile = join(base, "pid");
    const script = `
      const { spawn } = require("node:child_process");
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      require("node:fs").writeFileSync(${JSON.stringify(pidfile)}, String(child.pid));
      setInterval(() => {}, 1000);`;
    const controller = new AbortController();
    const running = runProcess(process.execPath, ["-e", script], { signal: controller.signal, killTree: true, stopGrace: 300 });
    const end = Date.now() + 5000;
    while (!existsSync(pidfile) && Date.now() < end) await sleep(10);
    const grandchild = Number(readFileSync(pidfile, "utf8"));
    controller.abort();
    await assert.rejects(running, /Cancelled/);
    const gone = Date.now() + 5000;
    const alive = () => { try { process.kill(grandchild, 0); return true; } catch (error) { return error.code === "EPERM"; } };
    while (alive() && Date.now() < gone) await sleep(20);
    assert.equal(alive(), false, "the program's own program is gone too");
  });
});

describe("runProcess: what a program writes, and how it ended", function () {
  this.timeout(20000);

  it("keeps the end of what a program writes, or all of it (keep), its characters whole however its chunks fall", async function () {
    // A megabyte of a three-byte character, written at once: the pipe's chunks split characters
    const script = "process.stdout.write('€'.repeat(350000)); process.stderr.write('x'.repeat(100000))";
    const kept = await runProcess(process.execPath, ["-e", script]);
    assert.equal(kept.stdout, "€".repeat(65536));
    assert.equal(kept.stderr.length, 65536);
    const whole = await runProcess(process.execPath, ["-e", script], { keep: Infinity });
    assert.equal(whole.stdout, "€".repeat(350000));
    assert.equal(whole.stderr.length, 100000);
  });

  it("says the program's process id once it has started (onStart), as the program knows it", async function () {
    const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; } };
    const told = [];
    let said = null;
    const answer = await runProcess(process.execPath, ["-e", "console.log(process.pid); setTimeout(() => {}, 200);"], { onStart: (pid) => told.push({ pid, alive: alive(pid) }), onLine: (line) => { said = Number(line); } });
    assert.equal(answer.code, 0);
    assert.equal(told.length, 1, "once");
    assert.equal(told[0].pid, said);
    assert.ok(process.platform === "win32" || told[0].alive, "running as it was told");
  });

  it("gives a program's lines as it writes them, each stream's, and the last one unfinished", async function () {
    const seen = [];
    const started = Date.now();
    const program = `console.log("one"); console.error("warned"); setTimeout(() => { process.stdout.write("two\\r\\nthree"); }, 400);`;
    const result = await runProcess(process.execPath, ["-e", program], { onLine: (line, stream) => seen.push([line, stream, Date.now() - started]) });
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
});
