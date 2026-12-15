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
    this.retryAt = null; // when a job that failed and is to be tried again is due, as a time
    this.worker = null; // { pid, started, lastSeen } of the worker client it started, while that lives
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
 * it, as does `timeout`, in milliseconds: SIGTERM, then SIGKILL after `stopGrace` (5000) if it
 * is still there. With `killTree`, the programs it started are stopped with it: a PHP script
 * that started Java leaves no Java behind (its process group on POSIX, `taskkill /T` on Windows).
 *
 * `keep` is how much of what it writes is kept, each stream: its last 65536 characters, or
 * Infinity for all of it (a program whose answer is large: JSON of thousands of files). What it
 * writes is read as UTF-8, and a character split between two chunks stays one. `onStart(pid)` is
 * called once it has started, with its process id: what it and the processes it started take of
 * the machine can be measured by it (with `killTree`, the id of its group too).
 *
 * The program is started by a thread of its own (spawner.js): starting a process blocks the
 * thread that does it, on Windows for 5 to 20 ms, and a server that starts one for each job
 * answered its clients that much later each time (the picture library's previews, 2026-12-02).
 */
export function runProcess(command, args = [], { signal, cwd, env, timeout = 0, input = null, onLine = null, onStart = null, killTree = false, stopGrace = 5000, anyExit = false, keep = 65536 } = {}) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(new Error("Cancelled."));
    const spawner = spawnerThread();
    const id = spawner.next++;
    let timer = null;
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
      if (message.pid !== undefined) {
        spawner.running.set(id, message.group ? -message.pid : message.pid);
        return onStart && onStart(message.pid);
      }
      if (message.lines !== undefined) return onLine && message.lines.forEach(([stream, line]) => onLine(line, stream));
      if (message.error !== undefined) return end(new Error("Could not run " + command + ": " + message.error));
      const result = { code: message.code, signal: message.signal ?? null, stdout: message.stdout, stderr: message.stderr };
      if (message.code === 0 || anyExit) return end(null, result);
      const said = message.stderr.trim().split("\n").slice(-3).join("\n") || command + " failed";
      end(Object.assign(new Error(said + (message.code === null ? " (stopped by " + message.signal + ")" : " (exit code " + message.code + ")")), result));
    });
    spawner.worker.ref(); // the process stays while a program runs
    if (signal) signal.addEventListener("abort", stop, { once: true });
    if (timeout > 0) {
      timer = setTimeout(() => {
        spawner.worker.postMessage({ kill: id, grace: stopGrace });
        end(new Error("Timed out after " + timeout + " ms: " + command));
      }, timeout);
    }
    spawner.worker.postMessage({ run: id, command, args, cwd, env, input, lines: typeof(onLine) === "function", tree: killTree, keep });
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
  // The server's process ending: the programs still running are killed with it, their groups too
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

const PUMP_PAGE = 50; // jobs of the queue read at a time, looking for the next to start

/**
 * The runner of a Fountain's jobs (documents/jobs.md): takes queued jobs in order, at most
 * `concurrency` at a time, and awaits the handler of each one's kind.
 *
 * - `retry: { max, backoff(attempt), when(error, job) }`: a job that fails is queued again, after
 *   `backoff` milliseconds (none by default), until it has been tried `max` times in all, if
 *   `when` says so (always, by default). It is then failed, with how many attempts it had.
 * - `bootRestarts`: a job found running when jobs are started, which is one the server was
 *   running when it stopped without closing, is run again this many times (3), and then failed:
 *   it may be what stopped the server.
 * - `requeue`: false, or false by kind (`{ convert: false }`): a job of that kind that the server
 *   stops - closing, or stopping without closing - is failed, not queued again (J14). For work
 *   that must not be run twice, or that a person had better start again knowingly.
 * - `timeout`: milliseconds, or milliseconds by kind (`{ convert: 3600e3 }`). A job that runs
 *   longer is told to stop through its signal, and failed.
 * - `limits`, by kind (`{ convert: 1 }`): at most so many of that kind at a time, within
 *   `concurrency`. A job whose kind is at its limit waits, and those queued after it of other
 *   kinds go ahead of it (J13).
 */
