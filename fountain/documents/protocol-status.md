# The protocol: what is implemented

*Part of [Fountain](../README.md). [The protocol](protocol.md) is the specification; this document says how much of it the server implements, in `src/protocol.js` and `src/transactions.js`, and where the implementation differs from it. It covers the seventh step of [the whitepaper](../whitepaper.md)'s roadmap: authenticated connections, subscribing, receiving a selection and its changes, and reconnecting; and the server's half of the eighth: writes from clients.*

```javascript
const connection = fountain.connect((text) => socket.send(text), { text: true });
socket.on("message", (text) => connection.receive(JSON.parse(text)));
socket.on("close", () => connection.close());
```

The server takes any transport that delivers JSON messages in order. With `{ text: true }`, a connection gives its messages as JSON text, and takes the text of the objects a commit sends from what it made for the other connections given the same commit. Each record is serialized once, not once per connection. Without it, a connection gives messages as values, which the transport serializes. [The WebSocket transport](websocket.md) is `serveWebSockets(fountain, { server })`, with `connectWebSocket(store, url)` on the client.

`PlainClient` (`src/plainClient.js`) is a client that keeps plain records, with no Cascade world. It keeps the server's state as far as it knows it, and the transactions it has sent and not had answered; what the application sees is the first with the second applied on top, made again after every message. It is what the simulators check the server against, what a script can use, and the reference for [the client store](client-store.md), which does the same inside a Cascade world.

---

# Implemented

| Section | What |
|---|---|
| 4.1, 4.2 | `hello`; `welcome` with the database, the latest commit, the identities of the session and the connection, and the session's methods; `reload` for other code or other classes, at `hello` and to connected clients when new code is deployed ([code versions](code-versions.md)), and for another database, or a resume from a commit the server has not reached (L3); `refused` for another protocol version, a token that is not good, a client identity that is not one, and an identity the transport verified that has no user or is not admitted ([the WebSocket transport](websocket.md) WS8). Nothing is accepted before `hello` (L1). |
| 4.3 | The session in a `volatile` message right after `welcome`. A token gives the session that the token's other connections share, or one made anew for its user, also after a restart. |
| 4.4, 5.1 | Closing a connection releases its subscriptions and forgets what it held. Each connection is a view of its session: its own subscriptions, held objects and deliveries. |
| 6.1, 6.2 | `subscribe`, answered with a `selection`: its members, the records the client does not hold, and the stubs they refer to. A large selection arrives gradually, with `selecting`, `pending` and `selected` (S1); whole when the client asks for `whole`, or resumes. A locked one is computed whole. Refusals with reasons `selector`, `missing`, `start`, `sub` and `limit` (`maxSubscriptions`). A client subscribes only from what it knows of (F1): what its session refers to, what a method returned, or what something it holds refers to. |
| 6.3 | `unsubscribe`, answered with `left` and the identities that left every selection. |
| 8.1 | `commit` messages: `changes` as `set`, `delete`, `insert`, `remove` and `splice`, in order; `objects`; `stubs`; and `joined` and `left` per subscription. In increasing order (C1), only for commits that concern the client. |
| 8.4 | `pong` carries the latest commit. |
| 7.1, 7.2 | `transaction`: `create`, and the writes `set`, `delete`, `insert` and `remove` (anchored, by identity) and `splice` (positional). Temporary identities are resolved within the transaction, and from earlier transactions of the same client through the table of applied transactions (W2), as references and as the objects written. |
| 7.3 | Applied in one Deepwell transaction, as the client's user: every write is asked about against the state the writes before it left (W5: `canWrite`, holding, and referring only to what the client may name), and a refusal takes back everything (W4). Anchored inserts are placed after `after`, else before `before`, else at `at`; inserting an element that is there moves it. Positional splices are moved past the splices committed to the array since the transaction's `base` by other clients. A later splice of an array that a refused transaction of the same client spliced is refused. |
| 7.4 | `refused`, with the reasons `authorization`, `value` and `missing`, the first write that failed under `at`, and the server's current values of what the transaction wrote under `current`, `{ "$absent": true }` for a field that is not there. |
| 8.1 | The commit of a client's own transaction carries `tx` and `created`, and leaves out the fields it wrote whose value is still what it wrote (C2); array changes come resolved, its own among them. A transaction that changed nothing the client holds is answered with a commit message with no changes, or a `volatile` message if it made no commit. |
| 9 | `call`, answered with `result` or `error`. Effects arrive before the result (M1). A failed call says only what the method chose to say, through `RemoteError`, `AuthorizationError` or `AuthenticationError`; any other error is "The call failed." (M3). A reference that a method returns is a root that the client may subscribe from. |
| 11 | `resume`: the subscriptions are made again, each answered with a `selection` whose `objects` hold only the members the client does not hold, or that changed since its last commit, by Aquifer's `lastChanged`; what was reclaimed meanwhile is listed under `reclaimed`. |
| 10 | The table of applied transactions, stored: a transaction that arrives again, on any connection, also after a restart, is answered as before, in the short form, without being applied again (O1). Records are forgotten once the client says it has their answers, in a transaction's `answered` or a resume's `pending`, or after thirty days, or as `createFountain({ appliedTransactions })` says; one sent again after is refused as `forgotten` (O2, O3). |
| 12 | Changes to the session travel in `volatile` messages, to every connection of the session. Each connection has a connection object, named in `welcome`, with its list of presence objects. Presence objects (VO1 to VO5): made by clients, held by every client that holds what they are at, ended with their connection or sign-in; specified in [presence](presence.md). |

