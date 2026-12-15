# Jobs

*Specification, draft. Part of [Fountain](../README.md). It is how a server does work that takes time, such as running an external program, without holding up its clients, and lets them follow it. It is implemented in `src/jobs.js` and `src/index.js`.*

A session method is synchronous: it runs as one transaction, and its client waits for the answer ([whitepaper](../whitepaper.md) section 4.5). Converting a picture with an external program takes seconds, and a batch of hundreds takes minutes. Such work is a job: the method queues it and answers at once, and the work is done afterwards, outside every transaction. A job is a stored object, so what a client sees of it, it sees as it sees everything else: through its subscriptions.

---

# 1. The interface

```javascript
import { Job, runProcess } from "@liquefy/fountain";

class PictureSession extends Session {
    convert(picture, format) {                       // a remote method: answered at once
        const conversion = new Conversion(picture, format);
        picture.conversions.push(conversion);
        conversion.job = this.fountain.enqueue(new Job("convert", { target: conversion }));
    }
}

const runner = fountain.startJobs({
    concurrency: 4,
    handlers: {
        convert: async (job, { signal, update }) => {
            const conversion = job.target;
            await runProcess("php", ["convert.php", input, outputDirectory], { signal });
            update(() => { conversion.file = "result.bmp"; });
        },
    },
});
```

A job has a `kind`, which names its handler; a `state`, which is `queued`, `running`, `done`, `failed` or `cancelled`; `progress`, from 0 to 1, for handlers that can tell; `error`, the message of what failed it; `attempts`, how many times it was started; `retryAt`, when a job that is to be tried again is due; `worker`, the worker client it started, while that lives; and `boots`, how many times it was found running at a start. An application gives it fields of its own, here `target`, or extends `Job`.

```javascript
fountain.startJobs({
    handlers,
    retry: { max: 3, backoff: (attempt) => 2 ** attempt * 1000, when: (error, job) => true },   // J9
    bootRestarts: 2,                                                                              // J10
    timeout: { convert: 3600e3 },                                                                 // J11
});
```

`runProcess(command, args, { signal, cwd, env, timeout, input, onLine, onStart, killTree, stopGrace, anyExit, keep })` runs a program and waits for it. `keep` is how much of what it writes is kept, each stream: its last 65,536 characters, or `Infinity` for all of it, for a program whose answer is large; what it writes is read as UTF-8, a character split between two chunks staying one. `onStart(pid)` is called once the program has started, with its process id, by which what it takes of the machine can be measured. When it is stopped, by `signal` or `timeout`, it is sent SIGTERM, and SIGKILL after `stopGrace` milliseconds (5,000) if it is still there; with `killTree`, so are the programs it started (workers.md, W8). It resolves with `{ code, signal, stdout, stderr }` when the program exits with code 0, and rejects otherwise, with the end of what the program wrote to stderr; the error's `code`, `signal`, `stdout` and `stderr` say how it ended. With `anyExit` it resolves however the program exits: for a program whose failure is an answer, read from what it wrote. `onLine(line, stream)` is given each line the program writes, as it writes it, from `"stdout"` or `"stderr"`, and the last one also when it is unfinished: a program that tells how far it is, a line at a time. When the server's process exits, the programs still running are killed, and with `killTree` their process groups on POSIX; a server that is killed itself (SIGKILL) leaves them. Programs are started by a thread of their own (`src/spawner.js`): starting a process blocks the thread that does it, on Windows for 5 to 20 ms each, and 24 at once blocked the server's thread for 300 ms. During the picture library's previews, the server answered in 34 ms (median) while it started a converter for each; it answers in 11 ms now.

`fork(module, options)`, in a handler's context, starts a worker client, as `fountain.fork` does ([worker clients](workers.md)): a process of its own that connects as a client, and does the job's work on shared objects off the server's thread. The worker is stopped when the job is cancelled, and when the jobs are stopped; `stop()` resolves when the workers that handlers started have exited. The handler awaits `exited`:

```javascript
verify: async (job, { signal, fork }) => {
    const worker = fork("./verifier.js", { user: library.verifier, give: { library, verification: job.target } });
    const end = await worker.exited;
    if (end.reason !== "done" && !signal.aborted) throw new Error("The verifier " + end.reason + ": " + end.error);
},
```

On a client, a job is an object of the built-in class `store.Job`, with those fields. A selector selects it like any object: `Conversion: (conversion, selection) => selection.add(conversion.job)`.

---

# 2. Rules

**J1. Queuing is part of the transaction that asks for it.** `fountain.enqueue(job)` gives the job its place in the queue and stores it, in the transaction that is under way. If that transaction is not stored, the job is not queued. A job runs only after the transaction that queued it has been stored.
*Verified by:* a test in which a call queues a job and is answered while the job has not run.

**J2. Jobs run in the order they were queued, a bounded number at once.** The runner takes the first job that is queued whenever fewer than `concurrency` are running. The queue is an index in the database, so that a queue of thousands costs no more for each job than a queue of ten.
*Verified by:* a test with ten jobs, three at once.

**J3. A handler runs outside every transaction, and reports through the store.** The handler of a job's kind is awaited. What it writes, it writes as transactions of their own: `update(action)` makes one of several writes. Clients that hold what it writes are sent each as it is stored. The job's own state is written by the runner: `running` when it starts, and `done` when the handler returns. A handler that throws fails its job, with the error's message in `error`; the jobs after it run. A job of a kind without a handler fails.
*Verified by:* tests of a client following a job from queued to done; of an external program that succeeds, and one that exits with an error; and of a kind without a handler; and tests of `runProcess`: lines given as they are written, each stream's; and an exit code on the error and, with `anyExit`, as the answer; the end of what a program writes kept, or all of it (`keep`), its characters whole; and the program's process id given to `onStart` while it runs.

