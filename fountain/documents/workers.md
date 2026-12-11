# Worker clients

*Specification, draft. Part of [Fountain](../README.md). It is how a server does long work in parallel with itself, on shared objects: a process or a thread of its own that connects to it as a client of the protocol - and, for an answer a request awaits, a thread that answers (section 2). Proposed in [the whitepaper](../whitepaper.md), section 8.21. Implemented in `src/index.js` (`fork`, `thread`), `src/processes.js`, `src/client/parent.js` (`connectParent`) and `src/threads.js` (`answerAsks`).*

JavaScript runs one thread of application code per process. A job ([jobs.md](jobs.md)) keeps long work outside transactions, but not off the server's thread. A worker client takes it off: the server forks a child process, which connects to the server over its IPC channel with the same protocol as a browser over a WebSocket, subscribes to what it needs, and writes what it finds in transactions. Every client sees the results as they are written, while the server goes on answering them.

```javascript
// On the server: a worker that matches the rows of two tables, and writes the pairs it finds.
const worker = fountain.fork("./matcher.js", { user: matcher, give: { left, right, result }, heartbeat: { every: 5000, missed: 3 } });
const end = await worker.exited;   // { code, signal, reason, error, stderr }: reason "done", "crashed", ...

// matcher.js, in the child: a client store, connected to the server that started it.
const store = createClientStore();
store.registerClasses(defineClasses(store));
const { given } = connectParent(store);
store.subscribe(given.left, "table", () => { ... });
```

`fountain.fork(module, { user, give, args, env, execArgv, thread, heartbeat, timeout, stopGrace, killTree, stderr, onAlive, priority })` starts `module` in a child process, signed in as `user`, and returns `{ child, session, exited, stop(), pid, started }`. With `thread: true` it starts it in a worker thread instead, and returns `{ worker, ... }`. `connectParent(store, { onParentLost })` (`@liquefy/fountain/client/parent`) connects a client store in the child, over the IPC channel of a process or the port of a thread, and returns `{ given, close() }`. The same module runs in either. How a worker ends, and the options for it, are section 1. A worker's messages are of the priority class `worker`, or `priority`: when the server is busy, a person's go first ([scheduling](scheduling.md)).

A thread starts sooner: `fork` itself returns in 2 ms instead of 4 to 13, and a small worker is done in about 75 ms instead of 95, most of either loading its modules. Its messages are copied by structured clone instead of JSON. But it shares the server's process, its memory and its crashes. When the server is what limits the work, as when a worker writes thousands of objects, the two take the same time.

**W1. A worker is a client of its user.** It signs in as `user`, which must have an account, with a token made for it, and has exactly the rights of that user: it reads what the user may read, through its subscriptions, and writes what the user may write, in transactions the server checks as it checks any client's. A user made for the work, with the rights the work needs, keeps a worker's mistakes within them.
*Verified by:* a test of a worker that signs in as its user, and of a refused user without an account.

**W2. A worker is given where to start.** `give` names stored objects; the session comes to know of them (user model S1), and `connectParent` gives the child each of them, by the same name, as an object of the client's class, to subscribe from. Giving grants no right to read or write.
*Verified by:* the test of the matching worker, and a test that an object that is not stored is refused, before anything is signed in.

**W3. A worker uses the protocol unchanged.** Its messages are the protocol's, over the child's IPC channel, with JSON serialization, or over the thread's port, by structured clone: what it holds converges with the server as a browser's does (protocol section 14), its transactions are applied once and in order, and its subscriptions arrive gradually when they are large (protocol S1).
*Verified by:* the test of the matching worker, whose result on the server is exactly the pairs of rows with the same key, and grows in steps as it writes them.

**W4. A worker's sign-in ends with it.** When the child exits, however it ends, its connection closes, its subscriptions end, and its session is signed out. What it wrote is kept. `stop()` ends it. Its token is kept in the server's memory only, never stored: a server that crashes leaves no token of a worker behind, and a worker cannot sign in again after the server has restarted.
*Verified by:* tests of a worker that ends by itself, and of one that is stopped while it holds its subscriptions; and, in each test of section 1, that no token of the worker is left, and none was stored.

The tests of W1 to W5 run each worker both as a child process and as a worker thread.