**Verified by** tests of each message, and a simulator (section 14): three clients of two users, over channels that copy each message through JSON, deliver in random order across connections, and can be cut. The world changes notes, rights and owners at random; clients rename notes through calls, subscribe and unsubscribe, lose their connections and reconnect with `resume`; and the server restarts on the same store. At every quiet point it checks P1 (every record the client holds equals the server's), P2 (each subscription's members equal the selection computed from nothing, and every reference resolves), P3 (no record or change was sent of an object that an independent oracle says the user may not read, at the moment it was sent), P5 (what the client counts equals the server's memberships) and P7 (commits in order). Each run must have made at least five cuts, two restarts, five calls and a hundred commit messages.

Writes have a simulator of their own: three clients of two users write what they see, setting fields, splicing a positional array, making objects and inserting, moving and removing them in an anchored one, and giving and taking away rights, while the server writes too; connections are cut with messages in flight, and the server restarts. Messages are delivered only partly between some steps, so that transactions cross commits and each other. At every quiet point, with nothing in flight, every transaction is answered (P4) and each client's records equal the server's (P1, A1, A2). At the end, every transaction has been answered exactly once, whatever was resent, and Aquifer's invariants hold. A run makes some ninety transactions, of which a few are refused, with some twenty cuts and seven restarts.

**Gated subscriptions** (sections 6.1, 7.4 and 7.5, whitepaper 3.10): `was` on writes to fields and `gated` on changes of arrays, the refusal `gated` with the current values, `outOfSync`, `pull`, `force`, and drafts with explicit sending. A transaction carries `refusals`, how many of its client's refusals the client knew of, so that an array whose positional splice was refused can be spliced again by a client that knows. Verified by `gated.test.js`; no simulator writes gated. Not done: a gated object that leaves with local changes keeps none, and a draft does not survive a reload.

**Locked subscriptions** (section 6.4, whitepaper 3.12): the write lock, with `locks` and `unlocked`, the refusals `locked` and `lock`, and the lock taken again on reconnecting. Verified by `locks.test.js` alone: no simulator takes a lock yet, and none cuts a connection that holds one while others write.

---

# Different from the specification

- **Roots after reconnecting.** A root that a session method returned is remembered by the session, for as long as its sign-in lasts (user model M6). After a restart, the session is made anew from the token, and only what its fields refer to is known. An application sets those fields in `session.signedIn()`, which is called each time the session is bound to a user, also when a token is taken up again. A resumed subscription whose start the client may no longer name is refused with `missing`.
- **A commit message without a new commit.** Selections can change in a transaction that changed only volatile objects. What that changed of stored objects is sent as a `commit` message carrying the last commit number sent, so commit numbers never decrease, though they can repeat (C1 says increasing).
- **Stubs in more messages.** `volatile` and `result` messages carry `stubs`, for references to objects the client does not know: the session's user, and what a method returned.
- **Classes at hello.** A client may send its class signature instead of a digest of it. The server then requires each of the client's classes to be one of its own, at the same version, that a client may have. The client store does this ([client store](client-store.md) section 6).
- **`protocolError`.** A message that cannot be understood, or one sent before `hello`, is answered with `{ "type": "protocolError", "message": ... }`, and the connection is closed.
- **The record of a refused transaction is written in a transaction of its own** (section 10), since the refused one wrote nothing; a crash before it loses only the record, and the transaction, sent again, is judged again. The record of an applied transaction is written in the transaction itself, as section 10 says (since 2026-12-05; before, it was written after the commit, and a crash between the two would have applied a resent transaction twice). The identities of the objects the transaction made exist only as it is stored: Deepwell's `whenStoring` fills them into the record then. The record does not hold the commit number; it is the commit that last changed the record. A client's transaction is now one commit, where it was two.
- **A subscription released while not connected** ends on the client at once, and is not in the next `hello`. If `hello` had gone out with it, the client sends `unsubscribe` after `welcome` (since 2026-12-05; before, releasing while not connected did nothing, and the subscription was taken up again).
- **The splices of positional arrays are kept in memory**, the last five hundred of each array. After a restart, or beyond them, a splice whose `base` is older than what is kept, on an array that has changed since, is refused with `missing`. The transformation is the one of section 7.3, with the server's order breaking ties; a splice that removes a range into which another inserted removes the inserted elements too.
- **An object a refused transaction removed from the client's selection** is not given back by `current`; the client takes back its own writes, and what is sent of the selection as usual.
- **Presence is at one object**, the one its `at` refers to, rather than at whatever it refers to (VO4), and its `user` is set by the server ([presence](presence.md) PR3, PR5).
- **Presence after a selection.** The presence objects at what a subscription selects follow its `selection` message in a `volatile` message; those that leave with `unsubscribe` follow its `left` message.
- **`at`** is sent only to carry `reclaimed` after resuming, when no selection did.

---

# Not done

- **`limit`**, as a reason for refusing a transaction.
- **Throttling presence** (VO6).
- **`reclaimed` during a connection.** Reclaims are reported only on resuming.
- **`create` in calls:** a call's arguments are values and references to what the client knows of.
- **An object's store in its metadata** (section 13): `untrackedMeta(object).store` is not set. The rest of section 13 is the client store's ([client store](client-store.md)).
