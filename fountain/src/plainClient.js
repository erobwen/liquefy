/**
 * A client of the protocol that keeps plain records: what a client holds, by identity, as the
 * server sends it, with its stubs, its subscriptions and what each holds, and the transactions
 * it has sent and not had answered. It has no Cascade world. It is the reference the simulator
 * checks the server against, and what a script in Node can use; the client store of step 8
 * does the same in a Cascade world.
 *
 *   const client = new PlainClient({ classes: classesDigest() });
 *   client.connect((message) => socket.send(JSON.stringify(message)));
 *   socket.on("message", (text) => client.receive(JSON.parse(text)));
 *
 *   client.transaction((tx) => {
 *     tx.set(noteId, { text: "Changed" });
 *     const made = tx.create({ $class: "Note", text: "New" });
 *     tx.insert(listId, [made], { after: lastId });
 *   });
 *
 * What it keeps (protocol section 5.3):
 *
 *   saved     identity → record: the server's state, as far as the client knows it
 *   pending   the transactions sent and not yet answered, in order
 *   objects   identity → record: what the application sees, the saved records with the
 *             pending transactions applied on top, made again after every change
 *
 * So a server value never replaces a value the client is still waiting to have confirmed
 * (protocol A1), and with nothing pending, what the client sees is what it saved (A2).
 */

import { randomBytes } from "node:crypto";
import { recordReferences } from "./observation.js";

const PROTOCOL = 1;

function isVolatileId(id) {
  return typeof(id) === "string" && id.startsWith("v");
}

function isAbsent(value) {
  return value !== null && typeof(value) === "object" && value.$absent === true && Object.keys(value).length === 1;
}

/** A value with temporary identities replaced by the identities they were given. */
function resolveTemps(encoded, created) {
  if (encoded === null || typeof(encoded) !== "object") return encoded;
  if (Array.isArray(encoded)) return encoded.map((item) => resolveTemps(item, created));
  const keys = Object.keys(encoded);
  if (keys.length === 1 && keys[0] === "$temp" && created[encoded.$temp] !== undefined) return { $ref: created[encoded.$temp] };
  const result = {};
  for (const key of keys) result[key] = resolveTemps(encoded[key], created);
  return result;
}

/** The identity an element of an array names: a stored object's, or a temporary one. */
function elementId(element) {
  if (element !== null && typeof(element) === "object") return element.$ref !== undefined ? element.$ref : element.$temp;
  return undefined;
}

/** Applies an anchored insert to an array of elements, as the server does (protocol section 7.3). */
function anchoredInsert(elements, insert) {
  for (const element of insert.elements) {
    const already = elements.findIndex((item) => elementId(item) === elementId(element));
    if (already !== -1) elements.splice(already, 1);
  }
  const indexOf = (anchor) => (anchor == null ? -1 : elements.findIndex((item) => elementId(item) === anchor));
  const after = indexOf(insert.after);
  const before = indexOf(insert.before);
  const at = after !== -1 ? after + 1 : before !== -1 ? before : Math.min(Math.max(0, insert.at | 0), elements.length);
  elements.splice(at, 0, ...insert.elements);
}

export class PlainClient {
  constructor({ client = randomBytes(8).toString("hex"), token = null, code = null, classes = null } = {}) {
    this.client = client;
    this.token = token;
    this.code = code;
    this.classes = classes;
    this.saved = new Map(); // identity → record: the server's, as far as the client knows
    this.objects = new Map(); // identity → record: what the application sees
    this.stubs = new Map(); // identity → class
    this.subscriptions = new Map(); // number → { selector, start, members: Set, answered }
    this.pending = []; // { message, tx }: sent and not answered, in order
    this.answers = new Map(); // tx → how many answers it has had (for P4)
    this.refusals = []; // { tx, reason, at }
    this.created = {}; // temporary identity → identity, for those the server named
    this.lastCommit = 0;
    this.commits = []; // the commit numbers of the commit messages received, in order
    this.session = null;
    this.methods = [];
    this.calls = new Map(); // number → callback(error, value)
    this.nextCall = 1;
    this.nextTx = 1;
    this.nextTemp = 1;
    this.send = null;
    this.open = false;
    this.closedWith = null; // the reload or refused message, if the server sent one
    this.resuming = new Set(); // subscriptions asked for again, not yet answered
  }

  /*------------------------------------------------------------------
   *  The connection
   *-----------------------------------------------------------------*/