**Counts.** `startJobs({ onChange(job, from, to) })` is called in each transaction that changes a job's state after it was queued: starting, finishing, failing, cancelling, queuing again for a retry, and queuing again after a restart. It is kept when the jobs stop, so that a job cancelled then is counted too. An application keeps counts that clients see, such as how many jobs are running, in a stored object, written there.

**J4. A job that was running when the server stopped is queued again.** The queue and the jobs' states are stored. A server that closes (`fountain.close()`, or `runner.stop()`) tells its running jobs to stop, and makes them `queued`. A server that stopped without closing leaves them `running`: when jobs are next started, every job in the queue that is `running` is made `queued`, as many times as J10 allows. Either way the job runs again, from the beginning, in its place, unless its kind refuses that (J14). A handler must therefore do no harm when run twice: a converter that writes its result into a directory of the job's own does none. Maintenance stops a running job the same way, after a grace period, and starts jobs again when it ends ([maintenance](maintenance.md) M2).
*Verified by:* a test that stops the server with two jobs running and one queued, and starts it again on the same store; and one that closes a server with a job running, which is queued then, and runs once at the next start.

**J5. A job can be cancelled.** `fountain.cancelJob(job)` makes a queued job `cancelled`, and it never runs. For a running job it aborts the handler's `signal`, which `runProcess` answers by stopping the program; the job is `cancelled` when the handler has returned or thrown.
*Verified by:* a test that cancels a queued job, and a running one whose program would have taken five seconds; and tests of a worker client that a job started, stopped when the job is cancelled, and when the jobs are stopped.

**J6. Only the server writes a job.** A job's `canWrite` refuses every client. A client asks for work, and for its cancelling, through session methods, which decide whether it may.

**J7. A job lives as long as something refers to it.** The queue refers to a job while it is queued or running. Afterwards it is kept by whatever the application made refer to it, such as the conversion it worked on, and reclaimed with that.

**J8. Clients are answered while jobs run.** Nothing of a job is done in a client's call, and each of a handler's writes is a small transaction among the others.
*Verified by:* a test with a batch of two hundred jobs, eight at once, and a client that calls the server all the while: no call waits, and the client is told of every job's end.

**J9. A job that fails can be tried again.** With `retry: { max, backoff, when }`, a job whose handler throws, or that runs out of time (J11), is made `queued` again, with the error's message in `error`, if it has been started fewer than `max` times (3) and `when(error, job)` says so (always, by default). It waits `backoff(attempts)` milliseconds (none, by default), with the time it is due in `retryAt`, while the jobs after it run. After its last attempt it is `failed`, and `error` says how many it had: "3 attempts; last: the disk is full". A cancelled job is not retried.
*Verified by:* a test of a job that fails three times, waiting between, and then is failed; and one where `when` refuses an error, and the other jobs run while a job waits for its retry.

**J10. A job that stops its server is not run for ever.** A job found `running` when jobs are started, which is one the server was running when it stopped without closing (J4), counts it in `boots`. When that is more than `bootRestarts` (3), it is `failed` instead of queued, with an error that says it may be what stopped the server.
*Verified by:* a test that starts, four times, a server in a process of its own whose one job kills it with SIGKILL: queued three times, and failed the fourth.

**J11. A job has a time limit.** `timeout`, in milliseconds, for every kind or by kind (`{ convert: 3600e3 }`): a job that runs longer has its `signal` aborted, which stops its programs and its workers, and is `failed`, "Timed out after 3600000 ms.", or tried again (J9).
*Verified by:* a test of a job that outlives its kind's limit, stopped through its signal, while a job of another kind is done.

**J12. A job shows the worker it started.** While a worker client that a handler started with `fork` lives, the job's `worker` is `{ pid, started, lastSeen }`, a frozen value written by the server; `lastSeen` follows the worker's heartbeat, at most once a second (workers.md, W7). It is null when the worker has ended. A page shows "worker alive, last heard from 2 s ago" from it, without asking.
*Verified by:* a test of a job whose worker answers its heartbeat.

**J13. A kind can have a limit of its own.** `startJobs({ concurrency: 4, limits: { convert: 1 } })`: at most so many jobs of that kind run at once, within `concurrency`. A queued job whose kind is at its limit waits in its place, and queued jobs of other kinds after it go ahead of it: a conversion that must run alone does not hold up an index that may run beside it. The runner reads the queue a page at a time, so a long queue costs little, unless many of its first jobs wait for their kinds.
*Verified by:* a test of three jobs of a kind limited to one, queued before two of another kind: those of the limited kind run one at a time, in order, and the other two run, and end, while the first of them runs.

**J14. A kind can refuse to be run again after a stop.** `startJobs({ requeue: false })`, or by kind (`{ requeue: { convert: false } }`): a job of such a kind that the server stops is `failed`, not queued again (J4) - when the server closes (`"Stopped with the server."`), and when it is found `running` at the next start, whatever `bootRestarts` allows (`"It was running when the server stopped."`). `onChange` is told `running` → `failed`. For work that must not run twice, or that a person had better start again knowingly: a conversion cut off half way, whose node says it failed.
*Verified by:* a test that closes a server with a job of each kind running, one queued again and run at the next start, the other failed and not run; and one that finds a job of the refusing kind running at a start, and fails it without running it.

---

# 3. Not done

- **Workers that take jobs from the queue.** Handlers run in the server's process; one can start a worker client for its job (`fork`), which does the work in a process of its own. The queue being in the database, workers elsewhere could take jobs from it themselves, as clients of the protocol; nothing does.
- **Priorities, and fairness between users.** The queue is in order of arrival. One user's batch of a thousand is ahead of everyone who comes after.
- **Limits** on how much a session may queue.
