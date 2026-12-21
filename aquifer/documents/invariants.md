# Invariants

This document states the invariants of the Aquifer object store and its garbage collector as precisely as possible. It is the reference for the code in `aquifer/src`, and for the design in `persistent-garbage-collection.md` ("the design").

---

# 1. The transaction principle

> **Every operation on the database is one store transaction. Every transaction, taken as a whole, preserves every invariant in this document.**

There are exactly two kinds of operation, and both follow the principle:

| Operation | What it does in one transaction |
|---|---|
| **Application transaction** | the application's writes to object records, *plus* the write barrier, which brings all GC metadata in line with those writes |
| **Collector step** | one step of one cohort's ladder (expand, mark, check or reclaim), a due deferral, or a structure task. Its size is bounded (B1) |

Consequences:

- **Invariants hold at every commit boundary.** Inside a transaction they may be temporarily broken: the application writes records first, the barrier repairs the metadata afterwards. Nothing outside the transaction can observe the broken state, because nothing outside sees uncommitted writes.
- **Crash consistency is inherited.** The store commits a transaction atomically. A crash therefore leaves the store at the last commit boundary, where every invariant holds. No recovery procedure is needed beyond what the store does itself.
- **No GC state lives outside the store.** Worklists, cohorts and the id counter are keys. In-memory state, such as the scheduler's round-robin cursor, is only an optimization: losing it changes the order of work, never its correctness.
- **A transaction that throws writes nothing.** The barrier may refuse a transaction (for example, a strong reference to a missing object); then the application's writes are discarded too. (`abort.test.js` makes a fifth of all transactions and collector steps throw after a random number of writes, and checks that the store is untouched and every invariant still holds.)

The store's own guarantee (`MemoryStore`, or `LmdbStore` on LMDB; both pass the same tests): a transaction's writes are applied all together or not at all; reads inside a transaction see its own writes; there is a single writer, so transactions do not interleave.

For a store that can only write *one record* atomically, the principle can still be kept with a redo log, as the earlier `eternity` prototype did: write the transaction's buffered writes as one record, apply them, then delete the record, and replay it on startup if present. Every write is a put or a delete, so replay is idempotent. (Not implemented; not needed for LMDB or SQLite.)

---

# 2. Definitions

- **Object:** an id with a record `o/<id>`. `ROOT` always exists.
- **Strong edge** `s → t`: the record of `s` contains `ref(t)` somewhere, at least once. Weak references (`weak(t)`) are not edges.
- **Reachable:** there is a path of strong edges from `ROOT`.
- **State** of an object, from its metadata `g/<id> = { treeParent, cohort, region }`:
  - **explicitly unstable in C** if `cohort` is set, where C is the surviving cohort found by following `mergedInto` links (union-find);
  - **implicitly unstable in C** if `cohort` is null and a cluster containing it (its region, or a meta-region above it) is **suspended** in C (§3.8);
  - **stable** otherwise.
- **Cluster:** a level-0 region of objects, or a meta-region (level k ≥ 1) of level k−1 clusters (§3.6). "Inside" a cluster means in it at any depth.
- **Implicit member:** an implicitly unstable object. **Anchor** of a suspended cluster: an explicitly unstable object inside it with tree children.
- **Tree edge** `p → c`: `g/c.treeParent = p`.
- **Marked:** an explicitly unstable object with no tree children. **Unmarked:** an explicitly unstable object that still has tree children. A suspended cluster whose exits have been cut counts as marked as a whole (§3.8).
- **Cohort:** a set of unstable objects that are suspected garbage and whose fate is decided together. One cut that could not be resolved on the spot starts one cohort, with the cut object as its first member. Marking adds the tree descendants of its members; a member that turns out to have a stable referrer is rescued and leaves; two cohorts merge when a member of one is referenced from a member of the other, since then neither can be judged alone. When nothing is left to expand, mark or check, no remaining member is referenced from outside the cohort (S1), and the remaining members are deleted in one step.
- **Root cohort:** a cohort record with `mergedInto = null`. Only root cohorts have worklists: the keys `w/<cohort>/<list>/<item>`, for the lists expand, mark and check.
- **Dead:** a member of a cohort in state `reclaiming`. It is proven unreachable (S1) and is deleted within a few steps (B1). Meanwhile it is gone to the application: a transaction can neither read nor write it.
- **Reclaiming** an object: deleting its record, and with it everything the collector kept about it: its metadata, its membership of its region and its cohort, its tree key, its entries in the edge index, the commit that last changed it, and its share of the counts of its region and of the clusters above. Nothing is kept of a reclaimed object, unless the layer above asks for a tombstone.
- **Tombstone:** a record `b/<id>` of what the layer above wants kept of a reclaimed object, such as the directory it owned. It is not a state of an object: the object is gone, and its tombstone is a note to the layer above that it has something left to do, which the layer clears when it has done it (R6). The collector never reads one.
- **Pin:** two things have the name. A pin of the application's, or of the layer above, keeps an object alive by an ordinary reference from ROOT (R4, H2). A pinned region is a region made for one heavily referenced object (P1). Neither is a state of the collector's.
- **Checked:** an unstable object whose check ran while it was a member of its current cohort, and found every referrer to be a member of the same cohort at that moment.

---

# 3. Invariants of the current implementation

Each invariant names who maintains it and how it is verified. "Oracle" means `checkIntegrity` in `src/oracle.js`, which the fuzzer runs after every transaction and every collector step.

## 3.1 Records

**R1. Every object has metadata, and only objects do.** `o/<id>` exists if and only if `g/<id>` exists.
*Maintained by:* the barrier (new objects get both or neither), reclaim (deletes both). *Verified:* oracle.

**R2. Strong references point at existing objects.** Weak references may dangle.
*Maintained by:* `ObjectTransaction.finish` refuses a transaction that writes a strong reference to a missing object. Reclaim deletes only closed cohorts (S1): no object outside the cohort references a member, so no surviving object is left with a dangling strong reference.
*Verified:* the oracle's trace fails on a missing reachable object; the barrier's check on every write.