**W5. A job can be done by a worker.** A job handler starts one with `fork` from its context ([jobs.md](jobs.md)), and awaits `exited`. The worker is stopped when the job is cancelled, and when the jobs are stopped, as the server stops. Its progress is what it writes, in objects of the application's that its user may write; a job itself is written only by the server (J6).
*Verified by:* tests of a worker that a job started, stopped when the job is cancelled, and when the jobs are stopped; and the picture library's verifier ([its README](../../fountain.pictures/README.md)), which reads and decodes every original while clients watch its counts, and is stopped by cancelling its job.

**Found by a worker that writes much.** A worker that writes faster than the server confirms has many transactions pending, and the client store rebuilt an array with pending writes, replaying them all, for each change to it the server sent: a commit that inserted 200 elements was 200 rebuilds. Writing 500 pairs into one array took 20 s; a store now rebuilds each array once a message, after its confirmations, and finds elements by identity strings: 0.6 s. And `MemoryStore`, the store of tests and of servers in memory, inserted each new key into its sorted keys by a splice; every object a client makes adds keys, a record of the identity it was given for its temporary one. A commit now merges its new keys in one pass. 9,000 pairs took 40 s; they take 7.

In the picture library, with 3,000 pictures, the verifier reads, decodes and checksums every original in 3.8 s, a batch of 50 a transaction, and the server keeps other clients waiting 12 ms at most meanwhile. Done on the server's thread, the same work takes 2.4 s of it, 86 ms for each batch of 50.

---

# 1. How a worker ends

A worker that converts thousands of books runs for hours, and starts programs of its own. It may hang on a bad book, run out of memory, or be killed by hand, and its server may be restarted. What the page shows is how it ended, not a run that stops moving; and no process is left behind.

**W6. `exited` always settles, and says how the worker ended.** It resolves with `{ code, signal, reason, error, stderr }`. `reason` is:
- `"done"`: it exited with code 0;
- `"failed"`: it exited with another code;
- `"crashed"`: an error it did not catch ended it, or a signal the server did not send; `error` is the error's message. For a thread, the error itself; for a process, the error Node printed on stderr as it died, or V8's fatal error, as when it ran out of memory;
- `"stopped"`: `stop()`, a cancelled job, stopped jobs, or a Fountain that closed;
- `"unresponsive"`: it missed its heartbeats (W7), and was killed;
- `"timeout"`: it lived longer than `timeout` (W8), and was stopped;
- `"spawn-failed"`: it never started: its module is not there, or the process could not be made. `exited` settles at once.

`stderr` is the end of what it wrote to stderr, `stderr` characters of it (8,192); all of it is also written to the server's stderr. `code` is Node's exit code, kept for whoever wants only that. Before version 0.2, `exited` resolved with the code alone.
*Verified by:* tests, of a process and of a thread, of a worker that ends by itself, throws, exits with code 3 after writing to stderr, is stopped, and whose module is not there.

**W7. A worker that answers nothing is found out.** With `heartbeat: { every, missed }`, the server sends the worker a ping every `every` milliseconds (5,000), which `connectParent` answers by itself. Any message from the worker counts as hearing from it. After `every × missed` milliseconds (`missed` is 3) without a word, it is killed with SIGKILL, or terminated as a thread: a worker busy in a loop of JavaScript answers nothing, and would not answer SIGTERM either. `onAlive(time)` is told of each answer. The ping and its answer are `{ $worker: "ping" }` and `{ $worker: "pong" }` on the worker's channel, apart from the protocol, whose messages have a `type`.
*Verified by:* tests, of a process and of a thread, of a worker that loops without end: it is killed, as unresponsive, and gone.

**W8. A worker is stopped for real.** `stop()` sends SIGTERM, then SIGKILL after `stopGrace` milliseconds (5,000) if it is still there; a thread is terminated at once. `timeout` is the most milliseconds a worker may live, after which it is stopped so. With `killTree`, the signals reach the processes it started, and theirs: on POSIX the worker leads a process group of its own, which is signalled; on Windows `taskkill /T /F` ends the tree at once, whatever the signal. `runProcess` takes `killTree` and `stopGrace` too ([jobs](jobs.md)), for a program that starts others, such as PHP that starts Java.
*Verified by:* tests of a worker that ignores SIGTERM, stopped after its grace; of one that started a program, which is gone when the worker is stopped; and of a worker that outlives its timeout.

**W9. A worker does not outlive its server.** When the channel to the server is lost, `connectParent` calls `onParentLost()`, which by default exits the process. An application may save what it can first, and exit itself. A worker's `close()` lets go of the channel on purpose, and is not a loss.
*Verified by:* a test that starts a server in a process of its own, which forks a worker, kills the server with SIGKILL, and sees the worker gone.

