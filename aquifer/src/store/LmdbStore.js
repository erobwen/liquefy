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
 * from "@liquefy/aquifer/src/store/LmdbStore.js".
 *
 * One difference from MemoryStore: a read of the store itself during a transaction sees that
 * transaction's writes, since LMDB has a single write transaction. Nothing in the database
 * depends on the difference.
 */

import { open } from "lmdb";

/** The end of the key range of a prefix: keys are ASCII, so this sorts after all of them. */
const END = "￿";

export class LmdbStore {
  /**
   * @param path     directory of the database files (created if missing)
   * @param options  passed to lmdb's open(); for example { noSync: true } trades durability of
   *                 the last transactions for speed, as tests do
   */
  constructor(path, options = {}) {
    // Shared structures: the shape of a record is stored once, not with every value, which makes
    // reading a record about four times faster (measured 2026-12-01: 0.6 µs against 2.2). Values
    // written without it are still read.
    this.db = open({ path, sharedStructuresKey: Symbol.for("structures"), ...options });
    this.batchTransaction = null; // the write transaction that batch() shares, while one runs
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
   * 2026-12-02, where the steps' own work was a third of that). Each transaction in a batch is
   * a child transaction of LMDB's: atomic on its own, so that one that throws is undone, and
   * the rest of the batch kept.
   */
  batch(fn) {
    if (this.batchTransaction !== null || this.inTransaction) return fn();
    return this.db.transactionSync(() => {
      this.batchTransaction = new Transaction(this);
      try {
        return fn();
      } finally {
        this.batchTransaction = null;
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

  transactionInBatch(fn) {
    this.inTransaction = true;
    this.writes = this.observers.length > 0 ? new Map() : null;
    try {
      const result = this.db.transactionSync(() => fn(this.batchTransaction)); // a child transaction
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

  close() {
    return this.db.close();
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
