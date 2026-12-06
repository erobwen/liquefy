# Presence

*Specification, draft. Part of [Fountain](../README.md). It is how [the protocol](protocol.md)'s volatile objects (section 12) are implemented for presence: the connection object, presence objects, who holds them, and when they end. It is the ninth step of [the whitepaper](../whitepaper.md)'s roadmap (section 3.11). It is implemented in `src/index.js`, with the server's messages in `src/protocol.js`, and on the client in `src/client/store.js`.*

Users editing the same document see each other: where the others' cursors are, what they have selected. A presence object, such as a cursor, says where a client is. It is shared, like a stored object, and lives in memory only, like a session. Each rule that can be checked is stated as an invariant.

What is not done is listed in section 6.

---

# 1. The interface

On the server, a presence class extends `Presence`, and is registered like any class:

```javascript
import { Presence } from "@liquefy/fountain";

class Cursor extends Presence {
    constructor(at, offset = 0) { super(at); this.offset = offset; }
}
registerClasses({ Cursor });
```

On the client, the same class extends `store.Presence`, and is registered under the same name. A client puts a presence object in its connection's list, changes it as it moves, and takes it out when it is done:

```javascript
class Cursor extends store.Presence {
    constructor(at, offset = 0) { super(at); this.offset = offset; }
}
store.registerClasses({ Cursor });

const cursor = new Cursor(paragraph, 4);
store.connection.presence.push(cursor);      // sent at the end of the transaction
cursor.offset = 5;                            // moves it
store.connection.presence.splice(0, 1);       // ends it
```

Every other client that holds `paragraph` receives the cursor, as an object of its own `Cursor` class, and follows it as it changes. A user interface finds the cursors in a paragraph by looking among them for those whose `at` is that paragraph.

---

# 2. The connection

**PR1. Each connection has a connection object, which its client holds.** It is a volatile object of the class `Fountain.Connection`, with `session`, the session it belongs to, and `presence`, the list of the client's presence objects. `welcome` names it, under `connection`, and it arrives with the session (protocol sections 4.2 and 4.3). No other client holds it. No client writes it, except to change its own `presence` list.
*Verified by:* a test of what a client holds after connecting, and every test that compares a client's records with the server's.

The class of the connection, like that of the session, is built into every client, and is not part of the classes a client states at `hello`.

---

# 3. Presence objects

**PR2. A client writes only its own presence.** A client may add to its own connection's list presence objects that it made, in this transaction or an earlier one, and take them out again. It may write the fields of its own presence objects, except `user`. Everything else is refused, with reason `authorization`: writing another client's presence object, adding another client's presence object or anything that is not a presence object to its list, and writing `user`. A stored object may not refer to a presence object: the write is refused, with reason `value` (protocol VO2).
*Verified by:* a test of each.

**PR3. Whose it is, the server says.** When a client makes a presence object, the server sets its `user` to the session's user, whatever the client sent.
*Verified by:* a test that the client that made it, and another, see it with the user that made it.

**PR4. A presence object becomes the connection's when it enters the list.** A presence object that a client made becomes shared, with a volatile identity, when its connection's list comes to refer to it, as any local object does (protocol section 7.1). The client that made it is answered with a `volatile` message that names it (`created`), with the server's record of it, `user` included.
*Verified by:* a test that makes a cursor, and finds it named, the same object, in its place.

---

# 4. Who holds what

**PR5. A presence object is held by its own client, and by every client that holds the object it is at** (protocol VO4). That object is the one its `at` refers to. When `at` changes, the clients that held the old object and not the new one are sent it under `left`, and the clients that hold the new one and not the old one are sent it whole. When a client comes to hold an object, through a subscription or a change of rights, it is sent the presence objects at it; when it no longer holds it, they leave, but its own. Changes to a presence object reach every client that holds it, in `volatile` messages.
*Verified by:* tests of a cursor moving to and away from what another client may read, and of the rights changing under it; and the simulator, which checks this for every client and every presence object at every quiet point.

**PR6. Presence comes with a selection, after it.** A `selection` message answers a subscription with the stored objects it holds. The presence objects at them follow in a `volatile` message, so that what they refer to has arrived. Those that leave with an `unsubscribe` follow its `left` message in the same way.
*Verified by:* the simulator, where clients reconnect and resume their subscriptions with others' cursors at what they hold.

---

# 5. Ending

**PR7. Presence ends with its connection, and with its sign-in** (protocol VO5). A presence object ends when its client takes it out of the list, when its connection closes, and when its session signs out or is bound to another user. Every client that holds it is sent it under `left`. The server forgets it.
*Verified by:* tests of each.

**PR8. The client store makes its presence again after reconnecting.** A client's volatile objects are gone with the old connection (protocol section 12). The client store takes the presence objects that were in the old connection's list and puts them in the new connection's list as soon as it has arrived. They are the same objects, with their present values, under new identities, and every client that holds what they are at receives them again. Pending writes to volatile objects are not sent again: they named objects of the old connection.
*Verified by:* a test that moves a cursor while disconnected, then reconnects, also across a restart of the server.

**PR9. With nothing in flight, every client holds what the server holds for it, presence included.** This is the client store's CS12, with presence objects among the records.
*Verified by:* a simulator with three client stores of two users, which put cursors at the cards of a board, move them, and take them out, while the server changes who may read which card. Connections are cut, and the server restarts. At every tenth step, with nothing in flight, it checks CS12 and PR5 for every client. A run makes some fifty writes to presence, with some twenty cuts and eight restarts.

---

# 6. Not done

- **Throttling** (protocol VO6). Every change to a presence object is sent as it is made.
- **Presence made by server code.** A presence object is made by a client, in its connection's list.
- **A presence object at more than one object.** It is held with the one object its `at` refers to. A selection that spans several paragraphs is one presence object at their common parent, or one per paragraph.
- **Reading a presence object's history.** There is none: presence is not stored, and has no commit numbers.
