/**
 * A persistent object store with change-driven garbage collection.
 *
 * Objects are records of fields, identified by string ids. ROOT always exists. An object stays
 * alive as long as it is reachable from ROOT through strong references (`ref(id)`); weak
 * references (`weak(id)`) do not keep anything alive.
 *
 *   const db = new Database();
 *   db.transaction((tx) => {
 *     const doc = tx.create({ title: "Hello" });
 *     tx.set(ROOT, "doc", ref(doc));
 *   });
 *   db.collector.run(10);   // incremental GC work, interleaved with transactions
 *
 * Application code is expected to only hold ids of objects it reached from ROOT in the same
 * transaction, or ids it has pinned: a pinned object is a volatile root, kept alive though
 * nothing refers to it, until it is unpinned or the database is opened again
 * (documents/persistent-garbage-collection.md §9.4).
 *
 * For the layer above (documents/backlog.md, "The interface upward"):
 *
 *   tx.pin(id), tx.unpin(id), tx.isPinned(id)   volatile roots
 *   isHeld(id), db.released(id)                  lazy pins: what the layer above holds is pinned
 *                                                only when it would otherwise be reclaimed
 *   tx.commit, db.lastCommit, db.commit()        the commit number of a transaction
 *   tx.lastChanged(id), db.lastChanged(id)       the commit that last changed an object
 *   onReclaimed(ids)                             called after a collector step has committed
 *   db.isDead(id), db.deadCheck()                in a cohort being reclaimed: about to be deleted
 *   tombstone(id, fields, isDead),               what to keep of a reclaimed object, written
 *   db.tombstones(), db.tombstone(id),           in the transaction that deletes it; isDead(other)
 *   db.clearTombstone(id), db.clearTombstones()  says whether another goes too, or has gone
 *   db.tombstoneCount()                          how many tombstones are not yet cleared
 *   tx.putContent(id, bytes), db.content(id)     bytes kept beside an object's record, which no
 *                                                read of the record brings, and which go with it
 *   db.pathTo(id)                                what keeps an object alive: a path from ROOT
 *   db.collector.backlog()                       how much collector work is pending, and where
 *                                                the background sweep of possible references is
 *   db.identity, db.backup(path)                 which database this is; a copy, which is
 *                                                another database once it is opened
 */

import { MemoryStore } from "./store/MemoryStore.js";
import { applyBarrier } from "./gc/barrier.js";
import { Collector } from "./gc/Collector.js";
import { GcState, ROOT, ROOT_REGION, keys, clusterRecord } from "./gc/GcState.js";
import { strongReferences, ref, isRef, isWeak } from "./model.js";

/**
 * The field of ROOT that holds the pins (volatile roots). It is Aquifer's: get() leaves it out,
 * set() and delete() refuse it, and replace() keeps it. The layer above escapes its own field
 * names that begin with "$", so it never meets this one.
 */
export const PINS_FIELD = "$pins";
const PIN_FANOUT = 64;

/**
 * Where an id's pin goes: a group of the pins object, and a bucket of that group, by FNV-1a.
 * Two levels of 64, so that a bucket stays small however many objects are pinned: a pin rewrites
 * its bucket, and with one level of 64 buckets, each held a sixty-fourth of everything pinned.
 */
function newIdentity() {
  const bytes = new Uint8Array(12);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function pinPlace(id) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) hash = Math.imul(hash ^ id.charCodeAt(i), 0x01000193);
  hash >>>= 0;
  return { group: "g" + (hash % PIN_FANOUT), bucket: "b" + (Math.floor(hash / PIN_FANOUT) % PIN_FANOUT) };
}

/** Whether an id's pin is stored, read through a store transaction: the record, not bookkeeping. */
function storedPin(storeTransaction, id) {
  const read = (objectId) => storeTransaction.get(keys.objectKey(objectId)) || {};
  const pins = read(ROOT)[PINS_FIELD];
  if (pins === undefined) return false;
  const { group, bucket } = pinPlace(id);
  const groupRef = read(pins.$ref)[group];
  const bucketRef = groupRef && read(groupRef.$ref)[bucket];
  return bucketRef !== undefined && read(bucketRef.$ref)[id] !== undefined;
}

