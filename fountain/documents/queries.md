# Queries

*Specification, draft, 2026-12-03. Part of [Fountain](../README.md): the second half of phase 2 of [the whitepaper's roadmap](../whitepaper.md), live queries delivered as ordered selections (sections 5.5 and 5.6). The first half, indexes whose keys are kept by persistent repeaters, is Deepwell's, and is built: [its indexes](../../deepwell/documents/indexes.md). Not implemented yet.*

A client asks the server a question, such as "the fifty newest pictures" or "the pictures whose names begin with *har*", and gets an answer that stays true: a list, in order, that changes as the data does, the change arriving with the commit that caused it. Nothing here is a mechanism of its own. A query reads a range of an index, an index is made of ordinary objects (indexes.md section 4), so what a query read is known like any other read (observation.md O1), and the result is a volatile object that the client subscribes to like any other (selections.md).

---

# 1. Terms

- **Query.** A volatile object of the built-in class `Fountain.Query`, made by server code for one session: an index, a range of it, a filter, and the result. Its session's clients hold it; no one else does.
- **Range.** Which entries of the index are asked for, as Deepwell's `members(range)` takes it: `{ from, to, after, before, limit, reverse }` (indexes.md section 2), and a cursor (Q7).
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
        return this.fountain.query(this, root.picturesByName, { from: prefix, before: prefix + "￿", limit: 100 },
            { filter: (picture) => !picture.broken });
    }
}