**W10. Every worker is known until it ends.** A worker started outside a job is stopped when the Fountain closes, as one started by a job is when the jobs stop. `createFountain({ onWorkerEnd(end, { session, user, given }) })` is told of each worker that ends, once, with how it ended: one place to log, and to mark what it was working on. A job that started a worker shows it while it lives, in `job.worker`: `{ pid, started, lastSeen }`, written by the server, `lastSeen` at most once a second, from its heartbeat ([jobs](jobs.md), J12).
*Verified by:* a test of a worker started outside a job, stopped by closing its Fountain; a test of a job's worker whose heartbeat moves `lastSeen`, which is gone with it; and the tests of W6, which see `onWorkerEnd` told once.

What to do when a worker has ended other than `done` is the application's: mark the run it was doing interrupted, with the reason, and offer to resume it; a new worker takes up from what the results hold (whitepaper 8.21).

---

# 2. A thread that answers

A worker client works on objects, and the server reads what it writes. Some work is asked for and awaited instead: a request that needs an answer made from large files, as a comparison of two books, or a long text built from them. Made on the server's thread it holds every client up for seconds; and what it read is worth keeping for the next request, so a process or thread for each one would read it all again. A thread that answers is started once and kept: the server asks it by name, and awaits the answer.

```javascript
// On the server
const comparer = fountain.thread("./comparer.js", { workerData: { cache: 3 } });
const lines = await comparer.ask("lines", left, right, 0, 200);

// comparer.js, in the thread
import { answerAsks } from "@liquefy/fountain/thread";
const kept = new Map(); // what it read, kept between asks
answerAsks({ lines: (left, right, start, count) => compared(left, right).lines(start, count) });
```

`fountain.thread(module, { workerData, env, execArgv, onEnd })` returns the thread, `{ ask(name, ...args), close(), waiting, starts }` (`AnsweringThread`); it starts at the first ask. `answerAsks(handlers)` (`@liquefy/fountain/thread`) answers each ask, in the thread, by `handlers[name](...args)`; a handler may return a promise, and asks that wait on one are answered as they are done, not in order. Arguments and answers are copied by structured clone.

**W11. An ask is answered by its handler, in a thread kept for every ask.** The thread is started once and keeps what its module holds between asks; asks may wait together.
*Verified by:* a test that asks several handlers, some at once, of one thread that counts its asks.

**W12. An ask that fails fails alone.** A handler that throws, a name no handler has, or an answer that can't be copied rejects that ask with a `ThreadError`, which says the thrown error's message, name and stack (`remoteName`, `remoteStack`); the thread goes on.
*Verified by:* a test of each, followed by an ask the thread answers.

**W13. A thread that ends is no thread that hangs.** When it ends by itself (an error it did not catch, `process.exit`), every ask that waits on it is rejected with a `ThreadEndedError` saying why, `onEnd({ code, error })` is told, and the next ask starts it again, holding nothing of the last. `close()` ends it, and rejects what waits and every later ask; the Fountain's threads are closed with it. While no ask waits, the thread keeps no process alive.
*Verified by:* tests of a thread that crashes and one that exits while an ask waits, of a closed thread, of a Fountain closed with its thread, and of what keeps the process alive (`holdsProcess`).

---

# Not done

- **Other machines.** The same worker could run on another machine, over a WebSocket (whitepaper section 8.21). Child processes and worker threads are built.
- **Restarting.** A worker that dies is not started again. The result it was writing keeps what it wrote, from which a new worker can take up. A job can be retried ([jobs](jobs.md), J9), which starts a new worker.
- **Telling a crash of a process apart without its stderr.** A process that dies of an error is told from one that exits with a code by what Node prints on stderr; a program that exits with code 1 and prints an error and its stack itself counts as crashed.
- **Process groups on POSIX** are built as specified, and tested on Windows only so far, where `taskkill` is used.
- **Reading without copying.** A worker's selection is a copy of what it reads, sent to it. Whether large inputs should have a way around that is open. A locked subscription does not help here: JavaScript shares no objects between threads (whitepaper section 3.12).
- **Working undisturbed.** A worker can take a locked subscription, `store.subscribe(start, selector, { lock: "write" })`, so that no other client writes to what it works on. No worker in the tests or the picture library does yet.
