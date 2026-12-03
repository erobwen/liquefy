/**
 * An in-memory, ordered key/value store with atomic transactions.
 *
 * This is the stand-in for LMDB or SQLite (see documents/persistent-garbage-collection.md §4.1).
 * Keys are strings and are kept in sorted order, so that prefix ranges can be read in order.
 * Values are plain JSON-like data and are cloned on the way in and out, so that callers can
 * never alias stored data.
 *
 * A transaction buffers its writes and applies them atomically on commit. Reads inside a
 * transaction see the transaction's own writes. If the transaction function throws, nothing is
 * written. There is a single writer: transactions do not nest and do not run concurrently.
 */

const DELETED = Symbol("deleted");

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function lowerBound(sortedKeys, key) {
  let low = 0;
  let high = sortedKeys.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (sortedKeys[middle] < key) low = middle + 1;
    else high = middle;
  }
  return low;
}

export class MemoryStore {
  constructor() {
    this.sortedKeys = [];
    this.values = new Map();
    this.inTransaction = false;
    this.observers = [];
  }

  /**
   * Adds an observer, for tools such as the visualizer: `read(key)` is called for every
   * committed key read (through get, has, range or keys), and `commit(writes)` after every
   * commit with its writes as [key, value] pairs, value undefined for a delete. Observers must
   * not change the values they are given. Returns a function that removes the observer.
   */
  observe(observer) {
    this.observers.push(observer);
    return () => {
      this.observers = this.observers.filter((other) => other !== observer);
    };
  }

  notifyRead(key) {
    for (const observer of this.observers) observer.read?.(key);
  }

  /** Reads committed state. */
  get(key) {
    if (this.observers.length > 0) this.notifyRead(key);
    return clone(this.values.get(key));
  }

  has(key) {
    if (this.observers.length > 0) this.notifyRead(key);
    return this.values.has(key);
  }

  /** Committed entries whose key starts with `prefix`, in key order, as [key, value] pairs. */
  range(prefix) {
    const result = [];
    for (let i = lowerBound(this.sortedKeys, prefix); i < this.sortedKeys.length; i++) {
      const key = this.sortedKeys[i];
      if (!key.startsWith(prefix)) break;
      if (this.observers.length > 0) this.notifyRead(key);
      result.push([key, clone(this.values.get(key))]);
    }
    return result;
  }

  /** The first committed key starting with `prefix`, or undefined. */
  first(prefix) {
    const key = this.sortedKeys[lowerBound(this.sortedKeys, prefix)];
    if (key === undefined || !key.startsWith(prefix)) return undefined;
    if (this.observers.length > 0) this.notifyRead(key);
    return key;
  }

  /** Committed keys starting with `prefix`, in order. */
  keys(prefix) {
    const result = [];
    for (let i = lowerBound(this.sortedKeys, prefix); i < this.sortedKeys.length; i++) {
      const key = this.sortedKeys[i];
      if (!key.startsWith(prefix)) break;
      if (this.observers.length > 0) this.notifyRead(key);
      result.push(key);
    }
    return result;
  }

  /** Committed keys from `start`, included, to `end`, not included, in order, at most `limit`. */
  keysBetween(start, end, limit = Infinity) {
    const result = [];
    for (let i = lowerBound(this.sortedKeys, start); i < this.sortedKeys.length && result.length < limit; i++) {
      const key = this.sortedKeys[i];
      if (key >= end) break;
      if (this.observers.length > 0) this.notifyRead(key);
      result.push(key);
    }
    return result;
  }

  get size() {
    return this.sortedKeys.length;
  }

  /** Runs `fn(view)` with a view that reads and does not write. */
  read(fn) {
    return fn(readView(this));
  }

  /** Runs `fn()`: in memory, a commit costs nothing, and each transaction stays its own. */
  batch(fn) {
    return fn();
  }

  /**
   * Runs `fn(transaction)` and commits its writes atomically. Returns what `fn` returns.
   * If `fn` throws, the writes are discarded and the error is rethrown.
   */
  transaction(fn) {
    if (this.inTransaction) throw new Error("Transactions do not nest");
    this.inTransaction = true;
    try {
      const transaction = new Transaction(this);
      const result = fn(transaction);
      transaction.commit();
      return result;
    } finally {
      this.inTransaction = false;
    }
  }

  putCommitted(key, value) {
    if (!this.values.has(key)) {
      this.sortedKeys.splice(lowerBound(this.sortedKeys, key), 0, key);
    }
    this.values.set(key, value);
  }

