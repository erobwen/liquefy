/**
 * Jobs: work that takes time, such as running an external program, done outside transactions
 * and reported through stored objects, which clients follow like any others. Specified in
 * documents/jobs.md.
 *
 *   // In a session method: queue the work, and answer at once.
 *   convert(picture, format) {
 *     const conversion = new Conversion(picture, format);
 *     picture.conversions.push(conversion);
 *     conversion.job = this.fountain.enqueue(new Job("convert", { target: conversion }));
 *   }
 *
 *   // On the server: what each kind of job does.
 *   fountain.startJobs({
 *     concurrency: 4,
 *     handlers: {
 *       convert: async (job, { signal, update }) => {
 *         await runProcess("php", ["convert.php", input, output], { signal });
 *         update(() => { job.target.file = "result.bmp"; });
 *       },
 *     },
 *   });
 *
 * A job's `state` is "queued", "running", "done", "failed" or "cancelled". A handler that
 * throws fails its job, with the error's message in `error`.
 */

import { Worker } from "node:worker_threads";
import { Synchronized, Index } from "@liquefy/deepwell";

/**
 * A job: stored, so that it is there after a restart, and synchronized, so that a client that
 * holds it sees how it goes. An application gives it fields of its own, such as what it works
 * on, or extends it. Only the server writes it.
 */
export class Job extends Synchronized {
  constructor(kind, fields = {}) {
    super();
    this.kind = kind;
    this.state = "queued";
    this.progress = 0; // from 0 to 1, for handlers that can tell
    this.error = null;
    this.attempts = 0;
    this.sequence = null; // its place in the queue, given when it is queued
    for (const [key, value] of Object.entries(fields)) this[key] = value;
  }

  canWrite() {
    return false;
  }
}

/** The jobs that are queued or running, in the order they were queued. */
export class JobsBySequence extends Index {
  static serverOnly = true;
  keyOf(job) { return job.sequence; }
}

export const jobClasses = { "Fountain.Job": Job, "Fountain.JobsBySequence": JobsBySequence };

/**
 * Runs a program, and waits for it: resolves with `{ code, signal, stdout, stderr }` when it
 * exits with code 0, and rejects otherwise, with the end of what it wrote to stderr, and the
 * error's `code`, `signal`, `stdout` and `stderr` saying how it ended. `signal` stops it, as does
 * `timeout`, in milliseconds.
 *
 *   input      what it is given on stdin
 *   onLine     (line, stream) for each line it writes, as it writes it: "stdout" or "stderr"
 *   killTree   stopped with every process it started (a group of its own; on Windows, its tree)
 *   stopGrace  stopping is SIGTERM, then SIGKILL after this many ms (5000; 0: SIGKILL at once)
 *   anyExit    resolves however it exits, with its code: for a program whose failure is an
 *              answer, read from what it wrote
 *
 * What it writes is kept to its last 64 kB, each stream. When the server's process exits, the
 * programs still running are killed, their trees with them.
 *
 * The program is started by a thread of its own (spawner.js): starting a process blocks the thread
 * that does it, on Windows for 5 to 20 ms, and a server that starts one for each job answered its
 * clients that much later each time (the picture library's previews, 2026-12-02).
 */
export function runProcess(command, args = [], { signal, cwd, env, timeout = 0, input = null, onLine = null, killTree = false, stopGrace = 5000, anyExit = false } = {}) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(new Error("Cancelled."));
    const spawner = spawnerThread();
    const id = spawner.next++;
    let timer = null;
    // Ended: told, and forgotten
    const end = (error, result) => {
      if (!spawner.pending.has(id)) return;
      spawner.pending.delete(id);
      spawner.running.delete(id);
      if (spawner.pending.size === 0) spawner.worker.unref();
      if (timer !== null) clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", stop);
      if (error) reject(error);
      else resolve(result);
    };
    const stop = () => {
      spawner.worker.postMessage({ kill: id, grace: stopGrace });
      end(new Error("Cancelled."));
    };
    // What the spawner says of it: started, its lines, its end
    spawner.pending.set(id, (message) => {
      if (message.pid !== undefined) return spawner.running.set(id, message.group ? -message.pid : message.pid);
      if (message.lines !== undefined) return onLine && message.lines.forEach(([stream, line]) => onLine(line, stream));
      if (message.error !== undefined) return end(new Error("Could not run " + command + ": " + message.error));
      const result = { code: message.code, signal: message.signal, stdout: message.stdout, stderr: message.stderr };
      if (message.code === 0 || anyExit) return end(null, result);
      const said = message.stderr.trim().split("\n").slice(-3).join("\n") || command + " failed";
      end(Object.assign(new Error(said + (message.code === null ? " (stopped by " + message.signal + ")" : " (exit code " + message.code + ")")), result));
    });
    // Run, and stopped when asked to, or when its time is over
    spawner.worker.ref(); // the process stays while a program runs
    if (signal) signal.addEventListener("abort", stop, { once: true });
    if (timeout > 0) {
      timer = setTimeout(() => {
        spawner.worker.postMessage({ kill: id, grace: stopGrace });
        end(new Error("Timed out after " + timeout + " ms: " + command));
      }, timeout);
    }
    spawner.worker.postMessage({ run: id, command, args, cwd, env, input, lines: typeof(onLine) === "function", tree: killTree });
  });
}

