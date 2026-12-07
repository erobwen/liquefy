# One server per database

## What the studio needs

To be clear about what is locked: **one server process** per database. Any number of users connect to that one
server at the same time, each with any number of tabs (a session each), and that's Fountain's normal way of working.
Only a second *server* opening the same database is refused.

The database lives in the work directory, beside the conversion trees (see `owned-folders.md`). Today two
situations are common:

- **A work directory on a network share** (SMB, from WSL, or NFS).
- **Two servers on one work directory:** a developer's machine and a test machine both pointing at the same shared
  store. Today's studio supports this deliberately: it rereads the folders it didn't write (`listing.py`'s sweep).

With LMDB in the work directory, both become dangerous:

- LMDB's locking is not reliable on network filesystems.
- A second process opening the database ends the first one's pins (`aquifer/documents/backlog.md:62`).
- Deepwell's and Fountain's in-memory state assumes it is the only writer.

The studio has to refuse both clearly ("this work directory is open by the server on host X since 10:42"), rather
than corrupt them.

## What liquefy does today

The single-process assumption is real but implicit:

- pins are reset on open;
- the identity map and the sessions live in memory;
- whitepaper 8.7 calls a single authoritative server "later".

Nothing checks for a second process, and no document mentions network disks (`grep` finds neither).

## Proposal

1. **A lock on open.** `open({ store })` takes an exclusive lock: a lock file beside the database holding host, pid
   and start time, kept with `flock` and checked on open. A second open fails with that information. A stale lock
   (the pid is gone, same host) is taken over, with a warning.
2. **Network disks, detected and refused.** At least on Linux (`statfs` type: `nfs`, `cifs`, `smb2`, `9p`, and WSL's
   `drvfs` for `/mnt/c`), refuse by default, with an option to override. Say so in Aquifer's README.
3. **Documented:** one server process per database, and what to do instead for many machines. That leads to the
   whitepaper's later multi-server design, and for now to **workers on other machines over WebSocket** (already
   planned in `workers.md`). For the studio that's exactly right: one studio server, test machines connecting as
   batch workers.

## How the studio will use it

- The studio keeps its database on local disk. `wastudio setup` checks the work directory with the same detection,
  and suggests a local path for the database if the trees must stay on a share. That needs `trees/` and `db/` to be
  allowed in different places, which `fileRoot`'s separate directory argument already allows.
- Two people who want one store use one server.

## Tests that would show it done

- A second `open` of the same database, in another process, fails and names the first one's host and pid.
- After the first process is SIGKILLed, the next open takes the lock over with a warning.
- `open` on a path whose filesystem type is `nfs` or `cifs` (simulated via a `statfs` hook) fails unless overridden.
