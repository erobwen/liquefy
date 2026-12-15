# The client store

*Specification, draft. Part of [Fountain](../README.md). It is the client's side of [the protocol](protocol.md) (sections 5.3, 7, 8, 11 and 13) in a Cascade world, and the second half of the eighth step of [the whitepaper](../whitepaper.md)'s roadmap (sections 3.8 to 3.10). It is implemented in `src/client/store.js`, published as `@liquefy/fountain/client`.*

Application code reads and writes ordinary observable objects. The client store sends each Cascade transaction that changed shared objects as one `transaction` message, applies what the server sends to the same objects, and keeps the protocol's metadata in `meta()`, where a user interface reads it. Each rule that can be checked is stated as an invariant.

What is not done is listed in section 7.

---

# 1. The interface

```javascript
import { createClientStore } from "@liquefy/fountain/client";

const store = createClientStore({ code: "2026-11-30" });
class Note extends store.Synchronized {
    constructor(text) { super(); this.text = text; }
}
store.registerClasses({ Note });

connectWebSocket(store, "wss://example.com/fountain");   // from @liquefy/fountain/client/websocket

await store.session.signIn("alice", password);         // a remote method of the session
store.subscribe(store.session.home, "notebook", () => {
    store.session.home.notes.push(new Note("Hello"));  // sent at the end of the transaction
});
```

`store.subscribe(start, selector, options, action)` returns the subscription: `release()`, and `progress`, an observable record with `whole`, `arrived`, `total`, `locked` and `refused` (the reason, when the server refused it). The options and the action may each be left out. `{ lock: "write" }` asks for a locked subscription (whitepaper section 3.12): while it is held, no other client writes to what it selects, and `store.world.meta(object).sync.locked` says `"mine"`, `"other"` or `false` of every object the store holds.

`{ gated: true }` asks for a gated subscription (whitepaper section 3.10): a write to what it holds is applied only if the server still has the value the write replaced. A transaction refused for that keeps its writes here, and `store.world.meta(object, field).outOfSync` is true of each field that differs from the server's, with the server's value in `.saved`; `meta(object).sync.outOfSync` says it of an object or an array, `subscription.progress.outOfSync` counts them, and `store.outOfSync(subscription)` lists them. `store.pull(object, field)` takes the server's value, and `store.force(object, field)` writes the local one over it; both take an object alone, or a subscription, for everything out of sync in it (`subscription.pull()`, `subscription.force()`).

`{ send: "explicit" }` makes the subscription a draft, which is gated: writes to what it holds stay here, with `meta(object, field).draft` true and `subscription.progress.unsent`, until `subscription.send()` sends them as one transaction. It returns false, and sends nothing, while something in the draft is out of sync.

Any transport that carries JSON messages in order will do: `store.connect(send)`, `store.receive(message)` and `store.disconnected()` are what [the WebSocket transport](websocket.md) calls.

The store makes its own Cascade world, `store.world`, or uses one it is given, `createClientStore({ world })`: cascade.component's, so that components observe its objects (one store to a world). A world of its own is a new one each time (@liquefy/reactive's `newWorld`), which nothing else keeps, so that a store is gone when nothing refers to it; `store.close()` ends a store on a world it was given, which lives on. It has its own data model; classes extend `store.Synchronized`, and are registered on the store under the names the server registers them by. It depends on @liquefy/reactive and Deepwell's data model only, and uses nothing of Node: it runs in a browser.

`store.session` is the session object, of a built-in class that has a method for each of the session's remote methods, which returns a promise of the result. `store.connection` is the connection object, whose `presence` list holds the client's presence objects, of classes that extend `store.Presence` ([presence](presence.md)). `store.session` and `store.connection` are observable, so that a page follows them as they arrive. `store.system` is the server's system object, and `store.maintenance` what of it concerns this client: null while the server runs, or what its maintenance is doing, and whether this client's session started it ([maintenance](maintenance.md)). `store.presence` is an observable list of the presence objects the store holds, its own and others'. `store.User` is the class of users, and `store.Job` that of the server's [jobs](jobs.md). `store.subscribe(start, selector, action)` subscribes from an object the server has named, and runs `action` once the selection has arrived whole. Its `progress` is observable: `whole`, and `arrived` of `total` members, for a large selection that the server computes and sends gradually (protocol S1). `total` grows while the server is still computing the selection. Members whose records have not arrived are objects of their classes already, with `meta(object).sync.loaded` `"loading"`, so that a view can show the whole list at once and fill it in. `store.call(method, args)` calls a remote method by name.

---

# 2. Objects

**CS1. One instance per identity.** Within a store, there is at most one object for each identity (data model O4). A record that arrives for an object the store has, as a stub or held, fills that object: the application's references stay good. Stubs stay in the identity map when nothing refers to them any longer, so that an object the application still holds a reference to is the one its record fills, if it comes back.
*Verified by:* tests that an object stays the same through changes, and through leaving and coming back.