export class Database {
  constructor({ store = new MemoryStore(), onReclaim, onReclaimed, tombstone, isHeld = null, options = {} } = {}) {
    // A tombstone hook is given to the collector with its options: it is asked as a record is deleted.
    if (typeof(tombstone) === "function") options = { ...options, tombstone };
    this.options = options;
    this.store = store;
    store.transaction((tx) => {
      // The database's identity: made with it, and made anew when a backup of it is opened, so
      // that what remembers commit numbers and ids of one database can tell it from another, or
      // from an earlier copy of itself, which would hand them out again (see backup()).
      if (tx.get("meta/database") === undefined || tx.get("meta/backup")) {
        tx.put("meta/database", newIdentity());
        if (tx.get("meta/backup")) tx.delete("meta/backup");
      }
      if (tx.has(keys.objectKey(ROOT))) {
        // A store made before cohorts had keys for the scheduler is given them, once (K1).
        if (!tx.get("meta/cohortKeys")) {
          for (const [, cohort] of tx.range("c/")) new GcState(tx, options).saveCohort(cohort);
          tx.put("meta/cohortKeys", true);
        }
        // A store made before the edge index had its second order is given it, once (Y2).
        if (tx.get("meta/edgeIndex") && !tx.get("meta/reverseEdgeIndex")) {
          for (const [key, count] of tx.range("y/")) {
            const [, region, source, target] = key.split("/");
            tx.put(keys.reverseKey(region, target, source), count);
          }
          tx.put("meta/reverseEdgeIndex", true);
        }
        return;
      }
      tx.put(keys.objectKey(ROOT), {});
      tx.put(keys.metaKey(ROOT), { region: ROOT_REGION, treeParent: null, cohort: null, shared: false, deferred: null });
      tx.put(keys.regionKey(ROOT_REGION), { ...clusterRecord(ROOT_REGION, 0, null), objects: 1, weight: 1 });
      tx.put(keys.topKey(ROOT_REGION), true);
      // Says that this store has the edge index, for tools that check it (the oracle).
      if (new GcState(tx, options).options.edgeIndex) {
        tx.put("meta/edgeIndex", true);
        tx.put("meta/reverseEdgeIndex", true);
      }
      tx.put(keys.regionMemberKey(ROOT_REGION, ROOT), true);
      tx.put("meta/cohortKeys", true);
    });
    // Lazy pins (design §9.4, invariant H2): the ids pinned because they were held when they would
    // have been reclaimed, and those of them whose hold has ended, to be unpinned.
    this.isHeld = isHeld;
    this.lazyPins = new Set();
    this.pendingUnpins = new Set();
    this.collector = new Collector(store, {
      onReclaim, onReclaimed, options,
      isHeld,
      isPinnedIn: storedPin,
      pinHeld: (ids) => {
        const pinned = [];
        this.transaction((tx) => {
          for (const id of ids) {
            // A pin the application made stays the application's: the release does not end it.
            if (!tx.exists(id) || tx.isPinned(id)) continue;
            tx.pin(id);
            pinned.push(id);
          }
        });
        // Remembered once the pins are stored, after transaction() has taken the application's
        // pins of this transaction, which these are not.
        for (const id of pinned) this.lazyPins.add(id);
      },
    });
    /** The commit number of the last application transaction run through this object. */
    this.lastCommit = this.commit();
    /** This database's identity, a string: another for every database, and for every backup of it opened. */
    this.identity = store.get("meta/database");
    this.clearPins();
  }

