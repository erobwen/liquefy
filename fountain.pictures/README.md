# Pictures

A picture library on the whole liquefy stack: thousands of pictures, imported from a directory of
originals, previewed and converted between formats by an external program, with every client
following the work as it goes. It is the example application of
[the guide](../documents/full-stack-guide.md), and the test bench of
[the Fountain whitepaper](../fountain/whitepaper.md), section 8.19.

```console
npm run fountain:pictures
```

Open http://localhost:5191, and sign in as `ann`, `ben` or `cy`. Import the originals (three
hundred are made the first time, in `originals`). The Explore tab is a file system of tags: every
original is tagged by the directories it was found in, the words of its file's name and its
extension, and a path is a set of tags, which shows the originals that have every one of them.
Click tags on the left, or type one in the path bar and press Enter. Select originals by clicking
them (with Ctrl, several), and give them a tag of your own, or take one away, on the right. Press
View thumbnails: the list becomes a grid, and a worker client, a process of its own, makes a
thumbnail for every original that has none, which appear as it makes them. Select
one original and press Convert, or double-click it: the Convert
tab shows it as the root of a tree of everything converted from it. Pick a node in the tree and
convert it, which adds a node below it. The Batch convert tab shows the same path, smaller, and
converts every original of it, not only the page, to the format chosen: a batch. Ask for several:
they run one at a time, in the order they were asked for, and a batch that overlaps another shares
its conversions, so that an original is converted once. Pick a batch to see how far it has come.
Scrub it, and every conversion it made is removed, the originals not; clear the conversions of
one original in the Convert tab, and the batches that expected them are incomplete. Run a batch
again, and it makes what is missing. Open a second tab
as someone else: it shows the same work, as it
happens. Remove pictures: they are gone at once, in every tab, and their files go in the
background. Verify the originals: a worker client, a process of its own, reads and decodes every
one, and marks the pictures whose original is missing, unreadable or changed, while every tab
watches the count grow. Change or delete a file in `originals` and verify again. Type in the search
box: the originals of the path whose names begin with what you typed, a hundred a page, from a
live query on the server. Tag an original in another tab, and it moves into the path shown, or
out of it, as it is tagged.

The database is on LMDB, in `data`; remove the directory to start over. `DELAY` makes each
conversion take at least that many milliseconds (300 by default), `CONCURRENCY` sets how many run
at once (4), and `VERIFY_DELAY` and `THUMBNAIL_DELAY` make the verifier and the thumbnailer wait
between batches, to watch them work.

Sign in as `admin` for the inspector, in the Inspect tab: the library's raw objects, classes,
users and a validation ([@liquefy/inspector](../inspector/README.md)). A coding agent has the
same, to read: `.mcp.json` gives one started in this directory the inspector's tools, through
[mcp.js](mcp.js), while the server runs. From a shell, `node mcp.js tools` lists them, and
`node mcp.js liquefy_object path=library depth=1` calls one. They read, and change nothing; with
`--write` (`"args": ["mcp.js", "--write"]` in `.mcp.json`) there are two more, which write a
field and call a session method as `admin`.

## How it is made

- `shared/classes.js` - the model, the same on both sides: a library, pictures and conversions
  (both nodes, each owning a work directory: a picture's with a fresh name, a conversion's named
  for what it is, `ppm-gray` inside its source's, claimed with Deepwell's `files.claim`, so that a
  node has one conversion of each kind), thumbnails, and the counts every client shows. And
  the selectors: the library (its counts, its import and its verification, not its pictures), a
  page of pictures with their jobs and thumbnails, and one node with everything converted from it.
