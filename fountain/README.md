# Fountain

*In progress - the user model is implemented: users, the super user, sessions, signing in with a password or through an external login service, the session's remote methods, and authorization through `canRead` and `canWrite`; observation: change sets, observers, and what each session is to be sent after each commit; selections: named selectors, parts that come along, which subscriptions hold what, and incremental selections tested against whole ones; and the protocol: connections, subscriptions, changes, calls, reconnecting, and writes from clients, all or nothing, applied once; the client store, which does the client's side in a Cascade world; presence: cursors and the like, shared with whoever holds what they are at, and gone with their connection; code versions: clients of old code are told to reload, and keep their subscriptions and unconfirmed writes across it; queries: live answers that page through an index; jobs: work that takes time, done outside every transaction, with external programs; worker clients: jobs done by another process speaking the protocol; background work: collecting, deleting files, and forgetting old records, in turns; and a WebSocket transport, which connects again when the connection is lost.*

Fountain is the server Liquefy is heading toward: full stack reactivity, with
persistent JavaScript objects as the one model shared by the database, the
server and every connected client.

```console
npm install @liquefy/fountain @liquefy/deepwell @liquefy/aquifer @liquefy/reactive
```

The one package has both sides: the server, from `@liquefy/fountain` and
`@liquefy/fountain/websocket`, and the client store, from
`@liquefy/fountain/client` and `@liquefy/fountain/client/websocket`.
@liquefy/reactive is a peer dependency, so that the client's objects share one
reactive world with the application's components.

