# Worker clients

*Specification, draft. Part of [Fountain](../README.md). It is how a server does long work in parallel with itself, on shared objects: a process of its own that connects to it as a client of the protocol. Proposed in [the whitepaper](../whitepaper.md), section 8.21. Implemented in `src/index.js` (`fork`) and `src/client/parent.js` (`connectParent`).*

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

`fountain.fork(module, { user, give, args, env, execArgv })` starts `module` in a child process, signed in as `user`, and returns `{ child, session, exited, stop() }`. `connectParent(store)` (`@liquefy/fountain/client/parent`) connects a client store in the child, and returns `{ given, close() }`.

**W1. A worker is a client of its user.** It signs in as `user`, which must have an account, with a token made for it, and has exactly the rights of that user: it reads what the user may read, through its subscriptions, and writes what the user may write, in transactions the server checks as it checks any client's. A user made for the work, with the rights the work needs, keeps a worker's mistakes within them.
*Verified by:* a test of a worker that signs in as its user, and of a refused user without an account.

**W2. A worker is given where to start.** `give` names stored objects; the session comes to know of them (user model S1), and `connectParent` gives the child each of them, by the same name, as an object of the client's class, to subscribe from. Giving grants no right to read or write.
*Verified by:* the test of the matching worker, and a test that an object that is not stored is refused, before anything is signed in.

**W3. A worker uses the protocol unchanged.** Its messages are the protocol's, over the child's IPC channel, with JSON serialization: what it holds converges with the server as a browser's does (protocol section 14), its transactions are applied once and in order, and its subscriptions arrive gradually when they are large (protocol S1).
*Verified by:* the test of the matching worker, whose result on the server is exactly the pairs of rows with the same key, and grows in steps as it writes them.

**W4. A worker's sign-in ends with it.** When the child exits, however it ends, its connection closes, its subscriptions end, and its session is signed out with its token forgotten. What it wrote is kept. `stop()` ends it.
*Verified by:* tests of a worker that ends by itself, and of one that is stopped while it holds its subscriptions.

---

# Not done

- **Worker threads and other machines.** The same worker could run in a worker thread, over a `MessagePort`, which starts faster and copies with structured clone, or on another machine, over a WebSocket (whitepaper section 8.21). Only child processes are built.
- **Jobs that are done by workers.** A job could start a worker, follow its progress in what it writes, and end it when the job is cancelled (jobs.md). A job handler can call `fork` and await `exited`; nothing more is built.
- **Restarting.** A worker that dies is not started again. The result it was writing keeps what it wrote, from which a new worker can take up.
- **Reading without copying.** A worker's selection is a copy of what it reads, sent to it. Whether large inputs should have a way around that is open.