**CS2. Objects are of the client's classes.** A record is made into an object of the class registered under its class name, without running the constructor (data model K1, K2). A class the store does not know is reported in `store.errors`, and the object made without a class (data model C4). `store.classNameOf(object)` gives the name of an object's class as the server has it, also for such an object, and "Object" or "Array" for a part: for a generic client, such as the inspector, that shows classes it does not have.

**CS3. What is held is loaded; what is not is a stub.** `meta(object).sync.loaded` is `"loaded"` for an object whose fields the store has, `"unloaded"` for a stub, and `"loading"` for a stub a subscription that will deliver it has been asked for. An object that leaves every selection becomes a stub: its fields are removed, and the object stays (data model S5, protocol section 8.3). `meta(object).sync.subscriptions` is the number of the store's subscriptions whose selection contains it (protocol P5). `meta(object).sync.left` is set when an object leaves while the store has unconfirmed writes to it, and cleared when it is held again; its fields with unconfirmed writes then show what the application wrote last, as they did before it left.
*Verified by:* tests of a stub's state, of an object leaving and coming back, and the simulator, which compares counts with the server's.

**CS4. What the server sends arrives as one change.** Each message is applied in one Cascade transaction, so that a repeater that read what it changes runs once for it, and sees the state of one commit.
*Verified by:* a test with a repeater that reads two things a commit changed.

---

# 3. The application's writes

**CS5. A transaction is sent for each Cascade transaction that changed shared objects.** Every set, delete and array change of a shared object (one the server has named, or one this store has made shared) is noted as it is made. At the end of the Cascade transaction, the store makes one `transaction` message (protocol section 7.1): a field written several times appears once, with its last value; local objects that a shared object has come to refer to become shared, with temporary identities, and are sent whole in `create` (data model O2); writes are in the order of the objects first written. What the store applies of the server's messages is not taken for the application's writes, nor what it empties when an object leaves. A write of an array's `length` is an array change (@liquefy/reactive gives it as a splice), sent as one.
*Verified by:* tests of fields, of objects made by the application, of array changes, and of an array cleared through its length and filled again.

**CS6. Arrays of objects are anchored; other arrays are positional.** An array whose elements are synchronized objects, each once, before and after the transaction and among what was added, has its changes sent as `remove` and `insert`, each insert anchored to its neighbours as the array was when it was made. Any other array has its changes sent as `splice` (protocol section 7.2).
*Verified by:* a test that moves an element within an array of objects and splices one of strings in the same transaction.

**CS7. Pending writes are counted, and the saved value kept.** A field with writes that are not confirmed has `meta(object, field).saving`, their number, and `meta(object, field).saved`, the value the server has as far as the store knows. An array with pending changes has its saved elements kept apart. A server value for such a field changes `saved` only; the local value stays (protocol A1). When the last pending write to a field is confirmed, both entries are removed: the local value is the server's.
*Verified by:* tests of the metadata before and after confirmation, and of a pending value over an older one from the server.

**CS8. Objects made by the application stay the same objects.** When the commit of the transaction that made an object names it, that object is given the identity: references the application holds stay good (data model O5). It is named before the records of that commit are applied, so that they fill it.
*Verified by:* a test that makes an object, inserts it into a shared array, and finds it named, in its place, on the server and on another client.

**CS9. A refusal takes the transaction back.** Each field it wrote returns to the value a later pending transaction wrote, or to its saved value; arrays are made again from their saved elements and the remaining pending changes; objects that became shared only through it are local again; the server's `current` values are saved. The reason is recorded in `meta(object, field).error` for the field named in `at`, also of an object the store made, named by its temporary identity, until the next write to it (protocol section 7.4). An object that has left every selection meanwhile is a stub, and stays one: nothing is put back in it, and its fields and elements come with its record if it comes back.
*Verified by:* a test of a write that `canWrite` refuses, and one of writes to what has left.

**CS10. An array with pending changes is its saved elements with the pending changes applied on top.** A server change to such an array is applied to its saved elements, and the array is made again. The positions of the store's own pending splices are not transformed past the server's change; the server does that when it applies them, and sends the result, so the array is right again once nothing is pending (protocol A2).

---

# 4. Reconnecting

Across a reload, with new code, the store keeps its subscriptions and pending transactions through `saveState()` and `recover` ([code versions](code-versions.md)).

**CS11. The store keeps what it has across a lost connection.** Its objects, subscriptions and pending transactions stay. On reconnecting it sends `resume` (protocol section 11.1), and, after `welcome`, its pending transactions again, in order, with the same identities. Writes made while disconnected are pending, and sent then. Volatile objects, the session and the connection among them, are gone with the old connection; the new ones arrive after `welcome`. Pending writes to volatile objects are not sent again, and the store's own presence objects are put in the new connection's list ([presence](presence.md) PR8).