// On the client: subscribe to it, and show its items, which follow the data.
const query = await store.session.newestPictures(50);
store.subscribe(query, "query");
query.items;                                      // the result, in order: a shared array
query.more;                                       // whether the range has more than the limit
query.range = { ...query.range, after: query.end };   // the next page: computed again on the server
```

`fountain.query(target, index, range, { filter, keys, scan })` makes a query for a session, computes it, gives the session the query (user model S1), and returns it. `filter(member)` is a function of server code, kept in memory; `keys: true` sends the keys of the result too; `scan` is the most entries one computation examines (Q4).

A query is a method of Fountain's, called by a session method, and not a method of the session: every method of a session class is a remote method.

What a client sees of a query:

| | |
|---|---|
| `items` | The result: a synchronized array of the members, in the index's order. |
| `keys` | With `keys: true`: their keys, a frozen array, in the same order. Otherwise null. |
| `more` | Whether the range has members after the last of `items` that would be in the result. |
| `end` | A cursor: the entry of the last item, to page from (Q7). Null when `items` is empty. |
| `range` | The range, a frozen value. The client of its session may write it (Q7). |
| `stale` | Whether the index has stale members (indexes.md D3): the result may be behind. |
| `error` | The message of what the computation threw, or null (Q9). |

The index and the filter are not fields of the query: the client knows the query by what it gives, not by how it is made (whitepaper section 5.6).

---

# 3. Rules

**Q1. A query gives its range, filtered, as the index has it.** The result is the members of `index.members(range)` that `filter` accepts and that the session's user may read (`canRead`, user model A2), in the index's order, the first `limit` of them. `more` is whether one more such member exists.
*Maintained by:* the query's computation, which reads `limit + 1` accepted members. *Verified by:* the oracle (Q10).

**Q2. A query is computed again in the transaction that touches it.** When a transaction writes a field that the query's last computation read, of any object, the query is computed again before the transaction is stored: after the indexes have moved their entries (indexes.md T1), and before the selections settle. `items` is changed to the new result by the fewest splices, and the other fields that differ are written, in that transaction. What a client is sent of the change that caused it, and of the new result, is one delivery (observation.md D8).
*Why in the transaction:* a query computed after the commit would make a second commit, and a client would see the data change and then, separately, the list that shows it.
*Maintained by:* a step of Deepwell's flush that Fountain is given (section 4), and a map from each identity to the queries that read it, so that a commit looks at the queries it touched, not at every query. *Verified by:* tests that count commits, and that the delivery of a write that moves a member holds the query's new order.

**Q3. What a query reads is a range of the tree, not the index.** A computation reads the index object, the nodes from the root to the range, the leaves of the range, and the members it gives, and what the filter and `canRead` read of them. A write elsewhere in the index, to a leaf outside the range, does not touch it (indexes.md T4); a split or a join that reaches a node it read does.
*Verified by:* a test with two queries at the two ends of an index of 2,000 members, and a write at one end.

**Q4. A computation is bounded.** It examines at most `scan` entries (ten times `limit` by default). When the filter and the rights refuse so many that the result is not full within them, the result is what was found, and `more` is true.
*Why:* a filter that refuses nearly everything would otherwise read the whole index, in a transaction, for every write that touched it.

**Q5. A query reads as its user.** The rights are those of its session's user at the end of the transaction: a member that the user may no longer read leaves the result in the transaction that took the right away, since what `canRead` read was a read of the query (user model S4).
*Verified by:* a test that takes a right away and gives it back.

**Q6. A query is delivered as a selection.** The client knows the query when the session method returns it. The built-in selector `"query"` selects the query and its items; an application selects more with a rule for `"Fountain.Query"` in a selector of its own (for example the thumbnails of the items). What a client holds of the result is what any selection gives: the members are sent whole when they join, as changes after, and leave when they leave (observation.md D2 to D4).
*Verified by:* the convergence test of the protocol (protocol section 14), with queries.

**Q7. A client pages by writing the range.** The client of its session may write `range`, and no other field. A range is checked: its fields are those of section 1, and its `limit` at most the query's `maxLimit` (100 by default). The query is computed again in that transaction (Q2: the range is a read). `after: query.end`, a cursor, starts after the entry of the last item, also among members of the same key; `before` with a cursor pages back.
*Maintained by:* the query's `canWrite`, and a check of the range when it is written. *Verified by:* a test that pages through an index with many members of the same key, and finds each once.

**Q8. A query lives while it is held.** A query is computed until no subscription of its session holds it any longer, after one has, or until the session ends; then it is stopped, and its reads are forgotten. A query that a session method returned and that no subscription has held yet is computed until the session ends.
*Verified by:* a test that releases the subscription and finds the query stopped, and that a write to its range then touches nothing.

**Q9. A query that throws keeps its result.** When the filter, a `canRead`, or a key in an index's background work throws, the transaction that touched the query is stored all the same, the query keeps its last result, and `error` says what was thrown (whitepaper section 8.16). The next transaction that touches it computes it again.

**Q10. The oracle.** At the end of every transaction, every live query's `items` is the result of Q1 computed from nothing, on members sorted by their keys, unless the index is stale. And a client that applies its deliveries holds the same `items` (Q6).
*Verified by:* a fuzzer that adds, removes and writes members, writes the range, changes rights, releases and makes queries, and compares after every step, with clients reconnecting in between.

---

# 4. What it needs below

From Deepwell:

- **A step in the flush.** `well.addFlushStep(step)`: `step(events)` is called in each flush, after the indexes have settled and before the selections settle and anything is stored, with the writes of the transaction so far. What it writes is part of the transaction. Fountain's step computes the touched queries again. The selections are settled after it, since what it writes, a query's `items`, is what the `"query"` selector reads.
- **Ranges bounded by an entry.** `index.entries(range)` gives `{ member, key, sequence }` for each entry, and `after` and `before` take such an entry's `[key, sequence]`, as well as a key, so that a page starts exactly after the last item, also within a run of equal keys.

From the client store: `Fountain.Query` as a built-in class, like `Fountain.Job`.

---

# 5. The test bed

The picture library: an index of its pictures by name, and a search box that shows the pictures whose names begin with what is typed, a hundred at a time, with a next page. Renaming a picture moves it in every client that shows the search, in the commit that renamed it, and a picture imported meanwhile appears where it belongs. The library's own selection, which sends every picture to every client today, can then become the search: a client that shows a hundred pictures holds a hundred.

---

# 6. Not done

- **Counting a range.** The nodes do not keep counts, so how many members a range has, and paging by number ("page 3"), cost a read of what comes before. Paging is by cursor.
- **Queries shared between sessions.** Two sessions with the same query compute it twice. Rule applications are shared (selections); a query whose filter and rights do not depend on the user could be too.
- **Keys that tell more than the members.** With `keys: true` the client is sent each item's key, which may be computed from objects the user may not read (indexes.md K3). An application asks for keys only where they tell nothing more.
- **Answers that do not change under the user's eyes.** A query is live. An application that wants to show that newer results exist, without moving what is shown, keeps a copy of the items.
- **Queries that are not ranges of an index**: an external search engine, a scan, a join. A session method can return any object it makes; nothing helps it keep that object up to date.