/** The thread that starts programs, made when the first is run, and shared by all. */
let spawner = null;
function spawnerThread() {
  if (spawner !== null) return spawner;
  const worker = new Worker(new URL("./spawner.js", import.meta.url));
  const made = { worker, next: 1, pending: new Map(), running: new Map() }; // running: id → its pid, or -pid of its group
  worker.on("message", (message) => {
    const handler = made.pending.get(message.id);
    if (handler) handler(message);
  });
  worker.on("error", (error) => {
    for (const handler of [...made.pending.values()]) handler({ error: "the spawner thread failed: " + error.message });
    if (spawner === made) spawner = null;
  });
  worker.on("exit", () => {
    for (const handler of [...made.pending.values()]) handler({ error: "the spawner thread ended" });
    if (spawner === made) spawner = null;
  });
  worker.unref();
  // The server's process ending: the programs still running killed with it, their trees too
  process.once("exit", () => {
    for (const pid of made.running.values()) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // (Ended meanwhile)
      }
    }
  });
  spawner = made;
  return made;
}

/**
 * The runner of a Fountain's jobs (documents/jobs.md): takes queued jobs in order, at most
 * `concurrency` at a time, and awaits the handler of each one's kind. `timeouts`, by kind, in
 * milliseconds: a job that runs longer is stopped, and fails (J9). `bootRestarts`: a job found
 * running when jobs are started, more often than this, fails instead of running again (J4).
 */
export class JobRunner {
  constructor(fountain, { handlers = {}, concurrency = 4, onError = () => {}, onChange = () => {}, timeouts = {}, bootRestarts = 3 } = {}) {
    this.onChange = onChange; // (job, from, to), in the transaction that changes the job's state
    this.fountain = fountain;
    this.well = fountain.well;
    this.handlers = handlers;
    this.concurrency = concurrency;
    this.onError = onError;
    this.timeouts = timeouts;
    this.running = new Map(); // job → AbortController
    this.workers = new Set(); // the worker clients that handlers started, until they exit
    this.stopped = false;
    this.scheduled = false;
    this.waiting = []; // resolvers of settled()
    // Jobs that were running when the server stopped are queued again (J4); one found so too often
    // fails: it may be what stopped the server.
    this.well.atomic(() => {
      for (const job of fountain.state.jobs.members()) {
        if (job.state !== "running") continue;
        job.restarts = (job.restarts || 0) + 1;
        const to = job.restarts > bootRestarts ? "failed" : "queued";
        job.state = to;
        this.onChange(job, "running", to);
        if (to === "queued") continue;
        job.error = "Running when the server stopped, " + job.restarts + " times: not run again.";
        fountain.state.jobs.delete(job);
      }
    });
    this.removeCommitListener = this.well.onCommit(() => this.schedule());
    this.schedule();
  }

  /** Looks for work soon, outside whatever transaction is under way. */
  schedule() {
    if (this.scheduled || this.stopped) return;
    this.scheduled = true;
    const timer = setTimeout(() => {
      this.scheduled = false;
      this.pump();
    }, 0);
    if (typeof(timer.unref) === "function") timer.unref();
  }