**R3. The commit that last changed an object is kept for objects that exist.** A key `v/<id>` exists only if `o/<id>` does, and holds a commit number between 1 and the logical clock. It is written by every application transaction for each object it changed, and for each new object it kept; it is deleted with the object, by `deleteObject` and by whole-cluster deletion. An object without one has not changed since the key was introduced, and counts as changed at commit 0.
*Maintained by:* `ObjectTransaction.finish`, `GcState.deleteObject`, `GcState.deleteClusterWhole`. *Verified:* oracle.

**R4. Pins are ordinary references.** A pinned object is referred to strongly from a bucket object, which is referred to from the pins object, which ROOT refers to through its field `$pins`. Pins therefore need no rule of the collector's own: a pinned object is reachable, and every invariant here holds for it as for any reachable object. Opening a database replaces the pins object's fields with none, in one application transaction, which ends every pin of the process before.
*Maintained by:* `ObjectTransaction.pin`, `unpin`, `Database.clearPins`. *Verified:* the fuzzer's pin and unpin operations, and `upward.test.js`.

**H2. A held object is pinned before it is reclaimed, not before.** When the layer above passes `isHeld(id)`, no cohort is reclaimed while one of its members is held. Before reclaiming, the collector reads the cohort's members from keys: its explicit members, and the members of the regions inside its suspended clusters. If any of them is held, it reclaims nothing in that step. In its next step, it pins those members in an application transaction of their own. That transaction's barrier rescues each of them as it rescues any object referred to again, by marking explicit members and materializing suspended clusters. The cohort is then decided again. A pin made this way is lazy, and `db.released(id)` ends it in the next transaction (`releaseNow()` runs that transaction at once). A pin the application had already made stays the application's, and a release does not end it. A held object that is still in a cohort when it is about to be reclaimed, though its pin is stored, means the rescue failed. The collector throws rather than ask again forever. It reads the stored pin, not the record of what it pinned: the application may have unpinned the object since, and then it is pinned again.
*Maintained by:* `Collector.holdsBack`, the `pin` step, `Database` (`pinHeld`, `released`, the unpins at the start of `transaction`). *Verified:* the fuzzer, which holds reachable objects at random, releases them, and fails on a held object reclaimed. Also `upward.test.js` ("lazy pins (H2)").
*Why it matters:* Deepwell holds everything a load selects, and most of it stays reachable. Pinning only what would otherwise be reclaimed writes nothing for those objects. When every hold was pinned at once, one subscriber to the picture library made importing a page cost 125 ms instead of 47 ms. With lazy pins it is 65 ms.

**R5. New objects are either placed or never written.** A new object that no placed object references at the end of its transaction is not persisted.
*Maintained by:* the barrier. *Verified:* unit tests.

**R6. A tombstone is written with the deletion, and only for an object that is gone.** When the layer above passes `tombstone(id, fields, isDead)`, the collector asks it as it deletes each record, with the record's fields, and writes what it returns under `b/<id>` in the transaction that deletes `o/<id>`: there is never one without the other. `isDead(other)` says whether another object is deleted in the same reclaim, or was deleted before. A key `b/<id>` exists only if `o/<id>` does not; an identity is never given to another object, so a tombstone names one object for good. It stays, across restarts, until `db.clearTombstone(id)` or `db.clearTombstones(ids)`. The collector reads no tombstone, and none changes what is reclaimed.
*Maintained by:* `GcState.bury`, called by `deleteObject` and `deleteClusterWhole` before the record is deleted; `Database.clearTombstone`, `clearTombstones`. *Verified:* oracle (no tombstone for an object that exists); `upward.test.js` ("tombstones").
*Why it matters:* the layer above releases what an object stood for outside the database, a directory or an entry in a secondary index, after the object is gone. Told only in memory (`onReclaimed`), it would lose track of it in a crash.

**R7. Content is kept beside an object that exists, and goes with it.** `tx.putContent(id, bytes)` writes bytes under `a/<id>`, a key of their own: the record `o/<id>` does not hold them, so no read of the record, by the layer above or by the collector as it traces, reads them. `db.content(id)` reads them, and gives nothing for an object that is gone or dead. A key `a/<id>` exists only if `o/<id>` does: the transaction that deletes the record deletes it. Content holds no references, and changes nothing of what is reclaimed.
*Maintained by:* `ObjectTransaction.putContent`; `GcState.deleteObject` and `deleteClusterWhole`. *Verified:* oracle (no content for a missing object); `upward.test.js` ("content").
*Why it matters:* a blob's bytes are stored in the same transaction as the object that stands for them, are in the same backup, and are reclaimed with it, with no tombstone and no work afterwards; and a megabyte of them costs nothing where only the record is read.

## 3.2 The spanning tree

**T1. Tree keys mirror tree parents.** `t/<p>/<c>` exists if and only if `g/c.treeParent = p`.
*Maintained by:* every operation that changes a tree parent: `attachNew`, `makeUnstable`, `rescue`. *Verified:* oracle.

**T2. Tree edges are real edges.** If `g/c.treeParent = p`, then `s → c` is a strong edge for `s = p`.
*Maintained by:* the barrier cuts the tree edge in the same transaction in which the edge's count drops to zero. *Verified:* oracle.

**T3. Exactly the stable, non-deferred objects and the implicit members have tree parents.** A non-ROOT object has a tree parent if and only if it is stable and not deferred (F1), or an implicit member (U2). ROOT is stable and has no tree parent.
*Maintained by:* `makeUnstable` and `defer` clear the parent; `rescue`, `attachNew` and `reparent` set it. *Verified:* oracle.

**T4. The tree is acyclic, and every tree path ends well.** Following tree parents from any object terminates, at `ROOT`, at an **unmarked unstable** object, or at a **deferred** object.
- Ending at ROOT means the object is certified reachable.
- Ending at an unmarked unstable object `u` means the object is **stale-stable**: it is below a cut whose marking has not reached it yet. Marking `u` (M1) will reach it.
- Ending at a deferred object `d` also means stale-stable: when `d`'s deferral is resolved (F2), it is either re-parented, or made unstable and marked.

*Maintained by:* the operations that create a tree edge to an existing object are `rescue`, which requires the object to be marked (D1), so that it has no tree children and cannot be an ancestor of its new parent; and `reparent`, which requires a verified walk (W1).
*Verified:* oracle (acyclicity and termination at every commit; termination at ROOT when idle).

