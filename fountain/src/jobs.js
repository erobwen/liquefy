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

import { spawn } from "node:child_process";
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
 * Runs a program, and waits for it: resolves with `{ code, stdout, stderr }` when it exits
 * with code 0, and rejects otherwise, with the end of what it wrote to stderr. `signal` stops
 * it, as does `timeout`, in milliseconds.
 */
export function runProcess(command, args = [], { signal, cwd, env, timeout = 0, input = null } = {}) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(new Error("Cancelled."));
    const child = spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    let ended = false;
    let timer = null;
    const end = (error, result) => {
      if (ended) return;
      ended = true;
      if (timer !== null) clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", stop);
      if (error) reject(error);
      else resolve(result);
    };
    const stop = () => {
      child.kill();
      end(new Error("Cancelled."));
    };
    if (signal) signal.addEventListener("abort", stop, { once: true });
    if (timeout > 0) {
      timer = setTimeout(() => {
        child.kill();
        end(new Error("Timed out after " + timeout + " ms: " + command));
      }, timeout);
    }
    child.stdout.on("data", (chunk) => { stdout = (stdout + chunk).slice(-65536); });
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-65536); });
    child.on("error", (error) => end(new Error("Could not run " + command + ": " + error.message)));
    child.on("close", (code) => {
      if (code === 0) end(null, { code, stdout, stderr });
      else end(new Error((stderr.trim().split("\n").slice(-3).join("\n") || command + " failed") + " (exit code " + code + ")"));
    });
    child.stdin.end(input === null ? undefined : input);
  });
}

/**
 * The runner of a Fountain's jobs (documents/jobs.md): takes queued jobs in order, at most
 * `concurrency` at a time, and awaits the handler of each one's kind.
 */
export class JobRunner {
  constructor(fountain, { handlers = {}, concurrency = 4, onError = () => {}, onChange = () => {} } = {}) {
    this.onChange = onChange; // (job, from, to), in the transaction that changes the job's state
    this.fountain = fountain;
    this.well = fountain.well;
    this.handlers = handlers;
    this.concurrency = concurrency;
    this.onError = onError;
    this.running = new Map(); // job → AbortController
    this.stopped = false;
    this.scheduled = false;
    this.waiting = []; // resolvers of settled()
    // Jobs that were running when the server stopped are queued again (J4).
    this.well.atomic(() => {
      for (const job of fountain.state.jobs.members()) {
        if (job.state !== "running") continue;
        job.state = "queued";
        this.onChange(job, "running", "queued");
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
    };
    const handler = this.handlers[job.kind];
    Promise.resolve()
      .then(() => {
        if (typeof(handler) !== "function") throw new Error("No handler for jobs of kind \"" + String(job.kind) + "\".");
        return handler(job, context);
      })
      .then(() => this.finish(job, controller.signal.aborted ? "cancelled" : "done", null), (error) => {
        if (!controller.signal.aborted) this.onError(error, job);
        this.finish(job, controller.signal.aborted ? "cancelled" : "failed", controller.signal.aborted ? null : String(error && error.message ? error.message : error));
      });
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

  /** Stops taking jobs. Those that are running are told to stop, and are queued again when jobs are next started. */
  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.removeCommitListener();
    for (const controller of this.running.values()) controller.abort();
    for (const resolve of this.waiting.splice(0)) resolve();
    if (this.fountain.jobRunner === this) this.fountain.jobRunner = null;
  }
}