export class JobRunner {
  constructor(fountain, { handlers = {}, concurrency = 4, limits = {}, onError = () => {}, onChange = () => {}, retry = null, bootRestarts = 3, timeout = null, requeue = true } = {}) {
    this.onChange = onChange; // (job, from, to), in the transaction that changes the job's state
    this.fountain = fountain;
    this.well = fountain.well;
    this.handlers = handlers;
    this.concurrency = concurrency;
    this.limits = limits; // kind → how many of it may run at once
    this.onError = onError;
    this.running = new Map(); // job → AbortController
    this.timedOut = new Set(); // running jobs whose time is up
    this.retrying = new Map(); // job → the timer that queues it again when its retry is due
    this.retry = retry === null ? null : { max: 3, backoff: () => 0, when: () => true, ...retry };
    this.timeout = timeout;
    // Whether a job of this kind that the server stops is queued again (J4), or failed (J14)
    this.requeues = (job) => (requeue !== null && typeof(requeue) === "object" ? requeue[job.kind] ?? true : requeue !== false);
    this.workers = new Set(); // the worker clients that handlers started, until they exit
    this.stopped = false;
    this.paused = false; // in maintenance: no job is started (maintenance.md M2)
    this.interrupted = new Set(); // running jobs that maintenance stopped, to be queued again
    this.scheduled = false;
    this.waiting = []; // resolvers of settled()
    this.idleWaiters = new Set(); // called when a job stops running: pause() waits for none to run
    // Jobs that were running when the server stopped are queued again (J4), as many times as
    // bootRestarts allows (J10). A server that closes queues its running jobs itself (stop), so
    // these are jobs of a server that stopped without closing.
    this.well.atomic(() => {
      for (const job of fountain.state.jobs.members()) {
        if (job.state === "queued" && typeof(job.retryAt) === "number") this.retryLater(job);
        if (job.state !== "running") continue;
        if (!this.requeues(job)) {
          this.failStopped(job, "It was running when the server stopped.");
          continue;
        }
        job.boots = (job.boots || 0) + 1;
        if (job.boots > bootRestarts) {
          job.state = "failed";
          this.onChange(job, "running", "failed");
          job.error = "It was running when the server stopped without closing, " + job.boots + " times: it may be what stopped it.";
          job.worker = null;
          fountain.state.jobs.delete(job);
          continue;
        }
        job.state = "queued";
        job.worker = null;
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
    if (this.stopped || this.paused) return;
    // The queue holds queued and running jobs, in order: each queued one that is not waiting to be
    // tried again, and whose kind is not at its limit, is started, until `concurrency` are running.
    // A page at a time: a queue of thousands costs no more for each job than one of ten, unless
    // its first ones wait for their kinds.
    let after = null;
    while (this.running.size < this.concurrency) {
      const page = this.fountain.state.jobs.entries({ limit: PUMP_PAGE, ...(after === null ? {} : { after }) });
      for (const { member: job } of page) {
        if (this.running.size >= this.concurrency) break;
        if (!this.running.has(job) && !this.retrying.has(job) && job.state === "queued" && this.roomFor(job.kind)) this.start(job);
      }
      if (page.length < PUMP_PAGE) break;
      after = page[page.length - 1];
    }
    if (this.running.size === 0 && this.retrying.size === 0 && this.fountain.state.jobs.first() === undefined) {
      for (const resolve of this.waiting.splice(0)) resolve();
    }
  }

  /** Whether one more job of a kind may run now: below its limit, if it has one (J13). */
  roomFor(kind) {
    const limit = this.limits[kind];
    if (!(limit >= 0)) return true;
    let running = 0;
    for (const job of this.running.keys()) if (job.kind === kind) running += 1;
    return running < limit;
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
      job.retryAt = null;
    });
    const limit = typeof(this.timeout) === "number" ? this.timeout : this.timeout !== null && typeof(this.timeout) === "object" ? this.timeout[job.kind] : undefined;
    let timer = null;
    if (typeof(limit) === "number" && limit > 0) {
      timer = setTimeout(() => {
        this.timedOut.add(job);
        controller.abort(new Error("Timed out after " + limit + " ms."));
      }, limit);
      if (typeof(timer.unref) === "function") timer.unref();
    }
    const context = {
      signal: controller.signal,
      fountain: this.fountain,
      well: this.well,
      /** Writes as one transaction: what clients see of it, they see at once. */
      update: (action) => this.well.atomic(action),
      /** Starts a worker client (fountain.fork), which is stopped when the job is cancelled or the jobs are stopped. */
      fork: (module, options) => this.fork(job, controller.signal, module, options),
    };
    const handler = this.handlers[job.kind];
    Promise.resolve()
      .then(() => {
        if (typeof(handler) !== "function") throw new Error("No handler for jobs of kind \"" + String(job.kind) + "\".");
        return handler(job, context);
      })
      .then(() => {
        if (this.timedOut.has(job)) throw controller.signal.reason;
        this.finish(job, controller.signal.aborted ? "cancelled" : "done", null);
      })
      .catch((error) => {
        const timedOut = this.timedOut.has(job);
        if (controller.signal.aborted && !timedOut) return this.finish(job, "cancelled", null);
        this.onError(error, job);
        this.failed(job, timedOut ? controller.signal.reason : error);
      })
      .finally(() => {
        if (timer !== null) clearTimeout(timer);
        this.timedOut.delete(job);
        this.notifyIdle();
      });
  }

  /** A job whose handler failed, or ran out of time: tried again if `retry` says so, failed otherwise. */
  failed(job, error) {
    const message = String(error && error.message ? error.message : error);
    const retry = this.retry;
    let again = false;
    if (retry !== null && !this.stopped && job.attempts < retry.max) {
      try {
        again = retry.when(error, job) !== false;
      } catch (failure) {
        this.onError(failure, job);
      }
    }
    if (!again) return this.finish(job, "failed", job.attempts > 1 ? job.attempts + " attempts; last: " + message : message);
    this.running.delete(job);
    const delay = Math.max(0, Number(retry.backoff(job.attempts)) || 0);
    try {
      this.well.atomic(() => {
        job.state = "queued";
        this.onChange(job, "running", "queued");
        job.error = message;
        job.retryAt = Date.now() + delay;
        job.worker = null;
      });
    } catch (failure) {
      this.onError(failure, job);
    }
    this.retryLater(job);
    this.schedule();
  }

  /** Keeps a job that is to be tried again out of the queue's way until its retry is due. */
  retryLater(job) {
    if (this.retrying.has(job)) return;
    const timer = setTimeout(() => {
      this.retrying.delete(job);
      this.schedule();
    }, Math.max(0, job.retryAt - Date.now()));
    if (typeof(timer.unref) === "function") timer.unref();
    this.retrying.set(job, timer);
  }

  fork(job, signal, module, options = {}) {
    // While the worker lives, the job says so, and when it was last heard from (J12).
    let written = 0;
    const onAlive = (time) => {
      if (typeof(options.onAlive) === "function") options.onAlive(time);
      if (this.stopped || job.worker === null || time - written < 1000) return;
      written = time;
      this.well.atomic(() => { job.worker = Object.freeze({ ...job.worker, lastSeen: time }); });
    };
    const worker = this.fountain.fork(module, { ...options, onAlive });
    this.workers.add(worker);
    if (worker.pid !== undefined) {
      this.well.atomic(() => { job.worker = Object.freeze({ pid: worker.pid, started: worker.started, lastSeen: worker.started }); });
    }
    const stop = () => worker.stop();
    signal.addEventListener("abort", stop, { once: true });
    worker.exited.then(() => {
      this.workers.delete(worker);
      signal.removeEventListener("abort", stop);
      if (!this.stopped && !this.fountain.closed && job.worker !== null) this.well.atomic(() => { job.worker = null; });
    });
    if (signal.aborted) stop();
    return worker;
  }

  finish(job, state, error) {
    this.running.delete(job);
    // Stopped with the server: the job was queued again by stop() (J4), or failed (J14).
    if (this.stopped) return;
    // Stopped by maintenance: queued again, as when the server stops (maintenance.md M2).
    if (this.interrupted.delete(job) && state !== "done") return this.requeueInterrupted(job);
    try {
      this.well.atomic(() => {
        const from = job.state;
        job.state = state;
        this.onChange(job, from, state);
        job.error = error;
        job.worker = null;
        if (state === "done") job.progress = 1;
        if (this.fountain.state.jobs.has(job)) this.fountain.state.jobs.delete(job);
      });
    } catch (failure) {
      this.onError(failure, job);
    }
    this.schedule();
  }

  /** A running job the server stopped, failed rather than queued again (J14): in a transaction. */
  failStopped(job, error) {
    job.state = "failed";
    this.onChange(job, "running", "failed");
    job.error = error;
    job.worker = null;
    if (this.fountain.state.jobs.has(job)) this.fountain.state.jobs.delete(job);
  }

  /** Cancels a job: one that is queued never runs; one that is running is told to stop, through its signal. */
  cancel(job) {
    const controller = this.running.get(job);
    if (controller !== undefined) {
      controller.abort();
      return;
    }
    if (job.state !== "queued") return;
    const timer = this.retrying.get(job);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.retrying.delete(job);
    }
    this.well.atomic(() => {
      job.state = "cancelled";
      this.onChange(job, "queued", "cancelled");
      job.retryAt = null;
      if (this.fountain.state.jobs.has(job)) this.fountain.state.jobs.delete(job);
    });
    this.schedule();
  }

