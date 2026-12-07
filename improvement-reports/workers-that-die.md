# Workers that die, and jobs that hang

## What the studio needs

A batch run converts thousands of books over hours or days. In the new studio:

- a job per run forks a worker;
- the worker starts PHP processes (which may start Java), several at once;
- the worker writes each task's state into shared objects.

Things that will go wrong in practice:

- a PHP process hangs on a bad book;
- the worker runs out of memory;
- someone kills a process by hand;
- the server is restarted mid-run.

The page must show this as it happens ("worker lost, run interrupted"), never as a run that silently stops moving.
The run must be resumable (the studio reuses what is already up to date, so a restart is cheap). No process may be
left behind, the PHP's grandchildren included.

## What liquefy does today

**`fountain.fork`** (`fountain/src/index.js:849-912`):

- `exited` only ever resolves, with Node's exit `code`.
- For a child killed by a signal (including `stop()`'s own SIGTERM), that code is `null`. Nothing tells a crash, a
  kill and a normal end apart.
- A thread's uncaught error is dropped (`worker.on("error", () => {})`, `:873`).
- A child's stderr is inherited, not captured.
- If the child never spawns, `error` only closes the connection (`:902`). `exited` may then never settle, and the
  session is never unbound.
- No heartbeat over IPC (the ping in `websocket.js:63-73` is for WebSocket clients only).
- No timeout.
- `stop()` sends SIGTERM and never escalates to SIGKILL.
- In the child, `connectParent` (`fountain/src/client/parent.js:35-61`) does nothing when the parent goes away. An
  orphaned worker keeps running.
- A `fork` outside a job is tracked by nothing: `fountain.close()` leaves it running.
- Stale tokens: when the server crashes, or `close()` runs before workers exit, `unbind` is skipped (`:863`). The
  worker's stored token then outlives it, and expired tokens are deleted only when presented (`:273-275`).

**Jobs** (`fountain/src/jobs.js`):

- A handler that throws marks the job `failed`.
- A failed job stays failed. To retry, the app enqueues a new `Job` (`jobs.md` "Not done").
- `attempts` is counted but nothing reads it.
- On boot, every `running` job is queued again with no limit (`jobs.js:146-153`). A job that crashes the server
  crashes it again on every boot.
- No job timeout: a hung handler holds a concurrency slot until cancelled.
- `runProcess` kills only its direct child (`child.kill()`). A PHP that started Java leaves Java running.
- `cancelJob` without a running runner doesn't call `onChange` (`index.js:790-794`).

`workers.md` lists "Restarting: a worker that dies is not started again" as not done. Whitepaper 8.21 describes
recovery as an application pattern (a new worker takes up from what the results hold). The studio agrees: what to
resume is the application's business. But the mechanism to *know* a worker died, and to clean up after it, belongs
in liquefy.

## Proposal

### 1. `exited` says how it ended, and always settles

```js
const { exited } = fountain.fork(module, options);
const end = await exited;
// end = { code, signal, reason, error, stderr }
//   reason: "done"         exit code 0
//           "failed"       exit code ≠ 0
//           "crashed"      uncaught error (thread) / killed by a signal we didn't send
//           "stopped"      stop() or the job's cancel
//           "unresponsive" heartbeat missed (below), then killed
//           "timeout"      the timeout option (below), then killed
//           "spawn-failed" never started (settles on the "error" event)
//   error:  the thread's uncaught error message, or the spawn error
//   stderr: the last lines of stderr (child processes: stdio piped and kept, a few kB)
```

This is a breaking change from a plain code, so keep `end.code` for whoever only wants that. Release it as part of a
minor version while at 0.x.

### 2. Liveness and limits, as `fork` options

```js
fountain.fork(module, {
  user, give,
  heartbeat: { every: 5000, missed: 3 },  // connectParent answers pings by itself; missed → kill → "unresponsive"
  timeout: 6 * 3600 * 1000,               // whole lifetime; → kill → "timeout"
  stopGrace: 10000,                       // stop(): SIGTERM, then SIGKILL after this (threads: terminate())
  killTree: true,                         // the child in a process group of its own: kill(-pid) reaches its children too
});
```

`runProcess` gets `killTree` and `stopGrace` too, because PHP → Java is exactly the grandchild case.

### 3. The worker's side: the parent gone means stop

`connectParent(store, { onParentLost })`, where the default is to exit the process (thread: close). With it, no
orphan outlives its server. The app may override it to save first.

### 4. A hook on the fountain, plus visibility

- `createFountain({ onWorkerEnd(end, { session, user, given }) })`: one place to log, and to mark what the worker
  was working on.
- While a worker lives, the server writes `{ pid, started, lastSeen }` onto the job that forked it (server-written,
  like the rest of the job). A page can then show "worker alive, last heard from 2 s ago" without polling.

### 5. Jobs: retries, a boot limit, timeouts

```js
fountain.startJobs({
  handlers,
  retry: { max: 3, backoff: (attempt) => 2 ** attempt * 1000, when: (error, job) => true },
  bootRestarts: 2,              // a job found running at boot more than this many times → failed ("crashed the server?")
  timeout: { convert: 3600e3 }, // per kind; aborts the signal → handler's fork/runProcess killed
  ...
});
```

- `attempts` then means something.
- A job that keeps failing ends as `failed` with `error` saying why ("3 attempts; last: worker unresponsive").
- `cancelJob` without a runner calls `onChange` like every other change.

### 6. Tokens of workers are not stored

A worker's session lives exactly as long as its process. Keeping its token in memory only (never in
`TokensByHash`) removes the stale-token case altogether. If that's hard, sweep worker tokens at boot (mark them as
worker tokens when issued).

## How the studio will use it

- The batch job forks one worker per run, with `heartbeat`, `killTree` and `stopGrace`.
- On `end.reason !== "done"`, the handler marks the run `interrupted` (with the reason) and fails the job.
- The page shows the run as interrupted, with a Resume button.
- Resume enqueues a new job, and the worker skips what's up to date.
- A single conversion is a `convert` job, using `runProcess` with `killTree` and a per-kind timeout.

## Tests that would show it done

In `fountain/src/test/worker.test.js`, a worker that:

- throws (thread and process), giving `reason: "crashed"` with the message;
- exits 3, giving `"failed"` with stderr's last lines;
- busy-loops, giving `"unresponsive"` after the missed heartbeats, and is gone;
- ignores SIGTERM, so `stop()` resolves after `stopGrace`, by SIGKILL;
- spawns a grandchild `sleep 1000`: after `stop()`, the grandchild is gone too;
- whose module path is wrong, giving `"spawn-failed"` (and `exited` settles);
- outlives a server that is SIGKILLed: the worker exits (`onParentLost`).

Plus, in the jobs tests:

- a job retried twice, then `failed` with `attempts === 3`;
- a job that kills its server on every run is failed after `bootRestarts`.

Each test checks that the worker's token is gone afterwards.