  deleteCommitted(key) {
    if (!this.values.has(key)) return;
    this.sortedKeys.splice(lowerBound(this.sortedKeys, key), 1);
    this.values.delete(key);
  }

  /**
   * Applies a transaction's writes. The keys it adds are merged into the sorted keys in one pass,
   * and those it deletes taken out in one: a splice for each key was quadratic, as a commit that
   * adds thousands of keys to a store of a hundred thousand moved them all thousands of times.
   */
  commitWrites(writes) {
    const added = [];
    const removed = new Set();
    for (const [key, value] of writes) {
      if (value === DELETED) {
        if (this.values.delete(key)) removed.add(key);
      } else {
        if (!this.values.has(key)) added.push(key);
        this.values.set(key, value);
      }
    }
    if (added.length + removed.size <= 4) {
      for (const key of removed) this.sortedKeys.splice(lowerBound(this.sortedKeys, key), 1);
      for (const key of added) this.sortedKeys.splice(lowerBound(this.sortedKeys, key), 0, key);
      return;
    }
    added.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const keys = this.sortedKeys;
    const merged = new Array(keys.length - removed.size + added.length);
    let at = 0;
    let next = 0;
    for (const key of keys) {
      if (removed.has(key)) continue;
      while (next < added.length && added[next] < key) merged[at++] = added[next++];
      merged[at++] = key;
    }
    while (next < added.length) merged[at++] = added[next++];
    merged.length = at;
    this.sortedKeys = merged;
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

export class Transaction {
  constructor(store) {
    this.store = store;
    this.writes = new Map();
    this.committed = false;
  }

  get(key) {
    if (this.writes.has(key)) {
      const value = this.writes.get(key);
      return value === DELETED ? undefined : clone(value);
    }
    return this.store.get(key);
  }

  has(key) {
    if (this.writes.has(key)) return this.writes.get(key) !== DELETED;
    return this.store.has(key);
  }

  put(key, value) {
    if (value === undefined) throw new Error(`Cannot store undefined under ${key}`);
    this.writes.set(key, clone(value));
  }

  delete(key) {
    this.writes.set(key, DELETED);
  }

  /** Entries starting with `prefix`, seen through this transaction's writes, in key order. */
  range(prefix) {
    const merged = new Map(this.store.range(prefix));
    for (const [key, value] of this.writes) {
      if (!key.startsWith(prefix)) continue;
      if (value === DELETED) merged.delete(key);
      else merged.set(key, clone(value));
    }
    return [...merged.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  }

  keys(prefix) {
    return this.range(prefix).map(([key]) => key);
  }

  /** Keys from `start`, included, to `end`, not included, seen through this transaction's writes, at most `limit`. */
  keysBetween(start, end, limit = Infinity) {
    const merged = new Set();
    // Enough committed keys to fill the limit after this transaction's deletions.
    let deleted = 0;
    for (const [key, value] of this.writes) if (value === DELETED && key >= start && key < end) deleted++;
    for (const key of this.store.keysBetween(start, end, limit === Infinity ? Infinity : limit + deleted)) merged.add(key);
    for (const [key, value] of this.writes) {
      if (key < start || key >= end) continue;
      if (value === DELETED) merged.delete(key);
      else merged.add(key);
    }
    const sorted = [...merged].sort();
    return limit === Infinity ? sorted : sorted.slice(0, limit);
  }

  /** The first key starting with `prefix`, seen through this transaction's writes. */
  first(prefix) {
    let written;
    for (const [key, value] of this.writes) {
      if (value !== DELETED && key.startsWith(prefix) && (written === undefined || key < written)) written = key;
    }
    const { sortedKeys } = this.store;
    for (let i = lowerBound(sortedKeys, prefix); i < sortedKeys.length; i++) {
      const key = sortedKeys[i];
      if (!key.startsWith(prefix) || (written !== undefined && key >= written)) break;
      if (this.writes.get(key) === DELETED) continue;
      if (this.store.observers.length > 0) this.store.notifyRead(key);
      return key;
    }
    return written;
  }

  commit() {
    if (this.committed) throw new Error("Transaction already committed");
    this.committed = true;
    this.store.commitWrites(this.writes);
    if (this.store.observers.length > 0) {
      const writes = [...this.writes].map(([key, value]) => [key, value === DELETED ? undefined : value]);
      for (const observer of this.store.observers) observer.commit?.(writes);
    }
  }
}
