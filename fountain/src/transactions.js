/**
 * Writes from clients (protocol section 7): a client's transaction applied by the server, all
 * or nothing, as the client's user, with temporary identities resolved and positional splices
 * transformed; and the table of applied transactions (section 10), so that a transaction is
 * applied at most once, and answered the same if it comes again.
 */

import { Synchronized, Index, model, DataModelError, OBJECT_CLASS, ARRAY_CLASS } from "@liquefy/deepwell";
import { classOf, clientRecord, recordReferences } from "./observation.js";

/** A transaction refused, with the protocol's reason and the first write that failed (section 7.4). */
export class Refusal extends Error {
  constructor(reason, at = null, message = reason) {
    super(message);
    this.reason = reason;
    this.at = at;
  }
}

/** A field that a transaction deleted, in its record of what it wrote. */
const ABSENT = Object.freeze({ $absent: true });

/*------------------------------------------------------------------
 *  The table of applied transactions (protocol section 10)
 *-----------------------------------------------------------------*/

/** A transaction that was applied, or refused: what it was answered. */
export class AppliedTransaction extends Synchronized {
  static serverOnly = true;

  constructor(tx, client, commit, created, refused, at = 0, temps = Object.freeze([])) {
    super();
    this.tx = tx;
    this.client = client;
    this.commit = commit;
    this.created = created; // frozen: temporary identity → identity
    this.refused = refused; // frozen { reason, at }, or null
    this.at = at; // when it was recorded, in milliseconds
    this.temps = temps; // frozen: the temporary identities it named what it made by
  }
}

/** The counter of a transaction identity: what follows the client identity and its dot. */
export function counterOf(tx, client) {
  return Number(tx.slice(client.length + 1));
}

export class AppliedByTx extends Index {
  static serverOnly = true;
  keyOf(applied) { return applied.tx; }
}

/** The applied transactions of each client, in the order it made them (section 10). */
export class AppliedByClient extends Index {
  static serverOnly = true;
  keyOf(applied) { return [applied.client, counterOf(applied.tx, applied.client)]; }
}

/** The applied transactions, by when they were recorded: the oldest are forgotten first. */
export class AppliedByTime extends Index {
  static serverOnly = true;
  keyOf(applied) { return applied.at; }
}

/**
 * What the server remembers of a client whose applied transactions it has forgotten some of:
 * the counter of the last, `forgotten`, and when it last forgot one, `at`. A transaction of
 * the client numbered no higher, and not in the table, was answered before, and is not applied
 * again (section 10).
 */
export class AppliedClient extends Synchronized {
  static serverOnly = true;

  constructor(client, forgotten, at) {
    super();
    this.client = client;
    this.forgotten = forgotten;
    this.at = at;
  }
}

export class AppliedClientsById extends Index {
  static serverOnly = true;
  keyOf(entry) { return entry.client; }
}

export class AppliedClientsByTime extends Index {
  static serverOnly = true;
  keyOf(entry) { return entry.at; }
}

/** An object a client made, by the temporary identity it named it by (W2). */
export class TempIdentity extends Synchronized {
  static serverOnly = true;

  constructor(client, temp, id) {
    super();
    this.client = client;
    this.temp = temp;
    this.id = id;
  }
}

export class TempsByClient extends Index {
  static serverOnly = true;
  keyOf(entry) { return [entry.client, entry.temp]; }
}

export const transactionClasses = {
  "Fountain.AppliedTransaction": AppliedTransaction,
  "Fountain.AppliedByTx": AppliedByTx,
  "Fountain.AppliedByClient": AppliedByClient,
  "Fountain.AppliedByTime": AppliedByTime,
  "Fountain.AppliedClient": AppliedClient,
  "Fountain.AppliedClientsById": AppliedClientsById,
  "Fountain.AppliedClientsByTime": AppliedClientsByTime,
  "Fountain.TempIdentity": TempIdentity,
  "Fountain.TempsByClient": TempsByClient,
};

/*------------------------------------------------------------------
 *  Positional splices (protocol section 7.3)
 *-----------------------------------------------------------------*/

/**
 * Moves a splice made against an array as it was, past a splice that the server applied
 * before it: positions before the other's are kept, positions after it shift by the change of
 * length, and what the other removed is no longer there to remove. Ties go to the server's
 * order: an insertion at the same place comes after the other's.
 */
