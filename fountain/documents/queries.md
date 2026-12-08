# Queries

*Specification, draft, 2026-12-03. Part of [Fountain](../README.md): the second half of phase 2 of [the whitepaper's roadmap](../whitepaper.md), live queries delivered as ordered selections (sections 5.5 and 5.6). The first half, indexes whose keys are kept by persistent repeaters, is Deepwell's, and is built: [its indexes](../../deepwell/documents/indexes.md). Implemented in `src/queries.js`, with `well.addFlushStep` and `index.entries` in Deepwell; tested in `src/test/queries.test.js`. The test bed (section 5) is built: the picture library's search, and its pages.*

A client asks the server a question, such as "the fifty newest pictures" or "the pictures whose names begin with *har*", and gets an answer that stays true: a list, in order, that changes as the data does, the change arriving with the commit that caused it. Nothing here is a mechanism of its own. A query reads a range of an index, an index is made of ordinary objects (indexes.md section 4), so what a query read is known like any other read (observation.md O1), and the result is a volatile object that the client subscribes to like any other (selections.md).

---

# 1. Terms

- **Query.** A volatile object of the built-in class `Fountain.Query`, made by server code for one session: an index, a range of it, a filter, and the result. Its session's clients hold it; no one else does.
- **Range.** Which entries of the index are asked for, as Deepwell's `members(range)` takes it: `from`, `to`, `after`, `before`, `limit` and `reverse` (indexes.md section 2), each a field of the query of its own, and a cursor (Q7).
- **Result.** The members the query gives, in the index's order: those of the range that pass the filter and that the session's user may read, up to `limit`.
- **Reads.** What the query's last computation read, recorded by identity and field (observation.md O1): the index object, the nodes it passed through, and what the filter and the rights read.
- **Touched.** A query is touched by a transaction that wrote something it read.

---

# 2. The interface

```javascript
// On the server: a session method makes a query, and returns it.
class AppSession extends Session {
    newestPictures(limit) {
        return this.fountain.query(this, root.picturesByDate, { reverse: true, limit });
    }
    picturesNamed(prefix) {
        return this.fountain.query(this, root.picturesByName, { from: prefix, before: prefix + "\uffff", limit: 100 },
            { filter: (picture) => !picture.broken });
    }
}

// On the client: subscribe to it, and show its items, which follow the data.
const query = await store.session.newestPictures(50);
store.subscribe(query, "query");
query.items;                                      // the result, in order: a shared array
query.more;                                       // whether the range has more than the limit
query.pageAfter = query.end;                      // the next page: computed again on the server
```

`fountain.query(target, index, range, { filter, keys, scan, maxLimit })` makes a query for a session, computes it, gives the session the query (user model S1), and returns it. `filter(member)` is a function of server code, kept in memory; `keys: true` sends the keys of the result too; `scan` is the most entries one computation examines (Q4); `maxLimit` is the largest `limit` a client may write (Q7).

A query is a method of Fountain's, called by a session method, and not a method of the session: every method of a session class is a remote method.

What a client sees of a query:

| | |
|---|---|
| `items` | The result: a synchronized array of the members, in the index's order. |
| `keys` | With `keys: true`: their keys, a frozen array, in the same order. Otherwise null. |
| `more` | Whether the range has members after the last of `items` that would be in the result. |
| `start`, `end` | Cursors: the entries of the first and the last item, `{ key, sequence }`, to page from (Q7). Null when `items` is empty. |
| `from`, `to`, `after`, `before`, `limit`, `reverse` | The range. The client of its session may write them (Q7). |
| `pageAfter`, `pageBefore` | Cursors to page by, within the range: the page after an entry, or the page before one. The client may write them (Q7). |
| `stale` | Whether the index has stale members (indexes.md D3): the result may be behind. |
| `error` | What the computation threw, or null (Q9). |

The index and the filter are not fields of the query: the client knows the query by what it gives, not by how it is made (whitepaper section 5.6).

---

# 3. Rules

**Q1. A query gives its range, filtered, as the index has it.** The result is the members of `index.members(range)` that `filter` accepts and that the session's user may read (`canRead`, user model Z5), in the index's order, the first `limit` of them. `more` is whether one more such member exists.
*Maintained by:* the query's computation, which reads `limit + 1` accepted members. *Verified by:* the oracle (Q10).

**Q2. A query is computed again in the transaction that touches it.** When a transaction writes a field that the query's last computation read, of any object, the query is computed again before the transaction is stored: after the indexes have moved their entries (indexes.md T1), and before the selections settle. `items` is changed to the new result by one splice, of what lies between what the two have in common at their beginning and at their end, and the other fields that differ are written, in that transaction. What a client is sent of the change that caused it, and of the new result, is one delivery (observation.md section 1).
*Why in the transaction:* a query computed after the commit would make a second commit, and a client would see the data change and then, separately, the list that shows it.
*Maintained by:* a step of Deepwell's flush that Fountain is given (section 4), and a map from each identity to the queries that read it, so that a commit looks at the queries it touched, not at every query. *Verified by:* tests that count commits, and that the delivery of a write that moves a member holds the query's new order.

**Q3. What a query reads is a range of the tree, not the index.** A computation reads the index object, the nodes from the root to the range, the leaves of the range, and the members it gives, and what the filter and `canRead` read of them. A write elsewhere in the index, to a leaf outside the range, does not touch it (indexes.md T4); a split or a join that reaches a node it read does.
*Verified by:* a test with two queries at the two ends of an index of 2,000 members, and a write at one end.

**Q4. A computation is bounded.** It examines at most `scan` entries (ten times `limit` by default). When the filter and the rights refuse so many that the result is not full within them, the result is what was found, and `more` is true.
*Why:* a filter that refuses nearly everything would otherwise read the whole index, in a transaction, for every write that touched it.

**Q5. A query reads as its user.** The rights are those of its session's user at the end of the transaction: a member that the user may no longer read leaves the result in the transaction that took the right away, since what `canRead` read was a read of the query (user model S4).
*Verified by:* a test that takes a right away and gives it back.

**Q6. A query is delivered as a selection.** The client knows the query when the session method returns it. The built-in selector `"query"` selects the query and its items; an application selects more with a rule for `"Fountain.Query"` in a selector of its own (for example the thumbnails of the items). What a client holds of the result is what any selection gives: the members are sent whole when they join, as changes after, and leave when they leave (observation.md D2 to D4).
*Verified by:* a test of a client over the protocol, which receives the query and its items, a write that moves a member as one commit, and pages by writing the range; and the fuzzer of Q10, which checks that the session holds every item. The protocol's convergence simulator does not make queries yet.

**Q7. A client pages by writing the range.** The client of its session may write the range's fields, and no other, of a query it holds. Each is checked: a key, a cursor or null for the bounds, an integer from 1 to the query's `maxLimit` (100 by default) for `limit`, a boolean for `reverse`. The query is computed again in that transaction (Q2: the range is a read). A client pages by the cursors, which leave the range's bounds as they are: `query.pageAfter = query.end` gives the next page, also among members of the same key; `query.pageBefore = query.start; query.pageAfter = null` gives the page before, read from the other end and given in the query's order, and `more` then says whether there is more before it. A cursor replaces the bound on its side, `from` or `after` for the next page of a query in index order, and the range's other bound still holds. Bounds may also be cursors.
*Maintained by:* the query's `canWrite`, and a check of the range when it is written. *Verified by:* a test that pages through an index with many members of the same key, and finds each once.

**Q8. A query lives while it is held.** A query is computed until no subscription of its session that started from it is left, after one has, or until the session ends, or has no connection left; then it is stopped, and its reads are forgotten. A query that a session method returned and that no subscription has held yet is computed until then. Like every volatile object, a query does not outlive the connection: after reconnecting, a client asks for it again (section 6).
*Verified by:* a test that releases the subscription and finds the query stopped, and that a write to its range then touches nothing.

**Q9. A query that throws keeps its result.** When the filter, a `canRead`, or a key in an index's background work throws, the transaction that touched the query is stored all the same, the query keeps its last result, and `error` says what was thrown (whitepaper section 8.16): its message if it is meant for clients, a `RemoteError` or another error marked `isPublic`, and otherwise "The query could not be computed.", since clients read it (protocol M3). Such an error is given to the server instead, to `createFountain({ onError })`, as `onError(error, { what, query })`; by default it is written to the console. The next transaction that touches it computes it again.

**Q10. The oracle.** At the end of every transaction, every live query's `items` is the result of Q1 computed from nothing, on members sorted by their keys, unless the index is stale. And a client that applies its deliveries holds the same `items` (Q6).
*Verified by:* a fuzzer that adds, removes and writes members, changes rights, writes ranges as the session, and makes queries, and after every step compares every query with Q1 computed from nothing, and checks that the session holds every item. Releasing queries, and clients over the protocol with reconnecting, are not in it yet; a client is tested in the test of Q6.

---

# 4. What it needs below

From Deepwell:

- **A step in the flush.** `well.addFlushStep(step)`: `step(events)` is called in each flush, after the indexes have settled and before the selections settle and anything is stored, with the writes of the transaction so far. What it writes is part of the transaction. Fountain's step computes the touched queries again. The selections are settled after it, since what it writes, a query's `items`, is what the `"query"` selector reads.
- **Ranges bounded by an entry.** `index.entries(range)` gives `{ member, key, sequence }` for each entry, and `after` and `before` take such an entry's `[key, sequence]`, as well as a key, so that a page starts exactly after the last item, also within a run of equal keys.

From the client store: `Fountain.Query` as a built-in class, like `Fountain.Job`.

---

# 5. The test bed

The picture library ([its README](../../fountain.pictures/README.md)): an index of its pictures by name, `PicturesByName` in `server.js`, built at startup if the database has none and kept by the import and the removal; a session method `search(text)` that returns a query of the names beginning with the text, a hundred a page; the selector `"pictures"`, which selects the query's items and their thumbnails; and a search box, with a previous and a next page, that the client searches again from after reconnecting. Renaming a picture moves it in every client that shows the search, in the commit that renamed it, and a picture imported meanwhile appears where it belongs.

*Verified by:* the picture library's tests, against a running server with a client over a WebSocket: a rename that moves a picture into the results and out again, a removal, a released subscription that stops the query, and paging through every picture and back. Its bench measures a client that pages through every name: at 3,000 pictures the first page comes in 63 ms and 53 kB, where the whole library takes 1.4 s and 1.5 MB.

The library's pages are queries too: an index of the pictures in the order of their originals, `PicturesByOriginal`, holds them, and a session method `browse()` returns a query of it, a hundred a page. The library's own selection gives its counts, its import and its verification, and none of its pictures, so a client that shows a hundred pictures holds a hundred, whatever the size of the library; the verifier, a worker client, pages through it the same way. A new client of a library of 3,000 pictures is sent 48 kB in 0.15 s, where it was sent the whole library, 1.5 MB in 1.4 s.

*Verified by:* a test that a second client holds the first page, then only the second, then nothing once it lets the query go, and a test that migrates a library kept in pages.

---

# 6. Not done

- **Queries across reconnecting.** A query ends with its connection's subscriptions, and a client that reconnects is given none. The client store could call again the method that made each query it holds, write the range it had, and give the new query's identity to the object application code holds, as it does for the objects it makes (protocol section 7).
- **One message for a commit and its queries.** A delivery's volatile changes, among them a query's new `items`, are sent in a `volatile` message right after the `commit` message of the same delivery (protocol section 8). A client store applies each message as a transaction of its own, so a page can show, between the two, a member's new value in the list's old order.
- **Counting a range.** The nodes do not keep counts, so how many members a range has, and paging by number ("page 3"), cost a read of what comes before. Paging is by cursor.
- **Queries shared between sessions.** Two sessions with the same query compute it twice. Rule applications are shared (selections); a query whose filter and rights do not depend on the user could be too.
- **Keys that tell more than the members.** With `keys: true` the client is sent each item's key, which may be computed from objects the user may not read (indexes.md K3). An application asks for keys only where they tell nothing more.
- **Answers that do not change under the user's eyes.** A query is live. An application that wants to show that newer results exist, without moving what is shown, keeps a copy of the items.
- **Queries that are not ranges of an index**: an external search engine, a scan, a join. A session method can return any object it makes; nothing helps it keep that object up to date.
