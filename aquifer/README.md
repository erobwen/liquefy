# Aquifer

*A prototype.*

A JavaScript-first persistent object database with change-driven garbage
collection. It is the first piece of Liquefy's full stack reactivity: the storage under
[Deepwell](https://github.com/erobwen/liquefy/tree/main/deepwell#readme), the layer of persistent JavaScript objects (in progress), and
[Fountain](https://github.com/erobwen/liquefy/tree/main/fountain#readme), the server on top of that (in progress).

```console
npm install @liquefy/aquifer
```

Aquifer works with records: ids, fields, and strong and weak references. It
knows nothing of classes or reactivity, and does not depend on Cascade.

Objects are stored as plain JavaScript objects whose references to each other
are strong or weak (`ref`, `weak`). Anything that can't be reached from `ROOT`
is garbage. It is found incrementally, as references change, without scanning
the whole database:

- a spanning tree of reachable objects is kept up to date, together with
  every object's incoming references;
- cutting a tree edge makes the subtree under it unstable; that subtree is
  then checked for another way back to the tree, and whatever can't find one
  is reclaimed, cycles included;
- objects are grouped into regions, and regions into meta-regions, so that
  heavily shared objects and large subtrees stay cheap to collect. A whole
  region can be suspended, checked and reclaimed as one.

Stores: `MemoryStore`, and `LmdbStore` on [LMDB](https://github.com/kriszyp/lmdb-js).
`MemoryStore` comes from `@liquefy/aquifer`, which also loads in a browser;
`LmdbStore` from `@liquefy/aquifer/lmdb`.

## One server process to a database

A database is opened by one process at a time. Any number of users and tabs
connect to that one server; a second *server* opening the same database is
refused. Everything above the store assumes it is the only writer: Aquifer
resets its pins on open, Deepwell keeps the objects it has loaded in memory,
and Fountain its sessions.

- **A lock.** `LmdbStore` takes a lock as it opens: a file, `server.lock`,
  beside the database files, with the host, the process id and when it was
  taken. A second open, by another process or the same one, throws a
  `StoreLockError` that names them: "The database in data/db is open by the
  server on host build-7 (pid 4120) since 2026-12-08T10:42:00.000Z". The
  lock is given up on `close()`, and when the process exits normally.
- **A process that was killed** leaves its lock behind. The next open on the
  same host finds that process gone, takes the lock over, and warns. A lock
  from another host is never taken over, since whether that server is gone
  cannot be told from here: the error says which file to delete once it is
  known to be.
- **Network filesystems are refused.** LMDB's locking is not reliable on NFS,
  SMB or CIFS, Ceph, AFS, NCP, GPFS or Lustre, or on WSL's drives of Windows
  (`/mnt/c`, 9p), and neither is the lock file. Opening a database on one throws, unless
  `new LmdbStore(path, { networkDisk: true })`. It is told on Linux, by the
  filesystem's type, and on Windows, for a UNC path (`\\server\share`) or a
  drive Windows calls a network drive. On other systems nothing is refused.
  To tell beforehand, and keep the database elsewhere, an application asks
  `networkFilesystem(directory)` (from `@liquefy/aquifer/lmdb`: the kind of
  network filesystem, or null for a local one).
  The files an application owns (Deepwell's file root) may still be on a
  share: only the database must be local.

For many machines, run one server and let the others connect to it: as
clients, or as [worker clients](https://github.com/erobwen/liquefy/blob/main/fountain/documents/workers.md),
which may run elsewhere. Several servers on one database are the
[whitepaper's](https://github.com/erobwen/liquefy/blob/main/fountain/whitepaper.md) later design (8.7), not built.

A `tombstone(id, fields, isDead)` hook is asked as each record is reclaimed, and
what it returns is kept, in the same transaction, until it is cleared: how the
layer above releases what an object stood for outside the database, such as a
file, or takes it out of an index that holds it weakly. `isDead(other)` says
whether another object goes with it.
`db.tombstoneCount()` says how many wait. `db.pathTo(id)` gives the path of
strong references from ROOT that keeps an object alive, for debugging.

```console
npm test -w @liquefy/aquifer
```

[aquifer.visualizer](https://github.com/erobwen/liquefy/tree/main/aquifer.visualizer#readme) shows the collector step by step.

## For the layer above

Besides transactions over records, Aquifer offers what [Deepwell](https://github.com/erobwen/liquefy/tree/main/deepwell#readme)
needs from it:

- **Volatile roots:** `tx.pin(id)` keeps an object alive though nothing
  refers to it, until `tx.unpin(id)`, or until the database is opened again.
- **Commit numbers:** `tx.commit` and `db.lastCommit`, one per application
  transaction; `db.lastChanged(id)`, the commit that last changed an object.
- **`onReclaimed(ids)`:** called after a collector step that reclaimed objects
  has committed.
- **`db.collector.backlog()`:** how much collector work is pending, so that a
  caller that runs the collector in a ratio to its own work can tell when it
  falls behind.
- **`db.getMany(ids)`:** many objects in one read, as a Map from id to
  fields. This is the read that is meant to be able to wait, when a store
  on a slow disk or on another machine needs it to; today it answers at once.
- **`db.isDead(id)`:** whether an object is in a cohort that is being
  reclaimed, and is about to be deleted: reads give nothing for it already,
  a transaction can neither read nor write it, and `onReclaimed` comes when
  it is gone.
- **Content:** `tx.putContent(id, bytes)` keeps a `Uint8Array` beside an
  object's record, under a key of its own, and `db.content(id)` reads it.
  No read of the record brings it, the collector's included, and it is
  deleted in the transaction that deletes the record. Deepwell's blobs
  are kept this way.
- **`validateStore(store, { quiescent, trace })`:** `checkIntegrity` given as
  findings, `{ layer, rule, severity, message, ids }`, and a trace from the
  root over strong references: a reference to what is not stored is a lost
  object; with `quiescent`, the collector idle, what is stored and not
  reached is a leak. `finding(layer, rule, message, { severity, ids })` makes
  a finding, for the layers above, whose own validations add theirs.

## New in 0.4.0

One option has a new name: `flagCap` is `possibleReferenceCap`. An application that set it sets
it by the new name; the old one is ignored. A store made by an earlier version needs nothing done
to it: what was called an entry flag is called a possible reference, and is stored as before.

- Stale possible references are cleaned up. A possible reference from one region to another is
  checked again when an edge under it is removed, or its source is reclaimed or moved, and a
  background sweep verifies every one of them when the collector has nothing else to do
  (invariants G8 and G9). Before, one that was no longer true stayed, and kept its target's
  region from being reclaimed as early as it could be.
- `db.collector.backlog()` also gives `scrubs`, the regions whose possible references are to be
  checked (counted in `structureTasks`), and `sweep`, where the background sweep is.
- `PINS_FIELD`: the field of the root's record in which Aquifer keeps its pins, for a validator
  that compares the root's values with its own.
- `LmdbStore` has `commitTiming()`, what the commits cost since it was last asked (how many, what
  LMDB took for them, the longest, the transactions' own work, the records put and deleted), and
  `pages()`, the database's size in pages and LMDB's list of freed pages. For a log line that
  shows why commits are slow.

## New in 0.3.0

Nothing an application has must change.

- `validateStore` and `finding`, for Deepwell's and Fountain's validation.
- Every problem `checkIntegrity` reports begins with the rule it breaks: R1, T1, T2, T3, C1 and S2
  are named now too.

## New in 0.2.2

Nothing an application has must change.

- `tx.putContent(id, bytes)` and `db.content(id)`: bytes kept beside an object's record, read
  only when asked for, and reclaimed with the object (invariant R7). A store made by an earlier
  version needs nothing done to it.

## New in 0.2.1

Nothing an application has must change.

- `networkFilesystem(directory)` of `@liquefy/aquifer/disk` (Node only): the kind of network
  filesystem a directory is on, such as "nfs", "cifs" or "9p" (WSL's drives of Windows), or null
  for a local disk: what LmdbStore checks before opening a database. Deepwell's `files.watch`
  uses it to tell where a watch of the operating system's does not see every change.

## Upgrading from 0.1

- An `LmdbStore` locks its directory while it is open (`server.lock`). A second opening, by
  another process or the same one, throws a `StoreLockError` naming the first: close a store
  before opening it again, also in tests. A lock left by a process that was killed, on the same
  host, is taken over with a warning.
- A database on a network disk is refused. Move it to a local disk, or open it with
  `{ networkDisk: true }` if you have made sure only one process ever opens it.
- The `tombstone(id, fields, isDead)` hook is given a third argument, which a hook that does not
  need it ignores.

## Documents

- [persistent-garbage-collection.md](https://github.com/erobwen/liquefy/blob/main/aquifer/documents/persistent-garbage-collection.md) - the collector's design
- [invariants.md](https://github.com/erobwen/liquefy/blob/main/aquifer/documents/invariants.md) - what the store and the collector keep true
- [backlog.md](https://github.com/erobwen/liquefy/blob/main/aquifer/documents/backlog.md) - what is left to do
- [original-proposal.md](https://github.com/erobwen/liquefy/blob/main/aquifer/documents/original-proposal.md) - the proposal the design started from, moved here from the Fountain whitepaper
- [The Fountain whitepaper](https://github.com/erobwen/liquefy/blob/main/fountain/whitepaper.md) - the larger system this is part of