export function transformSplice(splice, other) {
  const end = other.at + other.remove;
  const start = splice.at < other.at ? splice.at
    : splice.at >= end ? splice.at - other.remove + other.insert
    : other.at + other.insert;
  const last = splice.at + splice.remove;
  const stop = last <= other.at ? last
    : last >= end ? last - other.remove + other.insert
    : other.at;
  return { at: start, remove: Math.max(0, stop - start) };
}

/** The splice history of positional arrays, kept in memory, for transforming splices. */
export class SpliceHistory {
  constructor(startCommit, limit = 500) {
    this.startCommit = startCommit; // nothing before this is known
    this.limit = limit;
    this.arrays = new Map(); // identity → { completeFrom, entries: [{ commit, client, at, remove, insert }] }
  }

  record(id, entry) {
    let history = this.arrays.get(id);
    if (history === undefined) this.arrays.set(id, history = { completeFrom: this.startCommit, entries: [] });
    history.entries.push(entry);
    if (history.entries.length > this.limit) history.completeFrom = history.entries.shift().commit;
  }

  /**
   * Whether anyone but a client has changed an array since `base`, as far as is known: what is
   * not known counts as changed (protocol G1).
   */
  changedByOthers(id, lastChanged, client, base) {
    if (lastChanged === undefined || lastChanged <= base) return false;
    const history = this.arrays.get(id);
    const completeFrom = history === undefined ? this.startCommit : history.completeFrom;
    if (base < completeFrom) return true;
    return (history ? history.entries : []).some((entry) => entry.commit > base && entry.client !== client);
  }

  /**
   * A client's splice, made with the array as of `base`, moved past every splice committed to
   * the array since then by others. Refused if what happened since is not known.
   */
  transform(id, lastChanged, client, base, splice) {
    if (lastChanged === undefined || lastChanged <= base) return splice;
    const history = this.arrays.get(id);
    const completeFrom = history === undefined ? this.startCommit : history.completeFrom;
    if (base < completeFrom) throw new Refusal("missing", null, "The array has changed in ways the server no longer knows, since the transaction's base.");
    let result = splice;
    for (const entry of history ? history.entries : []) {
      if (entry.commit > base && entry.client !== client) result = transformSplice(result, entry);
    }
    return result;
  }
}

/*------------------------------------------------------------------
 *  Applying a transaction (protocol section 7.3)
 *-----------------------------------------------------------------*/

function unescapeKey(key) {
  return key.startsWith("$$") ? key.slice(1) : key;
}

/**
 * The short answer to a transaction applied or refused before (O1): as it was answered, from
 * its record, stored or, for one that wrote volatile objects only, in memory.
 */
/**
 * Notes a refusal answered from the table of applied transactions (O1) as the client's, with the
 * arrays it spliced by position, unless it was noted already: after a restart, the server knows
 * of it only from there (section 7.3). `seen` is how many refusals the client knows of.
 */
export function noteStoredRefusal(fountain, before, seen) {
  if (before.refused === null || before.refused === undefined) return;
  const arrays = Array.isArray(before.refused.arrays) ? before.refused.arrays : [];
  fountain.noteRefused(before.client, arrays, seen, before.tx);
}

export function appliedAnswer(fountain, before) {
  const tx = before.tx;
  if (before.refused !== null) return { type: "refused", tx, reason: before.refused.reason, at: before.refused.at, current: [] };
  if (before.volatile === true && before.commit === null) return { type: "volatile", tx, created: { ...before.created }, objects: [], changes: [], left: [] };
  return { type: "commit", commit: fountain.appliedCommit(before), tx, created: { ...before.created } };
}

/**
 * A message that breaks the protocol: what it says is meant for the client, which is told it
 * in `protocolError`. What anything else throws is not (protocol M3).
 */
export class ProtocolError extends Error {
  constructor(message) {
    super(message);
    this.name = "ProtocolError";
  }
}
ProtocolError.prototype.isPublic = true;

/** The counter of a transaction identity, after the client identity and a dot. */
const COUNTER = /^[0-9]{1,15}$/;

/** Whether a transaction identity is one of a client's: its identity, a dot and a counter. */
export function isTxOf(tx, client) {
  return typeof(tx) === "string" && client !== null && tx.startsWith(client + ".") && COUNTER.test(tx.slice(client.length + 1));
}

/** How long a name a client gives may be that the server stores: a temporary identity, or where a refusal was. */
const MAX_NAME = 256;

/**
 * Where a transaction was refused, as stored with its refusal (O1): the identity, temporary
 * identity and field the client named, each a string no longer than a name, or null.
 */
