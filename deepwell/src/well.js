/**
 * Objects over records: a Deepwell store, which turns Aquifer's records into synchronized
 * objects and writes their changes back. Designed in documents/design.md, sections 2 to 5; the
 * values and records are documents/data-model.md's.
 *
 *   const well = open({ store, classes: { Document } });
 *   well.root.documents = synchronized([]);      // stored at the end of the transaction
 *   well.root.documents.push(new Document());    // stored too: reachable from the root
 *
 * What is here: the identity map, references resolved when they are read, persistence by
 * reachability, one Aquifer transaction per Cascade transaction, objects whose records are
 * reclaimed while they are in memory, load(), which holds a selection in memory and pins it in
 * Aquifer while it is held, checks before writes, volatile objects, which are synchronized but
 * never stored, migrations, and what indexes need of a store (indexes.js): a member's record
 * of its indexes is kept in its own record, and the keys of members that were written are
 * compared, and their entries moved, before a transaction is stored.
 */

import { Database, ROOT } from "@liquefy/aquifer";
import { DataModelError, ARRAY_CLASS, OBJECT_CLASS, escapeKey, unescapeKey, RECORD_KEYS } from "./values.js";
import { RuleLoad, Selection, NotLoaded } from "./ruleLoad.js";
import { createIndexes } from "./indexes.js";

/**
 * The content given to objects that are not stored yet: object → Uint8Array. An object is made
 * before any store knows of it, so its content waits here, and is written beside its record by
 * the transaction that stores it. What is never stored goes with its object.
 */
const pendingContent = new WeakMap();

/**
 * Gives a local object its content: bytes that are kept beside its record when it is stored,
 * and read only by `well.content(object)`, never with the record (blobs.js).
 */
export function giveContent(object, bytes) {
  if (!(bytes instanceof Uint8Array)) throw new DataModelError("An object's content is a Uint8Array.");
  pendingContent.set(object, bytes);
}

/** The content of an object that no store has yet, as a Uint8Array of the caller's own, or null. */
export function contentBeforeStored(object) {
  const pending = pendingContent.get(object);
  return pending === undefined ? null : new Uint8Array(pending);
}

/** How many identities without a record are remembered (Well.gone) before the memory starts over. */
const GONE_KEPT = 100000;

/** The identities an encoded value refers to strongly, at any depth. */
function collectReferences(encoded, into) {
  if (encoded === null || typeof(encoded) !== "object") return;
  if (Array.isArray(encoded)) {
    for (const item of encoded) collectReferences(item, into);
    return;
  }
  const keys = Object.keys(encoded);
  if (keys.length === 1 && keys[0] === "$ref") into.add(encoded.$ref);
  else for (const key of keys) collectReferences(encoded[key], into);
}

/** Whether an object's class says its instances are volatile: `static volatile = true`. */
function isVolatileClass(object) {
  const prototype = Object.getPrototypeOf(object);
  return Boolean(prototype && prototype.constructor && prototype.constructor.volatile === true);
}

/**
 * The fields of each object that a transaction's events set: object → Set of field names. A
 * field that was deleted refers to nothing; an array is not in it, to be read whole. Only the
 * names are taken: the values are read again, since a field set twice holds the last.
 */
function writtenFields(events) {
  const written = new Map();
  for (const event of events) {
    const object = event.object;
    if (Array.isArray(object)) continue;
    let fields = written.get(object);
    if (fields === undefined) written.set(object, fields = new Set());
    if (event.type === "set") fields.add(String(event.property));
  }
  return written;
}

/** Whether an encoded value contains a strong reference anywhere. */
function holdsReference(encoded) {
  if (encoded === null || typeof(encoded) !== "object") return false;
  if (Array.isArray(encoded)) return encoded.some(holdsReference);
  const keys = Object.keys(encoded);
  if (keys.length === 1 && keys[0] === "$ref") return true;
  return keys.some((key) => holdsReference(encoded[key]));
}

/**
 * The store's side of a world: one Cascade world can serve several stores, each owning the
 * objects it has stored. `world` must have been created with `onEventGlobal` calling
 * `dispatch` (index.js does this for Deepwell's default world).
 */
export function createWellHost(model) {
  if (!model.indexes) model.indexes = createIndexes(model);
  const wells = new Set();
  function dispatch(event) {
    for (const well of wells) well.noticeEvent(event);
  }
  function open(options) {
    const well = new Well(model, options, () => { wells.delete(well); model.indexes.state.wells = wells.size; });
    wells.add(well);
    model.indexes.state.wells = wells.size;
    return well;
  }
  return { dispatch, open };
}

export class Well {
  constructor(model, { store, classes, options = {}, onError = null } = {}, onClose = () => {}) {
    if (!store) throw new DataModelError("open() needs a store: Aquifer's MemoryStore or LmdbStore.");
    this.model = model;
    this.indexes = model.indexes;
    this.world = model.world;
    this.onClose = onClose;
    this.closeListeners = new Set(); // whenClosed(): what stops with the store, such as a watch of a file root
    if (classes) model.registerClasses(classes);

    this.objects = new Map(); // identity → WeakRef(object): the identity map (data model O4)
    this.forget = new FinalizationRegistry((id) => {
      const entry = this.objects.get(id);
      if (entry !== undefined && entry.deref() === undefined) this.objects.delete(id);
    });
    this.changed = new Set(); // objects of this store written in the current transaction
    this.noted = new Set(); // of those, objects written only for what their records say of their indexes (noteChanged)
    this.events = [];
    this.commitListeners = [];
    // What a commit listener throws: the commit is stored, so it is reported, not thrown out of
    // the transaction. By default it is thrown again on its own, as an uncaught error.
    this.onError = onError ?? ((error) => queueMicrotask(() => { throw error; }));
    this.loading = 0;
    this.resolve = (id) => this.resolveWeak(id); // what a weak reference finds by its identity

    // Loads (design section 3): how many loads hold each object, which held objects are pinned
    // in Aquifer, and the pins and unpins not yet written.

    // Checks before writes (design section 4), and volatile objects (design section 2).
    this.checks = [];
    this.skipChecks = 0;
    this.nextVolatile = 1;
    this.removeWriteCheck = model.addWriteCheck((object, key, value, operation) => this.checkWrite(object, key, value, operation));

    // Loading by rules, and reads that may have to wait (design section 3.7). `options.wait`
    // makes this a store that waits: a function that is given each read, as a function to call
    // when the read is to arrive. It is how a store on a slow disk, or on another machine, is
    // stood in for. With it, a reference is followed only to what is in memory.
    this.wait = options.wait || null;
    // (Diagnosis) Told of each whole walk of a load's selection after its first (RuleLoad.closeTold): may be set later.
    this.onWholeWalk = options.onWholeWalk || null;
    this.inRule = 0; // a rule is running: a reference to what is not in memory reads as a stub
    this.pendingSettles = new Set(); // selections to settle at the end of the transaction under way
    this.flushSteps = []; // what is computed again at the end of each transaction, after the indexes (addFlushStep)
    this.storingHooks = []; // run as the transaction under way is stored (whenStoring)
    this.ruleTables = new Map(); // rules → Map(object → its application), shared by the loads using them
    this.growing = new Set(); // loads whose selections grow a slice at a time (design section 3.7)
    this.growTimer = null;
    this.direct = 0; // a read that may go to the store though the store waits
    this.arrived = new Map(); // identity → record, of what a read brought and is being made
    // Identities asked for that have no record. Identities are never given again, so this only
    // spares reads: it is emptied when it is full, and what is asked for again is read again.
    this.gone = new Set();
    // identity → WeakRef(stub): one stub for an identity while anything holds it, and none kept
    // for what never arrives, or is filtered out, once nothing does.
    this.stubs = new Map();
    this.forgetStub = new FinalizationRegistry((id) => {
      const entry = this.stubs.get(id);
      if (entry !== undefined && entry.deref() === undefined) this.stubs.delete(id);
    });
    this.stubIds = new WeakMap(); // stub → identity

    // Migrations (design section 8).
    this.migrating = 0;
    this.suspendFlush = 0; // a migration is running: its changes are written when it is whole
    this.migrationScan = null; // the background pass that completes migrations
    this.migrationFailures = new Map(); // identity → error, of the records that pass could not migrate

    // External resources (design section 9.5): what is to be released, and how it went.
    // Members of weak indexes that were reclaimed (indexes.md W2): identities whose tombstone
    // says where they were filed, written in the collector's step that has not yet been told of,
    // and those to take out of their indexes at the next step of background work. Tombstones
    // left by a store that stopped in between are found at the first.
    this.buried = new Set();
    this.toDrop = new Set();
    this.dropScanned = false;
    this.releasing = new Set(); // identities whose release is under way
    this.releaseFailures = new Map(); // identity → { error, at, attempts }: tried again after a while
    this.releaseRetry = options.releaseRetry ?? 5000;
    // After this many failed attempts, a release is given up: the class's `abandon` is called, if
    // it has one, and the tombstone cleared. Counted since the store was opened.
    this.releaseAttempts = options.releaseAttempts ?? 10;
    // How many releases are waiting or under way, observable: for a status that says "deleting 3
    // folders". Counted again when a collector step leaves tombstones, and when one is cleared.
    this.releaseStatus = this.world.observable({ pending: 0 });
    this.tombstonesWritten = false;
    // What else validates this store, by name (validate.js): a file root adds its own.
    this.validators = new Map();

    this.db = new Database({
      store,
      options: options.aquifer || {},
      onReclaimed: (ids) => this.reclaimed(ids),
      // Lazy pins (design section 3.3): Aquifer asks, before it reclaims an object, whether a load
      // holds it, and pins it then. Nothing is written for what is held and stays reachable.
      isHeld: (id) => {
        const entry = this.objects.get(id);
        const object = entry && entry.deref();
        return object !== undefined && this.holdsOf(object) > 0;
      },
      tombstone: (id, record, isDead) => this.tombstoneFor(id, record, isDead),
    });
    this.lastCommit = this.db.commit();
    this.countReleases();
    this.direct++;
    this.root = this.objectFor(ROOT);
    this.direct--;
    this.removeTransactionEndListener = this.world.onTransactionEnd(() => this.flush());
  }

