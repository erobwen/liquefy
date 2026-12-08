/**
 * One server process to a database: the lock LmdbStore takes on open, and the check that refuses
 * a database on a network filesystem.
 *
 * Everything above the store assumes it is the only writer: Aquifer's pins are reset on open,
 * Deepwell keeps the objects it has loaded in memory, Fountain its sessions. A second process
 * opening the same database would break all three, and LMDB's own locking is not reliable on a
 * network filesystem. So both are refused, saying who has the database.
 *
 * The lock is a file, `server.lock`, beside the database files, made exclusively, holding the
 * host, the process id and when it was taken. It is removed when the store is closed, and when
 * the process exits normally. A process that is killed leaves it behind: the next open on the
 * same host finds that process gone and takes the lock over, with a warning. A lock from another
 * host is never taken over: whether that server is gone cannot be told from here.
 */

import { execFileSync } from "node:child_process";
import { readFileSync, statfsSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";

export const LOCK_FILE = "server.lock";

/** The error when the database is open elsewhere, or is on a network filesystem. */
export class StoreLockError extends Error {
  constructor(message, code, holder = null) {
    super(message);
    this.name = "StoreLockError";
    this.code = code; // "locked" or "network"
    this.holder = holder; // { host, pid, started } of the lock's holder, for "locked"
  }
}

/** Whether a process of this host, by its id, is running. */
function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM"; // it is there, and not ours to signal
  }
}

function readHolder(file) {
  try {
    const holder = JSON.parse(readFileSync(file, "utf8"));
    return typeof(holder) === "object" && holder !== null ? holder : {};
  } catch (error) {
    if (error.code === "ENOENT") return null;
    return {}; // unreadable: half written, or not ours; treated as held by someone unknown
  }
}

function whoHolds(holder) {
  if (holder.host === undefined) return "an unknown process";
  const whom = holder.host === hostname() && holder.pid === process.pid ? "this process" : `the server on host ${holder.host} (pid ${holder.pid})`;
  return whom + (holder.started ? ` since ${holder.started}` : "");
}

/**
 * Takes the lock of the database in `directory`, which must exist. Returns a function that
 * releases it. Throws a StoreLockError if a running process holds it. `warn` is told when a
 * lock left by a process that is gone is taken over.
 */
export function lockDatabase(directory, { warn = console.warn } = {}) {
  const file = join(directory, LOCK_FILE);
  const mine = { host: hostname(), pid: process.pid, started: new Date().toISOString() };
  const text = JSON.stringify(mine) + "\n";
  for (let attempt = 0; ; attempt++) {
    try {
      writeFileSync(file, text, { flag: "wx" });
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    const holder = readHolder(file);
    if (holder === null) continue; // removed meanwhile: try again
    const stale = holder.host === mine.host && Number.isInteger(holder.pid) && holder.pid !== process.pid && !isRunning(holder.pid);
    if (!stale || attempt > 2) {
      throw new StoreLockError(
        `The database in ${directory} is open by ${whoHolds(holder)}. One server process opens a database at a time. ` +
        `If that server is gone, delete ${file} and open it again.`,
        "locked", holder);
    }
    warn(`aquifer: took over the lock of ${directory} from pid ${holder.pid}, which is gone; it did not close the store.`);
    try { unlinkSync(file); } catch (error) { if (error.code !== "ENOENT") throw error; }
    // Then made again exclusively: of two processes that both found it stale, one gets it.
  }

  let held = true;
  const release = () => {
    if (!held) return;
    held = false;
    process.removeListener("exit", release);
    const holder = readHolder(file);
    if (holder !== null && holder.pid === mine.pid && holder.started === mine.started && holder.host === mine.host) {
      try { unlinkSync(file); } catch { /* gone already */ }
    }
  };
  process.on("exit", release);
  return release;
}

/** Linux's filesystem types (statfs f_type) of network filesystems, by name. */
const NETWORK_TYPES = new Map([
  [0x6969, "nfs"],
  [0x517b, "smb"],
  [0xff534d42, "cifs"],
  [0xfe534d42, "smb2"],
  [0x01021997, "9p"], // also WSL's drives of Windows, /mnt/c
  [0x00c36400, "ceph"],
  [0x5346414f, "afs"],
  [0x6b414653, "kafs"],
  [0x564c, "ncp"],
  [0x47504653, "gpfs"],
  [0x0bd00bd0, "lustre"],
  [0x013111a8, "ibrix"],
]);

/**
 * The kind of network filesystem `directory` is on, such as "nfs" or "cifs", or null for a local
 * one, or one that cannot be told. It tells on Linux (by the filesystem's type) and on Windows
 * (a UNC path, or a drive Windows calls a network drive). Elsewhere it answers null.
 */
export function networkFilesystem(directory) {
  const path = resolve(directory);
  if (process.platform === "win32") {
    if (/^\\\\\?\\UNC\\/i.test(path)) return "network share";
    if (/^\\\\[^?.]/.test(path)) return "network share";
    const drive = /^(?:\\\\\?\\)?([a-z]):/i.exec(path);
    if (drive === null) return null;
    try {
      const out = execFileSync("fsutil", ["fsinfo", "drivetype", drive[1] + ":"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 });
      return /remote|network/i.test(out) ? "network drive" : null;
    } catch {
      return null;
    }
  }
  if (process.platform === "linux") {
    try {
      return NETWORK_TYPES.get(statfsSync(path).type >>> 0) ?? null;
    } catch {
      return null;
    }
  }
  return null;
}

/** Throws a StoreLockError if `directory` is on a network filesystem, as `detect` tells. */
export function refuseNetworkFilesystem(directory, detect = networkFilesystem) {
  const kind = detect(directory);
  if (kind === null || kind === undefined) return;
  throw new StoreLockError(
    `The database in ${directory} is on a network filesystem (${kind}). LMDB's locking is not reliable there, and the ` +
    `database could be corrupted. Keep it on a local disk; or, to open it anyway, pass { networkDisk: true }.`,
    "network");
}
