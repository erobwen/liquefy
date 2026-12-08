/**
 * The store on LMDB (the `lmdb` package), with the same interface as MemoryStore: ordered string
 * keys, prefix ranges, and atomic transactions whose reads see their own writes
 * (documents/persistent-garbage-collection.md §4.1).
 *
 *   const store = new LmdbStore("data/my-database");
 *   const db = new Database({ store });
 *   ...
 *   store.close();
 *
 * Everything the database and the collector know is in the store, so a database opened again on
 * the same path continues where it was, in the middle of a collection if need be.
 *
 * It is not exported from the package's index, which must also load in a browser: import it
 * from "@liquefy/aquifer/lmdb".
 *
 * One server process opens a database at a time (lock.js). Opening one that another running
 * process has open throws a StoreLockError naming it: its host, its process id and since when.
 * So does opening one on a network filesystem, unless { networkDisk: true } is given.
 *
 * One difference from MemoryStore: a read of the store itself during a transaction sees that
 * transaction's writes, since LMDB has a single write transaction. Nothing in the database
 * depends on the difference.
 */

import { open } from "lmdb";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { lockDatabase, refuseNetworkFilesystem } from "./lock.js";

export { StoreLockError, LOCK_FILE, networkFilesystem } from "./lock.js";

/** The end of the key range of a prefix: keys are ASCII, so this sorts after all of them. */
const END = "￿";

export class LmdbStore {
  /**
   * @param path     directory of the database files (created if missing)
   * @param options  passed to lmdb's open(); for example { noSync: true } trades durability of
   *                 the last transactions for speed, as tests do. And Aquifer's own:
   *                 - networkDisk: true opens a database on a network filesystem, which is
   *                   otherwise refused
   *                 - warn(message) is told when a lock left by a process that is gone is taken
   *                   over (console.warn)
   *                 - networkFilesystem(path), the check for a network filesystem, for tests
   */
  constructor(path, { networkDisk = false, warn = console.warn, networkFilesystem, ...options } = {}) {
    mkdirSync(path, { recursive: true });
    if (!networkDisk) refuseNetworkFilesystem(path, networkFilesystem);
    this.unlock = lockDatabase(path, { warn });
    // Shared structures: the shape of a record is stored once, not with every value, which makes
    // reading a record about four times faster (measured 2026-12-01: 0.6 µs against 2.2). Values
    // written without it are still read.
    try {
      this.db = open({ path, sharedStructuresKey: Symbol.for("structures"), ...options });
    } catch (error) {
      this.unlock();
      throw error;
    }
    this.batchTransaction = null; // the write transaction that batch() shares, while one runs
    this.batchFailed = false; // a transaction in the batch threw: the batch is aborted
    this.batchIsAtomic = true; // see batch()
    this.inTransaction = false;
    this.observers = [];
    this.writes = null;
  }

  /** See MemoryStore.observe. */
  observe(observer) {
    this.observers.push(observer);
    return () => {
      this.observers = this.observers.filter((other) => other !== observer);
    };
  }

  notifyRead(key) {
    for (const observer of this.observers) observer.read?.(key);
  }

  get(key) {
    if (this.observers.length > 0) this.notifyRead(key);
    return this.db.get(key);
  }

  has(key) {
    if (this.observers.length > 0) this.notifyRead(key);
    return this.db.doesExist(key);
  }

  /** Entries whose key starts with `prefix`, in key order, as [key, value] pairs. */
  range(prefix) {
    const result = [];
    for (const { key, value } of this.db.getRange({ start: prefix, end: prefix + END })) {
      if (this.observers.length > 0) this.notifyRead(key);
      result.push([key, value]);
    }
    return result;
  }

  /** The first key starting with `prefix`, or undefined. */
  first(prefix) {
    for (const key of this.db.getKeys({ start: prefix, end: prefix + END, limit: 1 })) {
      if (this.observers.length > 0) this.notifyRead(key);
      return key;
    }
    return undefined;
  }

  /** Keys starting with `prefix`, in order. */
  keys(prefix) {
    const result = [];
    for (const key of this.db.getKeys({ start: prefix, end: prefix + END })) {
      if (this.observers.length > 0) this.notifyRead(key);
      result.push(key);
    }
    return result;
  }

  /** Keys from `start`, included, to `end`, not included, in order, at most `limit`: one cursor for a span of several prefixes. */
  keysBetween(start, end, limit = Infinity) {
    const result = [];
    for (const key of this.db.getKeys(limit === Infinity ? { start, end } : { start, end, limit })) {
      if (this.observers.length > 0) this.notifyRead(key);
      result.push(key);
    }
    return result;
  }

  /**
   * Runs `fn(view)` with a view that reads and does not write, outside any write transaction:
   * for what only reads, which a write transaction would make pay for a commit.
   */
  read(fn) {
    return fn(readView(this));
  }