  /** Opens a connection: `send(message)` is how messages leave. Resumes if the client held anything. */
  connect(send) {
    this.send = send;
    this.open = false;
    this.closedWith = null;
    const hello = { type: "hello", protocol: PROTOCOL, code: this.code, classes: this.classes, client: this.client };
    if (this.token !== null) hello.token = this.token;
    if (this.database !== undefined) hello.database = this.database; // the server's database, as welcome named it
    if (this.subscriptions.size > 0 || this.saved.size > 0) hello.resume = this.resumeState();
    send(hello);
  }

  /** The connection is gone: calls in flight fail; pending transactions are sent again on reconnecting. */
  disconnected() {
    this.send = null;
    this.open = false;
    for (const [call, done] of this.calls) done(new Error("The connection was lost."));
    this.calls.clear();
  }

  resumeState() {
    return {
      commit: this.lastCommit,
      subscriptions: [...this.subscriptions].map(([sub, { selector, start }]) => ({ sub, selector, start })),
      held: [...this.saved.keys()].filter((id) => !isVolatileId(id)),
      stubs: [...this.stubs.keys()],
    };
  }

  subscribe(sub, selector, start, options = {}) {
    this.subscriptions.set(sub, { selector, start, members: new Set(), answered: false, ...options });
    this.send({ type: "subscribe", sub, selector, start, ...options });
  }

  unsubscribe(sub) {
    this.send({ type: "unsubscribe", sub });
  }

  /** Calls a method of the session: `done(error, value)` is called with its answer. */
  call(method, args, done = () => {}) {
    const call = this.nextCall++;
    this.calls.set(call, done);
    this.send({ type: "call", call, method, args });
    return call;
  }

  /*------------------------------------------------------------------
   *  Writing (protocol section 7)
   *-----------------------------------------------------------------*/

  /**
   * Makes a transaction of the writes `build(tx)` makes, applies it to what the application
   * sees, and sends it. Returns its identity. Writes:
   *
   *   tx.set(id, fields)                       fields, as encoded values
   *   tx.delete(id, keys)
   *   tx.splice(id, at, remove, items)         a positional splice
   *   tx.insert(id, elements, { after, before, at })   anchored, elements as { $ref } or { $temp }
   *   tx.remove(id, element, at)               element by identity
   *   tx.create(record) → { $temp }            an object made by the client, with its class
   */
  transaction(build) {
    // Every transaction numbered up to `answered` has been answered: the server may forget them (protocol section 10).
    const answered = this.pending.length > 0 ? Number(this.pending[0].tx.slice(this.client.length + 1)) - 1 : this.nextTx - 1;
    const message = { type: "transaction", tx: this.client + "." + this.nextTx++, base: this.lastCommit, create: [], writes: [] };
    if (answered > 0) message.answered = answered;
    const tx = {
      set: (id, fields) => message.writes.push({ id, set: { ...fields } }),
      delete: (id, keys) => message.writes.push({ id, delete: [...keys] }),
      splice: (id, at, remove, items = []) => message.writes.push({ id, splice: { at, remove, insert: [...items] } }),
      insert: (id, elements, { after = null, before = null, at = 0 } = {}) => message.writes.push({ id, insert: { after, before, at, elements: [...elements] } }),
      remove: (id, element, at = 0) => message.writes.push({ id, remove: { element, at } }),
      create: (record) => {
        const temp = "t" + this.client + "-" + this.nextTemp++;
        message.create.push({ $temp: temp, ...record });
        return { $temp: temp };
      },
    };
    build(tx);
    this.answers.set(message.tx, 0);
    this.pending.push(message);
    this.rebuild();
    if (this.send !== null && this.open) this.send(message);
    return message.tx;
  }

  /** Applies one transaction's writes to records: what the application sees of it. */
  applyWrites(records, message) {
    for (const record of message.create) {
      const { temp, ...fields } = record;
      records.set(temp, structuredClone(fields));
    }
    for (const write of message.writes) {
      const id = write.id;
      const record = records.get(id);
      if (record === undefined) continue; // an object that has left: the server decides
      if (write.set) Object.assign(record, structuredClone(write.set));
      if (write.delete) for (const key of write.delete) delete record[key];
      const elements = record.$elements || (write.insert || write.remove || write.splice ? (record.$elements = []) : null);
      if (write.splice) elements.splice(Math.min(write.splice.at, elements.length), write.splice.remove, ...structuredClone(write.splice.insert));
      if (write.insert) anchoredInsert(elements, structuredClone(write.insert));
      if (write.remove) {
        const at = elements.findIndex((item) => elementId(item) === write.remove.element);
        if (at !== -1) elements.splice(at, 1);
      }
    }
  }