- A central server holds the authoritative object graph. It is built in three
  layers: [Aquifer](https://github.com/erobwen/liquefy/tree/main/aquifer) stores records and collects garbage,
  [Deepwell](https://github.com/erobwen/liquefy/tree/main/deepwell#readme) (in progress) makes them persistent JavaScript objects that server
  code loads and writes like any others, and Fountain adds users and clients.
- Clients subscribe to selections of objects over WebSockets, and receive
  incremental updates as the data changes. On both sides, the reactivity is
  [@liquefy/reactive](https://github.com/erobwen/liquefy/tree/main/reactive#readme)'s.
- What a client holds is defined by data selectors: functions that select the
  objects that belong together, such as everything in a document. A selection
  follows the graph as it changes.
- Writes are one real-time stream to the server, and the last write wins.
  Locks and anything stricter are built by applications on top.
- Indexes are ordinary persistent objects, kept live by persistent repeaters
  (pure computations, such as an index key, whose dependencies are stored), so
  the result of a query can be updated as the data changes.
- Users and sessions are built in. Authorization is per object, written as
  methods of the application's own classes, and runs the same on both sides.
- A client calls the server through methods of its session object, which is
  the server's API and its security gateway.
- Schemas migrate lazily, one object at a time, as objects are loaded.

## What exists

```javascript
import { open } from "@liquefy/deepwell";
import { createFountain, Session } from "@liquefy/fountain";

class AppSession extends Session {
    createDocument(title) { ... }          // every method here is a remote method
}

const fountain = createFountain({ well, Session: AppSession, superUser: { name: "admin", password } });

const session = fountain.createSession();                 // anonymous
fountain.call(session, "signIn", ["admin", password]);   // what a client's call will do
fountain.as(session, () => { document.title = "New"; });  // what a client's write will do: asks canWrite
```

On one person's own machine, `createFountain({ localUser: { name: "local" } })` signs every
connection without a token in as one stored user, and `serveWebSockets` then takes
connections over loopback only. Server code that has made sure of a user itself signs a
session in with `fountain.signInAs(session, user)`; an administrator resets a password
with `fountain.setPassword(user, password)`. A login service may answer later (an
asynchronous identity provider), `admit` decides at every sign-in through one who may come
in, and `slidingTokens` keeps a token alive while it is used. `@liquefy/fountain/http` has
the session cookie, HttpOnly, which signs in every tab of a browser, and `authenticate`,
which authorizes a plain HTTP request by the same sign-in.

A session's method runs as trusted code, as one transaction that is made whole
or not at all. A write made as a user is asked about first: the object's
`canWrite`, that the session holds the object, and that it refers only to what
it knows of. `fountain.registerSelector(name, rules)` registers a selector, and
`fountain.subscribe(session, start, name)` is what makes a session hold
objects; its selection passes only through what the user may read, takes the
arrays and classless objects of what it selects along, and follows the rights
as they change. After each commit, each session
that holds something the commit wrote is given a delivery: what joined and left
its selections, and the fields that changed (`fountain.takeDeliveries(session)`,
`fountain.onDelivery(session, listener)`). A client that applies them converges
with what the server holds for it. `fountain.observe(compute, changed)` runs a
computation again when a commit writes what it read.

`fountain.connect(send, { text })` opens a connection of the protocol, over any transport
that carries JSON messages in order (as JSON text, with `text`, serialized once for all
the connections a commit reaches); `PlainClient` is a client of it that keeps
plain records, and writes. Simulators cut connections and restart the server,
with clients reading and writing, and check that they converge, and that every
transaction is applied once.

`createClientStore()`, from `@liquefy/fountain/client`, is the client in a
Cascade world: application code reads and writes ordinary observable objects,
each Cascade transaction that changed shared objects is sent as one
transaction, and `meta(object, field)` says what is saving, saved, or refused.
It runs in a browser. A client shows where it is, such as a cursor, by putting a
presence object in `store.connection.presence`: every client that holds what it
is at sees it, until it is taken out or the connection closes. When new code is
deployed, `fountain.setCode(code)` tells clients of the old code to reload; the
store saves what it has with `saveState()`, and the new page takes it up with
`createClientStore({ recover })`.

`fountain.fork(module, { user, give })` starts a worker client: a child process
that connects to the server as a client of the protocol, over its IPC channel,
signed in as `user`, and works in parallel with the server on what it subscribes
to (`thread: true` starts it in a worker thread instead); `connectParent(store)`, from `@liquefy/fountain/client/parent`, connects a
client store in the child. Its results are shared objects, which every client
sees as they are written ([worker clients](https://github.com/erobwen/liquefy/blob/main/fountain/documents/workers.md)). A job's handler
starts one with `fork` from its context, and cancelling the job stops it.

`serveWebSockets(fountain, { server })`, from `@liquefy/fountain/websocket`,
serves the protocol over WebSockets; `connectWebSocket(store, url)`, from
`@liquefy/fountain/client/websocket`, connects a store, and connects it again
when the connection is lost. An upgrade from a page of another site is refused
unless `allowedOrigins` names it, and `accept(request)` decides on the rest,
and may say who the client is, for example by another system's cookie
([WS6 and WS8](https://github.com/erobwen/liquefy/blob/main/fountain/documents/websocket.md)).

`fountain.startWork()` runs the server's background work between the messages
of clients: the collector, a few bounded steps at a time, and the release of
what reclaimed objects owned outside the database, such as directories, several
at once. Removing a thousand pictures is one write; their files go afterwards,
and no client waits for the disk.

`fountain.query(session, index, range, { filter })` makes a live query for a session
method to return: a range of an index, filtered and limited, whose `items` are kept in
order as the data changes, computed again in the transaction that changes what it read, so
that clients receive the change and the new order together. A client subscribes to it with
the selector `"query"`, and pages by writing its cursors: `query.pageAfter = query.end`
([queries](https://github.com/erobwen/liquefy/blob/main/fountain/documents/queries.md)).

Work that takes time is a job: a session method queues it with
`fountain.enqueue(new Job(kind, fields))` and answers at once, and
`fountain.startJobs({ handlers })` runs the queue, a bounded number at a time,
outside transactions. `runProcess` runs an external program for a handler. A
job is a stored object, so clients follow its state through their
subscriptions, and what was running when the server stopped is queued again.

[The demo](https://github.com/erobwen/liquefy/tree/main/fountain.demo#readme) is a board of cards edited live from several
tabs, with each other's cursors: `npm run fountain:demo`.

```console
npm test -w @liquefy/fountain
```

The full-stack simulation (`src/test/simulation.js`) runs a Fountain on Deepwell on Aquifer,
in memory or on LMDB, with three client stores on channels that lose and interleave messages,
a server that restarts, and the collector working between everything. Its model is a tree of
folders and notes, with links in cycles, notes that one user alone may write or read, and
folders that own claimed directories. Whenever every message has been delivered, it checks
that each client holds exactly what the server says, that no client holds what it may not
read, and that no refused write was stored; at the end, with the collector idle, that what is
stored is exactly what is reachable, and the directories on disk exactly those of stored
Directory objects. A failure names its seed, the last actions and the messages the client got:

```console
cd fountain
node tools/simulate.js --seeds 1-500            # a sweep
node tools/simulate.js --seeds 282 --kind memory   # one run again
```

## New in 0.4.0

Fountain 0.4 takes Aquifer 0.4 and Deepwell 0.4: an application raises its own ranges of them to
`^0.4.0` with it. The server and the client are to be of the same version, as before: deploy
them together ([code versions](documents/code-versions.md)). Nothing else an application has
must change.

- A session is forgotten when its last connection closes. Before, it stayed among its user's
  sessions for as long as the server ran, one more for each connection that ever came:
  `sessionsOf` counted them, and their state was kept in memory.
- A client that holds much connects again, and is resumed gradually
  ([the protocol](documents/protocol.md), section 11.2). What it holds is listed in messages of
  its own after `hello`, ten thousand identities in each: in one message, a page that held
  150,000 objects was over the server's message limit, and never connected again. The server
  makes its subscriptions again one after another, a slice at a time, and sends no record the
  client already has, where before it walked and encoded them all in one turn.
- A socket that is heard is kept, though its ping is not answered yet: any message from it counts
  at the server's heartbeat ([WebSockets](documents/websocket.md), WS3). A page taking in a large
  resume was closed while well, connected again, and was closed again.
- The WebSocket client takes its connection as lost when its pings go unanswered for `timeout`
  (two heartbeats by default), not when it has heard nothing for a while, which a hidden tab's
  slowed timers made of every sound connection. It asks at once when the page is shown again or
  back on a network, and `transport.check()` asks when the application wants to.
  `transport.status.state` is "open" once the server has welcomed the connection, and
  `transport.status.closeCode` is the code the last socket closed with.
- The server reports, through `onError`, when it closes a socket for what was sent, such as a
  message over the limit.
- A rule no longer stops at an object it never wanted. Adding the parts of an object read into
  the stubs of what it refers to, so the selection was walked whole each time the rule ran while
  one of them was not in memory (a selection of 94,000 walked whole for each change). Whether a
  stub's record is a part's is kept, not read each time.
- A refusal gives the classes of the objects its values refer to (`stubs`): a client first told
  of an object there made it without its class.

## New in 0.3.2

Nothing an application has must change.

- A client told to reload because its code is another version is told which version the server
  wants: `{ "type": "reload", "reason": "code", "code": "7" }`, at `hello` and from `setCode`
  ([code versions](documents/code-versions.md), V1). A page reloads as before. A client that is
  not a page, such as the inspector's MCP server, states that version and connects again, so it
  keeps up with a server under development without being told the version.

## New in 0.3.1

Nothing an application has must change.

- The background work, once stopped by `fountain.close()`, no longer reads the store when a
  release that was under way ends: that read the closed database ("Can not renew a transaction
  from a closed database"), an unhandled rejection during shutdown. Take Deepwell 0.3.4 with it,
  whose release ending after the close writes nothing either.

## New in 0.3.0

Nothing an application has must change. It takes Aquifer 0.3 and Deepwell 0.3, for their
validation. Deploy the server and its pages together, as for any deploy: a page of 0.2 is sent
the system object, whose class it does not have, and reports it in `store.errors`.

- **`await fountain.validate({ settle, onProgress })`**: every layer checks what it keeps against
  itself, on the server as it is, in phases ("store", "fountain", "selections") with a turn of
  the event loop between them. Aquifer's `validateStore` and Deepwell's `validateWell` first;
  then accounts and users (user model U5), the two indexes of tokens (A4), the queue of jobs
  against the jobs' states, the tables of applied transactions (protocol O1, O3), and for each subscription the selection computed from nothing
  against the one kept (selections R1), and what the session holds (S5). With `settle`, the
  collector is first brought to idle, in rounds, which adds the check for leaks; that it gets
  there is itself a check. `bytes: true` reads every blob's bytes too. With `full: true`, all of
  it in maintenance; `signal` stops it. Gives `{ at, took, full, settled, stopped, ok, findings,
  counts }`, each finding `{ layer, rule, severity, message, ids }`, and `ok` when none is an
  error and it was not stopped. The simulation now ends with it, and the inspector runs it from
  its validation page.
- **Maintenance** ([maintenance.md](https://github.com/erobwen/liquefy/blob/main/fountain/documents/maintenance.md)):
  `await fountain.enterMaintenance({ reason, by, session, grace })` and `leaveMaintenance()`.
  Clients' messages are held in order and taken up after, but pings and those of the session
  that started it; no job is started, and those running past the grace are queued again; no
  background work. Every client is told through the system object, a volatile
  `Fountain.System` that every connection holds: `store.system`, and `store.maintenance` on the
  client. A client now also holds that object (protocol VO4).
- `fountain.removeUser(user)` (user model U7), and `worker.stats()` of `startWork` (background
  work B7), for the inspector.

## New in 0.2.3

Nothing an application has must change. It takes Deepwell 0.2.3.

- Blobs (Deepwell's `Blob`): a client that selects one is sent its `type`, `size` and `hash`, and
  not its bytes. `serveBlobs(fountain, { cookie })` of `@liquefy/fountain/http` serves the bytes
  over HTTP, to a user who may read the blob (`canRead`, as for any object), cached for good:
  a blob never changes, and its URL names its content. `store.blobUrl(blob)` is that URL, for an
  `<img>`; `await store.blobBytes(blob)` and `store.blobText(blob)` fetch it. An application's
  blob classes extend `store.Blob` in the browser
  ([the client store](https://github.com/erobwen/liquefy/blob/main/fountain/documents/client-store.md), section 7).
- `fountain.userMayRead(user, object)`: what `mayRead` says of a session, asked of a user, for a
  plain HTTP request.
- A scheduler, on by default: while the server keeps up, each message is taken as it arrives; when
  it does not, messages wait in their connection's inbox and are taken in turns, by their
  client's priority class: `interactive` (a WebSocket's), `worker` (`fork`'s) and `background`,
  sharing the server 8 to 2 to 1, so that people are not made to wait behind a burst of workers.
  `createFountain({ schedule: { budget, weights } })`, `fork(module, { priority })`,
  `serveWebSockets(fountain, { priority })`, `fountain.scheduler.stats()`; `schedule: false`
  takes every message at once
  ([scheduling](https://github.com/erobwen/liquefy/blob/main/fountain/documents/scheduling.md)).

## New in 0.2.2

Nothing an application has must change.

- `startJobs({ requeue: false })`, or by kind (`{ requeue: { convert: false } }`): a running job
  that the server stops is failed, not queued again, both when the server closes and when the
  job is found running at the next start. For work that must not run twice
  ([jobs](https://github.com/erobwen/liquefy/blob/main/fountain/documents/jobs.md), J14).
- `fountain.thread(module)`: a thread that answers - started once, kept, asked by name and
  awaited (`await thread.ask(name, ...args)`; in the thread, `answerAsks(handlers)` of
  `@liquefy/fountain/thread`). For an answer a request needs that takes too long for the
  server's thread
  ([workers](https://github.com/erobwen/liquefy/blob/main/fountain/documents/workers.md), W11-W13).

## New in 0.2.1

Nothing an application has must change. It takes Deepwell 0.2.1.

- `startJobs({ limits: { convert: 1 } })`: at most so many jobs of a kind at once, within
  `concurrency`; jobs of other kinds go ahead of one that waits ([jobs](https://github.com/erobwen/liquefy/blob/main/fountain/documents/jobs.md), J13).
- `runProcess` takes `keep`, how much of what a program writes is kept (`Infinity`: all of it),
  and `onStart(pid)`; what a program writes is read as UTF-8, its characters whole.

## Upgrading from 0.1

Fountain 0.2 takes Aquifer 0.2 and Deepwell 0.2: see their READMEs.

- **The protocol's records name their identity `$id`, and a client's new objects `$temp`**,
  where they were `id` and `temp`. The server and its clients must be of 0.2 together; a tab
  open on older code is reloaded through code versions, as for any deploy. A field of the
  application's named `id` or `temp` now arrives as its own.
- **`serveWebSockets` refuses pages of another origin.** Serve the page and the socket from one
  origin, or name the page's origin in `allowedOrigins`; `allowedOrigins: false` lets any page
  connect, as 0.1 did.
- **A worker's `exited` resolves to `{ code, signal, reason, error, stderr }`**, where it gave the
  exit code. `end.code` is still the code.
- **Jobs.** A job found running at more than `bootRestarts` starts (3) of a server that did not
  close is failed: it may be what stopped the server. A server that closes queues its running
  jobs itself.
- **A worker's token is kept in the server's memory only**, never stored: a worker cannot sign
  in again after the server has restarted (workers.md W4).
- `fountain.call(session, "signInWith", ...)` with a login service that answers later fails,
  saying so: server code uses `await fountain.callAsync(...)`.

## Documents

The design is in [the whitepaper](https://github.com/erobwen/liquefy/blob/main/fountain/whitepaper.md), which lists the decisions
made so far and what is still open. The specifications, written one layer at a
time before each is built, are in [documents](https://github.com/erobwen/liquefy/tree/main/fountain/documents):
[the user model](https://github.com/erobwen/liquefy/blob/main/fountain/documents/user-model.md),
[observation](https://github.com/erobwen/liquefy/blob/main/fountain/documents/observation.md),
[selections](https://github.com/erobwen/liquefy/blob/main/fountain/documents/selections.md) and
[the protocol](https://github.com/erobwen/liquefy/blob/main/fountain/documents/protocol.md), with [its status](https://github.com/erobwen/liquefy/blob/main/fountain/documents/protocol-status.md), and
[the client store](https://github.com/erobwen/liquefy/blob/main/fountain/documents/client-store.md),
[presence](https://github.com/erobwen/liquefy/blob/main/fountain/documents/presence.md),
[code versions](https://github.com/erobwen/liquefy/blob/main/fountain/documents/code-versions.md),
[the WebSocket transport](https://github.com/erobwen/liquefy/blob/main/fountain/documents/websocket.md),
[background work](https://github.com/erobwen/liquefy/blob/main/fountain/documents/background.md),
[maintenance](https://github.com/erobwen/liquefy/blob/main/fountain/documents/maintenance.md),
[jobs](https://github.com/erobwen/liquefy/blob/main/fountain/documents/jobs.md),
[worker clients](https://github.com/erobwen/liquefy/blob/main/fountain/documents/workers.md),
[scheduling](https://github.com/erobwen/liquefy/blob/main/fountain/documents/scheduling.md) and
[queries](https://github.com/erobwen/liquefy/blob/main/fountain/documents/queries.md), here, on
[the data model](https://github.com/erobwen/liquefy/blob/main/deepwell/documents/data-model.md), which is Deepwell's. The storage and garbage collection layer
was built first, in Aquifer, and is described in
[its own documents](https://github.com/erobwen/liquefy/blob/main/aquifer/documents/persistent-garbage-collection.md).
