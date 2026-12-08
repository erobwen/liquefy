/**
 * A thread that answers (documents/workers.md, section 2): a module of handlers, started once in a
 * worker thread and kept, that the server asks by name and awaits. For work a request needs an
 * answer to, which takes too long for the server's thread: reading and comparing large files,
 * building a long text. What the thread keeps between asks (a cache of what it read) stays there.
 *
 * On the server: `const thread = fountain.thread(module, { workerData })`, then
 * `await thread.ask("name", ...args)`. In the thread: `answerAsks({ name: (...args) => answer })`,
 * from `@liquefy/fountain/thread`.
 *
 * Messages: `{ ask: id, name, args }` to the thread; `{ id, answer }` or `{ id, error: { name,
 * message, stack } }` back. Arguments and answers are copied by structured clone.
 */

import { Worker } from "node:worker_threads";

/** Why an ask failed in the thread: the handler threw, or there is no handler of that name. */
export class ThreadError extends Error {
  constructor(message, { remoteName = "Error", remoteStack = "" } = {}) {
    super(message);
    this.name = "ThreadError";
    this.remoteName = remoteName;
    this.remoteStack = remoteStack;
  }
}

/** Why an ask got no answer: the thread ended before it answered, or was closed. */
export class ThreadEndedError extends Error {
  constructor(message) {
    super(message);
    this.name = "ThreadEndedError";
  }
}

/**
 * A thread that answers, started at the first ask and again at the first ask after it ended.
 * `onEnd({ code, error })` is told of each end that `close()` did not cause.
 */
export class AnsweringThread {
  constructor(module, { workerData = undefined, env = undefined, execArgv = undefined, onEnd = null } = {}) {
    this.module = module;
    this.options = { workerData, env, execArgv };
    this.onEnd = onEnd;
    this.worker = null;
    this.pending = new Map(); // id → { resolve, reject }
    this.next = 1;
    this.closed = false;
    this.starts = 0;
    this.holding = false;
  }

  /** The answer of the thread's handler `name` to `args`: a promise. */
  ask(name, ...args) {
    if (this.closed) return Promise.reject(new ThreadEndedError("The thread is closed."));
    const worker = this.started();
    const id = this.next++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.hold(true); // (asked: the process waits for the answer)
      worker.postMessage({ ask: id, name, args });
    });
  }

  /** How many asks wait for their answers. */
  get waiting() {
    return this.pending.size;
  }

  /** Ends the thread; asks that wait are rejected, and later ones too. */
  async close() {
    this.closed = true;
    const worker = this.worker;
    this.worker = null;
    this.failPending("The thread was closed.");
    if (worker) await worker.terminate();
  }

  // The thread, started if it isn't there; unreferenced while nothing waits on it
  started() {
    if (this.worker) return this.worker;
    const worker = new Worker(this.module, { workerData: this.options.workerData, env: this.options.env, execArgv: this.options.execArgv });
    this.worker = worker;
    this.starts += 1;
    let error = null;
    worker.on("message", (message) => this.answered(message));
    worker.on("error", (thrown) => { error = thrown; });
    worker.on("exit", (code) => this.ended(worker, code, error));
    this.holding = true;
    this.hold(false);
    return worker;
  }

  // Whether the thread keeps the process alive: while an ask waits on it
  hold(holding) {
    if (!this.worker || holding === this.holding) return;
    this.holding = holding;
    if (holding) this.worker.ref();
    else this.worker.unref();
  }

  /** Whether the thread keeps the process alive now: only while an ask waits for its answer. */
  get holdsProcess() {
    return this.worker !== null && this.holding;
  }

  // An answer, given to whoever asked
  answered(message) {
    const asked = this.pending.get(message?.id);
    if (!asked) return;
    this.pending.delete(message.id);
    if (this.pending.size === 0) this.hold(false);
    if (message.error) asked.reject(new ThreadError(message.error.message, { remoteName: message.error.name, remoteStack: message.error.stack }));
    else asked.resolve(message.answer);
  }

  // The thread ended: by close(), or by itself (an error it didn't catch, process.exit): what waits fails
  ended(worker, code, error) {
    if (this.worker !== worker) return;
    this.worker = null;
    const why = error ? `The thread ended: ${error.message}` : `The thread ended (code ${code}).`;
    this.failPending(why);
    if (this.onEnd) this.onEnd({ code, error });
  }

  failPending(why) {
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const { reject } of pending) reject(new ThreadEndedError(why));
  }
}

/**
 * In the thread: answers every ask by its handler, `handlers[name](...args)`, whose result (or
 * what its promise resolves to) is the answer. One that throws fails that ask alone.
 */
export async function answerAsks(handlers, port = null) {
  const parentPort = port ?? (await import("node:worker_threads")).parentPort;
  parentPort.on("message", async (message) => {
    if (!message || message.ask === undefined) return;
    const { ask: id, name, args = [] } = message;
    const handler = Object.hasOwn(handlers, name) ? handlers[name] : null;
    try {
      if (typeof handler !== "function") throw new Error(`No handler of an ask named ${JSON.stringify(name)}.`);
      parentPort.postMessage({ id, answer: await handler(...args) });
    } catch (error) {
      parentPort.postMessage({ id, error: { name: error?.name ?? "Error", message: error?.message ?? String(error), stack: error?.stack ?? "" } });
    }
  });
}
