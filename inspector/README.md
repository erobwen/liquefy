# Inspector

*Steps 1 to 6 of [the plan](../documents/plan-inspector.md): the explorer; the explorer and the
editor as components for applications; the system page and the class inspector; the users
page; validation; and the full validation, in maintenance. Not published yet.*

The inspector of a Liquefy stack: browse and edit the shared objects of a running application,
from the persistent root, in the application's own page. It is an ordinary Fountain client. It
adds no route and no message type, and what a user sees and changes in it is what `canRead` and
`canWrite` allow them, enforced by the server.

## Mounting it

On the server, the session class is made inspectable, and the inspector's selector is registered:

```javascript
import { inspectable, mountInspector } from "@liquefy/inspector/server";

class AppSession extends inspectable(Session) {
    mayInspect() { return this.user === this.fountain.superUser; }   // the default: override to allow others
}
const fountain = createFountain({ well, Session: AppSession, superUser, ... });
mountInspector(fountain);
```

In the browser, on the application's client store:

```javascript
import { objectExplorer, systemPage, classInspector, usersPage, validationPage, inspectionOf, registerInspector } from "@liquefy/inspector";

registerInspector(store);                         // the inspector's classes: before the store connects
export const inspection = inspectionOf(store);   // once, at the top of a module
inspection.state.inspecting;                      // whether to show the inspector: observable
objectExplorer(store)                             // the explorer, as a component
systemPage(store)                                 // the system, as the server's layers measure it
classInspector(store)                             // the server's classes, as a tree
usersPage(store)                                  // the users, for who may create them
validationPage(store)                             // every layer checked against itself
maintenanceNotice(store)                          // over the page while the server is in maintenance
```

The inspection is the inspector's state for a store, one for each store. It follows the
store's session with a repeater of its own, which no component owns: it can be made anywhere.

`registerInspector` registers the class of the system page's status object. A client with a
class its server does not have is refused, so it is for a store whose server imports
`@liquefy/inspector/server`, which registers the class there. The explorer and the editor do not
need it.

## Components for applications

The explorer and the editor work on any object the client knows of, for any user, as
placeholders in an application under development: a view of an object that has no view of its
own yet, with every field editable.

```javascript
import { objectEditor, objectExplorer, loading } from "@liquefy/inspector";

objectEditor(store, project)                                   // one object's fields, as a form
objectEditor(store, card, { fields: ["text", "colour"],        // only these, in this order
                           onOpen: (other) => show(other) })  // a reference is a link
objectExplorer(store, { start: project, label: "project" })    // a tree from any object
loading(store, object, () => view(object), { height: 40 })     // the loading wrapper (guide, 2.3)
```

- **Each holds what it shows, and lets go when it goes.** The editor subscribes to its object
  with the selector `"inspect"` while it is shown, so it needs no subscription of the
  application's; `subscribe: false` turns that off, for an object the application holds itself.
  In the explorer, each open node holds its subscription, and lets go when the node is closed,
  when what is above it is closed, when the field that referred to it is removed, by anyone,
  and when the explorer leaves the page.
- **The server needs `mountInspector`**, for the selector. A user who may not inspect cannot call
  the inspector's methods, and reads through the selector only what `canRead` allows them.
- **The editor** edits values in place, and parts (arrays and objects without a class) inside it.
  A reference to an object of a class is a link, which `onOpen` follows. `readOnly: true` shows
  without editing; `title` replaces the class name at the top. Its object must be one the
  session knows of: when the server refuses the subscription, the editor says so.
- **The reference in the hand** is the store's: held in one explorer or editor, it can be put in
  a field of another.
- **`loading`** is the loading wrapper the guide asks every view to use: the view when the
  object is here, a placeholder of a size until then. It belongs in cascade.ui in the end.

## What it does

- **Where it starts.** A session that may inspect starts from the persistent root. Anyone else
  starts from their own session, and sees what the application gives them.
- **A node is a place in the tree.** Closed, a reference is a stub. Opening it subscribes from it
  with the selector `"inspect"`, which selects the object and its parts and nothing more. Closing
  it releases that subscription, and those of the nodes opened under it. The same object open at
  two places costs one copy: overlapping subscriptions share their objects.
- **Editing** a field in place, **adding** a field or an element (a JSON literal, or else text;
  an empty object or array; the reference held in the hand), and **removing** one. Each is a
  plain write, which the server checks as any client's. A refusal shows on the field.
- **Nothing is deleted.** Removing takes a reference out. After removing a reference, the
  explorer asks the server what still keeps the object (`well.whyAlive`): another field, an index,
  only a subscription, or nothing, in which case the collector reclaims it.
- **Holding a reference** ("hold"), to put it in another field: an object referred to from two
  places.
