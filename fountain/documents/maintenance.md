# Maintenance

*Specification, draft. Part of [Fountain](../README.md). It is the state a server enters when it must not move: today for the full validation ([the inspector's plan](../../documents/plan-inspector.md), page 4). It is implemented in `src/index.js`, `src/protocol.js` and `src/jobs.js`, and on the client in `src/client/store.js`.*

Some work needs a server that does not move while it runs. Validating everything is one: the checks compare what several layers keep, and a write between two of them would show as a fault that is not there. In maintenance, the server stops taking up what clients send, starts no job and does no background work, and tells every client why. Nothing is refused, and nothing is lost: what clients send meanwhile is taken up, in order, when it ends.

---

# 1. The interface

```javascript
await fountain.enterMaintenance({ reason: "validating", by: "the super user", session, grace: 10000 });
fountain.updateSystem({ phase: "store", progress: 0.5 });   // what every client is shown
fountain.leaveMaintenance();

fountain.maintenance;   // null while running, or { reason, by, session, since }
fountain.system;        // the system object (M4)

const report = await fountain.validate({ full: true, by, session, signal });   // all of it, in one
```

`enterMaintenance` returns once the jobs have wound down (M2), and throws if the server is in maintenance already. `leaveMaintenance` does nothing if it is not.

On the client:

```javascript
store.system;        // the system object: { state, reason, phase, progress, by, since, session }, observable
store.maintenance;   // null, or { reason, phase, progress, by, since, mine }: mine, if this client's session started it
```

The inspector's `maintenanceNotice(store)` is a notice over the whole page while `store.maintenance` is there and not `mine`. An application that does not use the inspector shows its own.

---

# 2. Rules

**M1. Clients' messages are held, in order.** In maintenance, a message a connection would take up is held instead, after those held before it. Two kinds are taken up all the same: every message of the session that started the maintenance, so that whoever runs it can watch it and stop it; and a `ping` of an open connection, which changes nothing and is answered, so that its client does not take the connection as lost. A connection made meanwhile is held from its `hello`. When maintenance ends, each connection takes up what it held, before what came after. A connection that sends more than the server keeps waiting is closed, as when the server is busy (`MAX_QUEUED`). A call whose passwords were being hashed when maintenance began runs when they are: it was taken up before.
*Verified by:* `maintenance.test.js`, with and without the scheduler.

**M2. No job is started, and those running are wound down.** Entering maintenance stops the job runner from starting jobs. Those running are given `grace` milliseconds to finish. Then they are told to stop, through their signals, and each is queued again when its handler has returned, as when the server stops (jobs.md J4), or failed if its kind is not queued again (J14). Entering waits for none to be running, or for twice the grace if a handler does not stop when told. When maintenance ends, jobs are started again.
*Verified by:* `maintenance.test.js`: a job that finishes within the grace is done, one that does not is queued again and run again after, and one queued meanwhile waits.

**M3. No background work.** The background turns ([background work](background.md)) do nothing in maintenance: the collector, the forgetting of applied transactions and the sweeping of tokens wait. Whoever started the maintenance drives the collector, as the full validation does. Releases under way finish.
*Verified by:* `maintenance.test.js`: garbage made in maintenance is not collected until it ends.

**M4. Every client is told, through a shared object.** Each Fountain has one system object, of the volatile class `Fountain.System`, which every connection holds and its connection object refers to as `system`. It says whether the server is `running` or in `maintenance`, the `reason`, the `phase` and `progress` of what it does, who started it (`by`, a name to show) and `since` when, and the identity of the `session` that started it, so that a client can tell whether it is the one that is heard. No client writes it. It is not a message of its own: it reaches clients as any volatile object does (protocol section 12).
*Verified by:* `maintenance.test.js`, and in the inspector's `validation.test.js`, rendered.

**M5. Maintenance is not stored.** A server that restarts comes up running, and a client that reconnects is taken up at once.

**M6. A full validation always leaves maintenance.** `fountain.validate({ full: true })` enters maintenance, settles the collector, checks, and leaves it: when it is done, when it fails, and when its `signal` aborts, which it looks at between its phases and its rounds. Only the session that started it is heard meanwhile, so only it can stop it. If its connection is lost, it runs to its end.
*Verified by:* `maintenance.test.js` and the inspector's `validation.test.js`.

---

# 3. Not done

- **Validation in bounded steps.** Each of the validation's phases runs in one go, with a turn of the event loop between them (and between the rounds of settling): the maintaining session's messages are taken up between phases, not within one. On a large database, a phase can take long; `checkIntegrity` and the trace hold every identity in memory.
- **Maintenance for other work.** Nothing but the validation uses it yet. A migration of every object, a repair, or a restore would.
- **A limit on how long it lasts.** A maintenance that nothing ends lasts until the server restarts.
- **Worker clients** are held as any client is. A job whose handler waits for its worker is told to stop after the grace, and its worker with it.
