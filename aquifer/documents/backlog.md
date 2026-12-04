# Backlog

What is left to do on the store, the collector and the visualizer, from a review on 2026-11-12. The numbers come from one-off measurements on `MemoryStore`; the scripts were not kept, but each item says what was measured. Design section numbers refer to `persistent-garbage-collection.md`.

## Done since the review

- **Item 1, wide lists.** Worklists are keys (`w/`), and leaves are not queued for marking. The 4,000-child list: 156 steps and 1.3 seconds, from 4,097 steps and 68 seconds.
- **Item 2, step size, in part.** A step budget (`stepBudget`, invariant B1) bounds check batches, the children detached by one mark step, and the objects deleted by one reclaim step; reclaim is incremental. The largest step in the list case writes about 820 keys, from 16,130. Still unbounded: `materialize`, the expansion of a resumed cluster, and the mark and check of a suspended cluster.
- **Item 3, region weight.** Kept as a counter (invariant A3). An edit that leaves its region within bounds now costs the collector no step and no record read.
- The stale comments and the unused `markChildren`.

- **The edge index** (step 7, invariant Y1), on by default: the collector reads edge keys, never object records. `tools/edgeindex.js` measures it against reading records.
- **The LMDB backend** (step 8): `src/store/LmdbStore.js`. `tools/lmdb.js` shows the cost of a change flat from 5,000 to 80,000 objects.

- **Item 4, popular regions: pinning** (invariant P1), with a scrub of the flags left behind (G7). Flag coarsening would not have helped: it bounds the flags stored, not the regions a check reads.
- **The rest of item 2:** expanding a resumed cluster and settling a materialized one take one region a step (U6).
- **Profile of key reads** on LMDB: they follow the size of what is deleted (edge keys, membership and metadata of the dead objects, several passes); nothing stood out as waste. A transaction re-reads cluster records often (no caching within a transaction).

- **A round of small items:**
  - The store has `first(prefix)`, and the scheduler uses it instead of reading every pending task key.
  - A re-home task skipped because its cluster was busy is tried again when that ends.
  - Suspending a cluster and cutting its exits are one step, not two. A suspended cluster is always marked.
  - Tests: aborted transactions and steps (`abort.test.js`), cost bounds (`cost.test.js`), and a fuzz operation that builds subtrees, so that the fuzzer's graphs are bigger.
  - LMDB measured with durable commits (below).
  - Visualizer: click a region or meta-region to see its record; only the selected cluster's flags are drawn, and flags between meta-regions only on request; ticks for application transactions on the timeline.