function boundedAt(at) {
  if (at === null || typeof(at) !== "object") return null;
  const result = {};
  for (const key of ["id", "create", "field"]) {
    if (!(key in at)) continue;
    const value = at[key];
    result[key] = typeof(value) === "string" && value.length <= MAX_NAME ? value : null;
  }
  return result;
}

/**
 * Whether a transaction writes volatile objects only (identities beginning with "v"), and makes
 * only objects of volatile classes: presence. Its record is kept in memory, not stored.
 */
function writesOnlyVolatile(message, identityOfTemp) {
  const creates = Array.isArray(message.create) ? message.create : [];
  const writes = Array.isArray(message.writes) ? message.writes : [];
  const made = new Set();
  for (const record of creates) {
    if (record === null || typeof(record) !== "object" || typeof(record.$class) !== "string") return false;
    if (record.$class === ARRAY_CLASS || record.$class === OBJECT_CLASS) return false;
    let entry = null;
    try { entry = model.classByName(record.$class); } catch (error) { return false; }
    if (!entry || entry.Class.volatile !== true) return false;
    made.add(record.$temp);
  }
  for (const write of writes) {
    const id = write !== null && typeof(write) === "object" ? write.id : undefined;
    if (typeof(id) !== "string") return false;
    if (id.startsWith("v") || made.has(id)) continue;
    // What an earlier transaction made, named by its temporary identity: a volatile object if
    // the identity it was given is one.
    const given = id.startsWith("t") ? identityOfTemp(id) : null;
    if (typeof(given) !== "string" || !given.startsWith("v")) return false;
  }
  return true;
}

/**
 * Whether a key names a member of an object's class, or of Object or Array, that a field of the
 * name would hide: a method, such as `canWrite`, `canRead` or `constructor`, or an accessor. A
 * client writes fields only (user-model.md Z7). A plain value on the prototype, a default, may
 * be written over.
 */
export function isMemberKey(object, key) {
  if (typeof(key) !== "string") return true;
  for (let prototype = Object.getPrototypeOf(object); prototype !== null; prototype = Object.getPrototypeOf(prototype)) {
    const descriptor = Object.getOwnPropertyDescriptor(prototype, key);
    if (descriptor !== undefined) return !("value" in descriptor) || typeof(descriptor.value) === "function";
  }
  return false;
}

/** A value with its temporary identities as references the decoder can be given. */
function withTemps(encoded) {
  if (encoded === null || typeof(encoded) !== "object") return encoded;
  if (Array.isArray(encoded)) return encoded.map(withTemps);
  const keys = Object.keys(encoded);
  if (keys.length === 1 && keys[0] === "$temp") return { $ref: "\u0000" + String(encoded.$temp) };
  const result = {};
  for (const key of keys) result[key] = withTemps(encoded[key]);
  return result;
}

/** A value, with the temporary identities in it replaced by the identities they were given. */
export function resolveTemps(encoded, created) {
  if (encoded === null || typeof(encoded) !== "object") return encoded;
  if (Array.isArray(encoded)) return encoded.map((item) => resolveTemps(item, created));
  const keys = Object.keys(encoded);
  if (keys.length === 1 && keys[0] === "$temp" && created[encoded.$temp] !== undefined) return { $ref: created[encoded.$temp] };
  const result = {};
  for (const key of keys) result[key] = resolveTemps(encoded[key], created);
  return result;
}

/** A value's JSON, with the keys of its objects in order: for comparing two encoded values. */
function stable(value) {
  return JSON.stringify(value, (key, item) => (item !== null && typeof(item) === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map((name) => [name, item[name]]))
    : item));
}

/** Why a write failed, as the protocol's reason. */
function reasonOf(error) {
  if (error instanceof Refusal) return error.reason;
  if (error && error.name === "LockedError") return "locked";
  if (error instanceof DataModelError) return "value";
  if (error && error.name === "AuthorizationError") {
    return /holds|knows of/.test(error.message) ? "missing" : "authorization";
  }
  if (error && error.message === "missing") return "missing";
  return "value";
}

/**
 * Applies a client's transaction for a connection, and answers it. `connection` is the
 * server's connection, which sends the answer: the commit message, made from the delivery of
 * the commit (which carries `tx` and `created`), or `refused`.
 */