## 3.3 Cohorts and membership

**C1. Every unstable object belongs to exactly one root cohort, through its membership key.** `g/o.cohort = k` implies the key `C/<k>/<o>` exists and `k` names an existing cohort record. Conversely, every `C/<k>/<o>` key belongs to an object with `g/o.cohort = k`.
*Maintained by:* `makeUnstable`, `joinCohort`, `rescue`, reclaim. *Verified:* oracle.

**C2. Merges are union-find.** A merged cohort record has `mergedInto` set, no worklist keys (they move to the root, whose record counts them in `pending`), and is listed in the `absorbed` list of its root. Membership keys stay under the id the object joined with; the root's family (`[root, ...absorbed]`) covers them all.
*Maintained by:* `GcState.merge`, `push`, `take`, `unqueue`. *Verified:* oracle (membership keys resolve; worklist keys belong to root cohorts and match `pending`), reclaim (stale-key check throws).

**C3. Merging is only for active cohorts.** A cohort in state `reclaiming` is never merged, and never gains members. Its members are dead, and everything treats them as gone already: `tx.exists` says no, the barrier refuses an edge to or from one, a check ignores one as a referrer, and an expand item for one is dropped.
*Maintained by:* the barrier, `Collector.checkObjects`, `checkRegion` and `expand`. *Verified:* `merge` throws; the fuzzer reclaims with budgets of 1 and 3 objects per step, so that reclaiming cohorts live across many transactions.

## 3.4 Work obligations

These say what a cohort still owes before it may be reclaimed. They are what makes the reclaim condition (S1) sound.

**M1. Mark obligation.** Every unmarked unstable object is on its root cohort's mark list, unless it is inside a cluster suspended in that cohort: the cluster's item stands for it.
*Maintained by:* `makeUnstable` pushes the object to `mark` in the same transaction if it has tree children (one without is marked already, and never gets any: only stable objects are given tree children); a mark step that detaches only a budget of an object's children pushes it back (B1); merges move the lists; `suspend` removes the items inside the cluster, whose own item is on the mark list until its exits are cut (U3); `materialize` puts them back. Nothing else gives an unstable object tree children. *Verified:* oracle.

**M2. Unmarked objects have their check pending.** Every unmarked unstable object is on its root cohort's check list, with the same exception as M1. This is what lets the barrier and expansion skip rescuing an unmarked object (D1): its check will find the referrer.
*Maintained by:* `makeUnstable` always pushes to `check`; checks run only when nothing is left to mark; `materialize`, which makes anchors unmarked again after their check may have run, queues their check again. *Verified:* oracle. (Found by the fuzzer: without the last rule, a reachable object was reclaimed.)

