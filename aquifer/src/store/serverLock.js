/**
 * One server per database (documents/one-server-per-database.md). A database is opened by one
 * process at a time: LMDB's own locks do not keep a second one from resetting the first one's
 * readers, and Deepwell and Fountain keep in memory what they take to be the only writer's state.
 * So `LmdbStore` takes a lock when it opens, and refuses a database on a network disk, where file
 * locks and memory maps are not to be relied on.
 *
 * The lock is a file in the database's directory, `server.lock`, made only if it is not there,
 * and saying who holds it: `{ host, pid, since }`. A second open, by any process, is refused, and
 * told who holds it. A lock whose process is gone, on this host, was left by a crash: it is taken
 * over, with a warning. One held on another host is never taken over: whether its process is gone
 * cannot be known from here.
 */

import { closeSync, openSync, readFileSync, statfsSync, unlinkSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";

export const LOCK_FILE = "server.lock";

/**
 * Network file systems, by the type `statfs` gives (Linux's magic numbers): a database on one is
 * refused unless the application says otherwise. WSL's drives of Windows (/mnt/c) are 9p.
 */
export const NETWORK_DISKS = new Map([
  [0x6969, "NFS"],
  [0xff534d42, "CIFS"],
  [0xfe534d42, "SMB2"],
  [0x517b, "SMB"],
  [0x01021997, "9p (on WSL: a Windows drive)"],
  [0x564c, "NCP"],
  [0x5346414f, "AFS"],
  [0x47504653, "GPFS"],
  [0x0bd00bd0, "Lustre"],
  [0x013111a8, "IBRIX"],
  [0x6b414653, "AFS (kAFS)"],
  [0x00c36400, "Ceph"],
]);

/** What kind of network disk a directory is on, or null for a local one (or one that cannot be told). */
export function networkDiskOf(directory, statfs = statfsSync) {
  const type = Number(statfs(directory).type) >>> 0;
  return NETWORK_DISKS.get(type) ?? null;
}

/**
 * Takes the lock of the database in `directory`, or throws, saying who holds it. Returns the
 * function that lets it go. `warn(message)` is told of a lock taken over from a process that is
 * gone.
 */
export function takeLock(directory, { warn = (message) => console.warn(message) } = {}) {
  const file = join(directory, LOCK_FILE);
  const mine = { host: hostname(), pid: process.pid, since: new Date().toISOString() };
  for (let attempt = 0; attempt < 3; attempt++) {
    // Made, if no one has it
    const made = makeExclusive(file, JSON.stringify(mine));
    if (made) return () => letGo(file, mine);
    // Held: by a process gone on this host - taken over - or by a server that may be running
    const text = readText(file);
    if (text === null) continue; // let go meanwhile
    const holder = parse(text);
    if (holder !== null && holder.host === mine.host && holder.pid !== process.pid && !alive(holder.pid)) {
      warn("The database at " + directory + " was left locked by process " + holder.pid + " (since " + holder.since + "), which is gone: taken over.");
      if (readText(file) === text) unlinkSync(file); // (unless someone else took it over meanwhile)
      continue;
    }
    throw new Error(holder === null
      ? "The database at " + directory + " is locked (" + file + "), and the lock does not say by whom: one server per database. Remove the file if no server has it open."
      : "The database at " + directory + " is open by the server on " + holder.host + " (process " + holder.pid + ") since " + holder.since + ": one server per database.");
  }
  throw new Error("The database at " + directory + " could not be locked: its lock came and went while it was asked for.");
}

/** Makes the file only if it is not there: whether it was made. */
function makeExclusive(file, text) {
  let descriptor;
  try {
    descriptor = openSync(file, "wx");
  } catch (error) {
    if (error.code === "EEXIST") return false;
    throw error;
  }
  writeSync(descriptor, text);
  closeSync(descriptor);
  return true;
}

/** Lets the lock go, if it is still this one's. */
function letGo(file, mine) {
  const holder = parse(readText(file));
  if (holder !== null && holder.pid === mine.pid && holder.host === mine.host && holder.since === mine.since) unlinkSync(file);
}

function readText(file) {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function parse(text) {
  if (text === null) return null;
  try {
    const value = JSON.parse(text);
    return value && typeof(value.host) === "string" && Number.isInteger(value.pid) ? value : null;
  } catch (error) {
    return null;
  }
}

/** Whether a process of this host is alive: one that exists, whoever's it is. */
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}