  /**
   * Copies the database, as it is at its last commit, into the directory `path`, while it runs.
   * The copy is marked as a backup: opened, it takes a new identity (`db.identity`), so that a
   * database restored from it is not taken for the one it was copied from. That one has gone on
   * to hand out commit numbers and ids that the copy will hand out again, to other objects.
   *
   * Only a store that can copy itself does it (LmdbStore). A copy made otherwise, of the files of
   * a stopped database, keeps the identity of the database.
   */
  backup(path) {
    if (typeof(this.store.backup) !== "function") throw new Error("This store cannot back up its database.");
    return this.store.backup(path, { "meta/backup": true });
  }

  /**
   * Pins are volatile: they last as long as the process that made them. Opening a database
   * ends the pins of the process before, in one transaction; what nothing else holds is then
   * collected as usual.
   */
  clearPins() {
    const root = this.store.get(keys.objectKey(ROOT));
    if (!root || root[PINS_FIELD] === undefined) return;
    const pinsId = root[PINS_FIELD].$ref;
    const pins = this.store.get(keys.objectKey(pinsId));
    if (!pins || Object.keys(pins).length === 0) return;
    this.transaction((tx) => tx.replace(pinsId, {}));
  }

  /**
   * Runs `fn(tx)` as one atomic transaction, including the write barrier. The transaction's
   * commit number is `tx.commit` afterwards, and `db.lastCommit`.
   */
  transaction(fn) {
    let tx;
    // Lazy pins whose holds have ended go with the next transaction. What is remembered of the
    // lazy pins changes only once that transaction is stored: one that fails leaves them to the
    // next, instead of forgetting them pinned until the database is opened again.
    const unpins = [...this.pendingUnpins];
    const result = this.store.transaction((storeTransaction) => {
      tx = new ObjectTransaction(storeTransaction, this.options);
      for (const id of unpins) if (tx.exists(id) && tx.isPinned(id)) tx.unpin(id);
      const value = fn(tx);
      tx.finish();
      return value;
    });
    for (const id of unpins) {
      this.lazyPins.delete(id);
      this.pendingUnpins.delete(id);
    }
    // The application's pin of an object pinned lazily makes the pin the application's: the end
    // of the hold does not end it.
    for (const id of tx.pinned) {
      this.lazyPins.delete(id);
      this.pendingUnpins.delete(id);
    }
    this.lastCommit = tx.commit;
    return result;
  }

  /**
   * The layer above no longer holds an object. If it was pinned because it was held (lazily), it
   * is unpinned in the next transaction; `releaseNow()` makes that transaction at once.
   */
  released(id) {
    if (this.lazyPins.has(id)) this.pendingUnpins.add(id);
  }

  /** Unpins what is no longer held, in a transaction of its own, unless there is nothing to unpin. */
  releaseNow() {
    if (this.pendingUnpins.size > 0) this.transaction(() => {});
  }

  /** The commit number of the last committed application transaction: the logical clock. */
  commit() {
    return this.store.get("meta/clock") ?? 0;
  }

  /** The commit that last changed an object, or undefined if it does not exist or is dead. */
  lastChanged(id) {
    if (!this.store.has(keys.objectKey(id)) || this.isDead(id)) return undefined;
    return this.store.get(keys.versionKey(id)) ?? 0;
  }

  /**
   * Reads an object's fields from committed state, or undefined if it does not exist. One that is
   * being reclaimed counts as gone already, as it does in a transaction (`exists`, §10.3).
   */
  get(id) {
    return this.getMany([id]).get(id);
  }

  /**
   * Reads many objects in one call, from committed state: a Map from each id that exists to its
   * fields. An id with no object is left out. The layer above asks for a whole round of a
   * selection this way, so that a store that has to wait for a read waits once for all of them.
   *
   * An object in a cohort that is being reclaimed is left out: its cohort is deleted over several
   * steps, and what it refers to may be gone already. Found by the full-stack simulation, where a
   * selection that grew a slice at a time read a folder whose items had been deleted. When no
   * cohort is active, which is most of the time, nothing more is read.
   */
  getMany(ids) {
    const records = new Map();
    let gc = undefined; // made when a cohort is active
    for (const id of ids) {
      if (records.has(id)) continue;
      const record = this.store.get(keys.objectKey(id));
      if (record === undefined) continue;
      if (gc === undefined) gc = this.store.first("k/") === undefined ? null : new GcState(this.store, this.options);
      if (gc !== null && id !== ROOT && gc.isDead(id)) continue;
      if (id === ROOT) delete record[PINS_FIELD];
      records.set(id, record);
    }
    return records;
  }