What `hello` took up the server answers; a subscription made after `hello` went out, before `welcome`, is sent after `welcome`, as a new one. A subscription released while connected is not taken up again if the connection is lost before the server's answer: the server let it go with the connection. One released after `hello` went out with it is released once `welcome` has come, and its selection is taken meanwhile, since the server sends a changed record in the first selection it joins, which may be that one. Neither is kept by `saveState()`.

A transaction recovered across a reload is applied when its commit comes, as any value from the server: a field this page has written since, with the write not yet confirmed, keeps the page's value, and the recovered one becomes its saved value (CS7). The server applied the recovered transaction first.
*Verified by:* a test that writes while disconnected, across a restart of the server; tests of a subscription made, and of ones released, between `hello` and `welcome`, and of one released whose answer was lost; one of a write after a reload; and the simulator.

---

# 5. Convergence

**CS12. With nothing pending and nothing in flight, the store holds what the server holds for it.** The records of the objects it holds, as `store.view()` gives them, equal `fountain.clientView(connection)`; nothing is saved apart; the subscription counts equal the server's memberships.
*Verified by:* a simulator with three stores of two users, whose application writes its objects as a component would, setting fields, splicing an array of strings, making objects and inserting, moving and removing them in an array of objects, and taking rights away, while the server writes too; connections are cut with messages in flight, and the server restarts. Between some steps the application goes on writing with messages still in flight. At every quiet point, CS12 is checked for every store. A run makes some ninety application transactions, with some twenty cuts and fifteen restarts.

---

# 6. Different from the protocol

- **Classes at hello.** The store sends its class signature, the registered names and versions, instead of a digest of it: a browser can compute SHA-256 only asynchronously. The server accepts either, and with a signature requires each class the client has to be one of its own, at the same version, that a client may have.
- **The session's class** is not part of the signature, as the protocol says (section 4.3).

---

# 7. Blobs

A blob (Deepwell's `Blob`: [design](../../deepwell/documents/design.md), section 9.6) is binary data that never changes, as an object. A client that selects one holds its `type`, its `size` and its `hash`. Its bytes are not sent with the selection: they are fetched over HTTP when something shows them.

**On the server**, one line beside the session cookie:

```javascript
import { sessionCookie, serveBlobs } from "@liquefy/fountain/http";

const cookie = sessionCookie(fountain);
const blobs = serveBlobs(fountain, { cookie });
const http = createServer((req, res) => {
  if (cookie.handle(req, res) || blobs.handle(req, res)) return;
  ...
});
```

**In the browser**, `store.blobUrl(blob)` is the URL of a blob's bytes, or null while the blob has not arrived: `<img src>` takes it as it is. `await store.blobBytes(blob)` gives a `Uint8Array`, and `store.blobText(blob)` a string, or null if the server does not give them. An application's blob classes extend `store.Blob` here, as they extend `Blob` on the server.

- **B1. The bytes are served to whoever may read the blob.** A request is signed in by the session cookie or a Bearer token, and the blob is served if `fountain.userMayRead(user, blob)`: the order of `mayRead` (user model, Z5), with `canRead(user)` of the blob's class deciding where it has one. A plain `Blob` has none, and is read by any user who is signed in. A blob that only some may read is of a class of the application's, which refers to what it is of: `canRead(user) { return this.book.canRead(user); }`. Without a sign-in the answer is 401, unless the blob's own `canRead(null)` gives it; to a user who may not read it, 403; for what is no blob, is collected, or has another hash, 404. With a local user (N6), a request without a sign-in is that user's.
- **B2. A blob that has been fetched is not fetched again.** The URL is `<path>/<identity>/<hash>`, and the answer says `Cache-Control: private, max-age=31536000, immutable`, with the hash as its ETag. The hash is in the URL because an identity can come again, for another object, in a database restored from a backup: the URL of other bytes is another URL. A user who has fetched a blob keeps it in the browser's cache after the right to read it is taken away, as a client keeps anything it was sent.
- **B3. The bytes are served as what the blob says they are.** `Content-Type` is the blob's `type`, with `X-Content-Type-Options: nosniff` and a `Content-Security-Policy` that lets a document served so run nothing. Blobs are made by the server, so their types are the application's choice.

*Verified by:* `blobs.test.js`. *Not done:* uploads that make a blob; ranges; a worker client, which has no HTTP, reads a blob's fields only.

# 8. Not done

- **Of gated subscriptions:** a gated object that leaves a selection with local changes keeps none of them, and a draft is not kept by `saveState`.
- **Reading a field of a stub** is not reported (data model S3).
- **A client-side repeater that writes a shared object** is not reported in development (protocol W1); its writes are sent.
- **A call's arguments** refer only to objects the server has named (protocol section 9, `create`).
