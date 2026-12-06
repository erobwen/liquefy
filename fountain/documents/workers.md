# Worker clients

*Specification, draft. Part of [Fountain](../README.md). It is how a server does long work in parallel with itself, on shared objects: a process or a thread of its own that connects to it as a client of the protocol. Proposed in [the whitepaper](../whitepaper.md), section 8.21. Implemented in `src/index.js` (`fork`) and `src/client/parent.js` (`connectParent`).*

JavaScript runs one thread of application code per process. A job ([jobs.md](jobs.md)) keeps long work outside transactions, but not off the server's thread. A worker client takes it off: the server forks a child process, which connects to the server over its IPC channel with the same protocol as a browser over a WebSocket, subscribes to what it needs, and writes what it finds in transactions. Every client sees the results as they are written, while the server goes on answering them.

```javascript
// On the server: a worker that matches the rows of two tables, and writes the pairs it finds.
const worker = fountain.fork("./matcher.js", { user: matcher, give: { left, right, result } });
await worker.exited;

// matcher.js, in the child: a client store, connected to the server that started it.
const store = createClientStore();
store.registerClasses(defineClasses(store));
const { given } = connectParent(store);
store.subscribe(given.left, "table", () => { ... });
```

`fountain.fork(module, { user, give, args, env, execArgv, thread })` starts `module` in a child process, signed in as `user`, and returns `{ child, session, exited, stop() }`. With `thread: true` it starts it in a worker thread instead, and returns `{ worker, session, exited, stop() }`. `connectParent(store)` (`@liquefy/fountain/client/parent`) connects a client store in the child, over the IPC channel of a process or the port of a thread, and returns `{ given, close() }`. The same module runs in either.

A thread starts sooner: `fork` itself returns in 2 ms instead of 4 to 13, and a small worker is done in about 75 ms instead of 95, most of either loading its modules. Its messages are copied by structured clone instead of JSON. But it shares the server's process, its memory and its crashes. When the server is what limits the work, as when a worker writes thousands of objects, the two take the same time.

**W1. A worker is a client of its user.** It signs in as `user`, which must have an account, with a token made for it, and has exactly the rights of that user: it reads what the user may read, through its subscriptions, and writes what the user may write, in transactions the server checks as it checks any client's. A user made for the work, with the rights the work needs, keeps a worker's mistakes within them.
*Verified by:* a test of a worker that signs in as its user, and of a refused user without an account.

**W2. A worker is given where to start.** `give` names stored objects; the session comes to know of them (user model S1), and `connectParent` gives the child each of them, by the same name, as an object of the client's class, to subscribe from. Giving grants no right to read or write.
*Verified by:* the test of the matching worker, and a test that an object that is not stored is refused, before anything is signed in.

**W3. A worker uses the protocol unchanged.** Its messages are the protocol's, over the child's IPC channel, with JSON serialization, or over the thread's port, by structured clone: what it holds converges with the server as a browser's does (protocol section 14), its transactions are applied once and in order, and its subscriptions arrive gradually when they are large (protocol S1).
*Verified by:* the test of the matching worker, whose result on the server is exactly the pairs of rows with the same key, and grows in steps as it writes them.

**W4. A worker's sign-in ends with it.** When the child exits, however it ends, its connection closes, its subscriptions end, and its session is signed out with its token forgotten. What it wrote is kept. `stop()` ends it.
*Verified by:* tests of a worker that ends by itself, and of one that is stopped while it holds its subscriptions.

The tests of W1 to W5 run each worker both as a child process and as a worker thread.

**W5. A job can be done by a worker.** A job handler starts one with `fork` from its context ([jobs.md](jobs.md)), and awaits `exited`. The worker is stopped when the job is cancelled, and when the jobs are stopped, as the server stops. Its progress is what it writes, in objects of the application's that its user may write; a job itself is written only by the server (J6).
*Verified by:* tests of a worker that a job started, stopped when the job is cancelled, and when the jobs are stopped; and the picture library's verifier ([its README](../../fountain.pictures/README.md)), which reads and decodes every original while clients watch its counts, and is stopped by cancelling its job.

**Found by a worker that writes much.** A worker that writes faster than the server confirms has many transactions pending, and the client store rebuilt an array with pending writes, replaying them all, for each change to it the server sent: a commit that inserted 200 elements was 200 rebuilds. Writing 500 pairs into one array took 20 s; a store now rebuilds each array once a message, after its confirmations, and finds elements by identity strings: 0.6 s. And `MemoryStore`, the store of tests and of servers in memory, inserted each new key into its sorted keys by a splice; every object a client makes adds keys, a record of the identity it was given for its temporary one. A commit now merges its new keys in one pass. 9,000 pairs took 40 s; they take 7.

In the picture library, with 3,000 pictures, the verifier reads, decodes and checksums every original in 3.8 s, a batch of 50 a transaction, and the server keeps other clients waiting 12 ms at most meanwhile. Done on the server's thread, the same work takes 2.4 s of it, 86 ms for each batch of 50.

---

# Not done

- **Other machines.** The same worker could run on another machine, over a WebSocket (whitepaper section 8.21). Child processes and worker threads are built.
- **Restarting.** A worker that dies is not started again. The result it was writing keeps what it wrote, from which a new worker can take up.
- **Reading without copying.** A worker's selection is a copy of what it reads, sent to it. Whether large inputs should have a way around that is open. A locked subscription does not help here: JavaScript shares no objects between threads (whitepaper section 3.12).
- **Working undisturbed.** A worker can take a locked subscription, `store.subscribe(start, selector, { lock: "write" })`, so that no other client writes to what it works on. No worker in the tests or the picture library does yet.