  /**
   * The content kept beside an object's record (`tx.putContent`), as a Uint8Array of its own, or
   * undefined if the object has none, does not exist, or is being reclaimed. Nothing else reads
   * it: not `get`, and not the collector, which reads every record it traces.
   */
  content(id) {
    const bytes = this.store.get(keys.contentKey(id));
    if (bytes === undefined || !this.store.has(keys.objectKey(id)) || this.isDead(id)) return undefined;
    return new Uint8Array(bytes);
  }

  /**
   * Whether an object is dead: stored still, in a cohort that is being reclaimed, and so deleted
   * within a few steps (§10.3). `get` gives nothing for it already; the layer above, which is told
   * by `onReclaimed` only once it is deleted, asks this of what it holds in memory meanwhile.
   * When no cohort is active, which is most of the time, it reads nothing more.
   */
  isDead(id) {
    return this.deadCheck()(id);
  }

  /** `isDead` for many objects, of the state as it is now: a function of an identity. */
  deadCheck() {
    if (this.store.first("k/") === undefined) return () => false;
    const gc = new GcState(this.store, this.options);
    return (id) => id !== ROOT && this.store.get(keys.objectKey(id)) !== undefined && gc.isDead(id);
  }

  /**
   * The tombstones not yet cleared, oldest identities first: `[{ id, value }]`, at most `limit`.
   *
   * A tombstone is what the `tombstone(id, fields)` hook returned when the collector deleted an
   * object: it is written in the same transaction as the deletion, so that neither happens
   * without the other, and stays until `clearTombstone(id)`. The layer above uses it to release
   * what the object stood for outside the database, such as a file: it does the work, then
   * clears the tombstone, and after a crash finds what is left to do.
   */
  tombstones(limit = Infinity) {
    // Only as many keys as asked for are read: a release asks for one at a time, and reading every
    // tombstone's key for each made releasing thousands of them quadratic.
    const prefix = keys.tombstonePrefix;
    return this.store.keysBetween(prefix, prefix + "￿", limit).map((key) => ({ id: key.slice(prefix.length), value: this.store.get(key) }));
  }

  /** How many tombstones are not yet cleared. Reads their keys only. */
  tombstoneCount() {
    const prefix = keys.tombstonePrefix;
    return this.store.keysBetween(prefix, prefix + "\uffff").length;
  }

  /**
   * What keeps an object alive: a shortest path of strong references from ROOT to it, as
   * `[{ id, field }, ..., { id }]`, where each step's `field` is the field of its record that
   * refers to the next, or null if nothing does and the collector will reclaim it. A path through
   * ROOT's pins (field `$pins`) is given only if there is no other: the object is a volatile root.
   *
   * It reads every record it reaches, as the collector would: for debugging and tools, not for a
   * request.
   */
  pathTo(id) {
    if (id === ROOT) return [{ id: ROOT }];
    if (this.lastChanged(id) === undefined) return null;
    const search = (throughPins) => {
      const from = new Map([[ROOT, null]]); // id → { id, field } of the step before it
      let frontier = [ROOT];
      while (frontier.length > 0) {
        const next = [];
        for (const at of frontier) {
          const record = this.store.get(keys.objectKey(at));
          if (record === undefined) continue;
          for (const field of Object.keys(record)) {
            if (at === ROOT && field === PINS_FIELD && !throughPins) continue;
            for (const target of referencesIn(record[field])) {
              if (from.has(target)) continue;
              from.set(target, { id: at, field });
              if (target === id) {
                const path = [{ id }];
                for (let step = from.get(id); step !== null; step = from.get(step.id)) path.unshift(step);
                return path;
              }
              next.push(target);
            }
          }
        }
        frontier = next;
      }
      return null;
    };
    return search(false) || search(true);
  }

