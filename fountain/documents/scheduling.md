# Scheduling: the order in which clients' messages are taken

*Specification. Part of [Fountain](../README.md). Implemented in `src/scheduler.js`, and in `receive` of `src/protocol.js`.*

The server has one thread. Every transaction a client sends is applied on it, and what it changes is delivered on it to everyone who holds it. When many worker clients ([workers](workers.md)) write at once, their messages arrive faster than the thread takes them, and a person's edit, or the answer to it, waits behind them. Before the scheduler, messages were taken in the order Node read them, and a person could wait for hundreds of workers' transactions.

The scheduler takes messages at once while the server keeps up, and in an order of their clients' priorities when it does not.

```javascript
const fountain = createFountain({ well, schedule: { budget: 10, weights: { interactive: 8, worker: 2, background: 1 } } });
serveWebSockets(fountain, { server });                          // people: "interactive"
fountain.fork("./matcher.js", { user: matcher });               // a worker: "worker"
fountain.fork("./reindex.js", { user: indexer, priority: "background" });
fountain.scheduler.stats();   // { classes: { worker: { connections, messages, longestWait }, ... }, taken: { direct, queued } }
```

# 1. Rules

**SC1. A connection has a priority class.** The classes and their shares are `schedule.weights`: by default `interactive` 8, `worker` 2 and `background` 1. A WebSocket's connection is `interactive`, or what `serveWebSockets(fountain, { priority })` says, a class or a function of the upgrade's request. A worker's is `worker`, or what `fork(module, { priority })` says. `fountain.connect(send, { priority })` takes one for a transport of the application's. An application may name classes of its own, with shares of its own.

**SC2. A message is taken at once while the server keeps up.** It is taken as it arrives if its client has none waiting, less than `budget` milliseconds (10) of messages have been taken since the event loop last came round, and no client of its class, or of a class with a larger share, has messages waiting. A server that is not busy takes every message as before the scheduler.

**SC3. Otherwise it waits in its connection's inbox, and is taken in a turn.** A turn starts after Node has read what arrived (`setImmediate`), and takes waiting messages until `budget` milliseconds are spent; then the event loop comes round again, and another turn follows while any wait. So what a person sends during a burst is read, and queued, within one turn, rather than after the burst.

**SC4. A turn gives each class its share.** The next message is of the class whose pass is least, among those with messages waiting; taking one adds `1 / weight` to the class's pass (stride scheduling). Over a busy while, the classes are taken in the ratio of their shares, 8 to 2 to 1 by default: people are seldom made to wait, and no class is shut out. A class that had nothing waiting starts again at the least pass of the others, and saves up no share while idle.

**SC5. Within a class, connections take turns,** one message each, in the order they came to have messages waiting.

**SC6. A client's own messages are taken in the order it sent them.** The scheduler reorders between connections only. The inbox is the one where messages wait while a call is prepared (protocol section 6): they are taken in a turn once it is ready.

**SC7. What waits is bounded.** A connection with more than 100,000 messages waiting is told `protocolError` and closed. One that closes drops what it had waiting.

**SC8. A class that is not one is not refused, nor raised.** A priority that names no class, from a function given to `serveWebSockets`, puts the connection in the class with the least share, and is reported to `onError`. One given to `fork` or `serveWebSockets` as a name is refused when it is called.

**SC9. What waits can be seen.** `fountain.scheduler.stats()` gives, by class, the connections and messages waiting and the longest a connection has waited, in milliseconds; and how many messages were taken at once and after waiting. A `longestWait` that grows says the server does not keep up.

`schedule: false` takes every message at once, as it arrives; the protocol's tests run so, since they deliver messages by hand.

*Verified by:* `scheduler.test.js`, with a clock the tests advance: a person's message ahead of a backlog of 200 workers' messages, the ratio of the shares over a busy while, turns within a class, order per client, no share saved up while idle, classes of the application's and a name that is none, a closed connection, the stats, and `schedule: false`. The WebSocket and worker tests run with the scheduler.

# 2. Not done

- **What leaves.** The scheduler orders what the server takes. What a commit delivers is sent at once, to every client that holds what it changed, people and workers alike; and records announced to a large selection (whitepaper 8.18) go out a batch per view and turn, whatever its class.
- **A worker's cost.** A message counts as one, however long it takes. A class of workers that send large transactions takes more of the time than its share says; the turn's budget still lets the event loop round after it.
- **Backpressure.** A worker is not asked to slow down while its messages wait; a worker's channel has no flow control. Writing fewer, larger transactions helps more: one for fifty changes costs one flush and one delivery.
- **A number for a priority.** A class has a share; a client is in a class. Classes of the application's (SC1) give it as many levels as it wants.
