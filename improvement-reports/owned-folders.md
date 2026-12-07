# Objects that own folders: a conversion tree

## What the studio needs

The studio's work directory becomes:

```
<work>/
  db/                        the LMDB database (Aquifer)
  trees/                     the conversion trees: one folder per node
    local/                   a store
      my-book/               an item: its original (book.epub)
        to-wpf/              a conversion of it: book.wpf, steps/, debug/
          to-pef/            a conversion of that
          to-pef-2/          the same, made again with other settings
```

- **Each folder belongs to one or more objects** in the database (an `Item`, a `Node`; a batch run's result may refer
  to it too). When the last reference goes, the **collector** (not the app) deletes the folder.
- **The folders are real and readable:** names a person understands, in the tree's shape. People open them in
  Explorer, and the PHP converters read and write inside them. Liquefy doesn't need to know what files are inside a
  folder, only that the folder is owned.
- Trees are large: tens of thousands of nodes, some of them gigabytes.

## What liquefy does today: most of this exists

`@liquefy/deepwell/files` (`deepwell/src/files.js`, spec `deepwell/documents/design.md` §9.5) already has the model:

- `fileRoot(well, directory)` sets the root.
- `claim(parent, name)` gives the one `Directory` object for a chosen, readable path. Nested claims are supported,
  and the child keeps its parent alive. Claiming a path again gives the same object, even one already unreachable,
  which rescues it.
- `inside(parent, label)` gives a fresh-named subfolder, and `directory(label)` a fresh-named folder.
- `pathOf(dir)` gives the path, and `ensure(dir)` makes the folder (`mkdir -p`).
- `Directory.release` runs from the collector's tombstone (`deepwell/src/well.js:1238-1298`) by way of `startWork`.
  It checks once more whether a new claim wants the path, moves the folder aside to `.removing-*`, then deletes it.
  A crash in between is cleaned up at the next start.

fountain.pictures uses exactly this for originals and conversions (`fountain.pictures/server.js:110`, `:559`,
`:631`). So the studio's tree is `claim(parentNode.folder, "to-pef-2")` all the way down.

## Gaps, for the studio

### 1. Taking over an existing tree

The studio already has stores with thousands of items and their conversions on disk. On first start it must adopt
them: claim every node folder, nested, in transactions of reasonable size, without making a folder or deleting one.
`claim` must be called "in a transaction that stores it", one at a time.

**Proposal:**

- `files.adopt(parent, name)`: claim a path that must already exist. It refuses if the path is missing.
- A note in the design on doing this for many folders: batches of N per transaction, resumable if interrupted.

### 2. Folders nobody owns: an orphan sweep, reporting first

`ensure` can make a folder whose transaction then never commits (design §9.5 "Not done"). A person can also copy a
folder into `trees/` by hand, or the PHP can leave something beside a node. Today nothing notices. For a folder
people browse, **silent deletion of what nobody claimed is wrong**, but silence is wrong too.

**Proposal:** `files.sweep({ act: "report" | "aside" })` walks the root against the registry of claimed paths.

- `report` lists unowned top-level folders.
- `aside` moves them to `.unowned/` (never deletes).

Only folders are checked, at the depth of claimed paths. Files inside an owned folder are the folder's business.

### 3. A grace period before a folder goes

Deleting a conversion that took an hour to make is easy to regret. The studio wants "deleted, but restorable for
some days". Aquifer has timed holds (`tx.hold(id, { milliseconds })`, `aquifer/src/Database.js:420-426`), but Deepwell
doesn't expose them, and `REMOVE_DELAY` in fountain.pictures is only a benchmark knob for a slow disk.

**Proposal**, either of:

- `fileRoot(well, dir, { grace: 7 * 24 * 3600e3 })`: release moves the folder to `.removed/<date>-<name>`, and a
  later `startWork` step deletes it after the grace period. Restoring is then a re-claim of the original path,
  which finds the folder in `.removed/` (worth specifying).
- `hold(object, { milliseconds })` in Deepwell, used by the app when it drops the last reference.

The first keeps it inside `files` and is simpler for apps.

### 4. Renaming and moving

People rename items, and a node can be made a sibling elsewhere. Today a claimed path is fixed.

**Proposal:** `files.rename(dir, newName)` and `files.move(dir, newParent, name?)`. The registry changes in the
transaction, and the rename on disk happens right after commit. Since the path is computed (`pathOf`), objects
referring to the `Directory` follow it. Specify what happens to a crash between commit and rename: a recorded intent,
completed at the next `fileRoot`.

### 5. Indexes keep their members alive

Indexes hold members strongly (`deepwell/documents/indexes.md` M3; weak members not built, `:242`). The studio will
index nodes by item, by format and by tag. So deleting a node means removing it from every index **and** dropping the
references, or the folder never goes.

**Proposal:**

- Weakly held index members (planned), **or** an index option `{ owns: false }`.
- And for debugging: `well.whyAlive(object)`, the path from the root that keeps it, which also answers "why is this
  folder still on disk?".

### 6. Order at start, and pending work visible

- `Directory.release` throws if `fileRoot` hasn't been called yet (`files.js:72`), then retries. Make the order
  impossible to get wrong: `open({ store, files: { root } })`, or have `startWork` refuse to start without it.
- A release that always fails retries forever. Add a give-up after N attempts that moves the folder aside and logs.
- Expose a count of pending releases (`well.pendingReleases`) for the status box ("deleting 3 folders…").

### 7. Paths outside the root: read, never own

A store may read a **source directory** elsewhere, often a share of a customer's books, read-only. The studio refers
to those files by path and must never delete them. That works today with plain strings. A note in the design that
`files` is only for what the app owns would prevent misuse.

## Tests that would show it done

- Adopting 10 000 existing nested folders makes no folder and deletes none. Interrupted halfway, it resumes.
- `sweep({ act: "report" })` lists a hand-made folder. `aside` moves it, and claimed folders are untouched.
- With `grace`, a released folder is in `.removed/`. Re-claiming its path in the grace period brings it back, and
  after the grace period it is gone.
- `rename` with a crash right after commit is completed at the next start.
- A node dropped from an `{ owns: false }` index and from its parent is collected, and its folder released.
- `whyAlive` names the index that still holds a node.