  /** A job that maintenance stopped: queued again, or failed if its kind is not (J14). In a transaction of its own. */
  requeueInterrupted(job) {
    try {
      this.well.atomic(() => {
        if (job.state !== "running") return;
        if (!this.requeues(job)) {
          this.failStopped(job, "Stopped for maintenance.");
          return;
        }
        job.state = "queued";
        job.worker = null;
        this.onChange(job, "running", "queued");
      });
    } catch (failure) {
      this.onError(failure, job);
    }
    this.notifyIdle();
  }

  /**
   * Starts no job, for maintenance (maintenance.md M2). Those running are given `grace`
   * milliseconds to finish; then they are told to stop, through their signals, and queued
   * again when they have. Returns a promise of the moment none is running, or of twice the
   * grace, if a handler does not stop when told.
   */
  pause(grace = 10000) {
    this.paused = true;
    return new Promise((resolve) => {
      if (this.running.size === 0) return resolve();
      const done = () => {
        clearTimeout(first);
        clearTimeout(last);
        this.idleWaiters.delete(check);
        resolve();
      };
      const check = () => { if (this.running.size === 0) done(); };
      this.idleWaiters.add(check);
      const first = setTimeout(() => {
        if (!this.paused) return done();
        for (const [job, controller] of this.running) {
          this.interrupted.add(job);
          controller.abort(new Error("Stopped for maintenance."));
        }
      }, grace);
      const last = setTimeout(done, 2 * grace);
      for (const timer of [first, last]) if (typeof(timer.unref) === "function") timer.unref();
    });
  }

