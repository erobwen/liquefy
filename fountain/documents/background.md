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

**B5. It ends with the Fountain.** `fountain.close()` stops the loop. Releases that are under way finish; no new ones are started. In [maintenance](maintenance.md), the turns do nothing until it ends (M3).
*Verified by:* a test.

**B6. Old applied transactions are forgotten in the turns.** Each turn also forgets up to 256 records of applied transactions older than they are kept for, and what is remembered of clients quiet for longer (protocol section 10, O2 and O3). Without `startWork` they are forgotten only when their clients say they have the answers. Expired tokens are swept in the turns too, up to 256 a turn ([the user model](user-model.md) A6).
*Verified by:* a test in `transactions.test.js`.

**B7. The turns are measured.** `worker.stats()` gives how many turns and steps there have been since the work started, the milliseconds the last and the longest turn took, the steps of the last, the releases that finished and that failed, whether work is left, and how many releases are under way. The inspector's system page shows them. They measure; they decide nothing.
*Verified by:* a test in the inspector's `system.test.js`.

---

# 3. How hard it works

There are two ways to look at how much of the server's time the collector should have:

- **Balanced at all times.** Garbage is collected as it is made, and never piles up. The collector keeps up with the application whatever its load.
- **Balanced over time.** Garbage may pile up during a peak of work, and is collected when the load falls. Clients are served first; space comes back later.

**What is built is a natural balance, close to the first.** Whenever the collector has work, it runs, in turns of at most `budget` milliseconds (B1), and between turns every message that has arrived is handled. When clients are quiet, the collector has nearly all of the server's time; when they are busy, it has about one turn for each round of their messages. Measured (2026-12-01, the picture library): 3,000 pictures removed are collected in about 3 seconds in one process, and in the server the directories they owned are deleted in the background while it answers in under 2 ms (median).

What the turns take is measured (B7), and the collector's backlog can be read (Aquifer's `collector.backlog()`); the inspector shows both. Nothing yet judges from them whether the collector keeps up, or acts when it does not.

**Distress.** Either way, there are times when collecting matters more than answering: memory is running low; the disk is filling with files that reclaimable objects still own; the database grows with garbage; the collector's backlog grows faster than it shrinks. Each is a signal of distress, and the response is to give the collector more: longer turns, more of them, and, at worst, a collector step after every application transaction, before the next is taken. The lower layers can do the last on their own: Aquifer can run steps at the end of a transaction, and Deepwell after it has stored one.

**Who sends the signals.** The signals are best sent where the facts are. The database's size and the collector's backlog are Aquifer's. Memory is the process's, and Deepwell knows what it holds. The disk held by owned files is known to whoever knows the files: today Deepwell, which writes their tombstones (design section 9.5). If Aquifer knew of external resources itself, a blob or an owned file being a kind of record it collects, it could weigh all of it, and be the one place that decides how hard the collector works, under every layer above it. That is a reason to move the knowledge of blobs and owned files down to Aquifer, and it is open (whitepaper sections 8.19 and 8.20).

---

# 4. Not done

- **A ratio to the messages handled.** The whitepaper has the loop do background work in a configured ratio to the messages it handles, and hold new messages back when Deepwell reports pressure. Here a turn follows the messages that are waiting, whatever their number, and nothing is held back.
- **Judging the measures.** How long turns take and how far behind the collector is are measured (B7), but nothing yet acts on them.
