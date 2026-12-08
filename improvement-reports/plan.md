# Plan: what liquefy does about the studio's reports

The reports in this folder were checked against liquefy at `9da2c93`: what they say liquefy does today is what it
does. This plan puts their proposals in the order the studio needs them, says where each change goes, and lists the
decisions to make before the work starts. The items in each step are in the order to do them.

The studio's phases set the order: 0 (Cascade), 1 (the database), 2 (local user), 3 (the store), 4 and 5
(conversions, batches), 7 (shared servers). Each step below is one release: of the Cascade packages for step 1, of
Aquifer, Deepwell and Fountain for the rest, each a minor version while at 0.x.

## Step 1. Cascade 4 upgrade: small, documents and one guard (phase 0, done in the studio)

**Done** in cascade.component 4.1.0, not yet released. The import map was checked in a browser: the manual's example
runs with no bundler.

1. `cascade/docs/upgrading-to-4.md`: a first section, "The reactive package is renamed": `@liquefy/cascade.reactive`
   is `@liquefy/reactive` from 4.1.2, and imports, aliases and import maps change with it.
2. `Component`: a getter `unobservable` that throws "`unobservable` is `untracked` since Cascade 4.0 (see
   upgrading-to-4.md)", and a check in the constructor for a class that defines `initialUnobservables`. Both are
   removed in 5.0.
3. A section in `cascade.component`'s README, and in the manual's project setup, "Without a bundler": the import
   map, and the promise that the packages import each other by bare names only.
4. A test that keeps the promise: every `import` in the packages' `src/`, tests excepted, is relative within its
   package or a bare package name.

Release: cascade.component 4.1.0 (a new check), and the others only if their READMEs change.

## Step 2. One server per database (phase 1)

**Done** in Aquifer 0.2.0, not yet released, with Deepwell and Fountain 0.1.4, which take it. Checked with the
picture library: a second server on the same data directory refuses, naming the first; after the first is killed, the
next start takes the lock over with a warning. Not covered: macOS (nothing is refused there), and a Windows mapped
drive, which is detected by `fsutil` but could not be tried here.

In Aquifer's `LmdbStore`, so that every layer above it is covered:

1. **A lock on open.** A lock file beside the database, `server.lock`, with host, pid and start time. It is made
   exclusively (`open(..., "wx")`) and removed on close.
   - If it exists for this host and its pid is gone, it is stale: take it over with a warning.
   - Otherwise, refuse with "this database is open by the server on host X, pid N, since 10:42".
   - A lock from another host is never taken over automatically. The error message says how to remove it once
     that server is known to be gone.
2. **Network filesystems refused.** `fs.statfs` on the database's directory: NFS, SMB/CIFS, 9p (WSL's `/mnt/c`)
   are refused unless `open({ networkDisk: true })`. On Windows, a UNC path (`\\server\...`) and a mapped network
   drive are refused the same way. Detection goes through a function that tests can replace.
3. **Documents.** Aquifer's README and Deepwell's design: one server process per database, and why (LMDB locking,
   pins, the identity map, the sessions). For many machines, one server and workers that connect to it from other
   machines (`workers.md`).

Tests: two processes, where the second fails and names the first; a SIGKILLed first, whose lock the next open takes
over; a replaced `statfs` that says `nfs`.

## Step 3. A trusted local user (phase 2)

**Done** in Fountain 0.2.0, not yet released (it also takes Aquifer 0.2.0, from step 2). One change from what is
written below: `serveWebSockets` attached to an HTTP server does not decide where that server listens, so it
cannot refuse to listen. With a local user, it refuses every connection that does not arrive over loopback, and
reports through `onError` when the server listens beyond it. On a port of its own, it listens on `127.0.0.1`. A
connection signed in as the local user is given no token, so none piles up in the database.

From the login report, the part the studio needs first:

1. `createFountain({ localUser: { name: "local" } })`: the user is made once, and every connection without a token
   is signed in as it.