- **From the picture library's bench** (2026-12-01, `fountain.pictures`), what made removing thousands of objects slow:
  - The edge index is kept in a second order, by target (invariant Y2), and `referrersOf` reads only the edges into the objects it is asked about (`referrersByIndex`, `referrersIn`), one range for all of them in each region. A flag under which none is found is marked unverified for a scrub, instead of being proved stale by reading all the region's edges. Stores made before get the second order when opened.
  - The barrier finds the referrers of all the cuts of a transaction in one search, and each quick swap verifies its candidate.
  - The scheduler reads keys for the active and the ready cohorts (invariant K1), not every cohort record, in each step.
  - `LmdbStore` uses shared structures: reading a record about four times faster.
  - A commit looks up only the references the transaction added, not every reference of every changed record; pins are kept in two levels of 64; `tombstones(limit)` reads only as many keys as asked for. An import transaction no longer costs more as the database grows, and releasing thousands of tombstones is linear.
  - Deferred cuts that come due together, the cuts of one transaction, are resolved in one step into one cohort (design §9.3), and the round robin over cohorts reads one key a step. Collecting 3,000 removed pictures: from 100 s and 10,560 steps, quadratic in what was removed, to 2.9 s and 890 steps, linear.
  - New objects are placed by subtrees, depth first, so that regions stay near the cap as they fill (invariant A5): an import no longer makes one region dozens of times the cap, whose splits took up to a second each.
  - Cuts due together are resolved `deferralBudget` (50) a step, not 200: those of the same deadline that later steps resolve join the cohort the first started, and the collector finishes such a group before it serves a ready cohort, which would otherwise be reclaimed before the rest could join it. They are still one cohort (`cost.test.js`), and a step no longer takes up to 140 ms.
  - A `GcState` holds back the cluster records it changes, and writes each once at the end of the barrier or of a collector step (`flush()`): a cluster's counters change with every object that moves in or out of it, and a transaction that cut a hundred pictures from one region wrote that region's record, and its containers', a hundred times.
  - A `GcState` keeps the metadata records (g/) it has read, for its transaction, as it keeps cluster records: the barrier read an object's, its parent's and its referrers' several times as it placed new objects. A call of the picture library that makes 300 objects: from 170 to 150 ms; an import page: from 31 to 25 ms.
  - A collector step does one budget of work: a reclaim deletes `reclaimBudget` objects (50) a step, and a step that finishes a check reclaims only with what the check left of it, so that a step no longer checks 200 objects and deletes 200 more (90 ms on LMDB). A `GcState` keeps the cluster records it has read, for its transaction: a check asked for the same containers again and again (`isInside`), and decoding them was most of a check step, up to 100 ms (the picture bench, 2026-12-02).
  - The collector reads its backlog without a write transaction (`store.read()`), and the steps of a turn share one commit (`store.batch()`): a commit costs about 0.7 ms on Windows whatever it writes, and a run of the picture bench made 3,600 commits for the collector's steps and backlog alone. `well.work(steps, { budget })` runs a turn's steps and reads the backlog once.
  - The steps of a batch write into the batch's transaction, not into child transactions of LMDB's: a child transaction costs about 1.2 ms however little it writes (2026-12-03, on Windows), more than the commit the batch saves, and was nine tenths of a step's time. The batch is atomic, not each step: one that throws aborts the batch, as it did before, since the error reached the batch's transaction anyway, and the collector reports what the batch reclaimed (`onReclaimed`) once it has committed, not after each step, which told the layer above of reclaims that an aborted batch then undid. After an import of 2,000 pictures, which leaves the collector only structure tasks, it was busy for 3.9 s in steps of 2 ms, in turns of 11 to 16 ms back to back, for 4 s after the import; it is busy for 0.3 s, in steps of 0.15 ms, and done 0.1 s after it.
  - A turn of background work keeps to its time (2026-12-04). `Collector.run` with a deadline stopped after the step that passed it, and then committed the batch, which takes about 3 ms on LMDB whatever the turn's budget: a turn of 8 ms took 13 ms (median), and every turn was over. It now stops its steps when what is left is what the last commit took, and begins no step that would pass that if it took what those before it did. And steps are smaller: a check takes 50 items (`stepBudget`, from 200, 26 ms a step), a step resolves 20 cuts (`deferralBudget`, from 50, 10 to 21 ms) and a reclaim deletes 25 objects (`reclaimBudget`, from 50, 6 to 11 ms). After 1,500 pictures are removed from the picture library, a turn takes 8.2 ms (median), 11 ms for nine in ten, and 35 of 470 take more than 12 ms, from 160 of 207. The price is commits: 470 turns where there were 207, so that the collector's work takes 4.0 s in all, from 3.2 s, and is done 7.9 s after the removal, from 6.2 s. One check step in ten still took 15 to 19 ms for its 50 items: those that held suspended clusters, 12 to 18 of them. A cluster's check reads the flags and edges into it, 0.3 to 0.5 ms, where an object's takes 0.02, and both counted as one. A cluster now counts for ten objects in a check batch (`regionCheckCost`), and against what the check leaves a reclaim in the same step: a check step takes 4 ms at most, but for one or two in a hundred that took 7 to 9. Those held a cluster of clusters, a meta-region: its check goes through every member once for each region that has a flag on it, and read the members, the flags on each and the edges of the flagging regions anew each time, 150 reads of flags for some thirty members. A check now reads each of these once (`checkRegion`), and a cluster of clusters has a step of its own (`checkCost`): the longest check of a cluster takes 2.4 to 4.4 ms, from 7 to 12 measured on the same slow day. It is still not divided: what it costs grows with the members of the cluster and the flags on them. What remains: that, and a commit is a third of a turn.
  - A transaction reads and writes each of the barrier's keys once, where it did so once for each object (2026-12-03). A `GcState` holds the counts of tree edges between clusters (T/, P/) it has read or changed and writes those changed at the end (`flush()`), or before such keys are read or deleted by their prefix (`settleCounts()`); it reads the clock once; and it writes a task key (s/, x/, z/) once (`schedule()`, `unschedule()`). The barrier uses the transaction's `GcState`, not one of its own, so what the transaction read is not read again. An `ObjectTransaction` remembers the records it has written: a later write of the same object starts from that, and `patch(id, fields)` sets and deletes several fields in one write. Removing a hundred pictures made 3,150 store operations and makes 2,140; the call takes the server's process 21 ms, from 25, and one of ten 8 ms, from 8.8. What remains, for a hundred pictures: the edge index (y/, Y/) 590, the metadata records 280, the records and their versions 240, the deferrals 220, the search for referrers 130.
  - Lazy pins (invariant H2): the layer above says what it holds, `isHeld(id)`, and the collector pins a held object only when a cohort is about to reclaim it; `released(id)` ends such a pin. Deepwell no longer writes a pin for each object a load selects. An import page with one subscriber: from 125 ms to 65 ms (47 ms with none).