- **Indexes** are listed through a live query, a page at a time, with their keys.
- **Classes the page does not have**, such as the server's indexes, are shown by the name the
  server gives them (`store.classNameOf`). Server-only objects are shown as stubs that cannot be
  opened.

The super user's writes are not asked about (Fountain's user model, U4). In the super user's
hands, the inspector can break what the application's `canWrite` and session methods keep true.

## The system page

What the server's layers say of themselves, in panels, measured again every second while the
page is shown:

- **Aquifer**: the last commit, tombstones waiting, and the collector's backlog: cohorts being
  traced, items waiting in them, structure tasks, deferred cuts.
- **Deepwell**: objects in memory, stubs, releases pending, under way and failing, whether
  indexes or migrations have work, and the process's memory.
- **Fountain**: the code version, connections, views, signed-in sessions with what each holds,
  jobs, the applied transactions kept, the scheduler, and the turns of background work: how many,
  how long the last and the longest took, what is left (`worker.stats()`, background.md B7).

The measures come in a **status object**, a volatile object of the class `Inspector.Status`,
one for the server, which `inspectStatus()` gives to the session that asks. The server measures
only while a subscription of some client holds it, and stops ticking a while after none
does (ten ticks). `mountInspector(fountain, { every })` sets how often (1000 ms). What is
measured is what the layers count already: nothing scans the store.

And two tools, for any identity, typed or taken from the reference in the hand: **why alive?**
(the path from the root that keeps it, `well.whyAlive`) and **the stored record**, as JSON, with
references as `{ "$ref": id }`, a tombstone if a release waits with one, and passwords and token
hashes left out.

## The class inspector

The classes registered with Deepwell's model, which records are read into and written from, and
the classes they extend, drawn as a tree from left to right: a class's parent is to its left.
Coloured by kind: stored, index, server only, volatile, and dashed for a class that is only
extended (`Synchronized`, `Index`, the `inspectable` mixin). The stack's own classes can be left
out, but for those the application's extend.

A class clicked shows what it extends and what extends it, its flags and version, the fields its
own constructor sets (read from its source: a good guess), its methods and accessors, and what
the class itself defines. A member clicked shows its source, as the server's engine gives it;
"source" shows the whole class. The source is the server's: a client may not have the class, or
have another version of it.

## The users page

For whoever the session's `mayCreateUsers()` allows, the super user by default
(`inspection.state.managing`): the users, 25 at a time by the name they sign in by, or those
whose name begins with what is typed. For each: the name they are shown as, whether they have a
password, their identities at login services, their tokens (how many, and when the last ends;
never the hashes), and their sessions now, with how many are connected.

- **Add** a user who signs in by a name and a password (`session.createUser`).
- **Disable** and **enable**: disabling ends their sessions and tokens.
- **Set a password**, as an administrator's reset: their sessions are kept.
- **Edit their fields**, in an editor of the user object.
- **Remove**, after asking: Fountain's `removeUser` (user model, U7). They are disabled, their
  account and identities are forgotten, and their name is free. Nothing is deleted: the page then
  says what still keeps the user object, typically what they own.

Not oneself, and not the super user or the local user. The list is a snapshot, asked again after
each change: the only index of users is of their accounts, which no client reads, so it is read
by a session method and given as plain rows, each naming its user by identity.

## The validation page

For whoever the session's `mayValidate()` allows, whoever may inspect by default. It runs
`fountain.validate()` on the server as it is: every layer checks what it keeps against itself,
and nothing is changed but what the collector would have done anyway.

- **Aquifer**: `checkIntegrity`, and a trace from the root over strong references, for
  references to what is not stored (a **lost** object).
- **Deepwell**: every record's class is registered, at a version the class knows, and its
  values are ones the data model allows; every index checks itself, and each member's note of
  its indexes is checked against them; the objects in memory are what their records say; each
  tombstone waits for a release that some class gives; each blob has its content; and each file
  root, its directories against the Directory objects, a sweep, moves left undone, and what is
  left in `.unowned/`, `.removed/` past its grace and `.removing-*`.
- **Fountain**: accounts and users (U5), the two indexes of tokens (A4), the queue of jobs
  against the jobs' states, the tables of applied transactions (protocol O1, O3), and, for each subscription, the selection computed from nothing
  against the one kept (R1), and what the session holds (S5).

**Validate** checks the server as it is now. **Settle first, then validate** brings the collector
to idle before the checks, which adds the check for **leaks**: objects stored and not reached. It
holds up the server while the collector works, so it is for a quiet server.