**M3. Stable referrers are noticed.** If a stable object `s` references an object `t` unstable in C, then `s` (or its region's item) is on an expand list, or `t` is on C's check list, or `t` is an implicit member whose suspended cluster's item is on C's mark or check list. (An expand item for any cluster containing `s` also counts.) Otherwise nothing would ever notice that `t` is referenced from outside its cohort.
*Maintained by:* a stable referrer appears when an edge is added (the barrier rescues `t` if it is marked, and otherwise `t`'s check is pending by M2), when an object is rescued (it goes on the expand list), or when an implicit member turns stale-stable at `materialize` (which queues the checks of what it references). *Verified:* oracle. (Found by the fuzzer: a materialized member that later got a replacement parent became a stable referrer that nothing had queued.)

**K1. Check obligation.** Every unstable object is either checked, or on its root cohort's check list.
*Maintained by:* `makeUnstable` and `joinCohort` push to `check`; merges concatenate lists; a check batch removes items only by checking them (or by finding them rescued or reclaimed). *Verified:* indirectly, by the safety oracle.

**E1. Expand obligation.** Let `m` be a checked member of cohort C, checked while counting `r` as a fellow member. If `r` has since been rescued, then one of these holds:
- C's expand list contains `r`, or
- `r` has been expanded while stable, which rescued `m` if `m` was marked, or left `m` to its pending check if not (D1), or
- C has been merged with the cohort `r` is now unstable in.

*Maintained by:* `rescue` pushes the rescued object to the expand list of the cohort it leaves. When an expand item finds its object unstable in another cohort, the two cohorts merge (`Collector.expand`). This last rule was found by the fuzzer; without it, an expansion can move out of C's sight and C reclaims a reachable object.
*Verified:* indirectly, by the safety oracle.

**D1. Rescue only marked objects, only from stable objects.** An unstable object becomes stable only through `rescue(o, s)`, and only if `s` is stable and `o` is marked: it has no tree children, or it is an anchor of a suspended cluster whose exits are cut (U3), so that its tree children are all implicit members and none of them is `s`. An unmarked object that gets a stable referrer is left alone: by M1 and M2 it will be checked after marking, and the check finds the same referrer. "Rescuing" an implicit member materializes its cluster instead (U4).
*Maintained by:* `canRescue` guards the barrier, expansion and checks; `rescue` throws otherwise. *Verified:* `rescue` throws; T4 in the oracle.

## 3.5 Avoiding needless marking

These come with quick swap, deferred cuts and replacement parents (design §9.2, §9.3, §9.5, §10.2).

**F1. Deferred cuts are recorded.** A non-ROOT stable object has a null tree parent if and only if it is **deferred**: its metadata has `deferred = { kind, at }`, and exactly one deadline key exists for it:
- `d/<at>/<id>` for `kind: "tx"`, a deadline on the logical clock (the number of application transactions);
- `h/<at>/<id>` for `kind: "ms"`, a deadline in wall-clock milliseconds.

A deferred object is stale-stable: it still counts as stable everywhere, but its certificate is pending.
*Maintained by:* the barrier defers a cut it cannot quick-swap; the collector resolves a due deferral by a quick swap or by starting a cohort; a later added edge may cancel it; `release` moves its deadline to now. Each of these updates the metadata and the deadline key in the same transaction. *Verified:* oracle.

**F2. Deferrals are resolved.** Every deferral is resolved by the collector once its clock reaches its deadline, unless it is cancelled first.
*Maintained by:* the scheduler runs due deferrals before every step except those of ready cohorts, which are bounded (§10.1 of the design). With `deferCuts: false` no deferral is ever created. *Verified:* the fuzzer requires no deadline keys when idle, and a quarter of its seeds run without deferral.

**H1. A hold is a deferral with a chosen lifetime.** `tx.hold(id, { transactions } | { milliseconds })` applies to the cut of `id` in the same transaction: if that cut is deferred, its deadline is the hold's instead of the default. A hold therefore ends in exactly one of the ways a deferral ends:
- **reattached:** an added edge from a verified referrer cancels it (W1), without marking anything;
- **expired:** at its deadline it is resolved like any deferral, and collected if nothing references it;
- **released:** `tx.release(id)` moves its deadline to the current transaction, so it is due at once.

A forgotten hold therefore delays collection until it expires; it never leaks. A hold has no effect when the transaction does not actually detach the object: when the object's tree edge is not cut (it is still referenced through its tree parent), or when the cut is resolved at once by a quick swap. Which reference is the tree edge is GC-internal, so the application is never asked to know it. (An earlier version refused such holds; the fuzzer showed that an application cannot avoid that error without reading GC metadata.)
*Maintained by:* `ObjectTransaction.hold` and `release`, applied by the barrier. *Verified:* unit tests, and the fuzzer's hold and release operations.

**W1. Proven re-parenting.** Quick swap, cancelling a deferral and the replacement-parent search re-parent an object `c` without marking anything. Each does so only under a referrer `s` for which the verified walk succeeds: following tree parents from `s` reaches `ROOT` or a deferred object, within a step budget, through stable objects only, without meeting `c` and without revisiting an object.
*Why this is enough:* the walk excludes `s` being a tree descendant of `c`, which is the only way re-parenting could create a cycle (T4). If the walk ends at a deferred object, `c` joins that pending cut's subtree and is resolved with it.
*Maintained by:* `GcState.verifiedWalk`, used by all three. *Verified:* T4 in the oracle.

**W2. The shared bit is a superset.** An object with more than one strong referrer has `shared` set in its metadata. The bit is sticky; it may be set on an object that has only one referrer now.
*Maintained by:* the barrier sets it whenever an edge is added to an object that already had metadata. *Verified:* oracle. It is only a filter: quick swap and the replacement-parent search skip objects without it, because such an object has no other referrer to swap to.

## 3.6 Regions and meta-regions

These come with regions (design §6 and §6.9). A **region** (level-0 cluster) groups objects; its **weight** is its number of members plus their outgoing strong edges (counted per distinct target). A **meta-region** at level k ≥ 1 groups level k−1 clusters, up to `clusterCap` of them. The record `r/<X>` of a cluster at any level has `level` and `container`.

**G0. A balanced hierarchy.** A cluster with a container is a member of it (`m/<container>/<X>`) and is one level below it. A cluster without a container is at the **top level** and has the key `R/<X>`; all top-level clusters are at the same level. So every region has a chain of containers of the same length, and two objects' chains can be compared level by level.
*Maintained by:* members only move between clusters of the same level (splits and merges inside one container, re-homes also across containers); a new level is added above all top-level clusters when there are more than `clusterCap` of them, and removed when a single top-level meta-region is left with at most `clusterCap` members (`regions.js`). *Verified:* oracle.

**G1. Membership.** Every object belongs to exactly one level-0 region: `g/<id>.region = R` if and only if the key `m/<R>/<id>` exists, and then the region record `r/<R>` exists. ROOT starts in the root region `r0`, which is never deleted (a split may move ROOT out of it).
*Maintained by:* placement in the barrier (a new object joins the region of the object that placed it), splits and merges (which move members), reclaim (which deletes membership keys). *Verified:* oracle.

**G2. Possible reference coverage, at every level.** For every strong edge `a → b` and every level k where the level-k clusters `A_k` of `a` and `B_k` of `b` differ, a possible reference `e/<B_k>/<X>` exists where X is `A_k` or one of its containers. A possible reference means "something in that source cluster *may* reference into this cluster": possible references may be stale, but coverage is never missing.
*Maintained by:* the barrier covers every added edge at every level (`coverEdge`, O(levels) lookups), before it processes removals, so that quick swap can find referrers added in the same transaction. A level-0 split or merge that moves objects from region R to R′ copies R's possible references to R′ (target side), and adds possible references for the moved objects' outgoing edges and for edges that the move turns cross-region (source side); above level 0 nothing changes, since R and R′ share a container. A meta-region split or merge moving members from M to M′ copies M's possible references to M′, adds a copy naming M′ of every possible reference that names M (found through the mirrors, G5), and on a split possible references M and M′ on each other; nothing below M is read. A re-home (G6) may move objects or member clusters between containers; then the same copies are made at every level where the two containers' chains differ. Every such move also possible references the old cluster on the new one, at each of those levels: what stays behind may reference what moved, and that edge crosses now. (Found by the fuzzer: an object re-homed to another meta-region was still referenced from a sibling region of its old one.) Possible references are deleted only (a) after a complete scan of their source cluster in the same transaction found no edge into the target cluster, or (b) when their source cluster no longer exists. *Verified:* oracle.
*Why it matters:* referrer lookup for objects (checks, quick swap, replacement parents) reads only the target's own region and its possible source regions; the check of a suspended cluster at level k reads only the sources of the possible references into it at level k. G2 makes both complete.

**G7. Copied possible references are marked, and a pin scrubs them.** A possible reference has the value `true` if it was written for an edge, and `"copy"` if it was copied when objects or clusters moved (G2) and nothing has verified it since. Both cover; the mark only says which possible references may have been stale from the start. A scrub task (`z/<R>`) verifies the copied possible references on a region, one a step: it scans the possible reference's source region for an edge into R, and makes the possible reference `true` or deletes it. Scrubs run when no structure or re-home task is pending.
*Maintained by:* `ensurePossibleReference`, `copyPossibleReferences`, `runScrubTask`. A possible reference is deleted only after a complete scan of its source in the same transaction, as in G2. *Verified:* the oracle's G2 check after every scrub step.

**G8. A background sweep verifies every possible reference between regions.** The checks and scrubs delete the stale possible references they come across (G2, G7), and most stale possible references are marked as their edges go (G9). A possible reference that nothing marks or comes across stays, for example on a region that is never checked after a long chain of references across the database was removed. The sweep goes through all possible references in key order, one a step, and keeps where it is in `meta/sweep` (`{ after, ended }`). A possible reference between two level-0 regions is verified as a scrub verifies one: a complete scan of its source for an edge into its target, in the step's transaction, and then it is made `true` or deleted. A possible reference whose source or target no longer exists is deleted. A possible reference above level 0 is passed over: its source is a meta-region, and scanning every region inside it is more than a step should take. The sweep is the lowest priority work: a step runs only when there is no active cohort, no due deferral and no structure, re-home or scrub task. A round begins once `sweepInterval` application transactions (the logical clock) have committed since the last round ended. Possible references only go stale through transactions, and a round that began again at once would keep the collector from ever being idle. The sweep writes no task key, so `isIdle` and `backlog` ignore it, and a server runs it in its idle turns.
*Maintained by:* `runSweepStep` (regions.js), `Collector.sweepStep`; options `sweep` and `sweepInterval`. *Verified:* the oracle's G2 check after every transaction of the fuzzer, whose seeds sweep with intervals of 1 to 50; `sweep.test.js` (a grand tour through every paragraph of a library, removed: no stale level-0 possible reference is left).

**G9. A possible reference is marked when an edge under it goes.** When an edge from level-0 region S into level-0 region T goes, the possible reference `e/T/S`, if there is one, is marked `"copy"` and T is scheduled for a scrub (G7), which keeps the possible reference as `true` or deletes it. An edge goes in three ways: a transaction removes the last reference from its source to its target (the barrier), its source is reclaimed (`deleteObject`), or its source moves to another region in a split, merge, re-home or pin (`moveObjects`). The barrier reads the target's metadata for a removed edge anyway, and a move reads it to cover the moved edges, so the marking costs one write when the possible reference is `true`, and the scrub task's key. A possible reference that is a copy already is scheduled too: those a split copies are not (G7). Only possible references naming S itself are marked: an edge covered by a possible reference naming a container of S is left to the checks, as a scrub does not verify such a possible reference. Not marked: the possible references on a region that a referenced object moves out of (the referrers are not known without a lookup, and scrubbing every possible reference on the region after every split costs more than it saves), and the possible references naming a suspended region reclaimed whole (deleted wherever they are met, since their source no longer exists). The sweep (G8) cleans these up. Marking changes nothing about coverage: both values cover.
*Maintained by:* `GcState.suspectPossibleReference`, called from `applyBarrier`, `GcState.deleteObject` and `moveObjects` (regions.js). *Verified:* the oracle's G2 check, after every transaction of the fuzzer; `sweep.test.js` (a removed reference, a reference from a reclaimed object, and a possible reference kept while another reference is left).

**P1. Pinning.** When a region has more than `possibleReferenceCap` possible references, the object in it that drew the most source regions, if it drew at least half the cap, moves with its internal subtree to a region of its own, marked `pinned` (design §14). Nothing is merged or re-homed into a pinned region, and it is not merged away. Both regions keep all the possible references, marked as copies, and both are scrubbed (G7). What an object drew is `attracts` in its metadata: it is counted when a level-0 possible reference is first written for an edge to the object, so it costs one write per referring region, not per reference.
*Maintained by:* `coverEdge` counts; `regions.js` (`pin`, `canReceive`). *Verified:* pinning is an optimization and only moves membership (G4); the oracle's checks cover the move.
*Why it matters:* a check of an object reads every region with a possible reference into its region. Without pinning, everything that shares a region with a popular object pays for that object's referrers.

**A4. Possible reference counts.** Every cluster's record has `flags`, the number of possible references on it.
*Maintained by:* `ensurePossibleReference`, `deletePossibleReference`. *Verified:* oracle.

**G5. Mirrors.** A possible reference `e/<T>/<S>` whose source S is a meta-region has the mirror `E/<S>/<T>`, and every mirror has its possible reference.
*Maintained by:* `ensurePossibleReference` and `deletePossibleReference`. *Verified:* oracle.
*Why it matters:* a meta-region split or merge finds the possible references naming it without reading anything else.

**G6. Re-homing is scheduled.** When an object gets a tree parent in another region than its own (quick swap, a rescue, a cancelled deferral, a replacement parent), its region gets a re-home task `x/<R>`. The task finds where the cluster hangs from, by its `P/` keys: the source with the most tree edges into it is its home (the cluster holding ROOT has none). What hangs from another source moves there: at level 0 the internal subtrees of the objects whose tree parent is in that region, into it if they fit, else into a small region hanging only from it, else into a new region beside it; above level 0 the members hanging from that meta-region, with the members hanging from those. Each task then schedules the same question for its container. Re-home tasks run only when no other structure task is pending, so a move that is undone first costs nothing.
A task that finds its cluster suspended, expanding or settling is remembered on the cluster and scheduled again when that ends.
*Maintained by:* `GcState.updateMeta` schedules; `regions.js` (`runRehomeTask`) runs. *Verified:* re-homing is an optimization, so there is no oracle check that it has happened; the moves it makes are covered by the oracle's checks of H1, G1, G2, G5, A1 and A2, and the fuzzer runs a quarter of its seeds with it turned off (`rehome: false`).
*Why it matters:* a cluster can be suspended only when no tree edge enters it from outside (U2). A region hanging from two places cannot be suspended when one of them is deleted, and marking falls back to object by object (`tools/fragmentation.js` measures it).

**A5. Placement keeps regions near the cap.** A transaction's new objects are placed so that no region it places them in goes over `regionCap` by what it adds, counting the new objects and their references, unless a single object is heavier than the cap: each new object's subtree of new objects goes whole into its parent's region, the region its parent's other new children overflowed into, or a new region, and a subtree heavier than the cap is placed object by object (design §6.3).
*Maintained by:* the barrier, which places depth first with the subtrees' weights, and `placementRegion`. *Verified:* a test that adds a document of 4 × 5 objects with a cap of 12, and finds regions within the cap, each a branch, and nothing left to split; the fuzzer and the oracle for the rest.
*Why it matters:* a region many times the cap is split a step at a time, each step over all of it.

**A1. Aggregated counters.** Every cluster's record counts the objects inside it at any depth: `objects`, `deferred`, and `explicit` (per cohort id, the explicitly unstable ones), equal to a recount.
*Maintained by:* `GcState.updateMeta`, the one place where an object's region, tree parent, cohort or deferral changes (O(levels) writes); meta-region moves transfer a member's counts, from every container it leaves to every container it joins; whole-cluster reclaim subtracts the cluster's counts from its containers at once. *Verified:* oracle.

**A3. Region weight.** A level-0 region's record has its weight: its objects plus their outgoing strong edges, equal to a recount.
*Maintained by:* the barrier (one per edge added or removed), `setRegion` (placement and moves), `deleteObject`. *Verified:* oracle.
*Why it matters:* a structure task is scheduled only when the weight says there may be something to do (G3), and it need not read the region to learn its weight.

**Y1. The edge index follows the records.** In a store with the edge index (the `edgeIndex` option, on by default; the store says so in `meta/edgeIndex`), the key `y/<region(a)>/<a>/<b>` exists with value n if and only if the record of `a` references `b` strongly n times. Weak references are not in it. A store without the index has no `y/` keys.
*Maintained by:* the barrier (`indexEdge`, for every reference count the transaction changed), `setRegion` (an object's edge keys move with it, since they are clustered by its region), `deleteObject` and `deleteClusterWhole`. *Verified:* oracle; the fuzzer runs half its seeds with the index and half without.
*Why it matters:* with the index, everything the collector needs from the edges is one range read per region (`edgesOfRegion`, `outgoing`), and it never reads an object record (design §5.5, implementation B). Without it, it reads the records of a region's members (A). The collector logic is the same for both.

**Y2. The edge index is kept in two orders.** With the edge index, `Y/<region(a)>/<b>/<a>` exists with value n if and only if `y/<region(a)>/<a>/<b>` does: the same edges, ordered by target within the source's region. A store made before this order existed is given it when it is opened (`meta/reverseEdgeIndex` says it has it).
*Maintained by:* the same four places as Y1, each writing both keys. *Verified:* oracle.
*Why it matters:* finding the referrers of an object (`referrersOf`, which quick swap, the replacement-parent search and checks use) reads, in each region that may hold one, the edges into that object only (`referrersByIndex`), not every edge of the region. It was measured (2026-12-01, the picture library's bench): removing 100 objects from a page, each referred to from its region and referring back, read every edge of the region again for each of them, and took 10 seconds with 5,000 objects. A possible reference under which no referrer is found is not proved stale this way, since another object of the target's region may still be referred to through it: it is marked unverified, as a copied possible reference is, and a scrub verifies it (G7), also through this order.

**A2. Tree-edge counts.** `T/<X>/<Y>` counts the tree edges from objects inside X to objects inside Y, for every pair of different clusters at the same level that some tree edge connects (at every level up to where the two ends' chains meet), and `P/<Y>/<X>` mirrors it.
*Maintained by:* `updateMeta` (a tree parent or region change), meta-region moves (from the member's own counts one level down). *Verified:* oracle.
*Why it matters:* a cluster with no `P/` key hangs from nothing outside it, which is half of being suspendable (U2), and a suspended cluster's exits are found by descending only into members with `T/` keys leaving it (U3).

**G3. Pending structure work.** A cluster that may need restructuring has a structure task key `s/<X>`: a region whose weight (A3) is over the cap after a change, or fell below a quarter of it; a meta-region that gained or lost a member; a new cluster. In particular, an empty cluster other than `r0` has one, and is deleted when the task runs, unless it is inside a suspended or resumed-and-expanding cluster: structure tasks skip those, and ending the suspension or expansion schedules every cluster inside.
*Maintained by:* `addWeight`, `newCluster` and `detachCluster` schedule; the collector runs structure tasks, which split a region heavier than `regionCap` or a meta-region with more than `clusterCap` members, merge one lighter than a quarter of that (or a meta-region with a single member) into the cluster it hangs from in the same container, and delete an empty one. Deleting a top-level cluster schedules the remaining ones, so that a single one left is dissolved. *Verified:* oracle (empty clusters); the fuzzer requires no structure keys when idle.

**G4. Structure tasks only move membership.** Splits, merges and region deletion change `g/<id>.region`, membership keys, possible references and region records, and nothing else: no tree parent, no cohort, no deferral, no record. So they cannot make anything look reachable or unreachable. They leave a cluster alone while it, or a cluster containing it, is suspended (moving a member out would make it stable, merging one in would make it unstable), never merge into one, and leave alone a resumed cluster whose expansion is pending, and a materialized one that is still settling (U6): a member moved out would never be expanded or settled (the first found by the fuzzer).
*Maintained by:* the code of `split` and `merge`, and `runStructureTask`'s guards. *Verified:* the oracle's tree and cohort checks run after every structure task.

## 3.7 Safety and completeness

**S1. Reclaim only closed cohorts.** A root cohort is reclaimed only when its expand, mark and check lists are all empty. Then:
- every member is marked (M1) and checked (K1);
- every member's referrers were fellow members when it was checked;
- every fellow member that has left since was expanded or merged in (E1);
- no stable object gained an edge to a marked member since its check, because the barrier would have rescued it (D1), and an unmarked member cannot exist (M1);
- no stable object references a member at all (M3, with every list empty);
- every suspended cluster's implicit members were checked as a unit, by its item (U3), and any change since materialized it (U4).

So **no member is referenced by any object outside the cohort**, and no member is reachable. The cohort enters the state `reclaiming` and its members are dead (C3). They are deleted a budget at a time (B1): first the clusters suspended in it, one level-0 region per piece, each deleted whole with its record, possible references and counts, and its counters subtracted from its containers (design §8.3); then its explicit members outside them; then the cohort records. A small cohort goes in the step that closed it. While a suspended cluster is half deleted, the tree and the tree-edge counts inside it are not kept up; nothing reads them, and the oracle passes over dead objects.

*Maintained by:* the ladder order (`Collector.ladder`). *Verified:* the fuzzer computes reachability from ROOT at every reclaim and fails if any reclaimed object is reachable.

**B1. Bounded steps.** One collector step takes on at most `stepBudget` items: a check batch has at most that many items, a mark step detaches at most that many tree children of its object, and a reclaim step deletes about that many objects (it finishes the region it is in).
*Maintained by:* `Collector.finish`, `ladder`, `mark`, `reclaim`. *Verified:* the fuzzer varies the budget from 1 to 200.
Expanding a resumed cluster and settling a materialized one (U6) take one level-0 region a step. The check of a suspended cluster of clusters does a budget a step too, counted in members whose possible references it reads and source regions it reads edges from, and finishes the level-0 region it is in (U7). Marking a suspended cluster cuts a budget of its exits a step (U3).
A check batch reads only as many keys of its worklist as it can take, a reclaim step only as many member keys as it can delete, and a suspension finds the items inside its cluster from the cluster's regions when the worklists are longer.
*Not bounded:* the check of one level-0 region, alone or inside a cluster, reads from every region with a possible reference into it, and a check of objects every region with a possible reference into theirs (P1 keeps that few); a structure task reads one region; the step that decides to reclaim a cohort reads every member once, to ask the layer above which it holds (H2); the rescue of the anchor of a suspended cluster reads the members of its cohort, to know whether it is the only anchor.

**S2. Completeness when idle.** When no active cohort and no deferral exists, the stored objects are exactly the reachable ones, and every object reaches ROOT through tree parents.
*Verified:* the fuzzer, at the end of every run.

**L1. Liveness.** A cohort that no transaction touches finishes in a finite number of steps: each object is marked at most once per cut, every rescue removes a member, and merges only reduce the number of cohorts. A cohort can be held back indefinitely only by transactions that keep cutting and rescuing its members.
*Verified:* the fuzzer runs the collector to idle with a step limit.

## 3.8 Suspension

These come with suspension (design §8): marking, checking, resuming and reclaiming a whole cluster at once, at any level. A suspended cluster's record says `suspended: { cohort, marked }`, and the key `S/<cohort>/<cluster>` indexes it under the cohort id it was suspended in.

**U1. Suspension is indexed.** A cluster is suspended in cohort id `k` if and only if `S/<k>/<cluster>` exists, and `k` resolves to an existing root cohort. The cluster holding ROOT is never suspended.
*Maintained by:* `suspend`, `unsuspend` (used by `resume` and `materialize`), reclaim. *Verified:* oracle.

**U2. A suspended cluster is condemned as a whole.** Every object inside a cluster suspended in C is either explicitly unstable in C, or an implicit member: not deferred, with its tree parent inside the cluster. Following tree parents from an implicit member therefore stays in the cluster and ends at an anchor in C.
*Maintained by:* `suspendable` allows a cluster only where this holds, read from its counters in O(1) (A1, A2): no `P/` key (no tree edge enters it), `deferred = 0`, every cohort in `explicit` resolves to C, and not every object is explicit already. Nor may C have materialized it before, which would otherwise suspend and materialize the same cluster forever. When marking pops an object, the highest cluster in its chain that qualifies is suspended. Afterwards nothing changes an implicit member without materializing first (U4). New objects referenced only from implicit members join C explicitly. *Verified:* oracle.

**U3. A marked suspended cluster has no tree exits.** No object inside a suspended cluster that is `marked` has a tree child outside it. The step that suspends a cluster begins to cut those edges, exactly as marking the objects one by one would have, with replacement parents for shared children; the edges inside the cluster stay. The exits are found by descending from the cluster only into members with `T/` keys that leave it (A2). A step cuts a budget of them (B1): the search stops when it has found that many, and the cluster's item goes back on the mark list. No place is kept between the steps, as a cut exit is no longer a tree edge, and the next step finds the ones left. The step that finds fewer than a budget sets `marked: true` and queues the cluster's check.
Until then the cluster is suspended and not marked, and is treated as an unmarked object is. Its item on the mark list keeps the cohort from being checked and reclaimed (M1). An anchor in it with tree children is not rescued (D1): its check is still pending (M2). A reference from a stable object to an implicit member materializes the cluster (U4), as it does when the cluster is marked; the exits not yet cut are then ordinary tree edges, and marking goes on object by object. What hangs below an exit not yet cut is stale-stable, as anything below a cut still being marked is (§7.3). A cluster that is not marked is not looked at again by `settle`: its check has not been queued yet, and will be.
*Maintained by:* `Collector.mark`, which calls `GcState.suspend` and then `markRegion`; `markRegion`, for the cluster's item. *Verified:* oracle (no exits once marked); `meta.test.js` (exits cut over several steps; a cluster materialized before its last exit is cut); the fuzzer, with a budget from 1.

**U5. Suspensions do not nest.** No suspended cluster is inside another suspended cluster. A cluster suspended in C takes over the clusters inside it that were suspended in C: their suspensions end, their items leave C's lists, and its own item stands for them. (Inside it there can be no cluster suspended in another cohort: that cluster's anchors would be explicit in that cohort, and U2 would not allow the suspension.)
*Maintained by:* `GcState.suspend`. *Verified:* oracle.

**U4. Changes materialize.** Anything that would change an implicit member, or give the cluster a stable referrer, ends the suspension first:
- **resume:** rescuing the cluster's only anchor makes every object in it stable again with its internal tree, and queues the cluster for expansion;
- **materialize:** in every other case (an edge added from a stable object to an implicit member, a tree edge cut inside the cluster, a stable referrer found by the cluster's check, an anchor rescued while others remain), implicit members turn stale-stable at once, and the cluster is settled (U6): anchors go back to the mark and check lists (M1, M2), and what the members reference is queued for checking again (M3).

The check of a suspended cluster at level k starts from the sources of the possible references into it at level k (G2), and skips wholesale a source that is inside a cluster suspended in the same cohort. It does not scan a meta-region named as a possible source whole, which can be far bigger than the cluster (the top-level cluster holding the parent of a deleted branch): it narrows the sources one level down for each member of the target, to the member's possible references that name clusters inside a source, passes over a member that has none, and at level 0 reads the edges from a source region into the target region's objects, from the edge index ordered by target (Y2). By G2, a pair with nothing below it has no edge, and its possible reference is deleted.

*Maintained by:* `GcState.rescue`, the barrier, `Collector.checkRegion`. *Verified:* oracle (U2 and M3 after every step); safety at every reclaim.

**U6. A materialized cluster is settled a region at a time.** Materializing sets `settling` on the cluster and settles its first level-0 region in the same transaction; if there are more, a settle item (`~<cluster>`) on the mark list of the cohort that materialized it does one region a step, in the order of their ids. While a cluster is settling, its item is on that mark list, so the cohort cannot be reclaimed; structure tasks leave it alone; and it is not suspended again (a cluster suspended around it ends the settling: that suspension covers everything in it). M1, M2 and M3 do not yet hold for objects inside it: an anchor in a region not yet settled is not on the lists, and a rescue of it is skipped as for any unmarked object (D1), which is safe because settling will queue its check.
*Maintained by:* `GcState.materialize`, `settle`. *Verified:* oracle (the settle item exists); safety at every reclaim.

**U7. The check of a suspended cluster of clusters is done a budget at a time.** Its members are taken in the order of their ids, at every level down to the level-0 regions. When a step's budget is spent, the cluster record keeps the member finished last (`checked`, the path of ids down to it), and the cluster's item goes back on the check list, so the cohort cannot be reclaimed. The members stay the same meanwhile (G4). What a later step no longer looks at is covered as it is after a whole check:
- an edge added from a stable object to an implicit member materializes the cluster in the barrier, and a referrer in the cohort that is rescued does so when it expands (U4);
- a source that was passed over because it was suspended in the same cohort, and is then materialized, queues the cluster's check again as it is settled (M3), and that check begins from the start: `checked` is cleared.

A suspension that ends, or is taken over by one around it (U5), clears `checked` too. A possible reference above level 0 is deleted as stale only by a step that went through the whole of its target; one that began or ended inside it leaves the possible reference.
*Maintained by:* `Collector.checkRegion`, `GcState.queueClusterCheck`, `setSuspension`. *Verified:* `meta.test.js` (a check over several steps; without the restart, a reachable object was reclaimed); the fuzzer, with a budget from 1; safety at every reclaim.

## 3.9 Corollaries

These follow from the invariants above. They are not checked one by one; the oracle checks what they rest on. They hold at every commit boundary.

**1. A tree path to ROOT proves reachability.** If following tree parents from an object ends at ROOT, the object is reachable.
*From:* T2 (every tree edge is a strong edge).

**2. Stable does not mean reachable.** A stable object is either on a tree path to ROOT, or **stale-stable**: its tree path ends at a deferred object or at an unstable object that is not yet marked. A stale-stable object may be reachable or not; nothing has looked yet. There can be a strong reference from ROOT to an object whose tree path does not reach ROOT: the reference is simply not the tree edge.
*From:* T3, T4.

**3. Garbage is always accounted for.** Every unreachable object is unstable, or stale-stable below a deferred object or an unmarked unstable object. So no garbage exists without pending work that will reach it: a due deferral (F2), a mark item (M1), or the cohort it is in. This includes cycles, since a cycle cannot hold itself up in the tree.
*From:* corollary 1 (an unreachable object's tree path cannot end at ROOT) and T4 (acyclic, and it must end somewhere).

**4. Unstable does not mean garbage.** A reachable object may be unstable for a while. But a cohort with a reachable member always has work pending (an expand, mark or check item), so it is not reclaimed.
*From:* S1, read backwards.

**5. A reference to a stale-stable object is never lost.** If a stable object gets a reference to a stale-stable object `t`, the barrier does nothing. When marking reaches `t`, either the replacement-parent search re-parents it under a verified referrer (W1), or `t` becomes unstable with its check pending, and the check finds the referrer.
*From:* M1, M2, K1, W2 (the new reference sets the shared bit, so the search runs).

**6. Objects created under a stale-stable object are safe.** A new object placed below a stale-stable parent is on a tree path that ends where its parent's does. If the parent turns out to be garbage, marking reaches the new object through that tree edge; if it is rescued or re-parented, the new object is certified with it.
*From:* T4, M1.

**7. A cut is cheap for the application.** A transaction that removes a tree edge writes the metadata of the cut object only, plus the counters and tree-edge counts of its clusters: O(levels), whatever the size of the subtree below. Deciding what is still reachable is left to the collector.
*From:* F1, A1, A2 (and with `deferCuts: false`, `makeUnstable`, which also touches only that object).

**8. A suspended cluster is cut off from the tree.** No tree edge enters a suspended cluster from outside, and once it is marked none leaves it. So the tree inside it can be kept or deleted as a unit without touching anything outside.
*From:* U2 (implicit members hang from inside, explicit ones have no tree parent), U3.

**9. When idle, the tree is a spanning tree.** With no active cohort and no deferral, every stored object is reachable and reaches ROOT through tree parents, and nothing unreachable is stored.
*From:* S2, with T3 and T4.

**10. The order of collector steps does not matter for correctness.** Which cohort runs next, how many steps run between transactions, and when structure and re-home tasks run change only when garbage is reclaimed and how much work it takes. Nothing reachable is ever reclaimed under any order, and reclaiming a cohort leaves no dangling strong reference.
*From:* the transaction principle (§1), S1, G4, R2.

---

# 4. Invariants of planned mechanisms

These come with later steps of the prototype plan (design §16.3). They are listed so that each new mechanism is added together with its invariant and its oracle check. None is implemented yet.

| Mechanism (design section) | Invariant |
|---|---|
| Intactness (§6.8) | **Intactness** (`foreignParented`, `pendingMark`, `stableAnchors`) equals a recount. Walks that jump across intact clusters (§9.5) need these. (Suspension uses the simpler counters of A1 and A2, and re-homing reads the `P/` keys.) |
| Possible reference coarsening and refining (§6.6) | **Bounded possible references:** a cluster has at most about `K` possible references. **Refining:** while a coarse possible reference is being refined by a multi-step scan, the barrier also writes the fine possible reference for every edge it covers. (Today possible references are unbounded and every scan runs in one transaction.) |
| Multi-step scans (§10.1) | **Scan lock:** no structure task moves objects into or out of a cluster with `scanning > 0`. |

---

# 5. How to add a mechanism

1. State its invariant here, before writing the code.
2. Make every transaction that touches the mechanism's keys preserve it, in the same transaction.
3. Add a check to `checkIntegrity` where the invariant can be checked mechanically, and a fuzzer operation that exercises it.
4. Run `node tools/sweep.js 1 1000` with several `maxSteps` values.