  /** Whether any tombstone is left. */
  hasTombstones() {
    return this.store.first(keys.tombstonePrefix) !== undefined;
  }

  /** The tombstone of one object, or undefined if it has none. */
  tombstone(id) {
    return this.store.get(keys.tombstoneKey(id));
  }

  /** Clears a tombstone: what it stood for has been released. */
  clearTombstone(id) {
    this.store.transaction((tx) => tx.delete(keys.tombstoneKey(id)));
  }

  /** Clears many tombstones, in one transaction. */
  clearTombstones(ids) {
    if (ids.length === 0) return;
    this.store.transaction((tx) => {
      for (const id of ids) tx.delete(keys.tombstoneKey(id));
    });
  }

  /** Ids of all stored objects. */
  objectIds() {
    return this.store.keys("o/").map((key) => key.slice(2));
  }
}

/** The identities a field's value refers to strongly, in order. */
function referencesIn(value, found = []) {
  if (value === null || typeof value !== "object") return found;
  if (isRef(value)) found.push(value.$ref);
  else if (isWeak(value)) return found;
  else if (Array.isArray(value)) for (const element of value) referencesIn(element, found);
  else for (const inner of Object.values(value)) referencesIn(inner, found);
  return found;
}

export class ObjectTransaction {
  constructor(storeTransaction, options = {}) {
    this.tx = storeTransaction;
    this.options = options;
    this.gc = new GcState(storeTransaction, options);
    this.created = new Set();
    this.referencesBefore = new Map(); // id → strong references at first modification
    this.holds = new Map(); // id → hold lifetime
    this.releases = new Set();
    this.changed = new Set(); // ids of existing objects this transaction wrote
    // The records this transaction wrote, as it last wrote them: a later write to the same
    // object, and finish(), take the record from here, not from the store, where each read
    // decodes it anew (a removal of a hundred pictures read 119 records 338 times, 2026-12-03).
    this.records = new Map();
    // The strong references of each record this transaction wrote, as it was when written: what
    // the store keeps is that record, though the caller may change its object afterwards.
    this.referencesAfter = new Map();
    /** The ids the application pinned in this transaction (Database.transaction takes them). */
    this.pinned = new Set();
    /** The commit number of this transaction, once it has finished. */
    this.commit = undefined;
    this.finished = false;
  }

  create(fields = {}) {
    const id = this.gc.nextId("n");
    this.write(id, fields);
    this.created.add(id);
    return id;
  }

  get(id) {
    const record = this.read(id);
    if (id === ROOT) delete record[PINS_FIELD];
    return record;
  }

  /**
   * The stored record, with nothing left out. One that is being reclaimed counts as gone already,
   * as in `exists`: it can be neither read nor written, which would take apart a cluster of a
   * cohort being deleted (review of 2026-12-05).
   */
  read(id) {
    const record = this.tx.get(keys.objectKey(id));
    if (record === undefined || this.isDead(id)) throw new Error(`No object ${id}`);
    return record;
  }

  /** Whether the object exists. One that is being reclaimed counts as gone already. */
  exists(id) {
    return this.tx.has(keys.objectKey(id)) && !this.isDead(id);
  }

  /**
   * Whether a stored object is dead (§10.3). Only the collector puts a cohort in the state
   * "reclaiming", never within this transaction, so when no cohort is active, which is most of
   * the time, that is read once.
   */
  isDead(id) {
    this.anyCohort ??= this.gc.hasActiveCohorts();
    return this.anyCohort && this.gc.isDead(id);
  }