  /**
   * Runs `fn()`, in which every `transaction()` shares one LMDB write transaction, committed
   * once at the end: for many small transactions in a row, such as the collector's steps in one
   * turn, each of which would otherwise pay for a commit of its own (about 0.7 ms here, measured
   * 2026-12-02, where the steps' own work was a third of that).
   *
   * The batch is atomic, not each transaction in it: one that throws aborts the whole batch,
   * even if `fn` catches what it threw, and the error is rethrown. A child transaction of LMDB's
   * would undo one alone, but costs about 1.2 ms however little it writes (measured 2026-12-03,
   * on Windows), which is more than the commit that the batch saves.
   */
  batch(fn) {
    if (this.batchTransaction !== null || this.inTransaction) return fn();
    return this.db.transactionSync(() => {
      this.batchTransaction = new Transaction(this);
      this.batchFailed = false;
      try {
        const value = fn();
        if (this.batchFailed) throw new Error("A transaction in a batch threw: the batch is aborted.");
        return value;
      } finally {
        this.batchTransaction = null;
        this.batchFailed = false;
      }
    });
  }

  /**
   * Runs `fn(transaction)` in one LMDB write transaction and commits it. Returns what `fn`
   * returns. If `fn` throws, the transaction is aborted and the error is rethrown. Inside
   * `batch()`, it shares the batch's.
   */
  transaction(fn) {
    if (this.inTransaction) throw new Error("Transactions do not nest");
    if (this.batchTransaction !== null) return this.transactionInBatch(fn);
    this.inTransaction = true;
    this.writes = this.observers.length > 0 ? new Map() : null;
    try {
      const result = this.db.transactionSync(() => fn(new Transaction(this)));
      if (this.writes !== null) {
        const writes = [...this.writes];
        for (const observer of this.observers) observer.commit?.(writes);
      }
      return result;
    } finally {
      this.inTransaction = false;
      this.writes = null;
    }
  }

  /** A transaction in a batch: its writes go into the batch's transaction (see batch()). */
  transactionInBatch(fn) {
    this.inTransaction = true;
    this.writes = this.observers.length > 0 ? new Map() : null;
    try {
      let result;
      try {
        result = fn(this.batchTransaction);
      } catch (error) {
        this.batchFailed = true; // what it wrote cannot be undone alone
        throw error;
      }
      if (this.writes !== null) {
        const writes = [...this.writes];
        for (const observer of this.observers) observer.commit?.(writes);
      }
      return result;
    } finally {
      this.inTransaction = false;
      this.writes = null;
    }
  }

  /**
   * Copies the database into the directory `path` (made if missing; it must not hold a
   * database), as it is at its last commit, while it stays open: LMDB's copy runs in a read
   * transaction, and writes go on meanwhile. `marks`, keys and values, are then written into
   * the copy alone. Database.backup() marks it as a backup.
   */
  async backup(path, marks = {}) {
    if (this.inTransaction || this.batchTransaction !== null) throw new Error("A backup is not made inside a transaction.");
    if (existsSync(join(path, "data.mdb"))) throw new Error(`There is a database in ${path} already.`);
    mkdirSync(path, { recursive: true });
    await this.db.backup(path, false);
    if (Object.keys(marks).length === 0) return;
    const copy = open({ path, sharedStructuresKey: Symbol.for("structures") });
    try {
      copy.transactionSync(() => {
        for (const [key, value] of Object.entries(marks)) copy.putSync(key, value);
      });
    } finally {
      await copy.close();
    }
  }

  /**
   * Closes the database, and gives up its lock at once: the store writes only in transactions
   * that are committed when they return, so nothing of it is left to write, and the same process
   * may open the database again right away.
   */
  close() {
    const closed = this.db.close();
    this.unlock();
    return closed;
  }
}

/** What a read needs of a store, and nothing that writes: for `read(fn)`. */
function readView(store) {
  const refuse = () => { throw new Error("A read writes nothing: use transaction()."); };
  return {
    get: (key) => store.get(key),
    has: (key) => store.has(key),
    first: (prefix) => store.first(prefix),
    range: (prefix) => store.range(prefix),
    keys: (prefix) => store.keys(prefix),
    keysBetween: (start, end, limit) => store.keysBetween(start, end, limit),
    put: refuse,
    delete: refuse,
  };
}


class Transaction {
  constructor(store) {
    this.store = store;
  }

  get(key) {
    return this.store.get(key);
  }

  has(key) {
    return this.store.has(key);
  }

  put(key, value) {
    if (value === undefined) throw new Error(`Cannot store undefined under ${key}`);
    this.store.db.putSync(key, value);
    this.store.writes?.set(key, value);
  }

  delete(key) {
    this.store.db.removeSync(key);
    this.store.writes?.set(key, undefined);
  }

  first(prefix) {
    return this.store.first(prefix);
  }

  range(prefix) {
    return this.store.range(prefix);
  }

  keys(prefix) {
    return this.store.keys(prefix);
  }

  keysBetween(start, end, limit) {
    return this.store.keysBetween(start, end, limit);
  }
}