  pump() {
    if (this.stopped) return;
    while (this.running.size < this.concurrency) {
      // The queue holds queued and running jobs: the first that is not running is next.
      const candidates = this.fountain.state.jobs.members({ limit: this.running.size + 1 });
      const job = candidates.find((candidate) => !this.running.has(candidate) && candidate.state === "queued");
      if (job === undefined) break;
      this.start(job);
    }
    if (this.running.size === 0 && this.fountain.state.jobs.first() === undefined) {
      for (const resolve of this.waiting.splice(0)) resolve();
    }
  }

  start(job) {
    const controller = new AbortController();
    this.running.set(job, controller);
    this.well.atomic(() => {
      const from = job.state;
      job.state = "running";
      this.onChange(job, from, "running");
      job.attempts = (job.attempts || 0) + 1;
      job.error = null;
    });
    const context = {
      signal: controller.signal,
      fountain: this.fountain,
      well: this.well,
      /** Writes as one transaction: what clients see of it, they see at once. */
      update: (action) => this.well.atomic(action),
      /** Starts a worker client (fountain.fork), which is stopped when the job is cancelled or the jobs are stopped. */
      fork: (module, options) => this.fork(controller.signal, module, options),
    };
    // Stopped when its time is over, if its kind has a limit (J9): then it fails, rather than being cancelled
    const limit = this.timeouts[job.kind];
    let timedOut = null;
    const timer = limit > 0 ? setTimeout(() => {
      timedOut = "Timed out after " + limit + " ms.";
      controller.abort();
    }, limit) : null;
    const ended = (state, error) => {
      if (timer !== null) clearTimeout(timer);
      if (timedOut !== null) this.onError(new Error(timedOut), job);
      this.finish(job, timedOut !== null ? "failed" : state, timedOut ?? error);
    };
    const handler = this.handlers[job.kind];
    Promise.resolve()
      .then(() => {
        if (typeof(handler) !== "function") throw new Error("No handler for jobs of kind \"" + String(job.kind) + "\".");
        return handler(job, context);
      })
      .then(() => ended(controller.signal.aborted ? "cancelled" : "done", null), (error) => {
        if (!controller.signal.aborted) this.onError(error, job);
        ended(controller.signal.aborted ? "cancelled" : "failed", controller.signal.aborted ? null : String(error && error.message ? error.message : error));
      });
  }

  fork(signal, module, options) {
    const worker = this.fountain.fork(module, options);
    this.workers.add(worker);
    const stop = () => worker.stop();
    signal.addEventListener("abort", stop, { once: true });
    worker.exited.then(() => {
      this.workers.delete(worker);
      signal.removeEventListener("abort", stop);
    });
    if (signal.aborted) stop();
    return worker;
  }

  finish(job, state, error) {
    this.running.delete(job);
    // Stopped with the server: the job stays as it is, running, and is queued again next time (J4).
    if (this.stopped) return;
    try {
      this.well.atomic(() => {
        const from = job.state;
        job.state = state;
        this.onChange(job, from, state);
        job.error = error;
        if (state === "done") job.progress = 1;
        if (this.fountain.state.jobs.has(job)) this.fountain.state.jobs.delete(job);
      });
    } catch (failure) {
      this.onError(failure, job);
    }
    this.schedule();
  }

  /** Cancels a job: one that is queued never runs; one that is running is told to stop, through its signal. */
  cancel(job) {
    const controller = this.running.get(job);
    if (controller !== undefined) {
      controller.abort();
      return;
    }
    if (job.state !== "queued") return;
    this.well.atomic(() => {
      job.state = "cancelled";
      this.onChange(job, "queued", "cancelled");
      if (this.fountain.state.jobs.has(job)) this.fountain.state.jobs.delete(job);
    });
  }

  /** A promise of the moment no job is queued or running. */
  settled() {
    return new Promise((resolve) => {
      if (this.stopped) return resolve();
      this.waiting.push(resolve);
      this.schedule();
    });
  }

  /**
   * Stops taking jobs. Those that are running are told to stop, and are queued again when jobs
   * are next started. Returns a promise of the moment the worker clients they started have exited.
   */
  stop() {
    const exited = Promise.all([...this.workers].map((worker) => worker.exited));
    if (this.stopped) return exited;
    this.stopped = true;
    this.removeCommitListener();
    for (const controller of this.running.values()) controller.abort();
    for (const resolve of this.waiting.splice(0)) resolve();
    if (this.fountain.jobRunner === this) this.fountain.jobRunner = null;
    return exited;
  }
}