  /** Starts jobs again, after maintenance. */
  resume() {
    if (!this.paused) return;
    this.paused = false;
    this.schedule();
  }

  /** Tells whoever waits for no job to be running, after one has finished. */
  notifyIdle() {
    for (const check of [...this.idleWaiters]) check();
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
   * Stops taking jobs. Those that are running are told to stop, and queued again, to run when
   * jobs are next started. Returns a promise of the moment the worker clients they started have
   * exited.
   */
  stop() {
    const exited = Promise.all([...this.workers].map((worker) => worker.exited));
    if (this.stopped) return exited;
    this.stopped = true;
    this.removeCommitListener();
    for (const timer of this.retrying.values()) clearTimeout(timer);
    this.retrying.clear();
    try {
      this.well.atomic(() => {
        for (const job of this.running.keys()) {
          if (job.state !== "running") continue;
          if (!this.requeues(job)) {
            this.failStopped(job, "Stopped with the server.");
            continue;
          }
          job.state = "queued";
          job.worker = null;
          this.onChange(job, "running", "queued");
        }
      });
    } catch (failure) {
      this.onError(failure, null); // the store closed first: the jobs are queued again at the next start
    }
    for (const controller of this.running.values()) controller.abort();
    for (const resolve of this.waiting.splice(0)) resolve();
    if (this.fountain.jobRunner === this) this.fountain.jobRunner = null;
    return exited;
  }
}
