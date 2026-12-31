# Deepwell

*In progress - the data model, objects over Aquifer's records, loading and unloading, selectors as local rules, checks before writes, volatile objects, migrations, and indexes, also with keys that read other objects, are implemented.*

Deepwell makes persistent JavaScript objects out of
[Aquifer](https://github.com/erobwen/liquefy/tree/main/aquifer#readme)'s records: objects that server code loads, reads
and writes like any others, and that are stored without the application saying
so.

It is the middle of Liquefy's three layers for full stack reactivity:

- [Aquifer](https://github.com/erobwen/liquefy/tree/main/aquifer#readme) stores records, runs transactions, and collects
  garbage. It knows nothing of classes or reactivity.
- **Deepwell** turns records into objects: instances of registered classes,
  one per identity, observable through
  [@liquefy/reactive](https://github.com/erobwen/liquefy/tree/main/reactive#readme).
- [Fountain](https://github.com/erobwen/liquefy/tree/main/fountain#readme) adds users, sessions, security, and clients
  that stay in sync over WebSockets.

Deepwell can be used on its own, by an application with no clients: a
server-side tool, a desktop application, a single-user editor that keeps its
documents as objects.

```console
npm install @liquefy/deepwell @liquefy/aquifer @liquefy/reactive
```

@liquefy/reactive is a peer dependency, so that the objects share one reactive
world with the rest of the application. `LmdbStore` comes from
`@liquefy/aquifer/lmdb`.

```javascript
const well = open({ store: new LmdbStore("./data"), classes: { Document, Chapter } });

load(well.root, selectLibrary, () => {
    // Everything the selector selects is in memory here, and stays there
    // for as long as the load is held.
    for (const document of well.root.documents) {
        document.title = document.title.trim();   // stored at the end of the transaction
    }
});
```

- **Persistence by reachability.** An object becomes persistent when a
  persistent object refers to it, and is garbage when it can no longer be
  reached from the root. Nothing is saved or deleted by calling a method.
- **Explicit loading.** `load` names a starting object and a selector, and
  holds what the selector selects in memory, following the graph as it
  changes. It is to a server what `subscribe` is to a Fountain client.
- **Classes and migrations.** Classes are registered by name, constructors run
  once, and objects of older versions are migrated when they are loaded.
- **Indexes as ordinary objects**, kept up to date by persistent repeaters:
  pure computations, such as an index key, whose dependencies are stored, so
  that they are evaluated again when something they read changes, also after a
  restart.

## What exists

**Objects over records** (`src/well.js`): open a store, and its root is an
object like any other. What a stored object comes to refer to is stored with
it; a reference is loaded when it is first read; each Cascade transaction is
written as one Aquifer transaction. `load(start, selector, action)` holds a
selection in memory, and keeps Aquifer from reclaiming it, until it is released; what
nothing holds is unloaded, and read from its record again when needed. A
selector is a function that fills the whole selection, or a table of local
rules by class name, `{ Node: (node, selection) => selection.add(node.left, node.right) }`,
which is applied in rounds, with one read of the store for each level, and
which also works when the store has to wait for a read.
`well.checkWrites(check)` sees every write before it is made, and can refuse
it; `well.atomic(action)` is a transaction that is made whole or not at all; `well.volatile(object)` makes an object that is synchronized but never
stored. A class with `static version` and `static migrations` has its older
objects migrated as they are loaded, each in a transaction of its own;
`well.completeMigrations()` finishes the rest in the background.

An object can own something outside the store. A class with a static
`release(fields, well)` has it called, in the background, for each of its
objects that the collector reclaims; what is left to release survives a crash.
`@liquefy/deepwell/files` has `Directory`, on that: an object that owns a
directory under a root of the store's, deleted when the object is reclaimed
([design](https://github.com/erobwen/liquefy/blob/main/deepwell/documents/design.md), section 9.5). A directory has a fresh name, never
given twice, or a chosen one (`files.claim(parent, "to-gif")`), which has one
object that all its owners share, and is found again, with what is in it, by a
claim made before its directory is deleted. A tree on disk is taken over with
`files.adopt`, a claimed directory is renamed or moved with `files.rename` and
`files.move`, a grace period keeps released directories in `.removed/` for a
while, `files.sweep()` reports what lies under the root that nothing owns, and
`files.watch(onChange)` reports what changes there, by the server or by anyone else.
`well.pendingReleases` counts what is waiting to be released, and
`well.whyAlive(object)` says what keeps an object alive.

Binary data that is more than a small value is a blob: `Blob`, of
`@liquefy/deepwell/blobs`. `new Blob(bytes, { type })` is an object with a
`type`, a `size` and a `hash`, whose bytes are kept in the database beside
its record, and read only by `blob.bytes()`. It is stored when something
refers to it, and collected, with its bytes, when nothing does
([design](https://github.com/erobwen/liquefy/blob/main/deepwell/documents/design.md), section 9.6). It holds up to `Blob.limit`, 1 MiB.

**Indexes** (`src/indexes.js`, specified in [documents/indexes.md](https://github.com/erobwen/liquefy/blob/main/deepwell/documents/indexes.md)):
a class that extends `Index` and defines `keyOf(member)` is a B-tree of
persistent objects. `index.add(product)` files a member under its key; a write
to the member that changes its key moves it, in the same transaction;
`index.members({ from: 10, to: 20 })` and `index.keys(...)` answer ranges in
key order, reading one node for each level of the tree. A key may read other
objects, such as `product.price * product.currency.rate`: a write to the
currency moves the products whose keys read it, in the same transaction if
they are few, and in the background, with the index saying it is stale, if
they are many. An index keeps its members, as the primary collection of them;
one whose class says `static weak = true` is a secondary index, which orders
objects that something else keeps, and lets go of a member that is reclaimed.

```javascript
import { MemoryStore } from "@liquefy/aquifer";
import { open, transaction, Synchronized, synchronized } from "@liquefy/deepwell";

class Document extends Synchronized { title = "Untitled"; }

const well = open({ store: new MemoryStore(), classes: { Document } });
transaction(() => {
    well.root.documents = synchronized([]);
    well.root.documents.push(new Document());   // stored: reachable from the root
});
```

**The data model** ([specification](https://github.com/erobwen/liquefy/blob/main/deepwell/documents/data-model.md), `src/dataModel.js`),
which Fountain's clients share, and which loads without Aquifer as
`@liquefy/deepwell/dataModel`: `Synchronized` and `synchronized()`, the
check on what a field may hold, the registry of classes, weak references, and
the encoding of values and records.

```console
npm test -w @liquefy/deepwell
```

## New in 0.4.0

Deepwell 0.4 takes Aquifer 0.4: an application that lists `@liquefy/aquifer` itself, for
`LmdbStore`, raises its range to `^0.4.0` too. Nothing else an application has must change.

- A selection whose rules stop at one object after another is no longer walked whole for each.
  A slice of a gradual load reads what stopped its rules and applies them again until none is
  stopped, and a whole walk reads what is missing and goes on from what lacked it. Before, a
  large selection over objects that were not in memory was walked from its start once for each
  of them, in one turn (54,620 objects walked 102 times, 20 seconds; now 1.1 at the longest).
- Decoding frozen values no longer slows down as more of them are in memory. A decoded value is
  noted as checked itself, not each object and array inside it (a hundred records took 5.5
  seconds at first and over 49 for the third hundred; now 2.5 throughout). A part of a decoded
  value written to a field of its own is checked then.
- `onWholeWalk`, an option of `open` and a property of the well that may be set later: called
  for each whole walk of a load's selection after its first, with why (`{ why, object, needs,
  rules, start, size, ms }`): the rule or filter that was stopped and at what, or what could not
  be read at once. For finding the rule that makes a server slow.
- `validate` leaves Aquifer's pins out of the root's values: a store in which a load held what
  nothing else referred to was reported as wrong.

## New in 0.3.4

Nothing an application has must change.

- A release that ends after the well is closed (a server stopping while a directory is being
  deleted) no longer clears its tombstone in the closed store. The tombstone stays, as after a
  crash, and the release runs again at the next start, which does no harm to what is gone.

## New in 0.3.3

Nothing an application has must change.

- A selection is no longer walked whole when a filter answers otherwise, or when a rule adds an
  object that is not in memory. A member its filter excludes leaves with what only it selected,
  an object let through joins if a member selects it, and what is not in memory is read and
  walked from the member that selects it. Each write a flush step makes settles the
  selections, so a step that wrote to thousands of objects walked each selection once for
  each (minutes, for a few thousand). When selections settle is as before.

## New in 0.3.2

Nothing an application has must change.

- A file root with a grace period no longer reads `.removed/` for each claim of a chosen path.
  It keeps the names there in memory, read when the file root is given and at each purge, so
  an import that claims thousands of paths does not read the folder once for each. A directory
  moved into `.removed/` by hand is brought back by a claim only after the next purge (the
  timer's, or `files.purge()`).

## New in 0.3.1

Nothing an application has must change.

- A file root with a grace period no longer purges `.removed/` after each release. Purging
  reads all of `.removed/`, which holds a grace period's releases, so a collection that
  released many directories read it once for each, and held the server meanwhile (minutes, on
  a network disk). What has waited past its grace period is deleted by the file root's timer,
  at most an hour later, or when the application calls `files.purge()`.

## New in 0.3.0

Nothing an application has must change. It takes Aquifer 0.3, for `validateStore`.

- **`validateWell(well, { quiescent, trace })`**: Aquifer's `validateStore`, and then what
  Deepwell keeps: each record's class is registered, at a version the class knows (an older one
  with no migration under way is a warning); every index checks itself (`index.check()`); and
  each record's values are ones the data model allows; each member's note of its indexes
  against what they hold (M1, from the member's side); the objects in memory against their
  records (`memory: false` leaves it out); each tombstone waits for a release that a registered
  class gives, and releases that keep failing; migrations that failed; and each validator added.
  Gives `{ findings, counts }`, each finding `{ layer, rule, severity, message, ids }`.
  Fountain's `fountain.validate()` is built on it.
- `addWellValidator(name, check)`: a check that `validateWell` runs for every well,
  `check(well, { quiescent, records, bytes })`. Blobs add one: each has its content beside its
  record, and with `bytes: true`, of the size and hash the record says.
- `well.addValidator(name, check)`: a check of a part of the well's, run by `validateWell`; it
  gives a function that removes it. Each file root adds one: its directories against the
  Directory objects (a directory of a fresh name that no object owns is an error), a sweep,
  moves that could not be completed, and what is left in `.unowned/`, in `.removed/` past its
  grace period, and in `.removing-*`.

## New in 0.2.3

Nothing an application has must change. It takes Aquifer 0.2.2.

- `Blob`, of `@liquefy/deepwell/blobs` (Node only): binary data as an object. Its record holds
  its `type`, `size` and `hash`; its bytes are kept beside the record, in the database, so that
  loading it, selecting it and collecting around it cost a few fields. `new Blob(bytes, { type })`,
  `await Blob.fromFile(path, { type })`, `blob.bytes()`. For a thumbnail or a cover, up to
  `Blob.limit` (1 MiB); an application's own blob classes extend it
  ([design](https://github.com/erobwen/liquefy/blob/main/deepwell/documents/design.md), section 9.6).
- `well.content(object)`, and `giveContent(object, bytes)` of `src/well.js`: what `Blob` is made of.
- Fixed: a selection rule applied again in a growing load, that stopped at a second object not
  yet in memory, waited for it for good, and its selection stayed short (writes to what it left
  out were refused as missing). The load now walks the whole selection again once that object
  has arrived.

## New in 0.2.2

Nothing an application has must change. It takes Aquifer 0.2.1.

- `files.watch(onChange, { consider, mode, debounce, interval })` watches a file root's tree
  for changes made by anyone - copied in or deleted by hand, unzipped, written by another
  program - and reports `{ added, changed, removed, missing }` a batch at a time, as paths
  relative to the root. It takes the operating system's events where they are reliable, and
  reads the whole tree every `interval` on a network disk, or when the watch fails
  ([design](https://github.com/erobwen/liquefy/blob/main/deepwell/documents/design.md), section 9.5, "Watching"). It stops when the store is closed.
- `well.whenClosed(listener)`: for what runs beside a store and stops with it.

## New in 0.2.1

Nothing an application has must change.

- A store may have several file roots, each by a name of the application's:
  `fileRoot(well, directory, { name })`, for a work directory on another disk, say. A Directory
  belongs to the root it was made under, and its release waits while that root is not given.
- `files.sweep()` also reports `missing`: the chosen paths an object stands for whose directory
  is gone from the disk.
- A class's static `canRelease(well, fields)` is asked of each tombstone, with its fields.

## Upgrading from 0.1

Deepwell 0.2 takes Aquifer 0.2, and its lock: see Aquifer's README.

- A Directory's release waits until the store has its file root, whatever order a server starts
  in, and one that fails `releaseAttempts` times (10) is given up: its folder is moved to
  `.unowned/` under the root, where a person decides, and `releaseNext()` rejects, saying so.
- Claimed names may now be what people type: letters of any language, spaces, punctuation. Names
  that were refused before are still refused if Windows refuses them.
- `files.sweep()` looks in every claimed directory too, and reports paths relative to the root,
  such as `book/stray`. Pass `consider(path)` to leave an application's own folders out.
- Indexes keep their members, as before. An index that only orders objects kept elsewhere can now
  say `static weak = true`, a secondary index ([indexes](https://github.com/erobwen/liquefy/blob/main/deepwell/documents/indexes.md), section 9). An index made weak keeps the members
  it holds strongly until `rebuild()`.

## Documents

- [design.md](https://github.com/erobwen/liquefy/blob/main/deepwell/documents/design.md) - what Deepwell is for, loading and
  unloading, transactions, observation, indexes and persistent repeaters,
  migration, and what it asks of Aquifer and offers Fountain
- [data-model.md](https://github.com/erobwen/liquefy/blob/main/deepwell/documents/data-model.md) - the specification of what a
  persistent object is, which values its fields can hold, and how they are
  stored and sent, with invariants
- [indexes.md](https://github.com/erobwen/liquefy/blob/main/deepwell/documents/indexes.md) - the specification of indexes: keys,
  the tree, what a member knows of its indexes, and when a key is evaluated
  again, with invariants
- [The Fountain whitepaper](https://github.com/erobwen/liquefy/blob/main/fountain/whitepaper.md) - the larger system
  this is part of