  /** What the application sees: the saved records, with the pending transactions on top. */
  rebuild() {
    const records = new Map();
    for (const [id, record] of this.saved) records.set(id, structuredClone(record));
    for (const message of this.pending) this.applyWrites(records, message);
    this.objects = records;
  }

  /** The transaction is answered: it is no longer pending. Temporary identities it named are resolved everywhere. */
  answered(tx, created = {}) {
    this.answers.set(tx, (this.answers.get(tx) || 0) + 1);
    this.pending = this.pending.filter((message) => message.tx !== tx);
    Object.assign(this.created, created);
    if (Object.keys(created).length > 0) this.pending = this.pending.map((message) => resolveTemps(message, created));
  }

  /*------------------------------------------------------------------
   *  Receiving
   *-----------------------------------------------------------------*/

  /** How many of the client's subscriptions hold an object (protocol section 13, `subscriptions`). */
  countOf(id) {
    let count = 0;
    for (const { members } of this.subscriptions.values()) if (members.has(id)) count++;
    return count;
  }

  /** Every reference in what the client holds names what it holds or knows as a stub (S2). */
  unresolved() {
    const missing = [];
    for (const record of this.saved.values()) {
      for (const id of recordReferences(record)) if (!this.saved.has(id) && !this.stubs.has(id)) missing.push(id);
    }
    return missing;
  }

  receive(message) {
    this.handle(message);
    this.rebuild();
  }

  handle(message) {
    switch (message.type) {
      case "welcome": {
        this.open = true;
        // Volatile objects are gone with the old connection (protocol section 12).
        for (const id of [...this.saved.keys()]) if (isVolatileId(id)) this.saved.delete(id);
        this.session = message.session;
        this.connection = message.connection; // its connection object (presence.md)
        this.methods = message.methods;
        this.database = message.database;
        this.lastCommit = Math.max(this.lastCommit, message.commit);
        for (const [sub, subscription] of this.subscriptions) {
          subscription.answered = false;
          this.resuming.add(sub);
        }
        // Pending transactions are sent again, in order, after the server has taken up the
        // subscriptions (protocol section 11.1).
        for (const pending of this.pending) this.send(pending);
        return;
      }
      case "reload":
      case "refused":
        if (message.tx !== undefined) return this.refused(message);
        this.closedWith = message;
        return;
      case "volatile":
        this.applyObjects(message.objects);
        this.applyChanges(message.changes);
        for (const id of message.left || []) this.saved.delete(id);
        this.applyStubs(message.stubs);
        if (message.tx !== undefined) this.confirmed(message);
        return;
      case "selection": {
        const subscription = this.subscriptions.get(message.sub);
        if (subscription === undefined) return;
        this.applyObjects(message.objects);
        this.applyStubs(message.stubs);
        subscription.members = new Set(message.members);
        subscription.answered = true;
        this.resuming.delete(message.sub);
        for (const id of message.reclaimed || []) this.reclaim(id);
        this.lastCommit = Math.max(this.lastCommit, message.commit);
        this.leave();
        return;
      }
      case "locks":
        this.locks ??= new Map();
        for (const [id, state] of Object.entries(message.set || {})) this.locks.set(id, state);
        for (const id of message.clear || []) this.locks.delete(id);
        return;
      case "unlocked":
        (this.unlocked ??= []).push(message.sub);
        return;
      case "subscribeRefused":
        (this.refusedSubscriptions ??= new Map()).set(message.sub, message.reason);
        this.subscriptions.delete(message.sub);
        this.resuming.delete(message.sub);
        this.leave();
        return;
      case "commit": {
        if (message.changes === undefined) {
          // The short answer to a transaction sent again: what it did arrived with the
          // selections, or will arrive with commits (protocol section 10).
          this.answered(message.tx, message.created || {});
          return;
        }
        this.commits.push(message.commit);
        this.applyChanges(message.changes);
        this.applyObjects(message.objects);
        this.applyStubs(message.stubs);
        for (const [sub, ids] of Object.entries(message.joined || {})) {
          const subscription = this.subscriptions.get(Number(sub)) || this.subscriptions.get(sub);
          if (subscription !== undefined) for (const id of ids) subscription.members.add(id);
        }
        for (const [sub, ids] of Object.entries(message.left || {})) {
          const subscription = this.subscriptions.get(Number(sub)) || this.subscriptions.get(sub);
          if (subscription !== undefined) for (const id of ids) subscription.members.delete(id);
        }
        for (const id of message.reclaimed || []) this.reclaim(id);
        if (message.tx !== undefined) this.confirmed(message);
        this.lastCommit = Math.max(this.lastCommit, message.commit);
        this.leave();
        return;
      }
      case "left":
        this.subscriptions.delete(message.sub);
        this.leave();
        return;
      case "at":
        for (const id of message.reclaimed || []) this.reclaim(id);
        this.lastCommit = Math.max(this.lastCommit, message.commit);
        return;
      case "pong":
        this.lastCommit = Math.max(this.lastCommit, message.commit);
        return;
      case "result":
      case "error": {
        const done = this.calls.get(message.call);
        this.calls.delete(message.call);
        this.applyStubs(message.stubs);
        if (done) done(message.type === "error" ? new Error(message.message) : null, message.value);
        return;
      }
      default:
        return;
    }
  }