**Full validation…** asks first, and then runs the same in **maintenance** (Fountain's
[maintenance.md](../fountain/documents/maintenance.md)): every other client is told, and what it
sends is held until it is done; jobs running are given ten seconds, then stopped and queued
again; background work stops, and the validation drives the collector. Only the session that
started it is heard meanwhile: its page shows the phase, and **stop** ends it at its next phase.
It leaves maintenance when it is done, fails or is stopped. An application shows
`maintenanceNotice(store)` anywhere in its page: a notice over everything, which cannot be
closed, with what the server is doing and how far it has come, on every page but the one that
started it.

The server makes a report, a volatile object, and returns it at once. The validation runs after
the method has returned, writes its phase into the report, and then its findings by layer, each
an error or a warning with the identities it names (at most 500). The page subscribes to the
report while it is shown, and shows the last one again when it comes back. Asking for a
validation while one runs gives the one running. An identity in a finding is a link: its stored
record, and what keeps it alive.

## The remote methods

`inspectable` adds these to the session class. Each but `mayInspect` refuses a session that may
not inspect.

| Method | Gives |
|---|---|
| `mayInspect()` | whether this session may inspect |
| `inspectRoot()` | the persistent root |
| `inspectClasses()` | the server's classes: name, version, and whether each is an index, server only or volatile |
| `inspectIndex(index, limit)` | a live query over an index, with its keys |
| `inspectWhyAlive(id)` | the path of references from the root that keeps an object, or null |
| `inspectStatus()` | the status object, measured while held |
| `inspectRecord(id)` | `{ id, class, record, tombstone }`: a stored record as JSON text, secrets left out, or null |
| `inspectClassGraph()` | the registered classes and what they extend: `[{ id, name, registered, version, parent, flags…, members, statics, fields }]` |
| `inspectSource(id, member, isStatic)` | the source of a class of the graph, or of a member of it, or null |
| `mayManageUsers()` | whether this session may manage users: what `mayCreateUsers()` says |
| `inspectUsers({ prefix, after, limit })` | `{ users, next }`: a page of rows of users, and the cursor of the next |
| `inspectUser(id)` | one user's row |
| `inspectUserObject(id)` | the user, as a reference |
| `inspectDisableUser(id)`, `inspectEnableUser(id)`, `inspectSetPassword(id, password)`, `inspectRemoveUser(id)` | Fountain's operations; each gives the user's row after it |
| `mayValidate()` | whether this session may validate the server: what `mayInspect()` says |
| `inspectValidate({ settle })` | the report of a validation started now, or of the one running |
| `inspectLastValidation()` | the report of the last validation, or null |
| `inspectValidate({ full: true, grace })` | the same, in maintenance; `grace` the milliseconds jobs are given (10000, at most 60000) |
| `inspectStopValidation()` | stops the validation that runs, at its next phase; gives its report |

The user methods ask `mayManageUsers()` rather than `mayInspect()`. `inspectWhyAlive`,
`inspectRecord` and the user methods take an identity, not a reference: a reference to an
object that was just taken out of what the session holds would be refused as an argument, and
the record of an object no client may read is still shown. The source of the server's classes
is shown to whoever may inspect: the super user, unless `mayInspect` says otherwise.

## Tests

```console
npm test -w @liquefy/inspector
```

A server in the same process, over WebSockets, as the examples test theirs. The tests cover
what a node holds and when it lets go, editing, adding and removing, what keeps what is removed,
listing an index whose class the client does not have, a user who may not inspect and a write
the server refuses; and, rendered in jsdom, the explorer from the root and from any object, a
node let go when someone else removes the reference to it, and the editor: holding its object,
editing a part, a link, a refusal shown on a field, and a subscription the server refused.
`system.test.js` covers the status object, measured while held and not after, the stored record
without the password, the class graph with the fields, members and source of a class, and,
rendered, the system page's measures and tools and the class inspector's drawing and source.
`users.test.js` covers paging through the users, disabling, enabling, setting a password and
removing, who may, and, rendered, adding, disabling, editing the fields of and removing users.
`validation.test.js` covers a validation into a report, settling first with no leaks, the one
running given again, a planted fault found, who may, the full validation in maintenance (another
client sees it, its write is held and taken up after, a running job is queued again and runs
again), stopping it, and, rendered, validating, a finding shown by layer, an identity in it
looked up, asking before a full validation, and the notice on every page but the one that
started it.

## Not done yet

- Making an object of a class (only parts: `{ }` and `[ ]`), calling methods, the console, the
  graph view of objects, and standing alone.
- Of validation: a choice on the page to read every blob's bytes (`bytes: true` of
  `fountain.validate`).
- A live list of users, which needs an index of users that clients may read, in Fountain.
- Of the system page: the files (roots, chosen paths, a sweep), the store's size and regions,
  exploring "as another user", and following a `whyAlive` path in the explorer.
- Whether a field may be written is not known beforehand: every field can be edited, and a
  refusal shows afterwards.