## Suggested order for the rest

1. The application interface: volatile roots, chunked collections. See "The interface upward" below.
2. Flag coarsening, only if the number of flags stored on a pinned region becomes a problem.

## The interface upward

Aquifer stays at the level of records: ids, fields, strong and weak references, transactions, and the collector. It knows nothing of classes, observables, or users. [Deepwell](../../deepwell#readme) above it (persistent JavaScript objects, with loading and unloading; its [design](../../deepwell/documents/design.md), section 9.1, lists the same four things) and Fountain above that are separate packages (decided 2026-11-25; [the Fountain whitepaper](../../fountain/whitepaper.md), [data model](../../deepwell/documents/data-model.md) and [protocol](../../fountain/documents/protocol.md) say what they need).

It is built (2026-11-25), in `Database.js` and the collector, tested in `upward.test.js`, and in the fuzzer, which now pins and unpins too:

1. **Volatile roots: `tx.pin(id)`, `tx.unpin(id)`, `tx.isPinned(id)`.** A pin is an ordinary strong reference, from one of 4,096 bucket objects, in 64 groups under a pins object that ROOT refers to through the field `$pins` (two levels since 2026-12-02: with one level of 64 buckets, each pin rewrote a bucket holding a sixty-fourth of everything pinned). The collector's invariants therefore cover pins unchanged. The field is Aquifer's: `get(ROOT)` leaves it out, `set` and `delete` refuse it, `replace` keeps it. Opening a database ends the pins of the process before, in one transaction, so pins last as long as the process. Pinning is idempotent; the layer above counts its own holds.
2. **Commit numbers: `tx.commit`, `db.lastCommit`, `db.commit()`.** The commit number is the logical clock, which already ticked once per application transaction. Collector steps do not tick it.
5. **Tombstones: `tombstone(id, fields)`, `db.tombstones(limit)`, `db.hasTombstones()`, `db.clearTombstone(id)`** (2026-12-01). Asked as the collector deletes a record, with its fields; what it returns is written under `b/<id>` in the same transaction, and stays until it is cleared. It is how the layer above releases what an object stood for outside the database, such as a directory, without losing track of it in a crash ([Deepwell's design](../../deepwell/documents/design.md), section 9.5). Unlike `onReclaimed`, it runs inside the step's transaction, and must only say what to keep.
3. **Notification after reclaim: `onReclaimed(ids)`.** Called after a collector step that reclaimed objects has committed, before anything else can run. Not inside the step's transaction, as first planned: the layer above updates state in memory (its identity map, its weak references), which must not act on a reclaim that could still be rolled back. An index that holds a member weakly removes its entry in its own next transaction; a weak reference may dangle until then (design §4.4).
4. **The commit that last changed each object: `tx.lastChanged(id)`, `db.lastChanged(id)`.** Kept in a key of its own, `v/<id>`, written for every object a transaction changed or created and kept, and deleted with the object (invariant R3).
5. **The collector's backlog: `db.collector.backlog()`.** The active cohorts, their pending worklist items, pending structure tasks, and deferred cuts. It costs in proportion to the backlog it reports.
6. **A read of many objects: `db.getMany(ids)`** (added 2026-11-26). A Map from each id that exists to its fields, from committed state. Deepwell reads each round of a selection with it (its design, section 3.7). Today it is a loop over `get`, and answers at once. It is the one read that is meant to be able to wait, for a store on a slow disk or on another machine; nothing in Aquifer waits yet, and what a store that waits means for transactions and for the collector is not designed.

Chunked collections (below, "Big collections") belong here as well, and can come after these.

## Measured problems

**1. Wide lists are quadratic.** Deleting one object with 4,000 leaf children took 68 seconds, 4,097 collector steps, and wrote 158 MB of cohort records. With 1,000 children: 5 seconds and 9 MB.
- Worklists (`expand`, `mark`, `check`) are arrays inside the cohort record, so every push rewrites the whole record. They should be keys of their own.
- An object with no tree children has nothing to mark, but `makeUnstable` queues it and it takes a step. Not queuing it should be safe: invariant M1 only asks for unmarked objects on the list, and suspension only starts from an object that has tree children (a cluster with something left to suspend has an unmarked explicit object inside it, by T4).

**2. Single steps are unbounded.** Each collector step is one store transaction.
- Reclaim deletes a whole cohort at once: 4,239 keys in one step for a 1,000-object branch, 16,130 for the list above. The design makes reclaim incremental (§10.3).
- A check step takes every pending member at once.
- `materialize`, and the expansion of a resumed cluster, read the whole cluster, which for a meta-region can be most of the database. The design has multi-step scans with a cursor (§10.1).

**3. Ordinary edits pay for a region read.** Adding one paragraph to a document caused about 5 structure tasks and 150 object-record reads by the collector. Every edge change schedules a structure task, which re-reads the whole region to recompute its weight (`regionWeight`). A weight counter in the region record would remove most of it. (The test documents were right at the region cap, so splits inflate the number.)

**4. Popular regions are expensive to check.** Checking one object in a region that many regions reference reads all of them: 20,000 records for the chunk object that shared region `r0` with the font every document references. The edge index turns those into reads of small edge keys, but there are as many. Fixed by pinning (above). What is left: the pinned object's own region still has one flag per referring region, and a check of the pinned object itself still reads them all; that happens only when the popular object is cut.

**5. Stale entry flags from splits** (partly done: copied flags are now marked, and scrubbed after a pin; after an ordinary split they are still left to the checks, since a scrub reads a region per flag and most are never checked). A split copies every flag of the old region to the new one (§6.6), true or not. In the "Meta-regions" visualizer scenario, after loading, 12 of 28 level-0 flags are stale, all of them naming the root's region. A stale flag costs one scan of its source region the first time something in the target is checked, and is then deleted. A low-priority scrub could remove them earlier (open question 3 of the design); with the `y/` edge index a split could copy only the true ones.

## Collector, smaller

- **The scheduler reads all cohort records per step** (`activeCohorts`), merged ones included, to pick one. An index of the root cohorts would avoid it; cohorts alive at once are few, so it has not mattered.
- **Deep structures.** The verified walk gives up after `walkBudget` steps (64), so a quick swap deep in a long chain fails and starts a cohort. Walk jumps across intact clusters (§9.5) are the design's answer. How often this happens has not been measured.
- **Multi-root clusters cannot resume;** they are materialized when relinked (open question 1). A split that prefers a single-root piece whenever one is above the merge threshold would give more single-root regions, at the price of balance; not tried.
- **Not built from step 6:** flag coarsening and the refining protocol, the intactness counters, walk jumps.

## Store and database

- **`MemoryStore` is slow by construction:** it clones every value on read, inserts keys into a sorted array, and a transaction's `range` rescans all of its own writes. Large loads are slow because of this; `LmdbStore` loads 80,000 objects in about 40 seconds. Use LMDB for anything big.
- **Durable commits on LMDB showed no extra cost** on the development machine: `DURABLE=1 node tools/lmdb.js 100` gave 1.6 ms per small edit and 11 ms per deleted document, the same as with `noSync`. That is surprisingly cheap for a flush per commit; whether each commit really reaches the disk there (and what it costs on other disks) has not been verified. If it turns out to cost, collector steps could share a flush, since losing the last few only repeats work.
- **Big collections.** An array of thousands of references is one record, rewritten and re-diffed on every append, and an object heavier than the region cap cannot be split ("unsplittable"). The design chunks large collections (§5.4); not built.
- **Holding objects across transactions.** Only holds exist. The volatile root table (§9.4) is not built; it belongs with the application interface.

## Testing gaps

- **Fuzz graphs are still small** next to a real database: a few hundred objects. Meta-regions are exercised through small caps, not through size.
- **No crash test on LMDB itself:** the abort test runs on the in-memory store. Killing a process in the middle of a commit would test LMDB, not this code.

## Visualizer

- **Recording blocks the page:** a long random recording is computed on the main thread before anything is shown.
