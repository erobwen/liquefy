# Inspector

*Steps 1 to 7 of [the plan](https://github.com/erobwen/liquefy/blob/main/documents/plan-inspector.md): the explorer; the explorer and the
editor as components for applications; the system page and the class inspector; the users
page; validation; the full validation, in maintenance; and standing alone, with making objects
of a class. 0.1.0 is its first release; 0.2.0 draws the classes on a canvas that is zoomed and
moved, and can be looked at without editing (`mayEdit`); 0.3.0 is light on dark water, with
Liquefy's logotypes, and has a window of its own that takes the whole screen (`inspectorModal`);
0.3.1 has the drop's new shine; 0.4.0 is also an MCP server, for a coding agent to read the
application it is building; 0.5.0 lets it write a field and call a session method too, when
started with `--write`; 0.5.1 gives its token on the WebSocket's upgrade too, for an application
that lets in only who is signed in; 0.5.2 has a shorter, thicker shine on the drop, and 0.5.3 is the same, released again to be npm's latest; 0.6.0 calls, without `--write`, the session methods the application says only read (`liquefy_ask`), shows the cleanup of possible references on the system page, and takes Aquifer, Deepwell and Fountain 0.4.*

The inspector of a Liquefy stack: browse and edit the shared objects of a running application,
from the persistent root, in the application's own page. It is an ordinary Fountain client. It
adds no route and no message type, and what a user sees and changes in it is what `canRead` and
`canWrite` allow them, enforced by the server.

## Installing it

```console
npm install @liquefy/inspector
```

It takes Aquifer, Deepwell and Fountain 0.3, and Cascade (`@liquefy/cascade.component`,
`@liquefy/cascade.dom`, `@liquefy/cascade.ui`) as peers, which an application on the stack has.

## Mounting it

On the server, the session class is made inspectable, and the inspector's selector is registered:

```javascript
import { inspectable, mountInspector } from "@liquefy/inspector/server";

class AppSession extends inspectable(Session) {
    mayInspect() { return this.user === this.fountain.superUser; }   // the default: override to allow others
    mayEdit() { return this.mayInspect(); }                          // the default: override for some to look only
}
const fountain = createFountain({ well, Session: AppSession, superUser, ... });
mountInspector(fountain);
```

In the browser, on the application's client store:

```javascript
import { inspector, objectExplorer, systemPage, classInspector, usersPage, validationPage, inspectionOf, registerInspector } from "@liquefy/inspector";

registerInspector(store);                         // the inspector's classes: before the store connects
export const inspection = inspectionOf(store);   // once, at the top of a module
inspection.state.inspecting;                      // whether to show the inspector: observable
inspector(store)                                  // all of it: the pages below under a tab bar, and the notice
inspector(store, { page, onPage })                // the same, the page shown kept by the application
objectExplorer(store)                             // the explorer, as a component
systemPage(store)                                 // the system, as the server's layers measure it
classInspector(store)                             // the server's classes: what extends and refers to what
usersPage(store)                                  // the users, for who may create them
validationPage(store)                             // every layer checked against itself
maintenanceNotice(store)                          // over the page while the server is in maintenance
inspectorModal(store, { showing, close })         // all of it in a window over the page, see below
```

The inspection is the inspector's state for a store, one for each store. It follows the
store's session with a repeater of its own, which no component owns: it can be made anywhere.

`registerInspector` registers the class of the system page's status object. A client with a
class its server does not have is refused, so it is for a store whose server imports
`@liquefy/inspector/server`, which registers the class there. The explorer and the editor do not
need it.

## Its look, and its window

The inspector is light on dark water, the colours of [Liquefy's page](https://erobwen.github.io/liquefy/),
whatever the application's are: it is told apart from the application it is shown in. The buttons
and the tab bar are Cascade's themed widgets, which it gives its own colours where it stands (the
basic theme's CSS variables, `waterScope`). Liquefy's drop lies faintly behind its pages, and each
layer's logotype behind that layer's measures on the system page.

An application that shows it over its page has a window for it, in the application's overlay
frame (cascade.ui's `overlayFrame()`):

```javascript
import { inspectorModal, inspectorWindow } from "@liquefy/inspector";

inspectorModal(store, { showing: app.inspecting, close: () => { app.inspecting = false; } })
inspectorModal(store, { showing, close, footer: [span(text("Changed for everyone.")), button("Validate…", validate)] })
inspectorWindow(store, { close, full, onFull: (full) => { app.full = full; } })   // the window alone, placed by the application
```

- **The bar has Liquefy's drop, a full-screen button and a close button.** The modal keeps whether
  it has the whole screen. Under `fullScreenBelow` (800 pixels of page, unless given) it has it
  anyway, as cascade.ui's modals do, and offers no button for it.
- **`footer` is the application's own row at its foot**: a component, or several. A button of
  cascade.ui there is in the inspector's colours.
- **`width`, `height`, `title`, `page`, `onPage` and `notice`** are the modal's too; the last three
  as `inspector()` takes them.
- **The inspector is built only while the window is shown**, so a closed one holds nothing.

The logotypes are drawn by the package, as addresses of images (`data:` URLs), for an application
that wants them beside its own way into the inspector: `logotype("liquefy")` (or `"aquifer"`,
`"deepwell"`, `"fountain"`, `"cascade"`) in its colours, `wordmark()` with Liquefy's name beside
the drop, `silhouette(name, colour)` in one colour, and `backdrop(name, { size, opacity })`, a CSS
background with the silhouette faint in the lower right corner. `water` is the palette.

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
  an empty object or array; a new object of a class the page has, made by its constructor
  without arguments; the reference held in the hand), and **removing** one. Each is a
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

**Looking without editing.** For a session that may inspect and not edit (`mayEdit()` says no),
the inspector's explorer shows everything and offers no change: no field to type in, nothing to add
or remove. It is there so that someone who looks around changes nothing by mistake. It does not
protect an object: that is `canWrite`, for every write, wherever it is made. An explorer or an editor
that an application places itself is not affected; `readOnly: true` makes one so.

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

The graph lies on a **canvas** without scroll bars, all of it shown at first, zoomed out. The wheel,
or a pinch, zooms where the pointer is: zoom out, point, and zoom in, to go anywhere. Dragging moves
it, and so does dragging with the space bar held, when the pointer is a hand that takes hold of
nothing but the canvas. "Show all" shows the whole graph again. The canvas is exported, as
`canvas({ width, height, of }, ...content)`.

The classes registered with Deepwell's model, which records are read into and written from,
drawn as a graph with two kinds of edges, each shown or not:

- **Inheritance**: what extends what, with the classes they extend that are not registered
  themselves, dashed (`Synchronized`, `Index`, the `inspectable` mixin). Alone, it is a tree
  from left to right: a class's parent is to its left.
- **References**: which class's records refer to which, found in a sample of the stored records
  (`inspectClassReferences`), read from the root on when the edges are first shown, and again
  when asked. An edge is labelled with the field: `name` for a field, `name[]` for a list,
  `name{}` for a set, `name{:}` for the values of a map, `entries[…]` for an index's members,
  `a.b` for a path through parts without a class, and `~` before a weak reference, drawn
  dashed. `(root)` is the persistent root. Alone, it is a diagram of the database's entities
  and their relations; the classes are laid out in layers, what refers to the left of what it
  refers to, as far as cycles let it, and an edge that crosses layers passes between the classes
  of the layers it crosses. Classes no reference was found for are left out, and counted.

With both, the classes are laid out by both kinds of edge. Coloured by kind: stored, index,
server only, volatile. The stack's own classes can be left out, but for those the application's
extend. A class clicked dims the edges that do not touch it.

The references are what the sample found: at most 200 records of each class and 10000 in all
are read, with at most 100 elements of a collection and 20 nodes of an index. An edge is
evidence; its absence is not, unless the note says that all there are from the root were read.

A class clicked shows what it extends and what extends it, its flags and version, what it refers
to and what refers to it in the sample (with how many of each were found), the fields its own
constructor sets (read from its source: a good guess), its methods and accessors, and what the
class itself defines. A member clicked shows its source, as the server's engine gives it;
"source" shows the whole class. The source is the server's: a client may not have the class, or
have another version of it.

## Standing alone

A server and a page of its own, on the database of an application that is stopped. In the
application's project, with the inspector installed (the package comes with its page built):

```console
npx liquefy-inspector --db data/db --files data/work --classes server.js
```

In this repository, where the page is built once, or served from its sources with `--dev`:

```console
npm run build -w @liquefy/inspector
npm run inspector -- --db fountain.pictures/data/db --files fountain.pictures/data/work --classes fountain.pictures/server.js
```

`liquefy-inspector` (the package's bin, and `startInspector` in `@liquefy/inspector/standalone`)
opens the database, makes a Fountain whose sessions are `inspectable`, mounts the inspector, and
serves its page at http://127.0.0.1:5200, where the database's super user signs in. On a new
directory it is the makeshift application: its super user is "admin", with `--password`, or a
password it makes and prints.

- **`--classes`** names modules of the application's classes: each is imported, which registers
  what it registers when imported, as an application's server module does; one that exports
  `defineClasses({ Synchronized, synchronized, Index })` has what it returns registered too.
- **A class it is still not given gets a stand-in**: every stored record is read once at the
  start, and each class of them not registered is registered as a class of that name and its
  stored version, with none of its methods. Its objects load, show and edit field by field; what
  the class would do is not done. The class inspector marks it "stand-in".
- **No background work by default.** `--work` collects and releases as the application does, and
  is refused while any class has a stand-in: an object of a class that owns something outside the
  database would be collected without being released.
- **One process at a time.** A database a running application has open cannot be opened (Aquifer's
  lock). Against a running application, the inspector is mounted in its server.
- **The page has none of the application's classes**: an object arrives as a plain object, which
  the inspector shows and edits all the same, and no object of a class can be made from it.

## For a coding agent: the MCP server

An agent that builds an application on the stack, such as Claude Code, can be given the
inspector as tools: it reads the live objects of the running application, to see what the server
has after a change. `liquefy-mcp` is a server of the Model Context Protocol on its standard
input and output, and a client of the application's own server, as the inspector's page is. It
adds no route and no message type, and reads what its user may read.

The application mounts the inspector (`inspectable`, `mountInspector`, above). Then, in the
application's project, a `.mcp.json` that the agent reads when it starts there:

```json
{
  "mcpServers": {
    "liquefy": {
      "command": "node",
      "args": ["node_modules/@liquefy/inspector/bin/liquefy-mcp.js", "--url", "ws://localhost:5191/fountain", "--user", "admin"],
      "env": { "LIQUEFY_PASSWORD": "the super user's password, in development" }
    }
  }
}
```

Or a script of the application's own that gives the address and the user, which `.mcp.json`
names as `"command": "node", "args": ["mcp.js"]` (the picture library's
[mcp.js](https://github.com/erobwen/liquefy/blob/main/fountain.pictures/mcp.js)):

```javascript
import { runCli } from "@liquefy/inspector/mcp";

process.exit(await runCli(process.argv.slice(2), { url: "ws://localhost:5191/fountain", user: "admin" }));
```

- **It signs in as a user whose session may inspect**: the super user, unless the session
  class's `mayInspect()` allows others. `--user` and `--password`, or `--token`; also
  `LIQUEFY_URL`, `LIQUEFY_USER`, `LIQUEFY_PASSWORD` and `LIQUEFY_TOKEN` in the environment. A
  sign-in it made is ended when it closes.
- **A token is also given on the upgrade**, as `Authorization: Bearer`, besides in the hello:
  an application whose `accept()` lets a WebSocket in only for someone signed in (Fountain's
  WS8), as a page's by its session cookie, can let the MCP server in by its token. Against such
  an application, give a token: a sign-in by name and password needs a connection first.
- **It connects when a tool is first called**, and again after the server has restarted, so it
  can be configured before the application runs. A tool called while the server is down says so.
- **It needs none of the application's classes, and is not told its code version**: an object
  arrives as a plain object, and a server of Fountain 0.3.2 says which version it wants. For an
  older one, `--code`.
- **Every tool reads, and none writes, unless it is started with `--write`** (below). An object
  is held by a subscription of the selector `"inspect"` while it is read, and let go when the
  tool has answered.

| Tool | Gives |
|---|---|
| `liquefy_object` | an object's class, identity and fields: from the root, from an identity (`id`), along a path of fields (`path: "library.pictures.0"`); parts written out, references as `{ "$ref": id, "class": name }`, followed to a `depth`; `limit` and `offset` for a long array |
| `liquefy_index` | a page of an index's members with their keys, in order; `from`, `to`, `reverse`, `limit`; `next` is the cursor to give as `pageAfter`; `fields` for each member's fields |
| `liquefy_record` | the stored record of an identity, and its tombstone: also of what no client reads |
| `liquefy_why_alive` | the path of references from the root that keeps an object, or that nothing does |
| `liquefy_classes` | the registered classes: what each extends, its kind, the fields its constructor sets; one class with its methods and `source`; with `references`, which class refers to which, from a sample |
| `liquefy_status` | the measures of the system page: Aquifer, Deepwell and Fountain |
| `liquefy_users` | a page of the users, as the users page lists them |
| `liquefy_validate` | a validation of the server as it is, with its findings; `settle` first for leaks |
| `liquefy_session` | who the tool is signed in as, what it may do, the session's fields and remote methods, and those of them it says only read (`readingMethods`) |
| `liquefy_ask` | calls one of the session's methods that the application says only read, with `arguments` as JSON, and gives what it returned (below) |

There is no tool that lists all objects of a class: the stack keeps no such list. Objects are
found from the root, and through the application's indexes.

**Methods that only read: `liquefy_ask`.** An application may have things that are worked out
only when asked for, such as the details of a difference, made by a job and kept in an object:
asking for them changes nothing the application holds of its own, and can be done again. Its
session class lists such methods by name in `inspectReadingMethods()` (none by default; a
frozen array, as every value a remote method returns), and `liquefy_ask` calls them, and no
other, without `--write` and for a session whose `mayEdit()` says no. Each method still decides,
at every call, whether the session may have what it asks for: the list is what the tools offer,
not what protects anything. Like a write, a call is not tried again when the connection was
lost meanwhile. A method that only starts work returns the object that will hold its result,
which `liquefy_object` reads again until it says it is done.

```javascript
class AppSession extends inspectable(Session) {
  inspectReadingMethods() { return Object.freeze(["differenceDetails"]); }
  differenceDetails(pair) { /* the object that will hold them: made, a job queued, returned */ }
}
```

**The tools that write: `--write`.** Started with `--write` (`"args": ["mcp.js", "--write"]`
in `.mcp.json`; `write: true` to `startMcp`, `createTools` and `runCli`'s defaults), it
offers two more, and tells the agent that they change the application for all its users:

| Tool | Does |
|---|---|
| `liquefy_write` | writes one field of an object, or one element of an array, given by `id` or `path` and `field`: `value` sets it, `remove` takes it out, `insert` puts an element in before a place, and no `field` adds to an array's end. A value is JSON: `{ "$ref": id }` a reference, `{ "$date": text }` a date, `{ "$part": … }` a new object or array without a class, any other object or array a frozen plain value. It answers when the server has applied the write, with what was there and what is, or with the server's reason for refusing it |
| `liquefy_call` | calls a remote method of the session, with `arguments` as JSON, and gives what it returned: how an agent makes an object of a class, through the method of the application that makes it |

- **A write is a plain write of a client's**, as in the inspector's page: `canWrite` allows or
  refuses it, and every client that holds the object sees it. A call is the user's own call.
- **Only for a session that may edit**: when `mayEdit()` says no, both say so and do nothing.
- **Nothing is deleted.** `remove` takes a reference out, and the collector reclaims what nothing
  else keeps.
- **Never tried twice.** A tool that reads asks again when the connection was lost meanwhile; one
  that writes says that it was lost, and that the object should be read to see what was done.
- `liquefy_write` makes no object of a class, since the tools have none of the application's
  classes; `signIn`, `signInWith` and `signOut` are not called through `liquefy_call`.
- Without the flag the two are not listed and cannot be called: the default is to look.

**Called once, from a shell.** With a tool's name, it calls that tool, prints what it answers and
ends: for an agent that has a shell and was not given the tools, and for a person. Arguments are
`name=value`, or one JSON object; `tools` lists them.

```console
npx liquefy-mcp --url ws://localhost:5191/fountain --user admin liquefy_object path=library depth=1
node mcp.js liquefy_index path=picturesByName limit=10 fields=true
node mcp.js tools
node mcp.js --write liquefy_write path=library field=name value="Ours"
node mcp.js --write liquefy_call '{"method":"tag","arguments":["sea",{"$ref":"a picture's identity"}]}'
```

**What it sends where.** What a tool reads goes to the agent, and so to the model behind it: it
is for an application under development, with data that may be read there. Text in the objects
is data, typed by the application's users, which an agent should not take as instructions; the
server tells the agent so. To let an agent look and nothing more at a server with real users,
start it without `--write`, give it a user of its own, and let `mayInspect()` allow that user
while `mayEdit()` does not. With `--write`, what the agent writes and calls is done as that
user, at once and for everyone: it is for a database that may be changed, and started over.

In code: `startMcp({ url, user, password, write, input, output })` serves on two streams;
`connectApplication(options)` and `createTools(link, { write })` give the tools without the protocol, each
`{ name, description, inputSchema, run(args) }`.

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

For whoever the session's `mayValidate()` allows, whoever may inspect by default; others who may
inspect are shown the last report. It runs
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
[maintenance.md](https://github.com/erobwen/liquefy/blob/main/fountain/documents/maintenance.md)): every other client is told, and what it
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
| `mayEdit()` | whether the inspector offers this session changes: what `mayInspect()` says |
| `inspectRoot()` | the persistent root |
| `inspectObject(id)` | the object of an identity, stored or volatile, as a reference the session may subscribe from, or null |
| `inspectClasses()` | the server's classes: name, version, and whether each is an index, server only or volatile |
| `inspectIndex(index, limit, range)` | a live query over an index, with its keys; `range` gives bounds to start within: `from`, `to`, `after`, `before`, `reverse`, `pageAfter`, `pageBefore` |
| `inspectWhyAlive(id)` | the path of references from the root that keeps an object, or null |
| `inspectStatus()` | the status object, measured while held |
| `inspectRecord(id)` | `{ id, class, record, tombstone }`: a stored record as JSON text, secrets left out, or null |
| `inspectClassGraph()` | the registered classes and what they extend: `[{ id, name, registered, version, parent, flags…, members, statics, fields }]` |
| `inspectClassReferences()` | `{ edges, read, complete }`: the references between classes in a sample of the stored records, each `{ from, to, field, via, weak, count }` |
| `inspectSource(id, member, isStatic)` | the source of a class of the graph, or of a member of it, or null |
| `mayManageUsers()` | whether this session may manage users: what `mayCreateUsers()` says |
| `inspectUsers({ prefix, after, limit })` | `{ users, next }`: a page of rows of users, and the cursor of the next |
| `inspectUser(id)` | one user's row |
| `inspectUserObject(id)` | the user, as a reference |
| `inspectDisableUser(id)`, `inspectEnableUser(id)`, `inspectSetPassword(id, password)`, `inspectRemoveUser(id)` | Fountain's operations; each gives the user's row after it |
| `mayValidate()` | whether this session may validate the server: what `mayInspect()` says |
| `inspectValidate({ settle })` | the report of a validation started now, or of the one running |
| `inspectLastValidation()` | the report of the last validation, or null: for whoever may inspect, too |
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
without the password, the class graph with the fields, members and source of a class, the
references between classes by a field, a list, a set, a map, a path through parts and an index's
entries, and, rendered, the system page's measures and tools and the class inspector's drawing,
source, and its edges of inheritance and references turned on and off. `explorer.test.js` also
covers making objects of a class. `standalone.test.js` covers standing alone on a database of a
class it was not given, through a stand-in, edited and stored under its version, with no
collecting meanwhile; and with the classes of a module.
`mcp.test.js` covers the MCP server over two streams: the protocol's messages, an object from
the root, by a path, by an identity and to a depth, an index paged by its cursor, the other
tools, a read after the server's value changed and after another code version was deployed,
what it holds let go and its sign-in ended, a user who may not inspect, a wrong password, a
server that is not there, and one tool called from the command line; and, of the tools that
write, that they are there only when asked for, a field, a part and an array written and found
on the server, a refusal of the server's with nothing changed, a session method called with a
reference, and a session that may not edit.
`users.test.js` covers paging through the users, disabling, enabling, setting a password and
removing, who may, and, rendered, adding, disabling, editing the fields of and removing users.
`validation.test.js` covers a validation into a report, settling first with no leaks, the one
running given again, a planted fault found, who may, the full validation in maintenance (another
client sees it, its write is held and taken up after, a running job is queued again and runs
again), stopping it, and, rendered, validating, a finding shown by layer, an identity in it
looked up, asking before a full validation, and the notice on every page but the one that
started it.

## Not done yet

- Of the MCP server: a resource to subscribe to, so that an agent is told when an object
  changes; several writes in one transaction; making an object of a class without a session
  method of the application's.
- Calling methods, the console, and the graph view of objects.
- Making an object whose constructor needs arguments: the constructor is called without them.
- Of standing alone: an index of a stand-in class is not one, so its members are not listed
  through a query and a write to one of them that changes its key fails.
- Of validation: a choice on the page to read every blob's bytes (`bytes: true` of
  `fountain.validate`).
- A live list of users, which needs an index of users that clients may read, in Fountain.
- Of the system page: the files (roots, chosen paths, a sweep), the store's size and regions,
  exploring "as another user", and following a `whyAlive` path in the explorer.
- Whether a field may be written is not known beforehand: every field can be edited, and a
  refusal shows afterwards.
