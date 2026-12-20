# Code versions

*Specification, draft. Part of [Fountain](../README.md). It is how a deploy reaches clients that run the old code, and how a client keeps what it has across the reload: the tenth step of [the whitepaper](../whitepaper.md)'s roadmap (section 8.6), and [the protocol](protocol.md)'s `code` and `reload` (sections 4.1 and 4.2). It is implemented in `src/index.js` and `src/protocol.js` on the server, `src/transactions.js` for what older code made, and `src/client/store.js` on the client.*

Fountain runs the same classes on the server and on its clients. After a deploy, a client may still run the old code. Fountain does not support old code for long: it makes replacing it cheap. A client running other code is told to reload, and the client store carries what it has across the reload. Each rule that can be checked is stated as an invariant.

What is not done is listed in section 5.

---

# 1. The interface

```javascript
// The server, at a deploy of new client code:
fountain.setCode("2026-12-01");

// The client:
const saved = JSON.parse(localStorage.getItem("store") || "null");
const store = createClientStore({
    code: "2026-12-01",
    recover: saved,                                    // null the first time
    onReload: (store) => {
        localStorage.setItem("store", JSON.stringify(store.saveState({ page: currentPage })));
        location.reload();
    },
});
// ... register classes, connect ...
store.recovered;                                       // { page: ... }, or null
store.subscribe(store.session.home, "notebook", show); // the subscription taken up, if there is one
```

Where the state is kept, and how the page is reloaded, is the application's. The store neither reads storage nor reloads.

---

# 2. Telling clients

**V1. A client of other code or other classes is told to reload when it connects.** `hello` carries the client's code version and classes. If `code` is not the server's, or the classes do not match, the server answers `reload`, with reason `code` or `classes`, and closes the connection (protocol section 4.2). With reason `code` it names its own version, as `code`: it is no secret, being in the page the server gives. A client that is not a page, such as the inspector's MCP server, states it and connects again.
*Verified by:* a test of each reason, with a plain client and with a client store.

**V2. A deploy tells the clients that are connected.** `fountain.setCode(code)` makes `code` the version clients must state. Every open connection whose client stated another version is sent `reload`, with reason `code`, and closed. Its subscriptions end and its presence ends, as with any closing. The client store calls its `onReload(store)`.
*Verified by:* a test that deploys while a client is connected, and connects clients of the old code and the new.

A client of a database other than the one it knew, such as one restored from a backup, is also told to reload at `hello`, with reason `database` (protocol L3). Then `saveState` keeps the client identity, the token and `local`, and no subscriptions, transactions or commit, which name objects of the database it knew. Ids the application keeps in `local` may name other objects in this one.

A deploy that changes the server's code restarts the server. Its clients lose their connections, reconnect, and are told at `hello` (V1).

---

# 3. Keeping what the client has

**V3. What a reload would lose is saved.** `store.saveState(local)` gives, as JSON:
- the client identity and the token, so that the new page is the same client, of the same session's user;
- the subscriptions, as numbers, selectors and starting objects;
- the transactions not yet answered, as they were sent;
- `local`, what the application chooses to keep, such as the current view.

What the server can give back, its objects, is not saved. Nor is what concerns volatile objects: writes to them, and presence objects made, are gone with the connection (protocol section 12).
*Verified by:* a test that saves a store with two pending transactions and a presence object.

**V4. A new store takes it up.** `createClientStore({ recover: state })` has the saved client identity, token and transactions, and resumes the saved subscriptions when it connects, holding nothing. The server answers each with its whole selection (protocol section 11). The transactions are then sent again, by the same identities. The server applies each once: one that was applied before the reload, and whose answer was lost, is answered without being applied again (protocol O1).

When the server answers a recovered transaction, the fields it wrote are set on the objects, which by then have arrived. The answer leaves them out, since the client wrote them (protocol C2). Until then, the objects show the server's values.

When the application subscribes again, with the same selector from the same object, it is given the subscription that was taken up, rather than a second one; its action runs once the selection has arrived. `store.recovered` is what was saved as `local`. Objects the new store makes have temporary identities apart from those of the transactions it took up.
*Verified by:* tests that recover writes, made objects, a subscription and the application's state, with the writes lost in flight, and with a transaction that had been applied before the reload; the server's records and the store's are compared afterwards (client store CS12).

**V5. What older code made is migrated.** A recovered transaction was made by the old code, and the objects it makes carry their class versions. The server migrates an object made at an older version than its class, with the class's migrations, as it migrates a stored record of that version. A version it has no migration from refuses the transaction, with reason `value`.
*Verified by:* a test with a client of older classes, told to reload at `hello`, whose transaction, taken up by the new code, makes an object at the older version.

---

# 4. Different from the whitepaper

- **No range of versions.** A client must state the server's version exactly. A server that accepts several versions would need classes and authorization methods that agree across them, which section 8.6 chose not to require.
- **Writes are not migrated.** A recovered transaction's writes to fields are sent as the old code made them. A field that the new classes renamed is written under its old name. Making objects is migrated (V5); writing is not.

---

# 5. Not done

- **Recovered writes shown before they are answered.** They appear when the server answers. Until then, the objects show the server's values, and `meta` shows nothing pending.
- **Reloading without losing the connection's position.** The new page resumes its subscriptions holding nothing, and is sent whole selections. A store could also save the records it holds, and resume as a reconnecting client does, with only what changed.
- **Telling a client in advance**, so that it can reload when the user is idle, rather than at once.
