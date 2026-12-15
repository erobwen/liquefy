# Plan: the inspector

Status: **steps 1 to 7 built** (2026-12-15), in [inspector/](../inspector/README.md), mounted in
the picture library: the explorer; the explorer and the editor as components for applications;
the system page and the class inspector, with references between classes as a second kind of
edge; the users page; validation; maintenance with the full validation (Fountain's
[maintenance.md](../fountain/documents/maintenance.md)); and standing alone, with making objects
of a class. Of
maintenance, not built: validation in bounded steps (each phase runs in one go), and a ready-made
blocking dialog in cascade.ui (the inspector's `maintenanceNotice` stands in). Of
page 2, the files' measures, the store's size and regions, "as another user", and following a
path of `whyAlive` in the explorer are not built yet. Of "What is checked", built are items 1 to 4
(`fountain.validate({ settle })`: the trace runs always, the check for leaks when settled), and
6 to 12: of 5, what `checkIntegrity` already checked (Y1, R7, R6); weak references may dangle
(R2), and a tombstone that nothing waits for is Deepwell's check of releases. Blobs' bytes are
read only with `bytes: true`. The rest is an idea. This document says what the inspector is, how it
fits the stack as it is today, what the stack lacks for it, and in what order to build it.

## What it is

A user interface onto a running Liquefy stack: the shared objects, the layers under them, the
users, and the health of it all. It has three uses, and they are the same code:

- **A debug and repair tool** in an application built on the stack. The administrator of the
  picture library has a button that only they see; it opens the inspector, where they browse the
  raw data, correct a fault, manage users, and see how the collector is doing.
- **A makeshift application.** Started alone on a machine, the inspector is a shared object
  database with a user interface: people sign in, make objects, edit them, remove them, and see
  each other's changes. With viewers and editors for kinds of objects plugged in, it can grow
  into a real application, or a desktop of sorts for shared data.
- **Placeholder components** in an application under development. A generic editor of any
  object, or a browser of any collection, stands in until the application has a view of its own:
  create, read, update and remove, driven by the data.

It has four pages:

1. **Objects**: the database from the persistent root, as an explorer and as a graph.
2. **System**: what Aquifer, Deepwell and Fountain know of themselves.
3. **Users**: adding, disabling and removing users.
4. **Validation**: freezing the system and checking that it is sound.

## The name, and where it lives

**`inspector/` at the top of the repository, published as `@liquefy/inspector`.** Not
`fountain.inspector`: it shows Aquifer and Deepwell as much as Fountain, and it is the tool of
the whole stack. Not `liquefy.inspector`: inside the repository and the npm scope, "liquefy" is
said already. `aquifer.visualizer` stays what it is, a teaching tool for the collector on
recorded scenarios; the inspector may take its graph view from it (see "The graph").

The package has three entries, so that an application takes only what it uses:

| Entry | Holds |
|---|---|
| `@liquefy/inspector/server` | the session mixin, the selector, the status objects, validation |
| `@liquefy/inspector` | the Cascade components, one by one and as a whole |
| `@liquefy/inspector/standalone` | a server and a page of its own, started from the command line |

## The inspector is an ordinary Fountain application

This is the main decision. The inspector follows [the guide](full-stack-guide.md) as any
application does: it reads shared objects through subscriptions, writes them as its user, and
calls methods of its session for what needs the server. It adds no HTTP route, no message type
and no polling. A status is a shared object; progress is a field.

Two reasons. It is then safe by construction: what a user sees and may change in the inspector
is what `canRead` and `canWrite` allow them, enforced by the server as for any client. And it is
the hardest test the stack has had: a generic client, of data it knows nothing of, finds every
place where the stack assumes an application that knows its model. What it finds missing is
listed under "What the stack lacks".

### Mounting it

A Fountain has one session class, so the inspector's remote methods are mixed into the
application's:

```javascript
import { inspectable, mountInspector } from "@liquefy/inspector/server";

class PictureSession extends inspectable(Session) {
    mayInspect() { return this.user === this.fountain.superUser; }   // the default
}

const fountain = createFountain({ well, Session: PictureSession, superUser });
mountInspector(fountain, { files });        // registers the selector, the classes, the status objects
```

In the browser, the application shows the whole inspector on a page of its own, or any part:

```javascript
import { inspector, objectEditor, objectExplorer } from "@liquefy/inspector";

inspector({ store })                                   // the four pages
objectEditor(store, project)                           // one object's fields, editable: a placeholder for a view not written yet
objectExplorer(store, { start: root.projects })
```

The mixin's methods are remote methods like any of the session class (user model M1), so each
asks `mayInspect()` itself, first. Their names begin with `inspect`, to stay clear of the
application's.

### Standing alone

```console
npx liquefy-inspector --db ./data/db --classes ./server.js --port 5200
```

opens a store, makes a Fountain whose session class is the inspector's own, and serves the page.
On a new directory this is the makeshift application.

It cannot be pointed at the database of a running application: a database is opened by one
process at a time (Aquifer's lock). **Against a live application, the inspector is mounted in
that application's server.** Standing alone on an application's data is for when its server is
stopped, and then it needs the application's classes (`--classes ./server.js`): without them
the collector cannot leave tombstones for classes that own directories, and would leak what they
own.

*Built* (`npm run inspector -- --db …`, the inspector's README): Deepwell cannot make even a stub
of an object whose class is not registered (C4), so a class it is not given gets a **stand-in**,
registered at the start under its name and stored version, after every record is read once. Its
objects load and edit field by field. There is no background work unless `--work` is given, and
not then while any class has a stand-in.

## Page 1: objects

### What a user starts from

- **The super user starts from the persistent root.** `inspectable` sets `session.inspectRoot`
  to `well.root` in `signedIn()`, for a session that may inspect.
- **Anyone else starts from their own session**: the fields the application set in
  `signedIn()` are their roots, as in the application itself. The inspector then shows exactly
  the part of the database that user can reach.

The root is a part (a classless object), and a part the server gave a session is open to its
writes (user model Z2.5). So the root is given to those who may inspect, and to no one else.

### One subscription for each open node

The inspector's selector is the empty table:

```javascript
fountain.registerSelector("inspect", {});
```

By the rules of [selections](../fountain/documents/selections.md), it selects the starting
object and its parts, and follows nothing else (C1, C2, C4). Every reference out of it arrives
as a stub: an identity and a class. That is exactly a closed node of a tree.

- Opening a node subscribes from it with `"inspect"`. Closing it releases the subscription.
- Overlapping subscriptions share their objects and are counted (M2), so the same object open
  at two places in the tree costs nothing more, and closing one leaves the other.
- A subscription starts only from what the session knows of (user model S1), which holds: a
  node can only be opened from an open node that refers to it.

One subscription that grows was the alternative. It would need a selector whose rules depend on
which nodes this client has open, which is view state on the server. A subscription per node
needs nothing new.

### What a node shows

A node is an object, shown through the loading wrapper, with its fields as rows:

- its class and identity; its state on this client: loaded, loading, a stub; which
  subscriptions hold it;
- each field with its value; a primitive or a date is edited in place, with
  `meta(object, field).saving` and `.error` shown on the row, as the guide asks of every view;
- a reference as a node that can be opened; an array as its elements;
- a field the user may not write as read-only. *Missing: a client cannot ask beforehand whether
  it may write. To begin with, every field is editable, and a refusal shows as the error.*

Kinds that need more than a list of fields:

- **An index** is not opened node by node. It is shown as a list that pages, through a live
  query that an inspector session method makes over it
  ([queries](../fountain/documents/queries.md)). The raw tree of its nodes is a view for the
  system page.
- **A blob** is shown by its type and size, and its bytes by `store.blobUrl(blob)` when the
  type is an image or text.
- **A Directory, an account, a token** and anything else that is server only never reaches a
  client, and shows as a stub of its class. The system page describes them (below).

### Changing things

- **Edit** a field: a plain write.
- **Remove**: take the reference out of the field or the array. There is no delete, here as
  anywhere. The inspector then says what became of the object: "still kept by ..." from
  `well.whyAlive`, or "will be reclaimed".
- **Create**: an object of a registered class, made on the client, where its constructor runs,
  and attached where the user points; `canCreate` decides. A classless object or an array needs
  no class at all, which is what the makeshift application lives on.
- **Refer**: a reference is set by picking another object: one "held in the hand" from
  elsewhere in the tree, as a clipboard of references. The session must know of it (Z4), which
  it does, having shown it.

The super user's writes are not asked about (U4). An inspector in the super user's hands can
break what the application's `canWrite` and session methods keep true. The page says so, and the
application's own validators (page 4) are how such a break is found.

### The graph

The same objects as a graph: an object held is a node, a reference an edge, a stub a faint node
that a click opens. The path by which the user opened things is the spanning tree, drawn as a
strict tree with the other references across it, as `aquifer.visualizer` does with fCoSE and
fixed positions ([the plan for a world visualizer](../reactive/docs/plan-world-visualizer.md)
says what was learnt). The explorer and the graph are two views of one state: what is open,
what is selected.

The graph view of `aquifer.visualizer` (`GraphView.js`, `treeLayout.js`) is moved to where both
can use it, or copied to begin with.

### Later: methods, and a console

- **Calling a method of an object.** The first version runs it in the browser, on the client's
  copy: the client store has the classes, the method's writes are sent as one transaction, and
  the server checks them as any. It needs nothing of the server. Arguments are literals, or
  objects picked as references are. What a method does differently on the server, it does not do
  here; the inspector lists a class's methods from its prototype.
- **Calling a session method**, the application's own: the same, through `store.session`.
- **A console in the page.** JavaScript runs in the browser, on the client's copies. What it
  writes goes to the server as an ordinary transaction, checked as any client's is. A
  command's writes are one transaction, all or nothing, as a Cascade transaction is already.
  A command that awaits is several transactions, one for each stretch between its awaits.
  *To check: how the client store groups writes around an `await`.* It can do what the user
  can do, no more, and needs nothing new of the server. In scope:
  `store`, `session`, `root`, and `$0`, the selected object. Some helpers, since the console
  sees only what the client holds:
  - `await open(object)` subscribes with `"inspect"` and waits until it is loaded. The
    subscription is the console's, released when the console is cleared or closed.
  - `await saved()` waits until the server has answered every pending write, and gives the
    refusals, with `meta(object, field).error` for each.
  - A command that reads a stub gets an object that is not loaded, as any view does. The
    console shows it as such, not as an empty object.

  Its limits follow from where it runs. It reaches only what the user may read. It never sees
  server-only objects. A loop over a large collection loads it all into the browser, so it
  pages through a live query instead.- **No console on the server.** Code sent to the server and run as the system breaks
  Fountain's rule that a client never sends code (selections N1). It would also skip every
  check the browser console keeps. What needs the server is a session method of the
  application's, or of the inspector's mixin, which the console calls like any other.

### Later: viewers and editors by kind

A registry, keyed by class name, that gives the component for an object: a compact one for a
row of the tree, and a full one for the selected object. The generic list of fields is the
default.

```javascript
inspector({ store, views: { Picture: { row: pictureRow, editor: pictureEditor } } })
```

It should go through Cascade's service locator, as platform components do, so that an
application, or a plugin loaded at run time, replaces a view without the inspector knowing. With
views for its kinds, an inspector standing alone is an application. What a plugin is, how it is
loaded, and whether views can be stored as shared objects themselves, is open, and close to
what Tabula does with its plugin locators.

## Page 2: the system

What the layers know of themselves, for the super user. None of it can be subscribed to as it
is: most of it is not objects, and what is, is server only. So the server keeps **status
objects**: volatile synchronized objects (never stored, as a session is) of the inspector's own
classes, which `mountInspector` makes and refreshes, a few times a second at most and only while
a session holds them. A client subscribes to them as to anything.

| Layer | Shown | From |
|---|---|---|
| Aquifer | the collector's backlog; cohorts and their states; deferred cuts; regions, meta-regions and their sizes; tombstones waiting; the last commit; the size of the database | `db.collector.backlog()`, `db.tombstoneCount()`, `db.lastCommit`, the store's keys |
| Deepwell | objects in memory; loads held and what they pin; releases waiting, under way, failed and given up; indexes, with size and whether they are rebuilding; migrations under way | `well.pendingReleases`, `well.hasReleases()`, the well's own tables |
| Files | each file root; the chosen paths and the object of each; moves not completed; what is in `.removed/` and `.unowned/`; a sweep on request: unowned, unchecked, missing | `root["Deepwell.files"]`, `files.sweep()` |
| Fountain | connections and sessions, with user, subscriptions and how many objects each holds; the scheduler; jobs queued and running; the table of applied transactions; the code version; turns of background work | `fountain.membershipsOf`, `scheduler.stats()`, the jobs index |

And three tools on it:

- **Why is this alive?** `well.whyAlive(object)` for any object, as a path that can be clicked
  through in the explorer. It answers "why is this folder still on disk?".
- **A record as it is stored**, for any identity, server-only classes included, as frozen plain
  data returned by a session method, with password hashes and token hashes left out.
- **As another user.** The explorer run for a session of a chosen user
  (`fountain.sessionFor(user)`): what do they hold, what may they read. Most questions about
  rights are this question.

[Background work](../fountain/documents/background.md) says of itself that nothing measures how
long turns take or how far behind the collector is. Those measures are built for this page,
in Fountain, and are the signals of distress that document asks for.

### The classes

The classes registered with Deepwell's model are what every record is read into and written
from. The class inspector shows them as a graph: a box for each registered class, and for each
class they extend that is not registered (`Synchronized`, `Index`, a session mixin), with an edge
from each class to the class it extends. Inheritance is single, so the graph is a tree, drawn
from left to right. The kinds are coloured: stored, index, server only, volatile, extended only.
The stack's own classes (`Fountain.*`, `Deepwell.*`, `Inspector.*`) can be left out, but for
those the application's extend.

A class clicked shows what it extends and what extends it, its flags (`serverOnly`, `volatile`,
`clients`, `weak`, the version it is registered at), the methods and accessors its prototype
defines, what the class itself defines (statics, with their values), and the fields its own
constructor sets, read from its source. A member clicked shows its source, as the engine gives
it (`Function.prototype.toString`); so does the whole class. The source is the server's, asked
for when shown: a client may not have the class at all, or have another version of it.

*Built*: references between classes as a second kind of edge, from a sample of the stored
records (`inspectClassReferences`): by a field, a list, a set, a map's values, a path through
parts, and an index's entries, weak or strong. Inheritance and references are each shown or
not; references alone are a diagram of the database's entities, laid out in layers.

Later: the fields as a description of the class rather than a reading of its source (what the
stack lacks, below); which classes have records, and how many; and calling a method from the
class's page (step 9).

Later: the collector drawn live, as `aquifer.visualizer` draws a recording, for a chosen part of
the database (its README, "Where it can go").

## Page 3: users

For whoever `mayCreateUsers()` allows. Fountain has the operations already; the page needs them
as session methods, and one thing more:

- **Add**: `session.createUser`, which exists and is remote.
- **Disable and enable, and set a password**: `fountain.disable`, `enable` and `setPassword`
  exist for server code. The mixin adds session methods that call them.
- **List**: users are ordinary objects, but the only index of them is of accounts, which is
  server only. Built: a session method pages through that index and gives plain rows, each
  naming its user by identity (a frozen value holds no reference). A snapshot, refreshed after
  each change; a live list needs an index of users in Fountain that a client may read.
- **Remove**: *not a deletion.* A user is referred to by what they own. Removing a user is:
  disable them, and forget their account, which frees the name. The user object stays for as
  long as anything refers to it, and the page shows what does. Built as
  `fountain.removeUser`, rule U7 of the user model.

Also shown for each user: their sessions and tokens (counts and times, never the hashes), and
their identities at login services.

## Page 4: validation

The collector, owned paths, secondary indexes, tombstones and releases are new, and are kept in
step with each other by several mechanisms across three layers. Each can be wrong, and a fault
shows late: a folder that never goes, an object that cannot be found. Validation checks, on a
live system, that everything that should agree does.

### The same checks the tests make

The full-stack simulation ends by checking exactly this (`fountain/src/test/simulation.js`):
the collector's metadata with `checkIntegrity`, stored against reachable with
`reachableFromRoot`, directories on disk against Directory objects. **Validation is those
checks, taken out of the test into the layers, each layer owning its own, and the simulation
then calls what the inspector calls.** One implementation, tested by the fuzzers every day,
is what makes its verdict on a live system worth believing.

```javascript
const report = await fountain.validate({ full: true, onProgress });   // also without any user interface
```

### Freezing

A full validation needs a system that does not move.

1. The super user starts it (`mayValidate()`), in the inspector or from server code.
2. Fountain enters **maintenance**: a state of its own, which is new. It stops taking up
   clients' messages, other than the calls of the inspector that started it. Messages wait in
   order, as they do while a password is hashed; nothing is refused, and nothing is lost.
3. Every client is told through a shared object, not a message: a volatile `system` object that
   every session refers to, with `state: "validating"`, the phase, the progress, and who
   started it. The client store shows it as `store.system`, and cascade.ui has the dialog over
   everything that cannot be closed. An application without cascade.ui shows its own.
4. Jobs: no new one is started. Those running are given a time to finish, then cancelled; they
   are queued again afterwards, as after a restart, which handlers must bear already. Worker
   clients are clients, and wait.
5. Background work stops. Validation drives the collector itself.
6. It ends by itself when the checks are done, or when the super user stops it, and then the
   waiting messages are taken up. **Nobody else can stop it.** If the administrator's
   connection is lost, it runs to its end and the system resumes. Maintenance is not stored:
   a server that restarts comes up running.

Validation runs in bounded steps like everything else (guide 2.7), or the administrator's own
connection would freeze with the rest, and stopping would not be possible.

### What is checked

**Aquifer.**

1. `checkIntegrity(store)` first, on the state as it was found: the collector's metadata in the
   middle of its work.
2. The collector is run until it is idle, with deferred cuts taken up, and releases until none
   wait (`well.workUntilIdle()`, `well.releaseAll()`, in rounds, as the simulation does).
   That it gets there is a check in itself: a collector that never becomes idle is a finding.
3. `checkIntegrity(store, { quiescent: true })`.
4. **A conventional mark and sweep** (optional, since it reads everything): a full trace over
   strong references from the root and the pins, against the object records. Stored and not
   reached is a **leak** the collector missed. Reached and not stored is a **lost object**: a
   dangling reference. An object reached only through a pin is reported as "held by a load
   only", which is not a fault.
5. What [invariants.md](../aquifer/documents/invariants.md) states and `checkIntegrity` does not
   check yet: the edge index against the records (Y1), content with no record (R7), weak
   references to what is gone, tombstones that nothing waits for.

**Deepwell.**

6. Every record decodes: its class is registered, its version is one the class knows, its
   values are what the data model allows.
7. Every index: `index.check()`, which exists; and each member's own note of the indexes it is
   in against the indexes. For a secondary index, no entry for a reclaimed member.
8. Objects in memory against their records: what is loaded encodes to what is stored.
9. Files, for each root: every Directory object has its directory, and every directory an
   object. Since everything is read anyway, the fresh names that a sweep must leave as
   `unchecked` are checked too. One object for each chosen path, and an entry for each. No move
   left half done, nothing in `.removing-*`, nothing in `.removed/` past its grace period.
10. Blobs: content for each, of the size and hash its record says (optional: it reads every
    byte).

**Fountain.**

11. Accounts and users agree, names are unique (U5); the indexes of tokens agree with each
    other; the queue of jobs with the jobs' own states; the tables of applied transactions with
    each other.
12. For each session, each subscription's selection computed from nothing
    (`fountain.recomputeSelection`) against the one kept incrementally (selections R1), and
    what Fountain keeps of what the session holds and knows of (user model S5) against that.
13. Later: each connected client sends a hash of every record it holds, compared with
    `fountain.clientView` (observation D9, on a live system). It needs a message of the
    protocol.

**The application.**

14. Its own checks, of two kinds. A class may have `validate(report)`, called for each of its
    objects as the pass comes to it: an album whose count is not the number of its pictures.
    And `fountain.registerValidator(name, steps)` for what spans the model. Both read only, and
    in bounded steps.

### The report, and repairs

A finding has a layer, the invariant it breaks by its name in that layer's document, the
identities and paths involved, and a severity. In the inspector each links to the object in the
explorer. The report is a volatile shared object while it is made, and is written as a file
beside the database when done: it is not stored in the database it is about.

**Validation changes nothing but what the collector would have done anyway.** A repair is a
separate act, chosen by the super user for a finding, after a backup. To begin with, only the
repairs the layers already have: `index.rebuild()`, `files.sweep({ act: "aside" })`, letting go
of the objects of missing directories. Reclaiming a leak, or mending the collector's metadata,
comes when a real case has shown what is safe.

### More that validation could do

- **A scrub while running.** The checks that hold in the middle of the collector's work, done a
  region or an index at a time in background turns, with no freeze. It finds most faults early,
  and the frozen validation becomes the rare, thorough one.
- **Validating a copy.** A snapshot of the LMDB files, validated by another process: everything
  under "Aquifer" and most of "Deepwell", with no freeze at all. Not the disk, the memory or
  the sessions, which have moved on.
- **After a restore from a backup**, a validation is what says which directories on disk are
  newer than the database.
- **In the tests**: every example application's test suite ends with `fountain.validate()`.

## What the stack lacks

Found while planning; each is work in a layer, not in the inspector.

| Lacking | Where | Needed for |
|---|---|---|
| A client holding objects of classes it has no code for (or `PlainClient` under the components) | client store | standing alone on data of unknown classes |
| Asking whether a write would be allowed | Fountain, client store | read-only fields shown as such |
| An index of users a client may read (`removeUser` is built: U7) | Fountain | a live list on page 3 |
| Measures of background work, memory and the collector | Fountain, Deepwell, Aquifer | page 2 |
| A description of a class: its fields, its methods | Deepwell's data model | creating objects, calling methods |
| ~~Maintenance: holding clients' messages; `store.system`~~ built: maintenance.md | Fountain, protocol, client store | page 4 |
| `checkIntegrity` and the trace in bounded steps, and without every identity in memory | Aquifer | page 4 on a large database |
| The checks of the simulation as functions of the layers | all three | page 4 |
| A loading wrapper and a blocking dialog ready made | cascade.ui | all pages |

## Order

1. **The explorer, read and write, mounted in the picture library.** The mixin, the `"inspect"`
   selector, the tree, editing fields, removing and referring. It settles the mounting and what
   a generic client needs of the client store.
2. **`objectEditor` and `objectExplorer` as components** for applications, with the loading
   wrapper.
3. **The system page**, with status objects, the measures in the layers, `whyAlive`, and the
   stored record of any identity; and **the class inspector**.
4. **Users.**
5. **Validation without freezing**: `fountain.validate()` from the simulation's checks, run by
   the tests, and by the inspector on a quiet server.
6. **Maintenance, and the full validation** with its dialog on every client.
7. **Standing alone**, with creating objects: the makeshift application.
8. **The graph.**
9. Methods and the console in the page; views by kind and plugins; the scrub; validating a copy.

Steps 1 to 3 are a debug tool that is useful at once. Step 5 is worth doing early whatever
becomes of the rest: it is small, and it is what tells us our algorithms are sound.

## Open

- Whether the inspector's page is served by the application's own build, or prebuilt by the
  package and served at a path (`serveInspector(fountain, { server, path })`). The second needs
  the application's classes in a page the application did not build.
- How a session that may inspect is kept from being a risk on a server that people reach from
  outside: the stack is not yet for the open internet, and the inspector less so. Mounted only
  when asked for; the super user only by default; perhaps loopback only unless said otherwise.
- Whether the root should be a part that is open to whoever is given it, or have a class with a
  `canWrite`.
- What clients may do while frozen. Here they wait, and their own writes show as saving. Reading
  what they hold already would be harmless, and the dialog forbids it only for clarity.
- How long a full validation of a large database takes, and whether the mark and sweep must
  keep its marks in the store to bound its memory.
- Whether the status objects, the measures and the validators belong in the layers themselves
  (`@liquefy/fountain/status`), with the inspector only showing them. Probably yes: a server
  without the inspector wants the same numbers in its log.
- Undo in the inspector: a removal is one write, and until the collector has come, putting the
  reference back restores everything. A history of the inspector's own writes would make repairs
  far less frightening.