  /**
   * The commit (or volatile message) of the client's own transaction: its fields, which the
   * server did not send back (C2), are saved, with temporary identities resolved; its array
   * changes came resolved in `changes`, and are saved already.
   */
  confirmed(message) {
    const pending = this.pending.find((item) => item.tx === message.tx);
    const created = message.created || {};
    if (pending !== undefined) {
      const resolved = resolveTemps(pending, { ...this.created, ...created });
      for (const write of resolved.writes) {
        const record = this.saved.get(write.id);
        if (record === undefined) continue;
        if (write.set) for (const [key, value] of Object.entries(write.set)) record[key] = structuredClone(value);
        if (write.delete) for (const key of write.delete) delete record[key];
      }
    }
    this.answered(message.tx, created);
  }

  /** A refusal: the transaction's writes are taken back, and the server's values saved (protocol section 7.4). */
  refused(message) {
    this.refusals.push({ tx: message.tx, reason: message.reason, at: message.at });
    for (const entry of message.current || []) {
      const record = this.saved.get(entry.$id);
      if (record === undefined) continue;
      for (const [key, value] of Object.entries(entry)) {
        if (key === "$id") continue;
        if (isAbsent(value)) delete record[key];
        else record[key] = structuredClone(value);
      }
    }
    this.answered(message.tx);
  }

  applyObjects(objects) {
    for (const { $id: id, ...record } of objects || []) {
      this.saved.set(id, record);
      this.stubs.delete(id);
    }
  }

  applyStubs(stubs) {
    for (const [id, name] of Object.entries(stubs || {})) if (!this.saved.has(id)) this.stubs.set(id, name);
  }

  applyChanges(changes) {
    for (const change of changes || []) {
      const record = this.saved.get(change.id);
      if (record === undefined) throw new Error("A change to an object the client does not hold: " + change.id);
      if (change.insert || change.remove || change.splice) {
        const elements = record.$elements || (record.$elements = []);
        if (change.insert) elements.splice(change.insert.at, 0, ...change.insert.elements);
        else if (change.remove) elements.splice(change.remove.at, change.remove.count);
        else elements.splice(change.splice.at, change.splice.remove, ...change.splice.elements);
        continue;
      }
      for (const key of change.delete || []) delete record[key];
      Object.assign(record, change.set || {});
    }
  }

  reclaim(id) {
    this.saved.delete(id);
    this.stubs.delete(id);
  }

  /**
   * Objects in none of the selections leave (protocol section 8.3): a stub if something held
   * refers to it, dropped otherwise. Not while subscriptions asked for again are unanswered.
   */
  leave() {
    if (this.resuming.size > 0) return;
    const members = new Set();
    for (const { members: ids } of this.subscriptions.values()) for (const id of ids) members.add(id);
    const leaving = [...this.saved.keys()].filter((id) => !isVolatileId(id) && !members.has(id));
    if (leaving.length === 0) return;
    const classes = new Map(leaving.map((id) => [id, this.saved.get(id).$class]));
    for (const id of leaving) this.saved.delete(id);
    const referred = new Set();
    for (const record of this.saved.values()) recordReferences(record, referred);
    for (const id of leaving) if (referred.has(id)) this.stubs.set(id, classes.get(id));
  }
}
