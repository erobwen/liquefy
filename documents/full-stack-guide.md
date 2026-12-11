# Building on the liquefy stack

*A guide, first draft (2026-12-01), with what is built brought up to date on 2026-12-08. For people and for coding agents who build an application on the whole stack: [Cascade](../cascade.component#readme) in the browser, [Fountain](../fountain#readme) between browser and server, [Deepwell](../deepwell#readme) for persistent objects, and [Aquifer](../aquifer#readme) for storage and garbage collection. It says how an application is meant to be written, and what it must not do. [The picture library](../fountain.pictures#readme) is an example application that follows it, and [the demo](../fountain.demo#readme) the smallest whole one. What is not built yet is marked so.*

---

# 1. The idea

**The server and its clients share objects.** There is one model, of ordinary JavaScript objects of the application's own classes. The server stores them. A client subscribes to the part it shows, and holds live copies of it. A write on either side reaches everyone who holds the object.

What this gives the user:

- **Nothing freezes.** A click is answered at once, because the answer is a small write to a shared object. Work that takes time is done afterwards, on the server, and shows as it goes.
- **Deleting is instant.** It is one write that removes a reference. What it leaves unreachable is cleaned up in the background: records, and the files and directories they owned.
- **Progress is shown where the work is.** There is no modal spinner over the whole page, behind which the server does something unknown. Each object says of itself whether it has arrived, whether it is being saved, and how far the work on it has come, and each view shows that for what it displays.
- **Everyone sees the same thing.** Two users, or two tabs, need no extra code to stay in step.
- **A lost connection mends itself.** The client reconnects, resumes its subscriptions, and sends what was written meanwhile.

What it removes from the code:

- **No API layer.** No routes, no controllers, no request and response types. A client reads objects, writes objects, and calls methods of its session.
- **No serialization code.** Objects are stored and sent as they are, by their class names.
- **No deletion code.** Nothing is deleted explicitly: not a record, not a file.
- **No loading code in each view.** One wrapper shows whatever is not loaded yet.
- **No cache, and no invalidation.** A client holds what its subscriptions select, kept current by the server.
- **No polling.** A change is sent when it is made.
- **No second implementation of the rules.** A class says who may read and write its objects, once, and the server enforces it.

---

# 2. The rules

## 2.1 Never delete

**To remove something, stop referring to it.** Take it out of the array, or delete the field. An object that can no longer be reached from the root is reclaimed by the collector, with everything only it referred to.

```javascript
album.pictures.splice(album.pictures.indexOf(picture), 1);   // that is all
```

There is no `delete(id)`, and an application must not build one. Whether something can go is not the application's to know: something else may refer to it, a held selection may show it, an undo history may want it back.

**What an object owns outside the database goes with it.** A directory is owned by a `Directory` object ([Deepwell's design](../deepwell/documents/design.md), section 9.5). The directory is deleted when its object is reclaimed, in the background, however slow the disk.

```javascript
picture.work = files.directory(picture.name);         // a directory of its own, at a path chosen for it
picture.preview = files.inside(picture.work, "preview");   // one inside it, with its own life
conversion.output = files.claim(picture.work, "to-gif");   // one at a name you choose, shared by all who claim it
picture.preview = null;                                // the preview's files will go; the rest stays
```

- Never build a path yourself. Take a **fresh** one (`directory`, `inside`) for what is one owner's own, or **claim** a chosen name (`claim`) for what the name decides, such as a conversion to a format.
- Claim a name only if anyone who arrives at it wants exactly what is in it. A directory claimed again may hold what an earlier owner left, also unfinished: write a file last, or keep in an object whether it is finished, and check before you use it.
- Never remove such a directory yourself. Nothing else may write under the store's file root.
- A directory inside another keeps the outer one alive. The outer one is deleted last, or with it.
- A tree that is on disk already is taken over with `files.adopt`; a claimed directory is renamed or moved with `files.rename` and `files.move`, never on disk by hand. `fileRoot(well, dir, { grace })` keeps released directories in `.removed/` for a while, and claiming one again brings it back. `files.sweep()` reports what lies under the root, and in claimed directories, that nothing owns; `files.sweep({ act: "aside" })` moves it to `.unowned/`, and `consider(path)` passes over an application's own folders. `files.watch(onChange)` reports what changes under the root, by anyone, a batch at a time: an application that shows folders people also change by hand reads again only what changed, and lets go, in a transaction, of the objects whose directories are `missing`; it polls a network disk by itself, instead of a loop of the application's.
- A directory that stays when it should go is kept by something: `well.whyAlive(object)` says what, often an index the object was not taken out of. `well.pendingReleases` counts what is still to be deleted, for a status shown to people.

**An object is kept by one index, and ordered by the others.** An index is a primary index by default: it keeps what is in it, as an array does. Give each kind of object one primary index, the collection it lives in, and make every other order of the same objects a secondary index, with `static weak = true` ([indexes](../deepwell/documents/indexes.md), section 9). A secondary index does not keep its members: once an object is out of what keeps it, the collector reclaims it, and it leaves every secondary index by itself, with nothing forgotten that would keep it and its files.

```javascript
class Pictures extends Index { keyOf(picture) { return picture.original; } }                       // keeps them
class PicturesByName extends Index { static weak = true; keyOf(picture) { return picture.name; } }  // orders them

root.pictures.add(picture);            // what keeps it
root.picturesByName.add(picture);      // what the search reads

root.pictures.delete(picture);         // removed: it goes, with what it owns
root.picturesByName.delete(picture);   // optional: a search loses it now, not when the collector comes
```

- A secondary index lists a member until the collector reclaims it, which is in the background, a while after nothing keeps it. Where people see the order, as in a live query, take the object out of it too, as it is removed. Where nothing shows it, leave that to the collector.
- An object added to a secondary index, and to nothing that keeps it, is not stored: the index lets it go at the end of the transaction.
- Whether an index is weak is read when an entry is filed. An index made strong before keeps the members it holds strongly; `rebuild()` files them all again.

## 2.2 Shared state, not messages

**Whatever a client should see is a field of a shared object.** The state of a conversion, how far it has come, why it failed: fields. Do not invent a message, an event or a notification for it.

**A process begins by making its object.** When a user asks for something that takes time, the session method makes the object that will hold the result, puts it where clients will see it, queues the work, and returns. The object is there at once, empty; it fills in as the work proceeds. Every client that shows it shows the progress.

```javascript
class PictureSession extends Session {
    convert(picture, format) {                        // answered at once
        const conversion = new Conversion(format);    // the result, before there is one
        picture.conversions.push(conversion);         // where every client sees it
        conversion.job = this.fountain.enqueue(new Job("convert", { target: conversion }));
    }
}
```

**Work that takes time is a job** ([jobs](../fountain/documents/jobs.md)). A handler runs outside transactions, starts external programs with `runProcess`, and writes what it finds into the shared objects as it goes.

- A session method never waits for anything slow: no external program, no large file, no network.
- A handler must do no harm when run twice. After a restart, the jobs that were running run again.

## 2.3 Any object may not have arrived yet

A client holds an object as soon as something it holds refers to it, before its fields have arrived. `meta(object).sync.loaded` says which: `"loaded"`, `"loading"` or `"unloaded"`. It is observable.

**Every view that reads an object's fields is wrapped in a loading view.** One wrapper, generic or the application's own, shows a placeholder for an object that is not loaded, and the real view when it is. A view never assumes that what it was handed is loaded.

*Not built yet: a ready-made wrapper in cascade.ui. Until there is one, an application writes its own, once, as the picture library does in `src/loading.js`.*

```javascript
function loaded(object, view) {
    return meta(object).sync.loaded === "loaded" ? view(object) : spinner();
}
```

The same goes for the two other states an object has, and a view shows them where they apply:

- **Saving.** `meta(object, "title").saving` is the number of the client's own writes to a field that the server has not confirmed. `meta(object, "title").error` says why the last one was refused.
- **Working.** A job's `state` and `progress` are ordinary fields.

Loading, saving and working are then shown in place: on the card that is loading, the field that is saving, the conversion that is running. The user sees where the server is at work.

## 2.4 Select whole objects, and keep them small

**A subscription selects whole objects.** A selector names objects, never fields, and what a user may read is decided for an object as a whole.

**What is to be loaded later is a separate object.** A list shows a thousand pictures by their names; the thumbnail, the details and the conversions of each are objects of their own, under it, selected by other selectors, subscribed to when they are shown.

```javascript
fountain.registerSelector("album", { Album: (album, selection) => selection.add(...album.pictures) });
fountain.registerSelector("picture", { Picture: (picture, selection) => selection.add(picture.details, ...picture.conversions) });
```

- A selector is a pure rule. It reads and selects. It does not write, start work, or touch a file: the server runs it again whenever what it read changes.
- Keep arrays short: an array is stored and sent as one record. A long collection is an index, or a tree of objects.
- Large binary data is not a field. A thumbnail or a cover, up to a megabyte, is a blob: `new Blob(bytes, { type })` of `@liquefy/deepwell/blobs`, an object that a field refers to. A client is sent its type, size and hash, and shows its bytes by `store.blobUrl(blob)`, which the server answers with `serveBlobs`, once for each browser ([the client store](../fountain/documents/client-store.md), section 7). A blob that not everyone may read is of a class of yours, with a `canRead`. What is larger is a file in a directory an object owns, served by a route of yours.

**A large selection arrives gradually** ([whitepaper](../fountain/whitepaper.md) section 8.18). The server computes it a few hundred objects at a time, and when more than a hundred objects join at once, it sends their records fifty at a time and announces the rest, which the client holds, not yet loaded, until they come. The loading wrapper (2.3) shows them as they arrive. It still costs memory on both sides: a collection a user pages through, of thousands, is a live query ([queries](../fountain/documents/queries.md)), of which a client holds the page it shows.

## 2.5 One model, the same code on both sides

**Classes are written once, and registered on both sides under the same names** ([data model](../deepwell/documents/data-model.md)). A class extends `Synchronized`; on the server that is Deepwell's, in the browser the client store's.

```javascript
export function defineClasses({ Synchronized, synchronized }) {
    class Picture extends Synchronized {
        constructor(name) { super(); this.name = name; this.conversions = synchronized([]); }
        canWrite(user) { return user !== null; }
    }
    return { Picture };
}
```

- A field holds a primitive, a date, a frozen plain value, or a reference to another synchronized object. A plain object or array that is neither `synchronized(...)` nor frozen is refused when it is written: say which you mean.
- State that is only for the view is not a field. It goes in `meta(object)`, which is observable and never stored or sent, or in the component's own state.
- A constructor runs once, where the object is made. An object that arrives from the server or from storage is made without it.
- No `#private` fields in a synchronized class.

## 2.6 The session is the only door

**A client calls the server only through methods of its session.** Every method of the application's session class can be called by a client, runs as one transaction, and is all or nothing. There is nothing else to secure.

**Rights are methods of the classes.** `canRead(user)` and `canWrite(user, field, value)` on a class decide for its objects, and `canCreate(user)` whether a client may make one. The server asks them for every selection and every write. A client's writes need no method: it writes the objects it holds, and the server refuses what it may not write.

- Use a session method for what needs the server: starting work, creating users, anything that reads what the client does not hold.
- Use a plain write for the rest: renaming, reordering, editing.
- A client starts from what its session refers to. Set those fields in `signedIn()`.

**An application on one person's own machine needs no sign-in.** `createFountain({ localUser: { name: "local" } })` signs every connection without a token in as one stored user, so the rights and the session's methods are the same code as with sign-in ([the user model](../fountain/documents/user-model.md), N6). `serveWebSockets` then takes connections over loopback only, from pages on `localhost`.

**Only the application's own pages connect.** `serveWebSockets` refuses a page of another site, which a user's browser would otherwise let connect with the user's cookies; serve the page and the socket from one origin, or name the page's origin in `allowedOrigins`. Where people are signed in by another system already, such as an intranet's cookie or a header a proxy in front sets, `accept(request)` reads it and returns `{ identity: { issuer, subject, claims } }`: the socket's session is signed in as that user, made the first time and asked about by `admit` each time, with no token ([WebSocket](../fountain/documents/websocket.md), WS6 and WS8).

## 2.7 Long work goes in steps

Nothing on the server may run for long without returning to the event loop: not a session method, not an import, not a migration. While it runs, no client is answered, and nothing it has touched can be dropped from memory.

- Do large work as jobs, a bounded piece each.
- An import of a hundred thousand files is many small transactions with a pause between batches, not one loop.
- Start `fountain.startWork()` once ([background work](../fountain/documents/background.md)). It runs the collector and the deletion of files between the messages of clients.
- Work that can hang or crash goes in a worker client or an external program, with limits: `fork(module, { heartbeat, timeout, killTree, stopGrace })` and `runProcess(..., { killTree })`, and jobs with `retry` and `timeout` ([workers](../fountain/documents/workers.md), section 1; [jobs](../fountain/documents/jobs.md)). `await worker.exited` says how it ended; when its `reason` is not `"done"`, write that into the object the work was for, so the page shows it.

---

# 3. The shape of an application

```
shared/classes.js     the model: classes, with canRead and canWrite; the code version
server.js             open the store, create the Fountain, register selectors,
                      the session class, job handlers; startWork(), startJobs(), serveWebSockets()
src/state.js          the client store, on Cascade's world; connectWebSocket(); subscriptions
src/*.js              components: they read shared objects, write them, and call the session
```

On the server:

```javascript
const well = open({ store: new LmdbStore("data") });
const files = fileRoot(well, "work");
const fountain = createFountain({ well, Session: PictureSession, superUser, code: CODE });
fountain.registerSelector("album", { ... });
fountain.startWork();
fountain.startJobs({ handlers: { convert: async (job, { signal, update }) => { ... } } });
serveWebSockets(fountain, { server: http });
```

In the browser:

```javascript
const store = createClientStore({ code: CODE, world });       // Cascade's world: components observe the store's objects
store.registerClasses(defineClasses(store));
connectWebSocket(store, "wss://example.com/fountain");
store.subscribe(store.session.home, "album");
```

A component then reads `store.session.home.pictures`, and is built again when it changes.

---

# 4. What an application must not do

- Delete a record, a file or a directory.
- Choose the path of a directory the store owns, or build one from a name.
- Add an HTTP route, a message type or a polling loop for state that a shared object could hold. A route for what does not fit in a field, uploads and downloads of files, is allowed: authorize it with `authenticate` ([the user model](../fountain/documents/user-model.md), A8).
- Wait in a session method for an external program, a large file or the network.
- Write, or start work, from a selector.
- Read an object's fields in a view without the loading wrapper.
- Put a large array, or large binary data, in a field.
- Keep view state in synchronized fields, or shared state outside them.
- Loop over thousands of objects on the server without giving way.
- Catch a refused write and carry on as if it were stored: show `meta(object, field).error`.

---

# 5. Where to read more

| For | Read |
|---|---|
| Why it is built this way | [the whitepaper](../fountain/whitepaper.md) |
| What a field may hold, classes, identity | [the data model](../deepwell/documents/data-model.md) |
| Users, sessions, `canRead`, `canWrite` and `canCreate` | [the user model](../fountain/documents/user-model.md) |
| Selectors and subscriptions | [selections](../fountain/documents/selections.md) |
| The client: `meta`, saving, reconnecting | [the client store](../fountain/documents/client-store.md) |
| Cursors and who is here | [presence](../fountain/documents/presence.md) |
| Work that takes time | [jobs](../fountain/documents/jobs.md) |
| Collecting and deleting in the background | [background work](../fountain/documents/background.md) |
| Files and directories owned by objects | [Deepwell's design](../deepwell/documents/design.md), section 9.5 |
| Deploying new code to open tabs | [code versions](../fountain/documents/code-versions.md) |
| Components and views | [Cascade](../cascade.component#readme) |
