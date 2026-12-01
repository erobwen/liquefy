# Background work

*Specification, draft. Part of [Fountain](../README.md). It is the loop that the [whitepaper](../whitepaper.md) gives Fountain in section 2.6: the work that is nobody's request, done between the messages of clients. It is implemented in `src/index.js`, on Deepwell's `work` and `releaseNext` ([Deepwell's design](../../deepwell/documents/design.md), sections 9.4 and 9.5).*

A server has work that no client asks for: collecting what can no longer be reached, completing indexes and migrations, and releasing what reclaimed objects stood for outside the database, such as directories. None of it may hold up a client.

---

# 1. The interface

```javascript
const work = fountain.startWork({ budget: 8, idle: 200, releases: 4, onError: report });
await work.settled();   // when nothing is left to do: for tests and tools
work.stop();            // also done by fountain.close()
```

Nothing runs until `startWork` is called. A server without it stores and serves as before, and reclaims nothing.

---

# 2. Rules

**B1. A turn is bounded.** A turn does steps of Deepwell's work one at a time, each of which is bounded (Aquifer's invariant B1), until it has taken `budget` milliseconds, 8 by default, or done `steps`, and then gives way. Steps differ much in what they cost; the time is what clients wait for. Then whatever messages have arrived are handled before the next turn. When a turn made progress and leaves work, the next comes straight after those messages. When it leaves none, or made none, as when a cut is deferred and not yet due, the next comes after `idle` milliseconds: a turn that finds nothing to do costs a transaction.
*Verified by:* a test that removes sixty pictures with a slow disk under them, and calls the server all the while: no call waits.

**B2. Deferred cuts are taken up when the server is quiet.** The collector defers a cut for a few transactions, in case what was cut is attached again, as in a move. When no transaction has been committed since the last turn, there is nothing to wait for, and the turn takes deferred cuts up at once. Otherwise what is removed in the last transaction before a quiet period would wait for the next one.
*Verified by:* the tests of this document, where nothing is written after the removal.

**B3. Releases run beside the turns, a bounded number at once.** After each turn, releases are started until `releases` are under way. Each is asynchronous, and takes as long as it takes: a deletion on a slow disk holds up neither the turns nor the clients. When one finishes, the next is started.
*Verified by:* the same test, which counts the deletions under way: more than one, never more than four.

**B4. An error stops nothing.** An error in a step or in a release is given to `onError`, and the loop goes on. A release that failed is tried again later (Deepwell's design, section 9.5).

**B5. It ends with the Fountain.** `fountain.close()` stops the loop. Releases that are under way finish; no new ones are started.
*Verified by:* a test.

---

# 3. Not done

- **A ratio to the messages handled.** The whitepaper has the loop do background work in a configured ratio to the messages it handles, and hold new messages back when Deepwell reports pressure. Here a turn follows the messages that are waiting, whatever their number, and nothing is held back.
- **Measures.** How long turns take, how far behind the collector is, how many releases wait: nothing reports them yet.