- `server.js` - the session's methods, each answered at once (import, verify, browse, search,
  preview, convert, remove, drop a preview, cancel, explore, tag, batch convert, scrub), the job handlers that do the
  work with the converter, and the indexes of the pictures: in the order of their originals,
  which keeps them, and by name and one for each tag, of the pictures that have it, which are
  secondary indexes, and do not (Deepwell's indexes.md, section 9). An index files a member under one
  key, so a picture with five tags is in five indexes; a path of several tags is a query of the
  smallest of them, filtered by the others. A tag that loses its last picture is kept, and not
  listed, so that a query of a path with it stays live. A page of the library, and of a search, is a live query of one of them, a hundred
  pictures, which the client pages by writing its cursors
  ([Fountain's queries](../fountain/documents/queries.md)): a client holds the page it shows, and
  no more of the library. A library from before, kept in pages of a hundred, is migrated as the
  server starts.
- Batches, in `server.js`: a batch is a stored object with its counts, and a set of the
  conversions it expects, an index of its own. The library has the one that runs and those that
  wait. A batch's job finds the originals of its path 25 a transaction, and makes the conversion
  of each, or finds it there; the conversions are ordinary jobs in Fountain's queue, and when the
  last of a batch's has ended, the next batch starts. A conversion knows the batches that expect
  it: when it ends they count it, and when it is removed it is missing from them.
- `workers/verifier.js` - the verifier: a worker client ([Fountain's worker clients](../fountain/documents/workers.md)),
  started by the verify job, signed in as the library's verifier user, which may write only what
  it finds out about the originals. It pages through the library as any client does.
- `workers/thumbnailer.js` - the thumbnailer: another worker client, started by the thumbnails
  job, signed in as the library's thumbnailer user, which may give a picture its thumbnail. It
  reads and scales the originals, and makes the thumbnails itself, as objects of its own. A list
  of originals is subscribed to without thumbnails (the selector "list"); a client that shows
  them subscribes to the same page with them ("pictures"), and holds them only then.
- `converter/` - the external program: `convert.js` reads one picture (BMP, PPM or PGM) and
  writes one result into an output directory, as a real converter would; `generate.js` makes the
  originals, one in a hundred broken.
- `src/state.js` - the client store on Cascade's world, and the subscriptions, which follow what
  the page shows.
- `src/loading.js` - the loading wrapper that every view of a shared object goes through.
- `src/App.js` - the page, its tabs, and the Convert tab, with one original's tree of conversions.
- `src/Batch.js` - the Batch convert tab: the explorer, smaller, the batches, and the one picked.
- `src/Explore.js` - the Explore tab: the tags, the path, the originals of it, and those selected.
- `src/parts.js` - what the tabs share: a job's state, a thumbnail.

What it does not have: no API routes, no serialization, no deletion code, no polling, no cache.

## Measuring

```console
npm run bench -w @liquefy/fountain.pictures -- --pictures=1000
```

runs the server in a process of its own, on LMDB, and measures from other connections how long
the server takes to answer while it imports and tags the originals, verifies them, searches,
shows paths of tags, tags a page, makes every thumbnail, runs two batch conversions that overlap,
scrubs one and removes everything; how long a client is busy with one message; and how long a
client that arrives later waits for the library, its first page, the tags and the batches. The
clients show the library's first page as a list, as the page does. The originals are named by
twenty words and are of three formats, which are their tags: a word has a twentieth of them, a
format a third.

### What it has found (2026-12-04, each size run twice)

On a laptop with performance and efficiency cores, where timings vary by up to two times between
runs.

| | 1,000 pictures | 3,000 pictures |
|---|---|---|
| import, 25 a transaction, each original tagged by its word and its format | 2.4 to 2.8 s; the server answers in 41 to 44 ms (median), 312 ms at most, once | 6.5 to 6.6 s; 33 to 39 ms, 125 ms at most |
| a new client: the library, its first page as a list, the tags and the batches | 0.13 s, 65 kB, the longest message 7 to 10 ms to apply | 0.20 to 0.23 s, 64 kB, the longest message 10 to 14 ms |
| verifying every original, in a worker client, 50 a transaction, a page of a hundred at a time | 1.9 s; the server answers in 0.8 to 0.9 ms (median), 28 ms at most | 4.7 to 5.0 s; 0.8 to 1.1 ms, 33 ms at most |
| a new client searches every name, a hundred a page | the first page in 57 to 76 ms, 65 kB; 10 pages, the slowest 53 ms; the server answers in 0.9 to 1.3 ms (median), 28 ms at most | the first page in 46 to 51 ms, 65 kB; 30 pages, the slowest 50 ms; 0.9 to 1.3 ms, 37 ms at most |
| the first page of a path, asked for and shown: one tag; two tags; a format and a name, a third of the library filtered down to a twentieth of that | 24 to 38 ms (50 originals); 27 to 31 ms (17); 32 to 33 ms (17) | 63 to 64 ms (a full page); 27 to 28 ms (50); 57 ms (50) |
| a page of a hundred given a tag in one call, while another client shows that tag's path, and the tag taken from them again | tagged in 46 to 52 ms, which is when the other client has them; untagged in 44 to 45 ms; the server answers in 11 ms (median), 38 ms at most | 55 to 63 ms; 45 to 126 ms; 8 to 19 ms, 57 ms at most |
| every thumbnail, made by a worker client, 20 a transaction | 990 in 2.1 to 2.2 s; the server answers in 8 ms (median), 35 ms at most; the client that shows a list is sent 15 kB, the one that shows its page with thumbnails 263 kB | 2,970 in 6.3 to 6.7 s; 9 to 11 ms, 110 ms at most; 29 kB, and 337 kB |
| two batches asked for together: a format, and then a word, a third of which the first has converted; 8 conversions at once | the first, 334 conversions, in 14 s; the second, 50 originals and 33 conversions, 1.5 to 1.6 s more; the server answers in 1.2 to 1.9 ms (median), 89 ms at most | 1,000 conversions in 40 to 51 s; 150 originals and 100 conversions, 4.9 to 5.8 s more; 0.9 to 2.2 ms, 138 ms at most |
| scrubbing the first batch, 25 conversions a transaction | 334 removed in 0.29 to 0.43 s, and 17 missing from the second; the server answers in 12 to 16 ms (median), 42 ms at most | 1,000 in 1.1 to 1.3 s, and 50; 12 to 16 ms, 35 ms at most |
| removing all, the first page at a time, which then shows the next | answered in 0.77 to 0.78 s; the slowest call 109 to 112 ms; the server answers in 52 to 56 ms (median), 120 ms at most | 2.8 to 3.4 s; 106 to 134 ms; 59 to 83 ms, 143 ms at most |
| deleting the directories of the conversions left, 20 ms each | 367, after 12 s; the server answers in 1.0 to 1.1 ms meanwhile, 69 ms at most | 1,100, after 37 to 42 s; 1.1 to 1.2 ms, 103 ms at most |

What a new client is sent does not grow with the library: the page it shows, the tags and the
batches, 65 kB together, 17 kB more than before there were tags. Before the library's pages were queries it was sent the whole
library, 0.5 MB at 1,000 pictures and 1.4 MB at 3,000 (2026-12-02). A path of tags is as quick as
a page of the library, also where a filter refuses most of what it reads.

A list holds no thumbnails: the client that shows one is sent 15 to 29 kB while every thumbnail
of the library is made, the counts as they grow, and the client that shows its page with them is
sent the hundred it shows.

A batch is as fast as its conversions: 20 to 30 a second here, two processes each, and the
server answers others in 1 to 2 ms (median) while a thousand are converted. The second batch
converts only what the first has not.

Earlier this day a thousand took 33 to 37 s where they now took 40 to 51 s. That is the machine,
not what changed between: one batch of 334, measured alternately five times on the code before
and after, takes 12.9 to 14.7 s before and 12.6 to 14.0 s after, once 19.2 s, which is about 25 a
second for both. What sets the pace is starting processes: a Node process that does nothing
takes 91 ms to start and end here with 8 at once, 87 a second, and a conversion is two processes
and its work.

Removing everything is what keeps others waiting longest: the server answers others in 52 to
83 ms (median) meanwhile. The calls follow one another with no pause, each removes a hundred
pictures in one transaction and makes every client's page show the next hundred. Tagging a page
of a hundred costs about as much: 46 to 63 ms for the call.

These are the numbers after an index came to take many members out at once (below). Before it,
earlier this day, removing all was answered in 0.9 to 1.5 s at 1,000 pictures and 3.0 to 5.2 s
at 3,000, the slowest call took 127 to 269 ms, and the server answered others in 47 to 135 ms
(median), 294 ms at most.

That was more than the 31 to 45 ms of 2026-12-03, but half of the difference is the machine,
which was about twice as slow on this day. Measured alternately on it, three times each, with
1,500 pictures and two clients watching, a call that removes a hundred takes the server, at
best and in the middle:

| | at best | median |
|---|---|---|
| before the pictures had tags | 66 to 69 ms | 92 to 96 ms |
| with tags, two for each picture | 89 to 111 ms | 128 to 165 ms |
| the same, with a removed picture's own list of tags left as it is, and each tag's count written once a call | 92 to 99 ms | 130 to 139 ms |

So the tags cost a removal about four tenths more. A picture is in the index of each of its
tags, and is taken out of four indexes where it was taken out of two: an index takes a member
out in about 0.1 ms on this machine. Who watches the tags, and whether one
client or two watch the page, changes nothing that can be measured; a third of the pictures
having a conversion adds about a seventh.

What remained was Deepwell's, and is done: an index takes many members out at once, a leaf at a
time (`deleteAll`, Deepwell's indexes.md section 4). Measured alternately, seven times each,
without clients, a call that removes a hundred takes 67 to 101 ms (median) before and 50 to 58 ms
after, of which the indexes take 21 to 32 ms before and 6 to 8 ms after: less than the tags
cost.

On 2026-12-01, at 1,000 pictures: the new client 0.3 s, the previews 16.5 s with answers in 78 ms
(330 ms at most), removing all 3.7 s with the slowest call 770 ms.

A search costs a page, not the library: at 3,000 pictures its first page comes in a twentieth of
the time, and a thirtieth of the bytes, of the whole library.

The verification's reading and decoding, done on the server's thread, would take 2.4 s of it at
3,000 pictures, 86 ms for each batch of 50; in the worker, it keeps no one waiting.

Clients do not freeze while they watch the work: no message took them more than 9 ms. A new client is busy with no message for more than 10 ms. Before gradual delivery (whitepaper 8.18), the whole library came in one message, which took 340 ms to apply, and the server answered others in 138 ms (median) meanwhile; with delivery gradual and the selection still computed whole, the first message took 91 ms. The server does, while it works:
it should answer in milliseconds. Found so far, measured in one process without disk, converters
or network:

- **Fixed: every selection was walked once for each object a transaction changed.** A rule that
  ran again settled its selection at once. Now a selection is settled once, at the end of the
  transaction, and not at all when a rule that ran again gives what it gave before, which is what
  most changes are. A call that gives 100 pictures a job, with 5,000 pictures and two clients:
  from 2.1 s to 0.5 s. One changed field: from 26 ms to 4 ms.
- **Fixed: the background loop spun** on empty collector transactions while a deferred cut was
  not yet due ([background work](../fountain/documents/background.md), B1).
- **Fixed: removing was slow, and slower the larger the library.** Each picture cut from the
  tree makes Aquifer's collector look for another referrer (`quickSwap`), which read every edge of
  the picture's region and of every region flagged on it. The edge index is now kept ordered by
  target too (Aquifer's invariant Y2), the barrier looks up the referrers of all the cuts of a
  transaction together, and a region is read once for all of them. In one process, a call that
  removes 100 pictures: from 0.9 s to 64 ms with 1,000 pictures, from 10 s to 0.6 s with 5,000. In
  the server on LMDB, with 3,000 pictures: from 0.5 s to 0.19 s a call (median).
- **Fixed: every collector step read every cohort's record** to choose what to do; removing
  thousands of pictures makes thousands of cohorts. It reads keys that say which cohorts are
  active and which are ready now (Aquifer's invariant K1).
- **Fixed: reading a record from LMDB** rebuilt its structure each time; shared structures make
  it about four times faster.
- **Fixed: a background turn ran up to eight steps whatever they cost.** It stops after 8 ms.
- **Fixed: a background turn of 8 ms took 13** (2026-12-04). It stopped after the step that
  passed its time and then committed, 3 ms more, and single steps took up to 26 ms. The
  collector now keeps the commit's time out of the steps', and its steps are smaller
  (Aquifer's backlog): a turn takes 8.2 ms (median) while what 1,500 removed pictures left is
  collected, and 11 ms for nine in ten, from 13 and 21. More turns means more commits: that
  work takes a quarter longer in all.
- **Fixed: splitting a region was one step, and could take a second.** An import added a hundred
  pictures at a time to the library's region, which grew far past its cap, and each split worked
  over all of it. New objects are now placed so that regions stay near the cap as they fill: a
  new object's subtree of new objects goes whole where it fits, or into a new region (Aquifer's
  invariant A5). With 3,000 pictures, removing everything is answered in 3.6 s instead of 6.4,
  the server answers in 89 ms meanwhile instead of 180, and no step takes a second.
- **Fixed: collecting what was removed was slow, and slower the more there was.** Each removed
  picture became a cohort of its own, with its own deferral, mark and check, and no region was
  ever condemned whole, so nothing could be suspended; and each step read the keys of every
  cohort. Cuts made together now form one cohort when they come due (Aquifer's design §9.3), and a
  step reads one key to choose the next cohort. Three thousand removed pictures are collected in
  2.9 s instead of 100 (890 steps instead of 10,560), and in the server the directories they
  owned are gone after 33 s instead of 212, nearly all of it the slow disk, while the server
  answers in 2 ms (median).
- **Fixed: a client spent tens of milliseconds on every message, once it held thousands of
  objects.** The client store recounted every subscription's members over every object it held
  each time the server sent anything. During a batch of previews, hundreds of small messages came
  in a row, and the client was busy for 11 seconds at a stretch: in a browser, the page would have
  frozen. It now keeps the counts as members join and leave, and looks only at the objects a
  message changed. A client's longest message during the previews: from 25 ms to 4.5 ms. The
  "server answers" of earlier runs during the previews, up to 23 seconds, were this: the measuring
  process, which is also the clients, could not read the answers. The server, timed alone, never
  took more than a few hundred milliseconds. (The bench's pinger also ran several pings at once
  from the second phase on, which made its numbers unreliable; it pings one at a time now. With
  `TRACE=1` it reports pauses in its own event loop.)
- **Fixed: an import transaction cost more the larger the library.** A page of 100 pictures took
  60 ms at first and 230 ms with 6,000 pictures and two clients. At each commit Aquifer looked up
  every reference of every changed record, not only the new ones: the page's other pictures, the
  library's pages, and each pin's bucket; and the pins were kept in 64 buckets, so that each pin
  rewrote a sixty-fourth of everything pinned. Aquifer now looks up only the references a
  transaction adds, and pins are kept in 4,096 buckets. A page costs the same however large the
  library. Deepwell extends a selection from what its rules added, instead of walking all of it,
  when they only added. And the import writes 25 pictures a transaction. During the import, with
  3,000 pictures, the server answers in 37 ms (median) instead of 122, and 84 ms at most.
- **Fixed: releasing thousands of tombstones was quadratic.** Each release read every
  tombstone's key to find the next. With 3,000 pictures, the directories took 524 s to delete;
  they take 32 s, nearly all of it the slow disk.
- **Fixed: starting each converter held up the server.** Starting a process blocks the thread
  that does it, on Windows for 5 to 20 ms. The previews started one for each picture, and the
  server answered in 34 ms (median) meanwhile. `runProcess` starts programs from a thread of its
  own: 11 ms.
- **Not the disk: commits.** Each transaction's commit costs about 0.7 ms here, durable or not:
  writing its pages, not waiting for the disk. Without flushing to disk the server answers no
  faster (2026-12-02; this said otherwise before). There were 7,000 commits in a run at 1,000
  pictures, half of them the collector's steps and its reading of its backlog in a transaction
  of its own. It reads the backlog without one now, and the steps of a turn share a commit
  (Aquifer's `store.batch()`): 2,400 are left, most of them tombstones released one at a time
  in the background, and jobs' transactions.
- **Fixed: the collector kept the server busy for seconds after an import** (2026-12-03). The
  steps of a batch were each a child transaction of LMDB's, for the batch to undo one alone; a
  child transaction costs 1.2 ms however little it writes, more than the commit the batch
  saves, and nine tenths of a step. After an import of 2,000 pictures the collector, with only
  region upkeep to do, ran turns of 11 to 16 ms back to back for 4 s, and the server answered in
  12 ms (median) meanwhile. The batch is atomic now, not each step in it: the collector is done
  0.1 s after the import, and the import itself takes 2.1 s, from 3.5 (measured beside another busy process: the ratios hold, the times are high).
- **Fixed: single waits of 80 to 160 ms while the collector worked.** A step that finished a
  check also began the reclaim: up to 200 objects checked and 200 deleted, 90 ms. And a check
  read the same cluster records again and again to tell whether a region is inside a cluster,
  decoding each anew: 100 ms for a check step on LMDB. A step now does one budget of work, a
  reclaim deletes 50 objects a step, and a step keeps the cluster records it has read. While the
  collector works in the background, the server answers in 64 ms at most, from 80 to 160.
- **Fixed: signing in held the server up for 100 to 130 ms.** The password is checked with
  scrypt, which is slow on purpose, and a session method is synchronous. A call that hashes
  passwords is now prepared first, on Node's thread pool, and then runs as any other (Fountain's
  user model, A1a). While a new client signs in, the server answers others in 22 to 56 ms at
  most, from 110 to 130.
- **Fixed: a call that queued 100 previews held the server up for 150 to 250 ms.** It made some
  300 objects in one transaction: the jobs, the preview directories, the job index's entries.
  The job index checked all of a node's entries again on each insert (Deepwell checks a node's
  new entries only, `frozenArrayFrom`), and Aquifer's barrier read the same metadata records
  again and again (a `GcState` keeps them for its transaction); an import page went from 31 to
  25 ms. And the call now queues 10 previews, and a job queues the rest, 10 a transaction, with a
  pause between (guide, section 2.7). A call takes about 45 ms; during the previews, the server
  keeps others waiting 93 ms at most, from 148 at 1,000 pictures and 247 at 3,000.
- **Fixed: a selection was walked whole when what a rule selects lost objects**, as when
  pictures are removed: two clients' selections of 3,400 objects each, for every call that
  removed a page. A selection now keeps a spanning tree of itself, and, for each object, the
  members that select it: what a rule no longer selects is looked at with what hangs from it in
  the tree, and leaves unless something outside still selects it (Deepwell's design, section
  3.7). And Aquifer's barrier wrote a region's record once for each object cut from it, a hundred
  times a call: a `GcState` now writes the cluster records it changed once, at the end. A call
  that removes a page takes 25 to 35 ms in one process; in the server, the rest of its time is the
  commit, the cuts, the deliveries and the splices, about even.
- **Fixed: the collector resolved the cuts that came due together in one step**, 200 at a time,
  each tried for a quick swap with a search for its referrers: 60 to 140 ms. A step now resolves
  50 (`deferralBudget`), and those of the same transaction's cuts that later steps resolve join
  the cohort the first started, so that they are still collected together; the collector finishes
  such a group before it takes a ready cohort. While pictures are removed, the server keeps others
  waiting 26 ms at most with 1,000 pictures, and 71 with 3,000.

```console
npm test -w @liquefy/fountain.pictures
```

imports, previews, converts, chains conversions, fails on a broken picture, removes, lets a
preview go, verifies the originals in a worker client, finds those missing or changed, and
stops it when its job is cancelled, searches by name as the names change, pages through every
picture, gives a client the page it shows and no more of the library, and migrates a library kept
in pages; tags originals and shows the paths of tags, live; makes thumbnails in a worker client;
and runs, shares and scrubs batch conversions; against a running server, with a client over a
WebSocket.
