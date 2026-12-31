# Getting started

*The guide to Liquefy: how to run it, how to work with it, and where to read on. For developers who build an application on the whole stack. [Cascade](../cascade.component#readme), the front end on its own, has its documentation with its packages. A coding agent starts with [the page for coding agents](../AGENTS.md).*

Liquefy is full stack reactivity for JavaScript. The server and its clients share objects of the application's own classes. The server stores them, a client subscribes to the part it shows and holds live copies of it, and a write on either side reaches everyone who holds the object. There is no API layer between them.

It is four parts, named for the path water takes from under ground to the user:

| Part | Where | What it does |
|---|---|---|
| [Aquifer](../aquifer#readme) | on disk | Records and references in transactions, on LMDB, and a garbage collector: nothing is deleted, and what can no longer be reached is collected. |
| [Deepwell](../deepwell#readme) | objects | Persistent objects of your own classes, as observables: loaded as they are read, let go when nothing holds them, with indexes and lazy migrations. |
| [Fountain](../fountain#readme) | on the server | Users, sessions and rules for reading and writing, and the protocol: each client is sent what its subscriptions select, and every change to it. |
| [Cascade](../cascade.component#readme) | in the browser | The front end: components that render the objects a client holds, and change only what changed. |

**Status.** Cascade is released on npm, and so are Aquifer, Deepwell and Fountain, which are prototypes, at 0.4.0 (each package's README says what is new in each version). The stack is ready to try for internal tools, not yet for the open internet.

---

# 1. Run the examples

You need Node 22 or later, and git.

```console
git clone https://github.com/erobwen/liquefy.git
cd liquefy
npm install
```

**The demo** is the smallest whole application: a board of cards, edited live from several tabs, with each other's cursors.

```console
npm run fountain:demo
```

Open http://localhost:5190 in two tabs, and sign in as `ann` in one and `ben` in the other. See [the demo](../fountain.demo/README.md) for what to try, and what each file does.

**The picture library** is an application of the kind Liquefy is made for: thousands of pictures, imported, previewed and converted by an external program in batches that everyone follows as they run, with a worker process that verifies the originals.

```console
npm run fountain:pictures
```

Open http://localhost:5191, and sign in as `ann`, `ben` or `cy`. See [the picture library](../fountain.pictures/README.md).

Both keep their database in `data`, beside their `server.js`. Stop the server and start it again: the tabs reconnect by themselves, still signed in.

---

# 2. Build an application

Start from [the demo](../fountain.demo/README.md): copy its directory, and change it. Inside the repository it uses the packages as they are there; copied out of it, `npm install` in its directory takes them from npm. It has the parts every application has:

- **`shared/classes.js`**: the model. The same classes on the server and in the browser, each side giving its own base classes. Each class says who may write which of its fields, in `canWrite`. `CODE` is the code version.
- **`server.js`**: a Fountain on an LMDB database, its session class with the methods a client may call, its selectors, which say what a subscription holds, and the protocol and the page served on one port.
- **`src/state.js`**: the client store, connected over a WebSocket, and the subscriptions that follow the session.
- **`src/App.js`**: the page, in Cascade.

Then read [Building on Liquefy](full-stack-guide.md): how an application is meant to be written, and what it must not do. Its rules are few, and they matter: never delete, stop referring instead; answer at once, and do slow work afterwards in a job; let each object show its own state.

---

# 3. The development workflow

It is ordinary Node development, on one server that serves both the protocol and the page.

**Browser code** is served by Vite, inside the server, so a change to it is in the browser as you save. The token is kept in the tab, so the page is still signed in after it reloads.

**Server code** is not watched by default. Restart the server, or run it under Node's watch mode, which restarts it when a file it imports changes:

```console
node --watch server.js
```

The server opens the same database again, and the tabs reconnect by themselves, in a second or two after a restart, ten at the most. Watch the files the server imports, as plain `--watch` does; a `--watch-path` that takes in the whole application directory has restarted in a loop.

**Changing the classes**, while the data is young:

- **Adding a field** needs nothing. Objects stored before it do not have it, so code reads it as possibly `undefined`.
- **Changing a class's version**, or adding a class, changes the classes the server has. Tabs that are open are told to reload, and keep what they had not saved.
- **Renaming or removing a class** whose objects are stored makes them impossible to load: reading one fails with "Unknown class". Keep the old name registered, or start over.
- **Changing what an index is keyed by**, or whether it is weak, does not rebuild it. Call its `rebuild()`, or start over.
- **Starting over** is removing the `data` directory. Early on, it is the quickest way past any change of the model.

**One server to a database.** Starting a second server on the same `data` directory fails, saying which process has it: stop that one first. A server that was killed leaves its lock behind, and the next start takes it over with a warning. The database must be on a local disk, not a network share ([Aquifer](../aquifer/README.md), "One server process to a database").

When the data must be kept, a class has a version and migrations from the versions before it, applied to each object as it is loaded ([the data model](../deepwell/documents/data-model.md)). A deploy that changes the classes reaches the browsers that run the old code by telling them to reload ([code versions](../fountain/documents/code-versions.md)).

**Tests** are mocha, run against a server in the same process. The demo's tests render its page into jsdom against a running server:

```console
npm test -w @liquefy/fountain.demo
```

---

# 4. Backups

A database on LMDB is written to disk at every commit, unless it is opened with `noSync`, as the picture library is when it runs with `LMDB_NOSYNC=1`.

**Back up** while the server runs, with Aquifer's `backup`, which copies the database as it is at one commit:

```javascript
await fountain.well.db.backup("backups/2026-12-06");
```

The directory must not hold a database already. The copy is marked as a backup: opened, it takes a new identity of its own.

**Restore** with the server stopped: put the copy where the database was (its `data.mdb`, in `data` for the demo and `data/db` for the picture library), and start the server. Every client that knew the database before is told to reload, and starts over: what it held, its subscriptions and what it had not saved name objects of the database it knew, which the restored one may have given to other objects ([the protocol](../fountain/documents/protocol.md), L3). Users stay signed in if their tokens are in the copy. What was written after the backup is lost.

**Copying the files** of a stopped database is a backup too, but it keeps the database's identity. Restored, only the commit tells clients apart: a client that had not seen as many commits as the copy has resumes without starting over. Use `backup`.

**Files outside the database**, such as the work directories of the picture library, are not in the copy. Copy them after the backup: a directory made since is then left over, with nothing to remove it, and one removed since, which the copy names, is missing.

---

# 5. Read on

- **[Building on Liquefy](full-stack-guide.md)**: the rules of an application.
- **Fountain**: [the user model](../fountain/documents/user-model.md) (users, sessions, methods and rules), [selections](../fountain/documents/selections.md) (what a subscription holds), [the client store](../fountain/documents/client-store.md), [queries](../fountain/documents/queries.md), [presence](../fountain/documents/presence.md), [jobs](../fountain/documents/jobs.md) and [worker clients](../fountain/documents/workers.md). [The whitepaper](../fountain/whitepaper.md) is the whole design, and why.
- **Deepwell**: [the data model](../deepwell/documents/data-model.md), what a field can hold and how it is stored, and [indexes](../deepwell/documents/indexes.md).
- **Aquifer**: how [the collector](../aquifer/documents/persistent-garbage-collection.md) finds what can no longer be reached, without stopping the database.
