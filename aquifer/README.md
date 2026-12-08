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

**One server per database.** An `LmdbStore` locks its directory while it is open
(`server.lock`, saying the host, the process and since when), and a second
opening, by any process, is refused, naming the first. A lock whose process is
gone, on the same host, is taken over with a warning (`warn`); one held on
another host never is. A database on a network disk (NFS, SMB/CIFS, 9p - on WSL,
the Windows drives - and others) is refused, as LMDB's locks and memory map are
not to be relied on there, unless opened with `{ networkDisk: true }`. Many
users and clients are served by the one server; more machines connect to it as
clients (Fountain's workers), not as servers of the same database.

A `tombstone(id, fields)` hook is asked as each record is reclaimed, and what it
returns is kept, in the same transaction, until it is cleared: how the layer
above releases what an object stood for outside the database, such as a file.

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

## Documents

- [persistent-garbage-collection.md](https://github.com/erobwen/liquefy/blob/main/aquifer/documents/persistent-garbage-collection.md) - the collector's design
- [invariants.md](https://github.com/erobwen/liquefy/blob/main/aquifer/documents/invariants.md) - what the store and the collector keep true
- [backlog.md](https://github.com/erobwen/liquefy/blob/main/aquifer/documents/backlog.md) - what is left to do
- [original-proposal.md](https://github.com/erobwen/liquefy/blob/main/aquifer/documents/original-proposal.md) - the proposal the design started from, moved here from the Fountain whitepaper
- [The Fountain whitepaper](https://github.com/erobwen/liquefy/blob/main/fountain/whitepaper.md) - the larger system this is part of