  /**
   * Writes an object's record, and remembers it for the rest of the transaction, with its strong
   * references as they are now: the caller may change its object after passing it (`create`,
   * `replace`), and what the store keeps, and the barrier is to count, is what was written.
   */
  write(id, record) {
    this.tx.put(keys.objectKey(id), record);
    this.records.set(id, record);
    this.referencesAfter.set(id, strongReferences(record));
  }

  /**
   * Keeps bytes beside an object's record, under a key of their own: the record does not hold
   * them, so reading it, as the layer above and the collector do, does not read them. They are
   * deleted in the transaction that deletes the record. Given again, they replace what was kept.
   */
  putContent(id, bytes) {
    if (!(bytes instanceof Uint8Array)) throw new Error("An object's content is a Uint8Array");
    if (!this.exists(id)) throw new Error(`No object ${id} to give content`);
    this.tx.put(keys.contentKey(id), bytes);
  }

  /** The content kept beside an object's record, or undefined. */
  content(id) {
    const bytes = this.exists(id) ? this.tx.get(keys.contentKey(id)) : undefined;
    return bytes === undefined ? undefined : new Uint8Array(bytes);
  }

  set(id, field, value) {
    this.patch(id, { [field]: value });
  }

  delete(id, field) {
    this.patch(id, { [field]: undefined });
  }

  /** Sets several fields of an object, and deletes those given as undefined, in one write. */
  patch(id, fields) {
    for (const field of Object.keys(fields)) refusePinsField(id, field);
    const record = { ...this.touch(id) }; // a copy: what was written before may be the caller's
    for (const [field, value] of Object.entries(fields)) {
      if (value === undefined) delete record[field];
      else record[field] = value;
    }
    this.write(id, record);
  }

  /**
   * Holds an object that this transaction disconnects, so that it is not collected while the
   * application keeps it for later: `{ transactions: n }` or `{ milliseconds: n }`.
   *
   * The hold ends when the object is linked in again (automatically, without marking anything),
   * when it expires (then it is collected if nothing references it), or with release(id).
   * If this transaction does not actually detach the object, because it is still referenced
   * through its tree parent or another verified referrer, the hold has no effect
   * (invariants.md, H1).
   */
  hold(id, lifetime) {
    if (!lifetime || (lifetime.transactions === undefined) === (lifetime.milliseconds === undefined)) {
      throw new Error("hold needs exactly one of { transactions } or { milliseconds }");
    }
    this.get(id);
    this.holds.set(id, lifetime);
  }

  /** Ends the hold on an object now: it is collected soon unless it has been linked in again. */
  release(id) {
    this.releases.add(id);
  }

  /** Replaces all fields of an object. ROOT keeps its pins. */
  replace(id, fields) {
    const record = this.touch(id);
    if (id === ROOT) {
      if (Object.prototype.hasOwnProperty.call(fields, PINS_FIELD)) refusePinsField(id, PINS_FIELD);
      if (record[PINS_FIELD] !== undefined) fields = { ...fields, [PINS_FIELD]: record[PINS_FIELD] };
    }
    this.write(id, fields);
  }

  /**
   * Pins an object: makes it a volatile root, kept alive though nothing in the database refers
   * to it, until it is unpinned or the database is opened again. Pinning a pinned object, and
   * unpinning one that is not pinned, does nothing; the layer above counts its own holds.
   *
   * A pin is an ordinary strong reference, from a bucket object reachable from ROOT, so the
   * collector's invariants cover pins unchanged.
   */
  pin(id) {
    if (!this.exists(id)) throw new Error(`No object ${id} to pin`);
    this.pinned.add(id);
    const bucket = this.pinBucketOf(id, true);
    if (this.read(bucket)[id] === undefined) this.set(bucket, id, ref(id));
  }

  unpin(id) {
    const bucket = this.pinBucketOf(id, false);
    if (bucket !== undefined && this.read(bucket)[id] !== undefined) this.delete(bucket, id);
  }

  isPinned(id) {
    const bucket = this.pinBucketOf(id, false);
    return bucket !== undefined && this.read(bucket)[id] !== undefined;
  }