  close() {
    this.closed = true;
    if (this.growTimer !== null) clearTimeout(this.growTimer);
    this.growTimer = null;
    this.growing.clear();
    this.removeTransactionEndListener();
    this.removeWriteCheck();
    this.onClose();
    const listeners = [...this.closeListeners];
    this.closeListeners.clear();
    for (const listener of listeners) listener();
  }

  /**
   * Adds a check to what `validateWell` does, by a name: `check(context)` returns findings, and is
   * given `{ quiescent, records }`, where `records` maps each class name to the identities of
   * its stored records. A check of the same name replaces the one before. Returns a function that
   * takes it back.
   */
  addValidator(name, check) {
    this.validators.set(name, check);
    return () => {
      if (this.validators.get(name) === check) this.validators.delete(name);
    };
  }

  /**
   * Calls `listener` when the store is closed (at once if it is): for what runs beside the store
   * and stops with it, such as a watch of a file root. Returns a function that takes it back.
   */
  whenClosed(listener) {
    if (this.closed) {
      listener();
      return () => {};
    }
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  /*------------------------------------------------------------------
   *  Ownership
   *-----------------------------------------------------------------*/

  /** Whether an object belongs to this store: stored by it, or volatile in it. */
  owns(object) {
    const info = this.model.infoOf(object);
    return info !== undefined && info.well === this && info.id !== undefined;
  }

  /** Whether an object is a volatile object of this store: synchronized, never stored. */
  isVolatile(object) {
    return this.owns(object) && this.model.infoOf(object).volatile === true;
  }

  /** Whether an object is stored by this store. */
  isStored(object) {
    return this.owns(object) && this.model.infoOf(object).volatile !== true;
  }

  adoptAs(object, id) {
    this.model.setIdentity(object, id);
    const info = this.model.infoOf(object);
    info.well = this;
    info.resolve = this.resolve;
    this.objects.set(id, new WeakRef(object));
    this.forget.register(object, id);
    this.stubs.delete(id);
  }

  /**
   * The content of an object, as a Uint8Array of the caller's own, or null if it has none: what
   * it was given before it was stored (`giveContent`), read from the store, where it is kept
   * beside the record and not in it. Null too for an object whose record has been reclaimed.
   */
  content(object) {
    const pending = pendingContent.get(object);
    if (pending !== undefined) return new Uint8Array(pending);
    if (!this.isStored(object)) return null;
    return this.db.content(this.model.identityOf(object)) ?? null;
  }

  /*------------------------------------------------------------------
   *  Making objects from records (data model K2, K7)
   *-----------------------------------------------------------------*/

  /**
   * The object with the given identity: the one in memory, or one made from its record. Null
   * if there is no such record, which happens only for a reference held by an object whose own
   * record was reclaimed (data model O3).
   */
  objectFor(id) {
    const known = this.inMemory(id);
    if (known !== undefined) return known;
    if (this.gone.has(id)) return null;
    let record = this.arrived.get(id);
    if (record === undefined) {
      // Inside a rule, what is not in memory is not read: the rule gets a stub, which it may
      // add to its selection, and the load asks for all such objects at once (section 3.7).
      if (this.inRule > 0) return this.stubFor(id);
      if (this.wait && this.direct === 0) {
        throw new DataModelError("Object " + id + " is not loaded. With a store that waits, a reference is followed only to what a load has brought into memory (design section 3.7).");
      }
      record = this.db.get(id);
    }
    if (record === undefined) return null;
    const inRule = this.inRule;
    this.inRule = 0; // what is made now is made whole, whoever asked
    try {
      return this.make(id, record);
    } finally {
      this.inRule = inRule;
    }
  }

  /**
   * What a weak reference finds by its identity (data model V4): the object, or null if it is
   * gone. An object in memory whose record is dead, in a cohort that the collector is deleting,
   * is gone already: it becomes local now, as it would when its record is deleted, so that
   * nothing hands it out meanwhile (O3).
   */
  resolveWeak(id) {
    if (this.inMemory(id) !== undefined && this.db.isDead(id)) {
      this.reclaimed([id]);
      return null;
    }
    return this.objectFor(id);
  }

  /** The object with the given identity if it is in memory, or undefined. */
  inMemory(id) {
    const entry = this.objects.get(id);
    return entry === undefined ? undefined : entry.deref();
  }

  /**
   * A stub: what a reference to an object that is not in memory reads as inside a rule. It has
   * an identity and nothing else. A rule may add it to its selection; reading into it stops the
   * rule, which is run again when the object has arrived.
   */
  stubFor(id) {
    let stub = this.stubs.get(id)?.deref();
    if (stub === undefined) {
      const stop = () => { throw new NotLoaded(id); };
      stub = new Proxy({}, {
        get: (target, key) => (typeof(key) === "symbol" && key !== Symbol.iterator ? undefined : stop()),
        set: stop, has: stop, ownKeys: stop, deleteProperty: stop, defineProperty: stop, getOwnPropertyDescriptor: stop,
      });
      this.stubs.set(id, new WeakRef(stub));
      this.forgetStub.register(stub, id);
      this.stubIds.set(stub, id);
    }
    return stub;
  }

  /**
   * Reads many objects in one question to the store, makes them, and calls `done` with them.
   * An array is made with its elements (data model A4), so the elements of an array that
   * arrives are asked for before anything is made, in a question of their own. With a store
   * that answers at once, `done` has been called when this returns.
   */
  readMany(ids, done, records = new Map()) {
    const arrive = () => {
      const read = this.db.getMany(ids);
      const more = new Set();
      for (const id of ids) {
        const record = read.get(id);
        if (record === undefined) {
          if (this.gone.size >= GONE_KEPT) this.gone.clear();
          this.gone.add(id);
          continue;
        }
        records.set(id, record);
        if (record.$class === ARRAY_CLASS) collectReferences(record.$elements, more);
      }
      for (const id of [...more]) {
        if (records.has(id) || this.gone.has(id) || this.inMemory(id) !== undefined) more.delete(id);
      }
      if (more.size > 0) return this.readMany([...more], done, records);

      const made = [];
      for (const [id, record] of records) this.arrived.set(id, record);
      try {
        for (const id of records.keys()) made.push(this.objectFor(id));
      } finally {
        for (const id of records.keys()) this.arrived.delete(id);
      }
      done(made);
    };
    if (this.wait) this.wait(arrive);
    else arrive();
  }

  make(id, record) {
    const name = record.$class === undefined ? OBJECT_CLASS : record.$class; // ROOT starts without one
    const decodeOptions = {
      strong: (target) => this.objectFor(target),
      weak: (target) => new this.model.WeakReference(undefined, target, this.resolve),
    };

    if (name === ARRAY_CLASS) {
      // An array's elements are resolved when it is made: Cascade copies them then. Arrays are
      // meant to be small (data model A4).
      if (this.making && this.making.has(id)) throw new DataModelError("A cycle of arrays that contain each other cannot be loaded (" + id + ").");
      this.making = this.making || new Set();
      this.making.add(id);
      try {
        const elements = (record.$elements || []).map((item) => this.model.decodeValue(item, decodeOptions));
        const array = this.model.adopt(elements);
        this.adoptAs(array, id);
        this.indexes.loadRecords(array, record);
        return array;
      } finally {
        this.making.delete(id);
      }
    }

    // A record object is made and registered before its fields are set, so that a field that
    // refers back to it finds it. Its fields are set on the target, before anything has read or
    // written them, so they make no events (K2).
    const entry = this.model.classByName(name);
    const target = Object.create(entry ? entry.Class.prototype : Object.prototype);
    const object = this.model.adopt(target);
    this.adoptAs(object, id);
    this.indexes.loadRecords(object, record);
    for (const key of Object.keys(record)) {
      if (RECORD_KEYS.has(key) || key.startsWith("$") && !key.startsWith("$$")) continue;
      const field = unescapeKey(key);
      const encoded = record[key];
      if (holdsReference(encoded)) {
        this.defineLazyField(object, target, field, encoded, decodeOptions);
      } else {
        target[field] = this.model.decodeValue(encoded, decodeOptions);
      }
    }
    const stored = record.$version === undefined ? 0 : record.$version;
    if (entry && stored !== entry.version) this.migrate(object, id, entry, stored);
    if (object instanceof this.indexes.Index) this.indexes.indexLoaded(object);
    return object;
  }

  /*------------------------------------------------------------------
   *  Migrations (design section 8)
   *-----------------------------------------------------------------*/

  /**
   * Brings an object made from a record of an older version of its class up to the class's
   * version, before anyone has seen it: applies the class's migrations in order, and writes
   * the object back under the new version.
   *
   * It is a transaction of its own, written at once, whatever the code that caused the load is
   * doing: its changes are kept apart from those of a transaction that is under way, are not
   * undone if that one fails, and are not asked about by the checks before writes, since they
   * are Deepwell's and no user's. What the migration reads is not recorded by a computation
   * that is running.
   *
   * If a migration fails, its changes are undone, nothing is written, and the object is
   * dropped from memory, so that the next read tries again from the record.
   */
  migrate(object, id, entry, stored) {
    const give = (error) => {
      this.objects.delete(id);
      this.model.clearIdentity(object);
      this.model.infoOf(object).well = undefined;
      throw error;
    };
    if (stored > entry.version) {
      give(new DataModelError("Object " + id + " is stored under version " + stored + " of class \"" + entry.name + "\", which is newer than the registered version " + entry.version + "."));
    }
    // The migration is a transaction of its own, stored at once, inside the one that loaded the
    // object: everything that transaction has gathered is set aside, so that the migration's
    // commit stores nothing of it, neither its writes, nor what they did to indexes, nor what is
    // to be told when it is stored, and is given back afterwards.
    const indexState = this.indexes.state;
    const saved = {
      changed: this.changed, noted: this.noted, events: this.events, storingHooks: this.storingHooks,
      journal: indexState.journal, computing: indexState.computing, dirty: indexState.dirty, dirtySources: indexState.dirtySources,
    };
    this.changed = new Set([object]); // written back even if no field changed: the version did
    this.noted = new Set();
    this.events = [];
    this.storingHooks = [];
    indexState.journal = [];
    indexState.computing = 0; // a load made by a key still migrates what it loads (design section 8)
    indexState.dirty = new Set();
    indexState.dirtySources = new Set();
    this.skipChecks++;
    this.migrating++;
    const suspendedBefore = this.suspendFlush; // more than zero if this load was made by a migration
    this.suspendFlush++;
    try {
      this.world.withoutRecording(() => this.world.transaction(() => {
        for (let version = stored; version < entry.version; version++) {
          const migration = entry.migrations[version];
          if (typeof(migration) !== "function") {
            throw new DataModelError("Class \"" + entry.name + "\" has no migration from version " + version + ", which object " + id + " is stored under.");
          }
          migration(object);
        }
      }));
      this.suspendFlush = 0;
      this.flush();
      this.migrationFailures.delete(id);
    } catch (error) {
      this.rollBack(this.events, this.indexes.takeJournal());
      give(error);
    } finally {
      this.suspendFlush = suspendedBefore;
      this.migrating--;
      this.skipChecks--;
      this.changed = saved.changed;
      this.noted = saved.noted;
      this.events = saved.events;
      this.storingHooks = saved.storingHooks;
      indexState.journal = saved.journal;
      indexState.computing = saved.computing;
      // What the migration left unsettled, as when it ran while indexes were settling, is
      // settled with the transaction around it.
      for (const member of indexState.dirty) saved.dirty.add(member);
      for (const source of indexState.dirtySources) saved.dirtySources.add(source);
      indexState.dirty = saved.dirty;
      indexState.dirtySources = saved.dirtySources;
    }
  }

  /**
   * Starts completing migrations in the background: every stored object of an older version
   * than its class is loaded, which migrates it, a few at a time, by work(). When it is done,
   * no record of an older version is left, and the migrations from those versions can be
   * removed from the classes.
   */
  completeMigrations() {
    this.migrationScan = { ids: this.db.objectIds(), next: 0, migrated: 0 };
    this.migrationFailures.clear();
  }

  /** One step of completing migrations: looks at a batch of records. True if more remain. */
  migrationStep(batch = 50) {
    const scan = this.migrationScan;
    if (!scan) return false;
    const end = Math.min(scan.next + batch, scan.ids.length);
    for (; scan.next < end; scan.next++) {
      const id = scan.ids[scan.next];
      if (this.inMemory(id) !== undefined) continue; // migrated when it was loaded
      const record = this.db.get(id);
      if (record === undefined || record.$class === undefined || record.$class === ARRAY_CLASS || record.$class === OBJECT_CLASS) continue;
      this.direct++;
      try {
        const entry = this.model.classByName(record.$class);
        if ((record.$version === undefined ? 0 : record.$version) >= entry.version) continue;
        this.objectFor(id);
        scan.migrated++;
      } catch (error) {
        // A record whose migration fails, or whose class is not known, stays as it is: the pass
        // goes on with the others, and the failure is kept for whoever looks after the store.
        // The record is migrated when it is next loaded, if its migration works by then.
        this.migrationFailures.set(id, error);
      } finally {
        this.direct--;
      }
    }
    if (scan.next >= scan.ids.length) this.migrationScan = null;
    return this.migrationScan !== null;
  }

  /**
   * A field that holds a reference is resolved when it is read (data model K7).
   *
   * A field that holds one reference stays an accessor on the target for as long as it is not
   * written: each read looks the object up in the identity map, which holds objects weakly, and
   * makes it from its record if it is not there. The field therefore does not keep the object
   * in memory, and an object that nothing holds can be unloaded (design section 3.4).
   *
   * A field that holds references inside a map or a set is decoded on its first read, and the
   * value put in its place, so that it keeps its identity.
   *
   * Writing such a field first puts its value in place, then writes through the object, so that
   * the write is an ordinary one, with its event.
   */
  defineLazyField(object, target, field, encoded, decodeOptions) {
    const keys = Object.keys(encoded);
    const single = keys.length === 1 && keys[0] === "$ref";
    const resolve = () => {
      // The value is put in place for good, so it is made of objects, never of a rule's stubs.
      const inRule = this.inRule;
      this.inRule = 0;
      try {
        const value = this.model.decodeValue(encoded, decodeOptions);
        Object.defineProperty(target, field, { value, writable: true, enumerable: true, configurable: true });
        return value;
      } finally {
        this.inRule = inRule;
      }
    };
    const get = single
      ? () => this.objectFor(encoded.$ref)
      : function () { return resolve(); };
    get.encoded = encoded; // Encoding an unread field copies it, without loading anything.
    const well = this;
    Object.defineProperty(target, field, {
      enumerable: true,
      configurable: true,
      get,
      set(value) {
        // The write has been checked already, on its way here.
        resolve();
        well.skipChecks++;
        try {
          object[field] = value;
        } finally {
          well.skipChecks--;
        }
      },
    });
  }

  /*------------------------------------------------------------------
   *  Writing (design section 4)
   *-----------------------------------------------------------------*/

  noticeEvent(event) {
    if (this.loading > 0) return;
    if (event.type !== "set" && event.type !== "delete" && event.type !== "splice") return;
    if (!this.owns(event.object)) return;
    this.changed.add(event.object);
    this.events.push(event);
  }

  /**
   * At the end of each Cascade transaction that changed objects of this store: store every
   * local object that has become reachable from them (data model O2), and write them, in one
   * Aquifer transaction.
   */
  flush() {
    // Selections whose rules ran again in this transaction are brought up to date first, each
    // once, before what changed is stored and their changes are reported (ruleLoad.js).
    this.settleLoads();
    if (this.suspendFlush > 0) return;
    const migration = this.migrating > 0;

    // Indexes first (indexes.md T1): the keys of the members that were written are compared
    // with the keys they are filed under, and their entries moved. What that writes is part of
    // this transaction, and is stored with it.
    this.suspendFlush++;
    this.direct++;
    try {
      this.indexes.settle();
    } catch (error) {
      const failed = this.events;
      this.changed = new Set();
      this.noted = new Set();
      this.events = [];
      this.rollBack(failed, this.indexes.takeJournal());
      throw error;
    } finally {
      this.direct--;
      this.suspendFlush--;
    }
    let journal = this.indexes.takeJournal();

    // Then the steps that layers above are given, such as Fountain's queries, with the writes of
    // the transaction so far; what they write is part of it. The selections are settled again
    // after them, since what a step writes may be what a rule reads.
    if (this.flushSteps.length > 0 && this.events.length > 0) {
      this.suspendFlush++;
      this.direct++;
      try {
        for (const step of this.flushSteps) step(this.events);
        this.indexes.settle();
      } catch (error) {
        const failed = this.events;
        this.changed = new Set();
        this.noted = new Set();
        this.events = [];
        this.rollBack(failed, [...journal, ...this.indexes.takeJournal()]);
        throw error;
      } finally {
        this.direct--;
        this.suspendFlush--;
      }
      journal = [...journal, ...this.indexes.takeJournal()];
      // What a selection's `onChange` or action writes as it settles is part of this transaction
      // too, and so is what that does to indexes: they are settled after it, so that it is not
      // stored without the moves of its index entries, which a crash would then lose (T1, T2).
      this.suspendFlush++;
      try {
        this.settleLoads();
        this.direct++;
        try {
          this.indexes.settle();
        } finally {
          this.direct--;
        }
      } catch (error) {
        const failed = this.events;
        this.changed = new Set();
        this.noted = new Set();
        this.events = [];
        this.rollBack(failed, [...journal, ...this.indexes.takeJournal()]);
        throw error;
      } finally {
        this.suspendFlush--;
      }
      journal = [...journal, ...this.indexes.takeJournal()];
    }

    // Members of weak indexes that nothing stores leave them (indexes.md W4).
    this.suspendFlush++;
    this.direct++;
    try {
      this.dropUnkept();
    } catch (error) {
      const failed = this.events;
      this.changed = new Set();
      this.noted = new Set();
      this.events = [];
      this.rollBack(failed, [...journal, ...this.indexes.takeJournal()]);
      throw error;
    } finally {
      this.direct--;
      this.suspendFlush--;
    }
    journal = [...journal, ...this.indexes.takeJournal()];

    if (this.changed.size === 0) {
      this.storingHooks = [];
      this.writePins();
      return;
    }
    const changed = [...this.changed];
    const events = this.events;
    const noted = this.noted;
    const storingHooks = this.storingHooks;
    this.changed = new Set();
    this.noted = new Set();
    this.events = [];
    this.storingHooks = [];

    // What becomes shared: local synchronized objects reachable from what changed. Those that
    // stored objects reach are stored; those that only volatile objects reach become volatile.
    const created = [];
    const newIds = new Map();
    // An object whose record is dead, in a cohort that the collector is deleting, is gone, though
    // it is told so only when the record is deleted: it becomes local now (O3). One that is
    // referred to is stored anew, and one that is only written stays local.
    const isDead = this.db.deadCheck();
    const dead = (object) => {
      const id = this.model.identityOf(object);
      if (id === undefined || !this.isStored(object) || !isDead(id)) return false;
      this.reclaimed([id]);
      return true;
    };
    const visit = (object, fields) => {
      for (const value of this.referencedObjects(object, fields)) {
        if (newIds.has(value)) continue;
        if (this.model.identityOf(value) !== undefined && !dead(value)) continue;
        if (isVolatileClass(value)) {
          this.rollBack(events, journal);
          throw new DataModelError("A stored object cannot refer to an object of a volatile class (" + value.constructor.name + ").");
        }
        newIds.set(value, undefined);
        created.push(value);
        visit(value);
      }
    };
    const storedChanged = changed.filter((object) => !this.isVolatile(object) && !dead(object));
    const volatileChanged = changed.filter((object) => this.isVolatile(object));
    // A stored object refers to something new only through a field written in this transaction:
    // only those are read again, not every field (an index node has dozens). An array, or an
    // object changed without an event of its own, such as by a migration, is read whole; one
    // written only for what its record says of its indexes refers to nothing new.
    const written = writtenFields(events);
    const NOTHING = new Set();
    for (const object of storedChanged) visit(object, written.get(object) ?? (noted.has(object) ? NOTHING : undefined));
    // An index that is stored now is named from now on by the records of its members, and of
    // the objects its keys read: those that were stored already are written again.
    for (const object of created) {
      if (!(object instanceof this.indexes.Index)) continue;
      for (const other of this.indexes.objectsToWriteFor(object)) {
        if (this.isStored(other) && !storedChanged.includes(other)) storedChanged.push(other);
      }
    }
    const volatileCreated = [];
    for (const object of volatileChanged) volatileCreated.push(...this.makeVolatileFrom(object, newIds));

    if (created.length === 0 && storedChanged.length === 0) {
      this.writePins();
      const change = { commit: null, created, changed, events, volatileCreated, volatileChanged, migration };
      this.tellCommit(change);
      return;
    }

    let commit;
    // The weak references written before they knew their target's identity, with the identity
    // they were written with: given it once it is stored, so that they find the target by it
    // after the target is let go (data model V4).
    let naming = [];
    try {
      this.db.transaction((tx) => {
      naming = [];
      for (const object of created) newIds.set(object, tx.create({}));
      const identify = (object, isWeak, reference) => {
        if (this.isVolatile(object)) throw new DataModelError("A stored object cannot refer to a volatile object (design section 2).");
        const id = this.model.identityOf(object) ?? newIds.get(object);
        if (id === undefined) {
          throw new DataModelError(isWeak
            ? "A weak reference to an object that is not stored cannot be written: nothing keeps that object."
            : "An object refers to an object that is not stored.");
        }
        if (reference !== undefined) naming.push([reference, id]);
        return id;
      };
      const identityOf = (object) => this.model.identityOf(object) ?? newIds.get(object);
      for (const hook of storingHooks) hook(identityOf);
      for (const object of created) tx.replace(newIds.get(object), this.encode(object, identify, identityOf));
      // Content is written beside the record of what has it, in the same transaction (blobs.js).
      for (const object of created) {
        const content = pendingContent.get(object);
        if (content !== undefined) tx.putContent(newIds.get(object), content);
      }
      for (const object of storedChanged) {
        if (!this.isStored(object)) continue;
        const id = this.model.identityOf(object);
        // Written only for what its record says of its indexes: those fields are written, and
        // the rest of the record is as it was stored, since no field of the object changed.
        if (noted.has(object) && !written.has(object)) this.writeIndexRecords(tx, id, object, identityOf);
        else tx.replace(id, this.encode(object, identify, identityOf));
      }
      commit = tx;
      });
    } catch (error) {
      this.rollBack(events, journal);
      throw error;
    }
    this.lastCommit = commit.commit;
    for (const object of created) {
      this.adoptAs(object, newIds.get(object));
      pendingContent.delete(object); // stored: read from the store from now on
    }
    for (const [reference, id] of naming) {
      if (reference.knownId === undefined) reference.knownId = id;
      reference.resolve ??= this.resolve;
    }
    const change = { commit: this.lastCommit, created, changed, events, volatileCreated, volatileChanged, migration };
    this.tellCommit(change);
  }

  /**
   * Tells every commit listener of a commit. The transaction is over, and its records stored:
   * what a listener throws neither undoes it nor keeps the listeners after it from hearing of it,
   * and goes to `onError`. Thrown out of the transaction, it made Fountain answer a client's
   * transaction that was stored as refused, and skip what the other connections were to be sent
   * (review of 2026-12-05).
   */
  tellCommit(change) {
    for (const listener of [...this.commitListeners]) {
      try {
        listener(change);
      } catch (error) {
        this.onError(error);
      }
    }
  }

  /*------------------------------------------------------------------
   *  Volatile objects (design section 2)
   *-----------------------------------------------------------------*/

  /**
   * Makes a local object a volatile object of this store: synchronized, with an identity
   * beginning with "v", but never stored. A stored object can never refer to it. Local objects
   * that it refers to become volatile with it. Fountain makes its sessions, connections and
   * presence objects this way.
   */
  volatile(object) {
    if (!this.model.isSynchronized(object)) throw new DataModelError("volatile() takes a synchronized object.");
    if (this.model.identityOf(object) !== undefined) throw new DataModelError("volatile() takes a local object; this one is stored or volatile already.");
    this.adoptVolatile(object);
    this.makeVolatileFrom(object, new Map());
    return object;
  }

  adoptVolatile(object) {
    this.adoptAs(object, "v" + this.nextVolatile++);
    this.model.infoOf(object).volatile = true;
  }

  /** Makes the local objects that a volatile object reaches volatile. Returns them. */
  makeVolatileFrom(object, alreadyStored) {
    const made = [];
    const visit = (from) => {
      for (const value of this.referencedObjects(from)) {
        if (this.model.identityOf(value) !== undefined || alreadyStored.has(value)) continue;
        this.adoptVolatile(value);
        made.push(value);
        visit(value);
      }
    };
    visit(object);
    return made;
  }

  /*------------------------------------------------------------------
   *  Checks before writes (design section 4)
   *-----------------------------------------------------------------*/

  /**
   * Adds a check, asked before every write to an object of this store, stored or volatile:
   * `check({ object, key, value, operation })`, where `operation` is "set", "delete", "add",
   * or the name of an array method (@liquefy/reactive's innerMeta(object).checkWrite). It is asked
   * against the state before the write, and refuses the write by throwing; then nothing is
   * written, and there is nothing to undo. Returns a function that removes it.
   *
   * Fountain checks authorization and gated writes this way.
   */
  checkWrites(check) {
    this.checks.push(check);
    return () => { this.checks = this.checks.filter((other) => other !== check); };
  }

  checkWrite(object, key, value, operation) {
    if (this.loading > 0 || this.skipChecks > 0 || this.indexes.state.maintaining > 0 || !this.owns(object)) return;
    if (!this.isVolatile(object) && this.refersToVolatile(value)) {
      throw new DataModelError("A stored object cannot refer to a volatile object (design section 2).");
    }
    for (const check of this.checks) check({ object, key, value, operation });
  }

  refersToVolatile(value) {
    if (this.model.isSynchronized(value)) return this.isVolatile(value);
    if (value instanceof this.model.WeakReference) {
      const target = value.deref();
      return target !== undefined && target !== null && this.isVolatile(target);
    }
    if (value instanceof Map) {
      for (const [key, item] of value) if (this.refersToVolatile(key) || this.refersToVolatile(item)) return true;
    }
    if (value instanceof Set) {
      for (const item of value) if (this.refersToVolatile(item)) return true;
    }
    return false;
  }

  /**
   * When a transaction could not be written, the objects in memory are returned to their state
   * before it, from the old values that its events carry (design section 4), so that what is in
   * memory is what is stored. The writes that undo it are not recorded.
   */
  /**
   * Runs `hook(identityOf)` as the transaction under way is stored: when every object it makes
   * has its identity, and before any record is encoded. It is for a field that names what the
   * transaction made by the identities it is given, which do not exist before: the hook sets
   * such a field with `setUnobserved`. It runs once; a transaction that is rolled back, or
   * stores nothing, forgets it.
   */
  whenStoring(hook) {
    this.storingHooks.push(hook);
  }

  /** Sets a field of an object without an event: what a hook of `whenStoring` sets, as the object is encoded. */
  setUnobserved(object, key, value) {
    this.world.innerMeta(object).target[key] = value;
  }

  rollBack(events, journal = []) {
    this.storingHooks = [];
    this.loading++;
    this.indexes.state.maintaining++; // the nodes of an index are among what is returned
    try {
      this.indexes.undo(journal);
      for (let i = events.length - 1; i >= 0; i--) {
        const event = events[i];
        const object = event.object;
        if (event.type === "set") {
          if (event.oldValue === undefined) delete object[event.property];
          else object[event.property] = event.oldValue;
        } else if (event.type === "delete") {
          object[event.property] = event.deletedValue;
        } else if (event.type === "splice") {
          object.splice(Number(event.index), (event.added || []).length, ...(event.removed || []));
        }
      }
    } finally {
      this.indexes.state.maintaining--;
      this.loading--;
    }
  }

  /**
   * Notes that a stored object is to be written in this transaction though none of its fields
   * changed: what its record says of its indexes did (indexes.md section 5).
   */
  noteChanged(object) {
    if (!this.isStored(object)) return;
    this.changed.add(object);
    this.noted.add(object);
  }

  /**
   * Members added to a weak index in this transaction that nothing stores leave it: it does not
   * keep them, and they are not stored (indexes.md W4). Run at the end of a transaction, before
   * what it wrote is stored.
   */
  dropUnkept() {
    const added = this.indexes.takeWeakAdded();
    if (added.length === 0) return;
    let reached = null;
    for (const [index, member] of added) {
      if (this.model.identityOf(member) !== undefined || !index.has(member)) continue;
      reached ??= this.reachedNew();
      if (!this.isStored(index) && !reached.has(index)) continue; // an index in memory holds what it is given
      if (!reached.has(member)) index.delete(member);
    }
  }

  /**
   * The objects that are not stored, and that the stored objects written in this transaction
   * refer to, directly or through others: what will be stored when it commits. A weak reference
   * keeps nothing, and is not followed.
   */
  reachedNew() {
    const reached = new Set();
    const written = writtenFields(this.events);
    const NOTHING = new Set();
    const visit = (object, fields) => {
      for (const value of this.referencedObjects(object, fields)) {
        if (reached.has(value) || this.model.identityOf(value) !== undefined) continue;
        reached.add(value);
        visit(value);
      }
    };
    for (const object of this.changed) {
      if (!this.isStored(object) || this.isVolatile(object)) continue;
      visit(object, written.get(object) ?? (this.noted.has(object) ? NOTHING : undefined));
    }
    return reached;
  }

  /** The index with the given identity, for a member that names it, or null if it is gone. */
  indexFor(id) {
    this.direct++;
    try {
      const index = this.objectFor(id);
      return index instanceof this.indexes.Index ? index : null;
    } finally {
      this.direct--;
    }
  }

  /**
   * The synchronized objects an object refers to strongly, without loading unread fields: in
   * `fields` only, if given (a Set of field names), and otherwise in all of them.
   */
  referencedObjects(object, fields = undefined) {
    const found = [];
    const add = (value) => {
      if (this.model.isSynchronized(value)) found.push(value);
      else if (value instanceof Map) for (const [key, item] of value) { add(key); add(item); }
      else if (value instanceof Set) for (const item of value) add(item);
    };
    if (Array.isArray(object)) {
      for (const item of object) add(item);
      return found;
    }
    const target = this.world.innerMeta(object).target;
    for (const key of fields === undefined ? Object.keys(object) : fields) {
      const descriptor = Object.getOwnPropertyDescriptor(target, key);
      if (descriptor && descriptor.get && descriptor.get.encoded !== undefined) continue; // unread: stored already
      add(object[key]);
    }
    return found;
  }

  /** Writes what an object's record says of its indexes (`$indexes`, `$dependents`), and nothing else of it. */
  writeIndexRecords(tx, id, object, identityOf) {
    const fields = {};
    this.indexes.encodeRecords(object, fields, identityOf);
    tx.patch(id, { $indexes: fields.$indexes, $dependents: fields.$dependents }); // undefined: deleted
  }

  /** An object's record (data model 8.1), copying fields that were never read. */
  encode(object, identify, identityOf = (other) => this.model.identityOf(other)) {
    const name = this.model.classNameOf(object);
    const record = { $class: name, $version: name === OBJECT_CLASS || name === ARRAY_CLASS ? 0 : this.model.classByName(name).version };
    if (name === ARRAY_CLASS) {
      record.$elements = [...object].map((item) => this.model.encodeValue(item, { identify }));
      this.indexes.encodeRecords(object, record, identityOf);
      return record;
    }
    const target = this.world.innerMeta(object).target;
    for (const key of Object.keys(object)) {
      const descriptor = Object.getOwnPropertyDescriptor(target, key);
      const encoded = descriptor && descriptor.get && descriptor.get.encoded !== undefined
        ? descriptor.get.encoded
        : this.model.encodeValue(object[key], { identify });
      if (encoded !== undefined) record[escapeKey(key)] = encoded;
    }
    this.indexes.encodeRecords(object, record, identityOf);
    return record;
  }

  /**
   * Runs `action` as a transaction that is made whole or not at all: if it throws, every
   * write it made to an object of this store is undone, nothing is stored, and the error is
   * thrown on. A Cascade transaction alone keeps the writes made before an error. Fountain runs
   * a session's methods this way. It is an outermost transaction: inside another atomic one,
   * it is part of that.
   */
  atomic(action) {
    if (this.inAtomic) return action();
    let result;
    this.inAtomic = true;
    this.suspendFlush++;
    try {
      this.world.transaction(() => { result = action(); });
    } catch (error) {
      const events = this.events;
      this.changed = new Set();
      this.noted = new Set();
      this.events = [];
      this.rollBack(events, this.indexes.takeJournal());
      throw error;
    } finally {
      this.suspendFlush--;
      this.inAtomic = false;
    }
    this.flush();
    return result;
  }

  /**
   * Runs a slice of each load that grows gradually (design section 3.7), and, while any still
   * grows, another turn after the messages that are waiting. Called by a timer; tests call it to
   * go on at once.
   */
  grow() {
    if (this.growTimer !== null) clearTimeout(this.growTimer);
    this.growTimer = null;
    for (const load of [...this.growing]) load.growStep();
    if (this.growing.size > 0) this.scheduleGrowth();
  }

  scheduleGrowth() {
    if (this.growTimer !== null || this.closed) return;
    this.growTimer = setTimeout(() => {
      this.growTimer = null;
      this.grow();
    }, 0);
  }

  /** Settles the selections that asked for it, until none is left: settling one may change another. */
  settleLoads() {
    while (this.pendingSettles.size > 0) {
      const loads = [...this.pendingSettles];
      this.pendingSettles.clear();
      for (const load of loads) load.settle();
    }
  }

  /**
   * Adds a step to the end of every transaction that wrote something: `step(events)` is called
   * after the indexes have moved their entries, and before the selections settle and anything
   * is stored, with the writes of the transaction so far (Cascade's events). What it writes is
   * part of the transaction. A step that throws undoes the transaction. Returns a remover.
   */
  addFlushStep(step) {
    this.flushSteps.push(step);
    return () => { this.flushSteps = this.flushSteps.filter((other) => other !== step); };
  }

  /**
   * Calls `listener({ commit, created, changed, events })` after each commit. Returns a remover.
   * What it throws goes to the `onError` the store was opened with (`tellCommit`).
   */
  onCommit(listener) {
    this.commitListeners.push(listener);
    return () => { this.commitListeners = this.commitListeners.filter((other) => other !== listener); };
  }

  /*------------------------------------------------------------------
   *  Reclaimed records (data model O3), and background work (design 9.4)
   *-----------------------------------------------------------------*/

  /*------------------------------------------------------------------
   *  Loading (design section 3)
   *-----------------------------------------------------------------*/

  /**
   * Holds what `selector` selects from `start` in memory, and pins the stored objects among
   * it in Aquifer, so that they are not reclaimed while they are held, though nothing in the
   * database may refer to them any longer. Runs `action(selection)` once it is in memory.
   *
   * The selection follows the graph: the selector runs in a repeater, which runs again when
   * something it read changes, and objects that join are held, objects that leave let go.
   * Returns a handle: `handle.selection` is the current selection, a Set, and
   * `handle.release()` ends the load.
   *
   * With a store that answers at once, a reference outside the selection can still be followed
   * (design section 3.6); what the load adds is that its objects stay, and stay pinned.
   *
   * A selector is one of two things (design section 3.7):
   *
   * - A table of local rules by class name, `{ Node: (node, selection) => selection.add(node.left) }`.
   *   Each rule adds what is selected along with one object. The rules are applied in rounds,
   *   with one read of the store for each, and a change to an object runs that object's rule
   *   only. This is the form that works with a store that waits; the action then runs later,
   *   and `handle.loaded` says whether everything selected is in memory.
   * - A function `(start, selection)` that fills the whole selection. It runs again as a whole
   *   when anything it read changes, and needs a store that answers at once.
   *
   * Options, before or after the action: `filter(object)`, for a table of rules, says whether
   * the selection may contain an object, and pass through it; Fountain passes a user's right
   * to read. `fixedFilter(object)`, with it, gives the filter's answer where it cannot change
   * while the load lasts, true or false, and undefined where it can: those objects are decided
   * once, and only the others are filtered by a repeater, which runs again when what the filter
   * read changes. `onChange(joined, left)`, for either kind, is told, with two arrays, each time
   * objects join or leave the selection, and with everything as `left` when the load is
   * released.
   */
  load(start, selector, ...rest) {
    if (!this.owns(start)) throw new DataModelError("load() starts from an object of this store.");
    const action = rest.find((item) => typeof(item) === "function");
    const options = rest.find((item) => item !== null && typeof(item) === "object") || {};
    if (typeof(selector) !== "function") {
      if (selector === null || typeof(selector) !== "object") throw new DataModelError("A selector is a function, or a table of rules by class name.");
      const ruleLoad = new RuleLoad(this, start, selector, action, options);
      this.writePins();
      return ruleLoad.handle;
    }
    const handle = { selection: new Selection(), loaded: true, released: false, release: () => {} };
    const onChange = options.onChange || null;
    let current = new Set();
    const repeater = this.world.repeat("load", () => {
      const selection = new Selection();
      selector(start, selection);
      this.world.withoutRecording(() => {
        const joined = [];
        const left = [];
        for (const object of selection) {
          if (!this.model.isSynchronized(object)) throw new DataModelError("A selector selects synchronized objects only.");
          if (current.has(object)) continue;
          this.hold(object);
          joined.push(object);
        }
        for (const object of current) {
          if (selection.has(object)) continue;
          this.release(object);
          left.push(object);
        }
        current = selection;
        handle.selection = selection;
        if (onChange !== null && (joined.length > 0 || left.length > 0)) onChange(joined, left);
      });
    }, { independent: true });
    handle.release = () => {
      if (handle.released) return;
      handle.released = true;
      this.world.retractRepeater(repeater);
      for (const object of current) this.release(object);
      if (onChange !== null && current.size > 0) onChange([], [...current]);
      current = new Selection();
      handle.selection = current;
      handle.loaded = false;
      this.writePins();
    };
    this.writePins();
    if (action) action(handle.selection);
    return handle;
  }

  /**
   * A load holds an object. The count is in the object's untracked metadata: bookkeeping in
   * memory, of this process, that is neither observed, nor sent to clients, nor stored. What
   * keeps a held object in memory is the load, which refers to what it holds.
   */
  hold(object) {
    const meta = this.world.untrackedMeta(object);
    meta.holdCount = (meta.holdCount || 0) + 1;
  }

  release(object) {
    const meta = this.world.untrackedMeta(object);
    meta.holdCount--;
    if (meta.holdCount > 0) return;
    delete meta.holdCount;
    // If Aquifer pinned it while it was held, the pin goes with the next transaction.
    const id = this.model.identityOf(object);
    if (id !== undefined) this.db.released(id);
  }

  /** How many loads hold an object. */
  holdsOf(object) {
    return this.world.untrackedMeta(object).holdCount || 0;
  }

  /**
   * Whether an object is kept from the collector because a load holds it: a stored object that is
   * held. Aquifer pins it only when it would otherwise be reclaimed (design section 3.3).
   */
  isPinned(object) {
    return this.holdsOf(object) > 0 && this.isStored(object);
  }

  /** Unpins, in a transaction of its own, what Aquifer pinned and is no longer held. */
  writePins() {
    this.db.releaseNow();
    this.lastCommit = this.db.lastCommit;
  }

  /**
   * An object in memory whose record is reclaimed becomes local again (data model O3). Its fields
   * that were never read still name what they refer to by identity, maybe of objects reclaimed
   * with it: they are resolved first, while what is in memory is still found by its identity,
   * so that the object refers to objects, and is stored whole if it is stored again. What was
   * reclaimed with it and is not in memory is gone: such a reference reads as null.
   */
  reclaimed(ids) {
    if (this.buried.size > 0) {
      for (const id of ids) if (this.buried.delete(id)) this.toDrop.add(id);
    }
    if (this.tombstonesWritten && this.toDrop.size === 0) {
      this.tombstonesWritten = false;
      this.countReleases(); // or once they are taken out of their indexes
    }
    const objects = [];
    for (const id of ids) {
      const object = this.inMemory(id);
      if (object !== undefined && !Array.isArray(object)) objects.push(object);
    }
    if (objects.length > 0) {
      const decodeOptions = {
        strong: (target) => this.objectFor(target),
        weak: (target) => new this.model.WeakReference(undefined, target, this.resolve),
      };
      const inRule = this.inRule;
      this.inRule = 0;
      this.direct++;
      try {
        for (const object of objects) {
          const target = this.world.innerMeta(object).target;
          for (const key of Object.keys(target)) {
            const descriptor = Object.getOwnPropertyDescriptor(target, key);
            if (!descriptor || !descriptor.get || descriptor.get.encoded === undefined) continue;
            const value = this.model.decodeValue(descriptor.get.encoded, decodeOptions);
            Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
          }
        }
      } finally {
        this.direct--;
        this.inRule = inRule;
      }
    }
    for (const id of ids) {
      const entry = this.objects.get(id);
      const object = entry && entry.deref();
      this.objects.delete(id);
      if (object === undefined) continue;
      const info = this.model.infoOf(object);
      this.indexes.forgetRecords(object);
      this.model.clearIdentity(object);
      info.well = undefined;
    }
  }

  /*------------------------------------------------------------------
   *  External resources (design section 9.5)
   *-----------------------------------------------------------------*/

  /**
   * What is kept of a record that the collector deletes, written by Aquifer in the transaction
   * that deletes it: for an object of a class with a static `release`, its class and its record,
   * so that what it stood for outside the database can be released afterwards; and for a member
   * of indexes that are not reclaimed with it, which are weak ones (indexes.md W2), where it is
   * filed in them, so that it is taken out.
   */
  tombstoneFor(id, record, isDead = () => false) {
    if (!record) return undefined;
    const indexes = Array.isArray(record.$indexes)
      ? record.$indexes.filter(([reference]) => reference && typeof(reference.$weak) === "string" && !isDead(reference.$weak))
      : [];
    let releases = false;
    const name = record.$class;
    if (typeof(name) === "string") {
      try {
        releases = typeof(this.model.classByName(name).Class.release) === "function";
      } catch (error) {
        releases = false;
      }
    }
    if (!releases && indexes.length === 0) return undefined;
    const tombstone = {};
    if (releases) {
      const { $indexes, $dependents, ...kept } = record;
      tombstone.record = kept;
    }
    if (indexes.length > 0) {
      tombstone.indexes = indexes;
      this.buried.add(id);
    }
    this.tombstonesWritten = true;
    return tombstone;
  }

  /**
   * Takes members that were reclaimed out of the weak indexes that held them (indexes.md W2),
   * up to `limit` of them, in one transaction, and clears the tombstones that were kept for that
   * only. Returns how many members were looked at. The first time, it looks for tombstones that
   * a store that stopped left.
   */
  dropReclaimed(limit = 256) {
    if (!this.dropScanned) {
      this.dropScanned = true;
      for (const { id, value } of this.db.tombstones()) if (value && Array.isArray(value.indexes)) this.toDrop.add(id);
    }
    if (this.toDrop.size === 0) return 0;
    const ids = [];
    for (const id of this.toDrop) {
      ids.push(id);
      if (ids.length >= limit) break;
    }
    const byIndex = new Map(); // index identity → [{ key, sequence, sources }]
    const cleared = [];
    for (const id of ids) {
      const tombstone = this.db.tombstone(id);
      if (!tombstone || !Array.isArray(tombstone.indexes)) continue;
      for (const [indexId, entry] of this.indexes.decodeMemberships(tombstone.indexes)) {
        if (!byIndex.has(indexId)) byIndex.set(indexId, []);
        byIndex.get(indexId).push(entry);
      }
      if (tombstone.record === undefined) cleared.push(id);
    }
    if (byIndex.size > 0) {
      this.atomic(() => {
        for (const [indexId, entries] of byIndex) {
          const index = this.indexFor(indexId);
          if (index !== null) index.dropReclaimed(entries);
        }
      });
    }
    // A tombstone that also waits for a release keeps its list: taking out again what is out
    // already does nothing.
    this.db.clearTombstones(cleared);
    for (const id of ids) this.toDrop.delete(id);
    if (this.toDrop.size === 0) {
      this.tombstonesWritten = false;
      this.countReleases();
    }
    return ids.length;
  }

  /** Whether members that were reclaimed are still to be taken out of weak indexes. */
  hasDrops() {
    return this.toDrop.size > 0 || !this.dropScanned;
  }

  /** Whether anything is waiting to be released, or being released. */
  hasReleases() {
    return this.releasing.size > 0 || this.db.hasTombstones();
  }

  /**
   * How many external resources are waiting to be released, or being released: observable, so
   * that a status shown to people follows it (design section 9.5).
   */
  get pendingReleases() {
    return this.releaseStatus.pending;
  }

  countReleases() {
    // Tombstones that only say where a member was filed are not releases. They are few, and
    // taken out at once, but for those a stopped store left.
    let pending = this.db.tombstoneCount();
    if (this.toDrop.size > 0) {
      for (const id of this.toDrop) {
        const tombstone = this.db.tombstone(id);
        if (tombstone && tombstone.record === undefined) pending--;
      }
    }
    if (this.releaseStatus.pending !== pending) this.releaseStatus.pending = pending;
  }

  /** The fields a tombstone kept of a record, with references read as null: what `release` is given. */
  releaseFields(record) {
    const fields = {};
    for (const key of Object.keys(record)) {
      if (key === "$class" || key === "$version") continue;
      // References are not followed: what they named may be gone too.
      fields[unescapeKey(key)] = this.model.decodeValue(record[key], { strong: () => null, weak: () => null });
    }
    return fields;
  }

  /**
   * What keeps an object alive in the store: the path of references from the root to it, as
   * `[{ id, class, field }, ..., { id, class }]`, where each step's `field` refers to the next.
   * Null if nothing does: the object is not stored, or the collector will reclaim it. A path
   * whose first field is `$pins` means it is pinned, because a load holds it, and that nothing
   * else keeps it. An index that holds it shows as the index, and the nodes of its tree.
   *
   * It reads every record it has to, as the collector would: for debugging and tools.
   */
  whyAlive(object) {
    const id = this.model.identityOf(object);
    if (id === undefined || id.startsWith("v")) return null;
    const path = this.db.pathTo(id);
    if (path === null) return null;
    return path.map((step) => {
      const record = this.db.get(step.id);
      const named = { id: step.id, class: record && typeof(record.$class) === "string" ? record.$class : null };
      if (step.field !== undefined) named.field = step.field.startsWith("$$") ? unescapeKey(step.field) : step.field; // $elements, $indexes and $pins are the encoding's
      return named;
    });
  }

  /**
   * Releases the next external resource that is waiting, if any: calls the static
   * `release(fields, well)` of its class, with the fields the object had when it was reclaimed,
   * and clears its tombstone when that has finished. Returns a promise of the identity
   * released, or null if nothing is waiting that is not under way already.
   *
   * `release` may take its time: it runs outside every transaction, and several can be under
   * way at once. It must do no harm when called again for what is released already, since a
   * crash after the work and before the tombstone is cleared makes it run again. If it throws,
   * the tombstone stays, and it is tried again after a while (`options.releaseRetry`).
   *
   * A class whose static `canRelease(well, fields)` says false is not released yet: its tombstones
   * wait, without counting as failures. It is asked of each tombstone, with the fields `release`
   * would be given: of its objects in general, or of this one. `Directory` waits so for the file
   * root it is under.
   *
   * After `options.releaseAttempts` failures (10), the release is given up: the class's static
   * `abandon(fields, well, error)` is called, if it has one, to put the resource where people
   * find it, the tombstone is cleared, and the promise is rejected with an error that says so,
   * whose `cause` is the last failure. If `abandon` throws, the tombstone stays.
   *
   * A release that ends after the well is closed touches nothing of it: its tombstone stays, as
   * after a crash, and it is released again when the store is opened next. A failure then is
   * neither counted nor given up on.
   */
  releaseNext() {
    const now = Date.now();
    let next = null;
    // Tombstones that are under way, failed recently, or wait for their class are passed over; as
    // many as are asked for at first, more if those were all passed over.
    for (let limit = this.releasing.size + this.releaseFailures.size + 1; next === null; limit *= 2) {
      const found = this.db.tombstones(limit);
      for (const { id, value } of found) {
        if (!value || value.record === undefined) continue; // only where a member was filed (W2)
        const failure = this.releaseFailures.get(id);
        if (this.releasing.has(id) || (failure !== undefined && now - failure.at < this.releaseRetry)) continue;
        // A class that is not registered, or not yet ready, cannot release: its tombstones wait.
        let Class;
        try {
          Class = this.model.classByName(value.record.$class).Class;
        } catch (error) {
          continue;
        }
        if (typeof(Class.canRelease) === "function" && !Class.canRelease(this, this.releaseFields(value.record))) continue;
        next = { id, value, Class };
        break;
      }
      if (found.length < limit) break;
    }
    if (next === null) return null;
    const { id, value, Class } = next;
    this.releasing.add(id);
    const fields = this.releaseFields(value.record);
    const cleared = () => {
      this.db.clearTombstone(id);
      this.releaseFailures.delete(id);
      this.countReleases();
    };
    const run = async () => {
      await Class.release(fields, this);
      if (!this.closed) cleared();
      return id;
    };
    return run().catch(async (error) => {
      if (this.closed) throw error;
      const attempts = (this.releaseFailures.get(id)?.attempts ?? 0) + 1;
      this.releaseFailures.set(id, { error, at: Date.now(), attempts });
      if (attempts < this.releaseAttempts) throw error;
      if (typeof(Class.abandon) === "function") await Class.abandon(fields, this, error);
      cleared();
      throw new Error("Gave up releasing " + value.record.$class + " " + id + " after " + attempts + " attempts" + (typeof(Class.abandon) === "function" ? ", and abandoned it" : "") + ": " + error.message, { cause: error });
    }).finally(() => this.releasing.delete(id));
  }

  /** Releases everything that is waiting, one at a time. Returns how many were released. For tests and tools. */
  async releaseAll() {
    let released = 0;
    for (;;) {
      this.releaseFailures.clear();
      const next = this.releaseNext();
      if (next === null) return released;
      await next;
      released++;
    }
  }

  /** One step of an index's background work (indexes.md D3). True if a step was made. */
  indexStep() {
    this.direct++;
    try {
      return this.indexes.workStep(this);
    } finally {
      this.direct--;
    }
  }

  /**
   * Runs up to `steps` steps of background work, and reports how much is left: the collector's
   * work, migrations being completed, and the keys of indexes that are to be computed again.
   */
  work(steps = 1, { flush = false, budget = Infinity } = {}) {
    // With `budget` (milliseconds), steps stop when it has been spent; the collector has half of
    // it when indexes or migrations have work too. Its steps share commits (Collector.run).
    const start = performance.now();
    const deadline = start + budget;
    const others = budget !== Infinity && (this.migrationScan !== null || this.indexes.hasWork(this));
    // With `flush`, cuts that are deferred are taken up without waiting for their time: for a
    // store that is otherwise idle, where no later transaction would bring it.
    let done = this.db.collector.run(steps, { flush, deadline: others ? start + budget / 2 : deadline });
    // Members the collector reclaimed leave their weak indexes before anything else reads them.
    while (this.hasDrops() && this.dropReclaimed() > 0) done++;
    // Indexes that are stale get as many steps as the collector was offered.
    for (let step = 0; step < steps && performance.now() < deadline && this.indexStep(); step++) done++;
    // Migrations being completed get as many steps as the collector was offered.
    for (let step = 0; step < steps && performance.now() < deadline && this.migrationScan !== null; step++) {
      this.migrationStep();
      done++;
    }
    const backlog = this.db.collector.backlog();
    const migrating = this.migrationScan !== null;
    const indexing = this.indexes.hasWork(this) || this.hasDrops();
    const remaining = migrating || indexing || backlog.cohorts + backlog.items + backlog.structureTasks + backlog.deferrals > 0;
    return { steps: done, remaining, pressure: false, backlog, migrating, migrationFailures: this.migrationFailures.size, indexing, releases: this.hasReleases() };
  }

  /** Runs background work until none is left, including deferred cuts that are not yet due. */
  workUntilIdle() {
    while (this.migrationStep()) { /* until every record has been looked at */ }
    while (this.indexStep()) { /* until no index is stale */ }
    // Taking reclaimed members out of weak indexes frees nodes, which the collector reclaims.
    do {
      this.db.collector.run(Infinity, { flush: true });
    } while (this.dropReclaimed() > 0);
  }
}