export function applyTransaction(connection, message) {
  const fountain = connection.fountain;
  const well = fountain.well;
  const view = connection.view;
  const client = connection.client;
  const tx = message.tx;
  if (!isTxOf(tx, client)) {
    throw new ProtocolError("A transaction's identity is the client identity, a dot and a counter.");
  }
  // A transaction that writes only volatile objects, such as a cursor's, is recorded in memory,
  // not stored: after a restart, what it names is gone, and it would be refused (O1).
  const volatileOnly = writesOnlyVolatile(message, (temp) => fountain.tempIdentity(client, temp));

  const seenRefusals = Number.isSafeInteger(message.refusals) && message.refusals > 0 ? message.refusals : 0; // how many of its refusals the client knew of
  // Every transaction of the client numbered up to this one had been answered when it wrote this one.
  const answered = Number.isSafeInteger(message.answered) && message.answered > 0 && message.answered < counterOf(tx, client) ? message.answered : 0;

  // Applied already: answered as before (O1), in the short form. A refusal the server has
  // forgotten since, in a restart, is noted again, with the arrays it spliced (section 7.3).
  const before = fountain.appliedTransaction(tx, client);
  if (before !== null) {
    noteStoredRefusal(fountain, before, seenRefusals);
    connection.send(appliedAnswer(fountain, before));
    return;
  }

  fountain.acknowledgeRefusals(client, seenRefusals);
  const base = typeof(message.base) === "number" ? message.base : 0;
  const created = new Map(); // temporary identity → object
  const written = new Map(); // identity → Map(field → encoded value as written, or ABSENT)
  const arrays = new Set(); // identities of the arrays the transaction spliced by position
  const changedArrays = new Set(); // identities of every array it changed
  const gatedArrays = new Set(); // the arrays whose gate was checked
  let gatedAt = null; // the first write whose gated check failed (G1)
  let at = null;

  const resolveTemp = (temp) => {
    const made = created.get(temp);
    if (made !== undefined) return made;
    const id = fountain.tempIdentity(client, temp);
    const object = id === null ? null : fountain.objectFor(id);
    if (object === null || object === undefined) throw new Refusal("missing", at, "A temporary identity that names nothing the server made.");
    // What it made earlier, the client refers to as to any stored object: while it knows of it (Z4).
    if (!fountain.knows(view, object)) throw new Refusal("missing", at, "A temporary identity of an object the client no longer knows of (user-model.md Z4).");
    return object;
  };
  const resolve = (id) => {
    if (typeof(id) === "string" && id.startsWith("\u0000")) return resolveTemp(id.slice(1));
    return connection.known(id);
  };
  const decode = (encoded) => model.decodeValue(withTemps(encoded), {
    strong: resolve,
    weak: (id) => new model.WeakReference(resolve(id)),
  });
  const note = (id, field, value) => {
    if (!written.has(id)) written.set(id, new Map());
    written.get(id).set(field, value);
  };
  // The gated check (G1): the field holds the value its writer saw, compared as encoded values.
  // The values are compared whatever follows, so that the refusal names the first that failed.
  const wasOf = (encoded) => {
    if (encoded === null || typeof(encoded) !== "object") return encoded;
    if (Array.isArray(encoded)) return encoded.map(wasOf);
    const keys = Object.keys(encoded);
    if (keys.length === 1 && keys[0] === "$temp") {
      const made = created.has(encoded.$temp) ? null : fountain.tempIdentity(client, String(encoded.$temp));
      return { $ref: made === null ? "\u0000" : made };
    }
    const result = {};
    for (const key of keys) result[key] = wasOf(encoded[key]);
    return result;
  };
  const gate = (target, write, key) => {
    if (gatedAt !== null || write.was === null || typeof(write.was) !== "object" || !Object.prototype.hasOwnProperty.call(write.was, key)) return;
    const value = target[unescapeKey(key)];
    const current = value === undefined ? ABSENT : model.encodeValue(value, { identify: (object) => model.identityOf(object) ?? "\u0000" });
    if (stable(current) !== stable(wasOf(write.was[key]))) gatedAt = at;
  };

  connection.currentTx = { tx, client, created, written, answered: false };
  const commitBefore = well.lastCommit;
  try {
    // One transaction, made whole or not at all, for the client's writes and for the record that
    // they were applied (O1): a crash leaves both or neither.
    well.atomic(() => {
    fountain.applyAs(view, client, () => {
      // The objects the client made, empty first, so that they can refer to each other.
      const creates = Array.isArray(message.create) ? message.create : [];
      for (const record of creates) {
        at = { create: record.$temp };
        if (typeof(record.$temp) !== "string" || record.$temp.length > MAX_NAME || created.has(record.$temp)) throw new Refusal("value", at, "A temporary identity is a short string, used once.");
        const name = record.$class;
        const entry = name === ARRAY_CLASS || name === OBJECT_CLASS ? null : model.classByName(name);
        if (entry !== null && (entry.Class.serverOnly === true || (entry.Class.volatile === true && entry.Class.presence !== true))) throw new Refusal("value", at, "A client cannot make an object of that class.");
        created.set(record.$temp, model.makeFromRecord(name === ARRAY_CLASS ? { $class: ARRAY_CLASS, $elements: [] } : { $class: name, $version: entry === null ? 0 : entry.version }));
      }
      for (const record of creates) {
        at = { create: record.$temp };
        const object = created.get(record.$temp);
        if (Array.isArray(object)) {
          object.push(...(record.$elements || []).map(decode));
          continue;
        }
        for (const key of Object.keys(record)) {
          if (key === "$temp" || key === "$class" || key === "$version") continue;
          at = { create: record.$temp, field: unescapeKey(key) };
          if (isMemberKey(object, unescapeKey(key))) throw new Refusal("authorization", at, "A client writes fields, not members of the object's class (user-model.md Z7).");
          object[unescapeKey(key)] = decode(record[key]);
        }
        // An object made by older code, in a transaction recovered across a reload, is migrated
        // as a stored record of that version would be (code-versions.md V5).
        const made = record.$class === ARRAY_CLASS || record.$class === OBJECT_CLASS ? null : model.classByName(record.$class);
        if (made !== null && Number.isInteger(record.$version) && record.$version < made.version) {
          for (let version = record.$version; version < made.version; version++) {
            const migration = made.migrations[version];
            if (typeof(migration) !== "function") throw new Refusal("value", at, "No migration from version " + version + " of " + made.name + ".");
            migration(object);
          }
        }
        // Whose a presence object is, the server says (presence.md PR3).
        if (object.constructor.presence === true) object.user = view.session.user;
      }
      // Whether the user may make each, as made: once all are, since they may refer to each other (Z8).
      for (const record of creates) {
        at = { create: record.$temp };
        const object = created.get(record.$temp);
        if (Array.isArray(object)) continue;
        const fields = Object.keys(record).filter((key) => key !== "$temp" && key !== "$class" && key !== "$version").map(unescapeKey);
        if (!fountain.mayCreate(view, object, fields)) throw new Refusal("authorization", at, "The user may not make this object (user-model.md Z8).");
      }

      for (const write of Array.isArray(message.writes) ? message.writes : []) {
        const id = write.id;
        at = { id };
        // An object the client made, in this transaction or an earlier one, by its temporary identity.
        const target = typeof(id) === "string" && id.startsWith("t") ? resolveTemp(id) : resolve(id);
        if (write.set) {
          for (const [key, value] of Object.entries(write.set)) {
            at = { id, field: unescapeKey(key) };
            gate(target, write, key);
            target[unescapeKey(key)] = decode(value);
            note(id, key, value);
          }
        }
        if (write.delete) {
          for (const key of write.delete) {
            at = { id, field: unescapeKey(key) };
            gate(target, write, key);
            delete target[unescapeKey(key)];
            note(id, key, ABSENT);
          }
        }
        if (write.insert || write.remove || write.splice) {
          if (!Array.isArray(target)) throw new Refusal("value", at, "An array change to an object that is not an array.");
          // The commit the client had the array as of: the transaction's base, or a later one, for
          // an array that was brought up to date while the client was being resumed (section 11.1).
          const arrayBase = typeof(write.base) === "number" && write.base > base ? write.base : base;
          changedArrays.add(id);
          // A gated array: refused if anyone else has changed it since the transaction's base (G1).
          if (write.gated === true && !gatedArrays.has(id)) {
            gatedArrays.add(id);
            if (gatedAt === null && fountain.spliceHistory.changedByOthers(id, well.db.lastChanged(id), client, arrayBase)) gatedAt = at;
          }
          if (write.splice) {
            if (fountain.refusedSince(client, id, seenRefusals)) throw new Refusal("missing", at, "An earlier transaction that changed this array was refused.");
            arrays.add(id);
            const items = (write.splice.insert || []).map(decode);
            const moved = fountain.spliceHistory.transform(id, well.db.lastChanged(id), client, arrayBase, { at: write.splice.at, remove: write.splice.remove, insert: items.length });
            target.splice(Math.min(moved.at, target.length), moved.remove, ...items);
          } else if (write.insert) {
            const elements = write.insert.elements.map(decode);
            for (const element of elements) {
              const already = target.indexOf(element);
              if (already !== -1) target.splice(already, 1); // inserting what is there moves it
            }
            const after = write.insert.after == null ? -1 : target.indexOf(resolveAnchor(write.insert.after));
            const beforeAt = write.insert.before == null ? -1 : target.indexOf(resolveAnchor(write.insert.before));
            const position = after !== -1 ? after + 1 : beforeAt !== -1 ? beforeAt : Math.min(Math.max(0, write.insert.at | 0), target.length);
            target.splice(position, 0, ...elements);
          } else {
            const element = resolveAnchor(write.remove.element);
            const index = element === null ? -1 : target.indexOf(element);
            if (index !== -1) target.splice(index, 1);
          }
        }
      }
      if (gatedAt !== null) {
        at = gatedAt;
        throw new Refusal("gated", gatedAt, "A field no longer holds the value its writer saw (whitepaper 3.10).");
      }
    });
    if (!volatileOnly) {
      fountain.recordApplying(tx, client, created);
      fountain.acknowledgeAnswers(client, answered);
    }
    });
  } catch (error) {
    connection.currentTx = null;
    const reason = reasonOf(error);
    // Where it was refused, as the client named it, and no larger than a name: it is stored.
    const where = boundedAt(at);
    fountain.noteRefused(client, arrays, seenRefusals, tx);
    // The arrays it spliced by position are stored with it, as identities of objects that exist,
    // so that a restart does not forget them (section 7.3).
    const refused = { reason, at: where, arrays: [...arrays] };
    if (volatileOnly) fountain.rememberVolatileApplied({ tx, client, commit: null, created: Object.freeze({}), refused: Object.freeze(refused) });
    else fountain.recordApplied(tx, client, null, {}, null, refused, answered);
    const message = { type: "refused", tx, reason, at: where, current: currentValues(connection, written, changedArrays) };
    // The classes of what the values refer to, as with any other record: a client told of an
    // object here first made it without its class (found by the full-stack simulation).
    const stubs = connection.newStubs([...recordReferences(message.current)].map((id) => ({ id, class: classOf(well, id) })));
    if (Object.keys(stubs).length > 0) message.stubs = stubs;
    connection.send(message);
    return;
  }

  // An anchor names an element: an object the client may name, or one it has made, by its
  // temporary identity.
  function resolveAnchor(anchor) {
    try {
      if (anchor !== null && typeof(anchor) === "object" && anchor.$temp !== undefined) return resolveTemp(anchor.$temp);
      const id = typeof(anchor) === "object" && anchor !== null ? anchor.$ref : anchor;
      if (typeof(id) === "string" && id.startsWith("t")) return resolveTemp(id);
      return resolve(id);
    } catch (error) {
      return null;
    }
  }

  const answer = connection.currentTx;
  connection.currentTx = null;
  const ids = createdIds(created);
  const commit = well.lastCommit !== commitBefore ? well.lastCommit : null;
  if (volatileOnly) fountain.rememberVolatileApplied({ tx, client, commit, created: Object.freeze(ids), refused: null });
  if (!answer.answered) {
    // Nothing the client holds changed in a way it was sent: the short answer.
    if (commit !== null) connection.send({ type: "commit", commit, tx, created: ids, changes: [], objects: [], stubs: {}, joined: {}, left: {} });
    else connection.send({ type: "volatile", tx, created: ids, objects: [], changes: [], left: [] });
  }
}

/** The identities the objects a transaction made were given, by temporary identity: those that were stored. */
export function createdIds(created) {
  const ids = {};
  for (const [temp, object] of created) {
    const id = model.identityOf(object);
    if (id !== undefined) ids[temp] = id;
  }
  return ids;
}

/** The server's values of what a refused transaction wrote, for objects the client may still read (section 7.4). */
function currentValues(connection, written, arrays) {
  const fountain = connection.fountain;
  const current = [];
  for (const id of new Set([...written.keys(), ...arrays])) {
    const object = fountain.objectFor(id);
    if (!object || !fountain.holds(connection.view, object) || !fountain.mayRead(connection.view, object)) continue;
    const record = clientRecord(fountain.well, object);
    const entry = { $id: id };
    for (const key of (written.get(id) || new Map()).keys()) entry[key] = key in record ? record[key] : ABSENT;
    if (arrays.has(id) || Array.isArray(object)) entry.$elements = record.$elements;
    current.push(entry);
  }
  return current;
}

export { ABSENT };