  /**
   * The bucket object for an id's pin, made, with the pins object and its group, if `make` and
   * missing. The identities of the pins object, its groups and their buckets are remembered for
   * the transaction: a hundred pins read each of those records once, not a hundred times.
   */
  pinBucketOf(id, make) {
    this.pinPlaces ??= new Map(); // a pins object, group or bucket, by path → its identity
    let pins = this.pinPlaces.has("") ? ref(this.pinPlaces.get("")) : this.read(ROOT)[PINS_FIELD];
    if (pins === undefined) {
      if (!make) return undefined;
      pins = ref(this.create({}));
      const root = { ...this.touch(ROOT), [PINS_FIELD]: pins };
      this.write(ROOT, root);
    }
    this.pinPlaces.set("", pins.$ref);
    const { group, bucket } = pinPlace(id);
    const child = (parent, name, path) => {
      if (this.pinPlaces.has(path)) return this.pinPlaces.get(path);
      let found = this.read(parent)[name];
      if (found === undefined) {
        if (!make) return undefined;
        found = ref(this.create({}));
        this.write(parent, { ...this.touch(parent), [name]: found });
      }
      this.pinPlaces.set(path, found.$ref);
      return found.$ref;
    };
    const groupId = child(pins.$ref, group, group);
    return groupId === undefined ? undefined : child(groupId, bucket, group + "/" + bucket);
  }

  /** The commit that last changed an object (0 if it has not changed since this was kept). */
  lastChanged(id) {
    this.read(id);
    return this.tx.get(keys.versionKey(id)) ?? 0;
  }

  touch(id) {
    const record = this.records.get(id) ?? this.read(id);
    if (!this.created.has(id)) this.changed.add(id);
    if (!this.created.has(id) && !this.referencesBefore.has(id)) {
      this.referencesBefore.set(id, strongReferences(record));
    }
    return record;
  }

  /** Computes the net edge diff and runs the write barrier. */
  finish() {
    if (this.finished) throw new Error("Transaction already finished");
    this.finished = true;

    const added = [];
    const removed = [];
    const counts = [];

    for (const id of [...this.created, ...this.referencesBefore.keys()]) {
      const before = this.referencesBefore.get(id) ?? new Map();
      const after = this.referencesAfter.get(id) ?? strongReferences(this.read(id));
      // Strong references must point at existing objects. Weak references may dangle (§4.4).
      // Only the references this transaction added are looked up: one that was there before named
      // an object that existed then, and nothing referred to from a live object is reclaimed, nor
      // does the collector run inside a transaction. Looking up every reference of every changed
      // record made adding one object to a long list cost a lookup for each of its elements.
      for (const target of after.keys()) {
        if (!before.has(target) && !this.exists(target)) throw new Error(`Object ${id} references missing object ${target}`);
      }
      for (const [target, count] of after) {
        if (!before.has(target)) added.push({ source: id, target });
        if (before.get(target) !== count) counts.push({ source: id, target, count });
      }
      for (const target of before.keys()) {
        if (!after.has(target)) {
          removed.push({ source: id, target });
          counts.push({ source: id, target, count: 0 });
        }
      }
    }

    applyBarrier(
      this.tx,
      { created: this.created, added, removed, counts, holds: this.holds, releases: this.releases },
      this.options,
      this.gc,
    );

    // The barrier has ticked the clock: this is the transaction's commit number. Every object it
    // changed, and every new object that was kept, records it (backlog, "The interface upward").
    this.commit = this.gc.clock();
    for (const id of [...this.created, ...this.changed]) {
      if (this.tx.has(keys.objectKey(id))) this.tx.put(keys.versionKey(id), this.commit);
    }
  }
}

function refusePinsField(id, field) {
  if (id === ROOT && field === PINS_FIELD) throw new Error(`ROOT's field ${PINS_FIELD} is Aquifer's: use pin() and unpin()`);
}

export { ROOT };