2. `serveWebSockets` gets `allowedOrigins`, and refuses a connection whose Origin or Host isn't allowed (DNS
   rebinding). With `localUser`, it refuses to listen on anything but loopback unless told otherwise. Without that
   guard, a local user on a reachable port would be an open door.
3. Small fixes from the same report:
   - `enable(user)` writes inside `well.atomic`;
   - `fountain.signInAs(session, user)` replaces the undocumented `bind` for server code;
   - `fountain.setPassword(user, password)` gives an admin reset.

## Step 4. Objects that own folders (phase 3)

**Done** in Deepwell 0.2.0 and Aquifer 0.2.0 (`db.pathTo`, `db.tombstoneCount`), not yet released, except weakly
held index members (item 7's second half), which is step 7. How it differs from what is written below:

- Item 1: the order at start is made safe by having the releases wait, not by `open({ files })`. A class with a
  static `canRelease(well)` that says false has its tombstones passed over, without counting as failures, and
  `Directory` says false until the file root is given. Deepwell's index, which loads in a browser, cannot import
  `files`, and the waiting covers every order.
- Item 3: the give-up is general. After `releaseAttempts` (10) failures, a class's static `abandon` is called,
  and the tombstone cleared; `Directory.abandon` moves the folder to `.unowned/`. It reaches the application as a
  rejected release, which Fountain's `startWork({ onError })` already reports.
- Item 4: `sweep` judges the top level of the root only. Fresh names are listed apart as `unchecked`, since
  telling which have objects would read the whole store.
- Item 6: only claimed folders are renamed and moved. A folder made by `inside()` within one that moves is
  refused when it is next used, with an error that says why.

Adopting 10,500 nested folders took about four seconds on a store in memory.

In `@liquefy/deepwell/files`. Most of the model exists; these close the gaps, roughly by how soon the studio hits
them:

1. **Order at start.** `open({ store, files: { root } })` sets the file root as the store opens. A `Directory`
   loaded without a root then cannot happen; `fileRoot()` stays for whoever opens without it.
2. **Adopting an existing tree.** `files.adopt(parent, name)` claims a path that must already exist. A note in
   design §9.5 describes adopting many folders: batches per transaction, resumable because claiming again gives the
   same object.
3. **Pending work visible, and a release that gives up.**
   - `well.pendingReleases` holds a count, observable, for the status box.
   - After N failed attempts, a release moves the folder to `.unowned/` and reports through `onError`.
4. **Orphans, reported.** `files.sweep({ act: "report" | "aside" })` walks the root at the depth of claimed paths.
   `report` lists unowned folders; `aside` moves them to `.unowned/`. It never deletes.
5. **A grace period.** `fileRoot(well, dir, { grace })`: a released folder goes to `.removed/<date>-<name>`, a
   `startWork` step deletes it after `grace`, and claiming the original path again within it brings it back.
6. **Rename and move.** `files.rename(dir, name)`, `files.move(dir, parent, name?)`. The registry changes in the
   transaction, with the intent recorded; the disk follows after commit, and an intent left by a crash is completed
   at the next start.
7. **Indexes and liveness.**
   - `well.whyAlive(object)` comes first: the path from the root that holds it. It also answers "why is this folder
     still on disk?".
   - Then weakly held members (decision D4).
8. A sentence in §9.5: `files` is for what the application owns. Paths outside the root are plain strings, read
   and never released.

## Step 5. Workers that die, and jobs that hang (phases 4 and 5)

**Done** in Fountain 0.2.0, not yet released, with step 3. The breaking change to `exited` is in the same version.
How it differs from what is written below:

- A process that dies of an error is told from one that exits with a code by what Node prints on stderr as it
  dies, its error and stack, or V8's fatal error. A thread's error comes from the thread itself.
- A module that is not there is found before anything is started, and is `spawn-failed`. Node would start, and
  fail to load it.
- A server that closes now queues its running jobs itself. Only a server that stopped without closing leaves jobs
  `running`, so only a crash counts towards `bootRestarts`, and a deploy does not.
- Process groups on POSIX are built, and tested on Windows only, where `taskkill /T` is used.

In Fountain, `fork` and `jobs.js`. Breaking: `exited` resolves to an object instead of a code. It is released as
0.x minor, and `end.code` is kept.

1. **`exited` says how it ended, and always settles.** `{ code, signal, reason, error, stderr }`, with reason
   `done`, `failed`, `crashed`, `stopped`, `unresponsive`, `timeout` or `spawn-failed`.
   - stderr is piped, and its last few kB are kept.
   - A thread's uncaught error is kept, no longer dropped.
   - A spawn error settles `exited` and unbinds the session.
2. **Stopping for real.**
   - `stopGrace`: SIGTERM, then SIGKILL after the grace (a thread is terminated).
   - `killTree`: on POSIX the child gets a process group of its own and `kill(-pid)` reaches it all; on Windows,
     `taskkill /T /F`.
   - `runProcess` gets both, for PHP → Java.
3. **Liveness and limits.**
   - `heartbeat: { every, missed }`, answered by `connectParent` without the application's help;
   - `timeout` for the whole lifetime.
4. **The parent gone means stop.** `connectParent(store, { onParentLost })` exits by default: on IPC disconnect for
   a process, on the port closing for a thread.
5. **Worker tokens in memory only** (decision D5). With that, a server crash cannot leave a stored worker token
   behind.
6. **Visibility.**
   - `createFountain({ onWorkerEnd })`.
   - The job that forked a worker holds `worker: { pid, started, lastSeen }`, written by the server.
   - `fork` outside a job is tracked too, so `fountain.close()` stops it.
7. **Jobs.**
   - `retry: { max, backoff, when }`, which makes `attempts` mean something.
   - `bootRestarts`: a job found running at boot more than N times is failed ("did it crash the server?").
   - `timeout` per kind, which aborts the job's signal and so kills its processes.
   - Also: `cancelJob` without a runner calls `onChange`.

Tests: the report's list, in `worker.test.js` and the jobs tests. The test for the tree, which spawns `sleep`
grandchildren, needs a Windows variant.

## Step 6. Login through another system, and HTTP (phase 7)

**Done** in Fountain 0.2.0, not yet released, with steps 3 and 5. The user model, A3a and A5 to A8, says so.
How it differs from what is written below:

- The cookie is not set over the socket, which cannot set one. `sessionCookie(fountain, options)` is a small
  handler the application mounts: the page posts its token to it after signing in (`rememberSignIn`), and it
  checks the token and the page's origin and sets the cookie; `forgetSignIn` deletes it and ends the sign-in.
  `serveWebSockets({ cookie })` and `authenticate(fountain, req, { cookie })` read it.
- `admit` is given null for a user not yet made, and false then makes no user.
- The tabs of a browser are not several sessions on one token: connections with the same token share its live
  session, so signing out in one ends it in all, without telling each.
- A synchronous call of `signInWith` with a provider that answers later fails, saying so; server code uses
  `fountain.callAsync`.

1. **Asynchronous identity providers.** `signInWith` awaits the provider outside any transaction, as
   `preparesCall` does for passwords; the lookup, the user and `bind` then follow in one transaction. A synchronous
   provider is unchanged.
   - App methods stay synchronous (decision D1).
2. **`admit(user, issuer, claims)`** on every sign-in. Providers may return claims every time. `false` refuses the
   sign-in and disables the user, which ends their sessions.
3. **Sliding tokens, swept.**
   - `slidingTokens: true`: `resume` and use move the expiry forward, written at most once a minute.
   - A `startWork` step deletes expired tokens in batches, like `forgetApplied`.
4. **A cookie, and HTTP.**
   - `serveWebSockets({ cookie: { name, secure } })`: an HttpOnly cookie set at sign-in and read at the upgrade.
     The token in `hello` stays, for workers and other clients.
   - `@liquefy/fountain/http`: `authenticate(fountain, req)`, from the cookie or a Bearer header, returns the user,
     or null for none, expired or disabled.
   - Signing out in one tab ends the sign-in in all of the browser's tabs: the other sessions on the same token are
     unbound and told so.
5. **Documents.**
   - The user model: providers, `admit`, cookies, `authenticate`.
   - The guide's "Never do these": an HTTP route for uploads and downloads is allowed, authorized with
     `authenticate`, until blobs over HTTP (whitepaper 8.17) are built.

## Step 7. Primary and secondary indexes (phase 3)

**Done** in Deepwell 0.2.0 and Aquifer 0.2.0, not yet released, with step 4. Deepwell's indexes.md, section 9
(W1 to W6), says what it does; the guide, section 2.1, teaches both kinds.

Decision D4, as Robert put it: both kinds are needed. An index keeps its members by default, a **primary** index,
the collection a kind of object lives in. One whose class says `static weak = true` is a **secondary** index,
which orders objects that something else keeps: it holds them by weak references, and a member that is reclaimed
leaves it.

1. **Weak leaves.** A secondary index's leaves, and those of `dependencies`, hold weak references. `whyAlive`
   does not show it.
2. **Taken out after the collector.** As the collector deletes a member's record, Aquifer's `tombstone` hook keeps
   where it was filed in each index that is not reclaimed with it (the hook is given `isDead(other)` for that).
   Deepwell takes the entries out with the index's own code at the next `work()`, right after the collector's
   step, and clears the tombstone, or leaves it for a release. A store that stopped in between finds them when it
   next works. Aquifer gets `db.tombstone(id)` and `db.clearTombstones(ids)`.
3. **Reads pass over what is being reclaimed**, without counting it against `limit`, so that a query's page is
   full. `size` counts it until it is taken out.
4. **A secondary index stores nothing.** A member added in a transaction that nothing stores is taken out at its
   end, rather than the transaction being refused.

How it differs from the design (Deepwell's design, 7.2): the index's removal code runs after the collector's step,
not before the reclaim, from a tombstone written in the step's transaction. A secondary index lists a member until
it is reclaimed, which can be a while after nothing keeps it, so an application that shows the index still takes a
removed object out of it, for people to see it go at once; the picture library does.

## Decisions before the work starts

Each has a recommendation.

- **D1. Asynchronous work in session methods.** The report asks only for async identity providers.
  - Recommended: allow exactly that, and keep app methods synchronous. "Make the object, queue a job, return"
    stays the rule, and sign-in is the one place where the answer itself must wait.
- **D2. `secure: "auto"` for the cookie** reads `X-Forwarded-Proto`, which any client can send.
  - Recommended: only with `trustProxy: true`; otherwise `secure` is true or false as given.
- **D3. Grace period: in `files`, or `hold()` in Deepwell.**
  - Recommended: in `files` (`grace`), as the report also prefers. A general hold can come later, if something
    other than folders needs it.
- **D4. Indexes that keep their members.**
  - Recommended: weakly held members as the indexes document plans: a member reclaimed elsewhere drops out of the
    index. It is the larger change (M3, and the collector), so `whyAlive` comes first; with it, the studio can
    remove nodes from indexes explicitly until then.
  - The report's `{ owns: false }` would be the same thing under another name.
- **D5. Worker tokens never stored.**
  - Recommended: yes. A worker's session lives exactly as long as its process.
  - Sweeping marked tokens at boot is the fallback, if a stored token turns out to be needed for a worker that
    reconnects.
- **D6. Where the reports live.** This folder is the studio's to write in.
  - Recommended: when a step is done, its report's status says so, with the version that has it. Its rules move
    into liquefy's own documents; the report stays as the record of why.
