/**
 * The client store: Fountain's protocol, on the client, in a Cascade world. Application code
 * reads and writes ordinary observable objects; the store sends each Cascade transaction that
 * changed shared objects as one `transaction` message, applies what the server sends to the
 * same objects, and keeps the protocol's metadata where a user interface reads it.
 * Specified in documents/protocol.md (sections 5.3, 7, 8, 11 and 13) and
 * documents/client-store.md.
 *
 *   const store = createClientStore({ code: "2026-11-30" });
 *   class Note extends store.Synchronized { ... }
 *   store.registerClasses({ Note });
 *   store.connect((message) => socket.send(JSON.stringify(message)));
 *   socket.onmessage = (event) => store.receive(JSON.parse(event.data));
 *
 *   await store.session.signIn("alice", password);
 *   store.subscribe(store.session.home, "notebook", () => { ... });
 *   note.text = "Changed";                       // sent at the end of the transaction
 *   store.world.meta(note, "text").saving;       // 1 until the server confirms it
 *
 * It depends on cascade.reactive and Deepwell's data model only, and runs in a browser.
 */

import { newWorld } from "@liquefy/cascade.reactive";
import { createDataModel } from "@liquefy/deepwell/dataModel";

const PROTOCOL = 1;
const ARRAY_CLASS = "Array";
const OBJECT_CLASS = "Object";
let stores = 0;

function randomId() {
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function isVolatileId(id) {
  return typeof(id) === "string" && id.startsWith("v");
}

function isAbsent(value) {
  return value !== null && typeof(value) === "object" && value.$absent === true && Object.keys(value).length === 1;
}

function escapeKey(key) {
  return key.startsWith("$") ? "$" + key : key;
}

function unescapeKey(key) {
  return key.startsWith("$$") ? key.slice(1) : key;
}

/** The identities an encoded value refers to. */
function encodedReferences(encoded, into) {
  if (encoded === null || typeof(encoded) !== "object") return into;
  if (Array.isArray(encoded)) {
    for (const item of encoded) encodedReferences(item, into);
    return into;
  }
  const keys = Object.keys(encoded);
  if (keys.length === 1 && (keys[0] === "$ref" || keys[0] === "$weak")) into.add(encoded[keys[0]]);
  else for (const key of keys) encodedReferences(encoded[key], into);
  return into;
}

/** A value with its temporary identities, written as \u0000-prefixed references, as `$temp`. */
function markTemps(encoded) {
  if (encoded === null || typeof(encoded) !== "object") return encoded;
  if (Array.isArray(encoded)) return encoded.map(markTemps);
  const keys = Object.keys(encoded);
  if (keys.length === 1 && keys[0] === "$ref" && typeof(encoded.$ref) === "string" && encoded.$ref.startsWith("\u0000")) return { $temp: encoded.$ref.slice(1) };
  const result = {};
  for (const key of keys) result[key] = markTemps(encoded[key]);
  return result;
}

/** A value with temporary identities replaced by the identities they were given. */
function resolveTemps(encoded, created) {
  if (encoded === null || typeof(encoded) !== "object") return encoded;
  if (Array.isArray(encoded)) return encoded.map((item) => resolveTemps(item, created));
  const keys = Object.keys(encoded);
  if (keys.length === 1 && keys[0] === "$temp" && created[encoded.$temp] !== undefined) return { $ref: created[encoded.$temp] };
  const result = {};
  for (const key of keys) result[key] = resolveTemps(encoded[key], created);
  if (typeof(result.after) === "string" && created[result.after] !== undefined) result.after = created[result.after];
  if (typeof(result.before) === "string" && created[result.before] !== undefined) result.before = created[result.before];
  if (typeof(result.element) === "string" && created[result.element] !== undefined) result.element = created[result.element];
  if (typeof(result.id) === "string" && created[result.id] !== undefined) result.id = created[result.id];
  return result;
}

export function createClientStore(options) {
  return new ClientStore(options);
}

export class ClientStore {
  constructor({ code = null, client = randomId(), token = null, recover = null, onReload = null, world = null } = {}) {
    this.code = code;
    this.client = recover !== null ? recover.client : client;
    this.token = recover !== null ? recover.token : token;
    this.onReload = onReload; // called with the store when the server says to reload (code-versions.md)
    this.generation = recover !== null ? (recover.generation || 0) + 1 : 0; // how many reloads it has come through
    // Its own world, or one it is given: cascade.component's, so that components observe its
    // objects. One store to a world.
    // A world of its own is a new one, which nothing else keeps: it goes when the store does.
    this.world = world !== null ? world : newWorld({ name: "fountain-client-" + (++stores) });
    this.removeEventListener = this.world.onEvent((event) => this.noticeEvent(event));
    this.model = createDataModel(this.world);
    this.Synchronized = this.model.Synchronized;
    this.synchronized = this.model.synchronized;
    this.weak = this.model.weak;

    // The built-in classes a client has: users, and its session, whose class on the server is
    // the application's, and here one with a method for each remote method (protocol 4.3).
    const store = this;
    class User extends this.model.Synchronized {}
    class ClientSession extends this.model.Synchronized {}
    class ClientConnection extends this.model.Synchronized {}
    // Presence objects (presence.md): an application's presence classes extend this one.
    class Presence extends this.model.Synchronized {
      constructor(at = null) {
        super();
        this.at = at;
      }
    }
    this.model.registerClass(User, { name: "Fountain.User" });
    this.model.registerClass(ClientSession, { name: "Fountain.Session" });
    this.model.registerClass(ClientConnection, { name: "Fountain.Connection" });
    this.model.registerClass(Presence, { name: "Fountain.Presence" });
    // A job on the server (jobs.md), as a client sees it: its kind, its state, how far it is.
    class Job extends this.model.Synchronized {}
    this.model.registerClass(Job, { name: "Fountain.Job" });
    this.Job = Job;
    // A query (queries.md), as a client sees it: its range, which it may write to page, and its
    // items, the result in order, which the server keeps.
    class Query extends this.model.Synchronized {}
    this.model.registerClass(Query, { name: "Fountain.Query" });
    this.Query = Query;
    this.User = User;
    this.SessionClass = ClientSession;
    this.Connection = ClientConnection;
    this.Presence = Presence;

    this.objects = new Map(); // identity → object: held, or a stub (one instance per identity, O4)
    this.held = new Set(); // identities whose fields are present
    this.stubClasses = new Map(); // identity → class name, for stubs
    this.temps = new Map(); // temporary identity → object made here, not yet named by the server
    this.tempOf = new WeakMap(); // object → its temporary identity
    this.sharedTimes = new WeakMap(); // object → how many times it has been made shared
    this.subscriptions = new Map(); // number → { selector, start, members, action, answered }
    this.memberships = new Map(); // identity → how many subscriptions hold it, kept as members join and leave
    this.unsettled = new Set(); // identities whose count, or whose being held, changed since membership was last settled
    this.awaiting = new Set(); // identities of members announced, whose records are still to come (whitepaper 8.18)
    this.pending = []; // { message, fields: Map(object → Set(field)), arrays: Set(array), created: [object] }
    this.savedFields = new Map(); // object → Map(field → saved value), for fields with pending writes
    this.savedArrays = new Map(); // array → saved elements, for arrays with pending changes
    this.rebuilding = null; // while a message is applied: the arrays to rebuild at its end
    this.buffer = null; // the writes of the transaction under way
    this.applying = 0; // the store is applying what the server sent: not the application's writes
    this.lastCommit = 0;
    this.nextTx = 1;
    this.nextSub = 1;
    this.nextCall = 1;
    this.calls = new Map();
    this.live = this.world.observable({ session: null, connection: null }); // behind session and connection, so that they are observable
    this.session = null;
    this.connection = null; // this connection's object, with its list of presence objects
    this.restoring = []; // presence objects to put in the new connection's list
    this.presence = this.world.observable([]); // the presence objects held, its own and others': observable
    this.methods = [];
    this.send = null;
    this.open = false;
    this.closedWith = null;
    this.resuming = new Set();
    this.lockStates = new Map(); // identity → "mine" or "other": what is locked of what this client holds (whitepaper 3.12)
    this.releasedMeanwhile = new Set(); // subscriptions released after hello went out with them, before welcome
    this.errors = []; // what could not be applied, such as an unknown class (data model C4)
    this.refusals = []; // { tx, reason, at }: the client's refused transactions
    this.removeTransactionEndListener = this.world.onTransactionEnd(() => this.transactionEnded());
    this.recovered = null; // what the application kept across a reload, from saveState(local)
    if (recover !== null) this.recover(recover);
  }

  /*------------------------------------------------------------------
   *  Code versions (code-versions.md)
   *-----------------------------------------------------------------*/

  /**
   * What the store has that a reload would lose and the server cannot give back, as JSON: its
   * client identity and token, its subscriptions, and its unconfirmed transactions, with
   * `local`, what the application chooses to keep. A new store, made with the new code as
   * `createClientStore({ recover: state })`, takes it up (code-versions.md V3).
   */
  saveState(local = null) {
    return JSON.parse(JSON.stringify({
      format: 1,
      client: this.client,
      token: this.token,
      generation: this.generation,
      lastCommit: this.lastCommit,
      nextTx: this.nextTx,
      nextSub: this.nextSub,
      subscriptions: [...this.subscriptions.values()].map(({ sub, selector, start, lock }) => (lock === null ? { sub, selector, start } : { sub, selector, start, lock })),
      pending: this.pending.map((pending) => this.withoutVolatile(pending.message)).filter((message) => message.writes.length > 0 || message.create.length > 0),
      local,
    }));
  }

  /** A transaction without what concerns volatile objects, which are gone with the connection. */
  withoutVolatile(message) {
    const isPresenceClass = (name) => {
      const entry = this.model.findClass(name);
      return entry !== undefined && entry.Class.prototype instanceof this.Presence;
    };
    const dropped = new Set((message.create || []).filter((record) => isPresenceClass(record.$class)).map((record) => record.temp));
    return {
      ...message,
      create: (message.create || []).filter((record) => !dropped.has(record.temp)),
      writes: (message.writes || []).filter((write) => !isVolatileId(write.id) && !dropped.has(write.id)),
    };
  }

  /**
   * Takes up a store's saved state (code-versions.md V4). Its subscriptions are resumed when it
   * connects, holding nothing yet; its transactions are sent again, by the same identities, and
   * their writes appear when the server answers them. Objects made here from now on have
   * temporary identities of their own, apart from those of the transactions it took up.
   */
  recover(state) {
    if (state === null || typeof(state) !== "object" || state.format !== 1) throw new Error("Not a saved state of a client store.");
    this.lastCommit = state.lastCommit || 0;
    this.nextTx = state.nextTx || 1;
    this.nextSub = state.nextSub || 1;
    for (const { sub, selector, start, lock = null } of state.subscriptions || []) {
      this.subscriptions.set(sub, this.newSubscription({ sub, selector, start, action: null, recovered: true, lock }));
    }
    for (const message of state.pending || []) {
      this.pending.push({ message: this.withoutVolatile(message), fields: new Map(), arrays: new Set(), created: [], recovered: true });
    }
    this.recovered = state.local === undefined ? null : state.local;
  }

  /** The fields a recovered transaction wrote, applied once the server has answered it: they are the server's (C2). */
  applyRecoveredWrites(message) {
    for (const write of message.writes) {
      const object = this.objects.get(write.id);
      if (object === undefined || !this.held.has(write.id) || Array.isArray(object)) continue;
      for (const key of write.delete || []) delete object[unescapeKey(key)];
      for (const [key, value] of Object.entries(write.set || {})) object[unescapeKey(key)] = this.decode(value);
    }
  }

  /**
   * Ends the store: it no longer listens to its world. For a store on a world it was given,
   * which lives on; a store with a world of its own is gone when nothing refers to it.
   */
  close() {
    this.removeEventListener();
    this.removeTransactionEndListener();
    this.send = null;
    this.open = false;
  }

  /** The session object, once it has arrived: observable. */
  get session() { return this.live.session; }
  set session(session) { if (this.live.session !== session) this.live.session = session; }

  /** This connection's object, with its list of presence objects, once it has arrived: observable. */
  get connection() { return this.live.connection; }
  set connection(connection) { if (this.live.connection !== connection) this.live.connection = connection; }

  registerClasses(classes) {
    this.model.registerClasses(classes);
  }

  /** The classes this client has, for `hello`: every registered class, but its session's and its connection's. */
  signature() {
    return this.model.classesSignature().split(",").filter((entry) => entry !== "" && !entry.startsWith("Fountain.Session:") && !entry.startsWith("Fountain.Connection:")).join(",");
  }

  /*------------------------------------------------------------------
   *  The connection (protocol sections 4 and 11)
   *-----------------------------------------------------------------*/

  connect(send) {
    this.send = send;
    this.open = false;
    this.releasedMeanwhile.clear();
    this.closedWith = null;
    const hello = { type: "hello", protocol: PROTOCOL, code: this.code, classes: this.signature(), client: this.client };
    if (this.token !== null) hello.token = this.token;
    if (this.subscriptions.size > 0 || this.held.size > 0) {
      hello.resume = {
        commit: this.lastCommit,
        subscriptions: [...this.subscriptions].map(([sub, { selector, start, lock }]) => (lock === null ? { sub, selector, start } : { sub, selector, start, lock })),
        held: [...this.held].filter((id) => !isVolatileId(id)),
        stubs: [...this.objects.keys()].filter((id) => !this.held.has(id) && !isVolatileId(id)),
      };
    }
    send(hello);
  }

  disconnected() {
    this.send = null;
    this.open = false;
    this.releasedMeanwhile.clear();
    for (const call of this.calls.values()) call.reject(new Error("The connection was lost."));
    this.calls.clear();
  }

  /** Subscribes to what a selector selects from an object: `action(subscription)` runs once it has arrived (S1). */
  subscribe(start, selector, options = null, action = null) {
    // Options come before the action: `{ lock: "write" }` (whitepaper 3.12).
    if (typeof(options) === "function") {
      action = options;
      options = null;
    }
    const lock = options !== null && options.lock !== undefined && options.lock !== null ? options.lock : null;
    if (lock !== null && lock !== "write") throw new Error("A subscription's lock is \"write\".");
    const id = this.model.identityOf(start);
    if (id === undefined) throw new Error("A subscription starts from an object the server has named.");
    // The same subscription, taken up across a reload, is the one asked for (code-versions.md V4).
    for (const recovered of this.subscriptions.values()) {
      if (!recovered.recovered || recovered.adopted || recovered.selector !== selector || recovered.start !== id || recovered.lock !== lock) continue;
      recovered.adopted = true;
      recovered.action = action;
      if (recovered.answered && !recovered.selecting && recovered.waiting === 0 && action !== null && !recovered.acted) {
        recovered.acted = true;
        action(recovered);
      }
      return recovered;
    }
    const sub = this.nextSub++;
    const subscription = this.newSubscription({ sub, selector, start: id, action, lock });
    this.subscriptions.set(sub, subscription);
    this.markLoading(start);
    if (this.open) this.send(lock === null ? { type: "subscribe", sub, selector, start: id } : { type: "subscribe", sub, selector, start: id, lock });
    return subscription;
  }

  /**
   * Ends a subscription. Connected, the server is told, and its answer says what left. Not
   * connected, nothing would answer: the subscription ends here at once, and is not taken up
   * when the connection is back. If hello has gone out with it already, the server takes it up
   * all the same, and is told once it has welcomed.
   */
  unsubscribe(sub) {
    if (this.open) {
      this.send({ type: "unsubscribe", sub });
      return;
    }
    if (!this.subscriptions.has(sub)) return;
    this.dropSubscription(sub);
    this.resuming.delete(sub);
    this.settleMembership();
    if (this.send !== null) this.releasedMeanwhile.add(sub);
  }

  /**
   * A subscription: its members, and, observable, how far its selection has arrived (whitepaper
   * 8.18). A large selection arrives gradually: its members are named at once, and their records
   * follow. `progress.whole` says whether every member has arrived, `progress.arrived` and
   * `progress.total` how many of how many; the action runs when it is whole.
   */
  newSubscription({ sub, selector, start, action, recovered = false, lock = null }) {
    const subscription = {
      sub, selector, start, members: new Set(), action, answered: false,
      lock, // "write" for a locked subscription: what it asks for
      waiting: 0, // members announced whose records have not arrived
      selecting: false, // the server is still computing the selection: more members are to come
      // `locked`: whether the lock is had, observable; `refused`: why the server would not have
      // the subscription ("locked": another client has something of it locked), or null.
      progress: this.world.observable({ whole: false, arrived: 0, total: 0, locked: false, refused: null }),
      release: () => this.unsubscribe(sub),
    };
    if (recovered) subscription.recovered = true;
    return subscription;
  }

  /** Calls a remote method of the session. Returns a promise of its result (protocol section 9). */
  call(method, args = []) {
    const encoded = args.map((arg) => this.model.encodeValue(arg, {
      identify: (object) => {
        const id = this.model.identityOf(object);
        if (id === undefined) throw new Error("A call's arguments refer only to objects the server has named.");
        return id;
      },
    }));
    return new Promise((resolve, reject) => {
      if (!this.open) return reject(new Error("Not connected."));
      const call = this.nextCall++;
      this.calls.set(call, { resolve, reject });
      this.send({ type: "call", call, method, args: encoded });
    });
  }

  /*------------------------------------------------------------------
   *  The application's writes (protocol section 7.1)
   *-----------------------------------------------------------------*/

  isShared(object) {
    return this.model.identityOf(object) !== undefined || this.tempOf.has(object);
  }

  idOf(object) {
    const id = this.model.identityOf(object);
    return id !== undefined ? id : this.tempOf.get(object);
  }

  /** Every write to a shared object, as it is made, is noted for the transaction under way. */
  noticeEvent(event) {
    if (this.applying > 0) return;
    if (event.type !== "set" && event.type !== "delete" && event.type !== "splice") return;
    const object = event.object;
    if (!this.model.isSynchronized(object) || !this.isShared(object)) return;
    if (this.buffer === null) this.buffer = { order: [], entries: new Map() };
    let entry = this.buffer.entries.get(object);
    if (entry === undefined) {
      entry = { set: new Map(), deleted: new Set(), before: new Map(), ops: [], elementsBefore: null };
      this.buffer.entries.set(object, entry);
      this.buffer.order.push(object);
    }
    if (event.type === "splice") {
      if (entry.elementsBefore === null) {
        const now = this.world.withoutRecording(() => [...object]);
        now.splice(Number(event.index), (event.added || []).length, ...(event.removed || []));
        entry.elementsBefore = now;
      }
      entry.ops.push({ index: Number(event.index), removed: [...(event.removed || [])], added: [...(event.added || [])] });
      return;
    }
    const field = String(event.property);
    if (!entry.before.has(field)) entry.before.set(field, event.type === "set" ? event.oldValue : event.deletedValue);
    if (event.type === "set" && event.newValue !== undefined) {
      entry.set.set(field, event.newValue);
      entry.deleted.delete(field);
    } else {
      entry.deleted.add(field);
      entry.set.delete(field);
    }
  }

  /** Encodes a value, with objects made here as temporary identities. */
  encode(value) {
    return markTemps(this.model.encodeValue(value, {
      identify: (object) => {
        const id = this.model.identityOf(object);
        if (id !== undefined) return id;
        const temp = this.tempOf.get(object);
        if (temp !== undefined) return "\u0000" + temp;
        throw new Error("A shared object refers to an object that is not shared.");
      },
    }));
  }

  /** The synchronized objects a value refers to strongly. */
  referencesIn(value, into = []) {
    if (this.model.isSynchronized(value)) into.push(value);
    else if (value instanceof Map) for (const [key, item] of value) { this.referencesIn(key, into); this.referencesIn(item, into); }
    else if (value instanceof Set) for (const item of value) this.referencesIn(item, into);
    return into;
  }

  /** Makes a local object shared, with what it refers to that is local: they get temporary identities (data model O2). */
  share(object, created) {
    if (this.isShared(object)) return;
    // An object shared again, such as a presence object after reconnecting, gets a new one.
    const times = this.sharedTimes.get(object) || 0;
    this.sharedTimes.set(object, times + 1);
    const generation = this.generation > 0 ? this.generation + "_" : "";
    const temp = "t" + this.client + "-" + generation + this.model.localIdOf(object) + (times > 0 ? "." + times : "");
    this.tempOf.set(object, temp);
    this.temps.set(temp, object);
    created.push(object);
    this.world.withoutRecording(() => {
      const values = Array.isArray(object) ? [...object] : Object.keys(object).map((key) => object[key]);
      for (const value of values) for (const referred of this.referencesIn(value)) this.share(referred, created);
    });
  }

  /** The record of an object made here, for `create`. */
  createRecord(object) {
    const name = this.model.classNameOf(object);
    return this.world.withoutRecording(() => {
      if (name === ARRAY_CLASS) return { temp: this.tempOf.get(object), $class: ARRAY_CLASS, $version: 0, $elements: [...object].map((item) => this.encode(item)) };
      const record = { temp: this.tempOf.get(object), $class: name, $version: name === OBJECT_CLASS ? 0 : this.model.classByName(name).version };
      for (const key of Object.keys(object)) {
        const value = object[key];
        if (value !== undefined) record[escapeKey(key)] = this.encode(value);
      }
      return record;
    });
  }

  /** Whether an array's changes are sent anchored: its elements are synchronized objects, each once (protocol section 7.2). */
  isAnchored(lists) {
    for (const list of lists) {
      if (!list.every((item) => this.model.isSynchronized(item))) return false;
      if (new Set(list).size !== list.length) return false;
    }
    return true;
  }

  /** At the end of a transaction that changed shared objects: one message (protocol section 7.1). */
  transactionEnded() {
    if (this.buffer === null) return;
    const buffer = this.buffer;
    this.buffer = null;
    // What becomes shared: local objects that shared ones came to refer to.
    const created = [];
    for (const object of buffer.order) {
      const entry = buffer.entries.get(object);
      for (const value of entry.set.values()) for (const referred of this.referencesIn(value)) this.share(referred, created);
      for (const op of entry.ops) for (const added of op.added) for (const referred of this.referencesIn(added)) this.share(referred, created);
    }
    const message = { type: "transaction", tx: this.client + "." + this.nextTx++, base: this.lastCommit, create: created.map((object) => this.createRecord(object)), writes: [] };
    const pending = { message, fields: new Map(), arrays: new Set(), created };
    for (const object of buffer.order) {
      const entry = buffer.entries.get(object);
      const id = this.idOf(object);
      if (entry.set.size > 0) {
        const set = {};
        for (const [field, value] of entry.set) set[escapeKey(field)] = this.encode(value);
        message.writes.push({ id, set });
      }
      if (entry.deleted.size > 0) message.writes.push({ id, delete: [...entry.deleted].map(escapeKey) });
      for (const field of [...entry.set.keys(), ...entry.deleted]) this.notePending(object, field, entry.before.get(field), pending);
      if (entry.ops.length > 0) {
        this.notePendingArray(object, entry.elementsBefore, pending);
        const copy = [...entry.elementsBefore];
        const anchored = this.isAnchored([entry.elementsBefore, this.world.withoutRecording(() => [...object]), ...entry.ops.map((op) => op.added)]);
        for (const op of entry.ops) {
          copy.splice(op.index, op.removed.length, ...op.added);
          if (!anchored) {
            message.writes.push({ id, splice: { at: op.index, remove: op.removed.length, insert: op.added.map((item) => this.encode(item)) } });
            continue;
          }
          for (const removed of op.removed) message.writes.push({ id, remove: { element: this.idOf(removed), at: op.index } });
          if (op.added.length > 0) {
            const after = op.index > 0 ? this.idOf(copy[op.index - 1]) : null;
            const nextItem = copy[op.index + op.added.length];
            message.writes.push({ id, insert: { after, before: nextItem === undefined ? null : this.idOf(nextItem), at: op.index, elements: op.added.map((item) => this.encode(item)) } });
          }
        }
      }
    }
    if (message.writes.length === 0 && message.create.length === 0) return;
    this.pending.push(pending);
    if (this.open) this.send(message);
  }

  /** A field has a pending write: its saved value is kept, and counted in its metadata (protocol section 13). */
  notePending(object, field, before, pending) {
    if (!pending.fields.has(object)) pending.fields.set(object, new Set());
    if (pending.fields.get(object).has(field)) return;
    pending.fields.get(object).add(field);
    if (!this.savedFields.has(object)) this.savedFields.set(object, new Map());
    const saved = this.savedFields.get(object);
    if (!saved.has(field)) saved.set(field, before);
    this.applyingDo(() => {
      const record = this.world.meta(object, field);
      record.saving = (record.saving || 0) + 1;
      record.saved = saved.get(field);
      delete record.error;
    });
  }

  notePendingArray(array, before, pending) {
    pending.arrays.add(array);
    if (!this.savedArrays.has(array)) this.savedArrays.set(array, before);
  }

  /** How many pending transactions wrote a field. */
  pendingCount(object, field) {
    let count = 0;
    for (const pending of this.pending) if (pending.fields.has(object) && pending.fields.get(object).has(field)) count++;
    return count;
  }

  /*------------------------------------------------------------------
   *  What the server sends (protocol sections 6, 8 and 12)
   *-----------------------------------------------------------------*/

  applyingDo(action) {
    this.applying++;
    try {
      return action();
    } finally {
      this.applying--;
    }
  }

  receive(message) {
    this.applying++;
    try {
      this.world.transaction(() => {
        // Arrays with pending writes are rebuilt once, when the whole message has been applied
        // and its confirmations counted: a commit that inserted 200 elements is 200 changes.
        this.rebuilding = new Set();
        try {
          this.handle(message);
        } finally {
          const arrays = this.rebuilding;
          this.rebuilding = null;
          for (const array of arrays) if (this.savedArrays.has(array)) this.rebuildArray(array);
        }
        this.settleProgress();
      });
    } finally {
      this.applying--;
    }
    if (message.type === "reload" && this.onReload !== null) this.onReload(this);
    if (this.restoring.length > 0 && this.connection !== null && this.open) {
      const presence = this.restoring;
      this.restoring = [];
      this.world.transaction(() => this.connection.presence.push(...presence));
    }
    // A subscription's action runs when its selection is whole: with the selection message, or,
    // when it arrives gradually, with the message that brings its last record.
    if (message.type === "selection" || message.type === "commit" || message.type === "selected") {
      for (const subscription of [...this.subscriptions.values()]) {
        if (subscription.answered && !subscription.selecting && subscription.waiting === 0 && subscription.action && !subscription.acted) {
          subscription.acted = true;
          subscription.action(subscription);
        }
      }
    }
  }

  /** Brings each subscription's progress up to date: whether it is whole, and how much has arrived. */
  settleProgress() {
    for (const subscription of this.subscriptions.values()) {
      if (!subscription.answered) continue;
      const { progress } = subscription;
      const total = subscription.members.size;
      const arrived = total - subscription.waiting;
      const whole = !subscription.selecting && subscription.waiting === 0;
      if (progress.total !== total) progress.total = total;
      if (progress.arrived !== arrived) progress.arrived = arrived;
      if (progress.whole !== whole) progress.whole = whole;
    }
  }

  /**
   * Members announced, whose records come later (whitepaper 8.18): each is made, of its class,
   * and is loading until its record arrives.
   */
  announce(pending) {
    if (!pending) return;
    for (const [id, name] of Object.entries(pending)) {
      if (this.held.has(id) || this.awaiting.has(id)) continue;
      this.stubClasses.set(id, name);
      const object = this.objectFor(id, name);
      this.markLoading(object);
      this.awaiting.add(id);
      for (const subscription of this.subscriptions.values()) if (subscription.members.has(id)) subscription.waiting++;
    }
  }

  /** A member announced has arrived, or is no longer awaited: the subscriptions holding it wait for one less. */
  arrived(id) {
    if (!this.awaiting.delete(id)) return;
    for (const subscription of this.subscriptions.values()) if (subscription.members.has(id)) subscription.waiting--;
  }

  handle(message) {
    switch (message.type) {
      case "welcome": {
        this.open = true;
        // Locks went with the old connection; the server says again what is locked.
        for (const id of [...this.lockStates.keys()]) this.setLockState(id, null);
        for (const subscription of this.subscriptions.values()) subscription.progress.locked = false;
        // Volatile objects are gone with the old connection (protocol section 12). This client's
        // own presence objects are made again, the same objects, in the new connection's list.
        const mine = this.connection === null ? [] : this.world.withoutRecording(() => [...this.connection.presence]).filter((object) => object instanceof this.Presence);
        this.forgetVolatileWrites();
        for (const presence of mine) {
          this.model.clearIdentity(presence);
          const temp = this.tempOf.get(presence);
          this.tempOf.delete(presence);
          if (temp !== undefined) this.temps.delete(temp);
        }
        this.restoring = mine;
        this.connection = null;
        for (const id of [...this.objects.keys()]) {
          if (!isVolatileId(id)) continue;
          const object = this.objects.get(id);
          if (object instanceof this.Presence) this.forgetPresence(object);
          this.objects.delete(id);
          this.held.delete(id);
        }
        this.connectionId = message.connection;
        this.lastCommit = Math.max(this.lastCommit, message.commit);
        this.methods = message.methods;
        for (const name of message.methods) {
          if (!(name in this.SessionClass.prototype)) {
            const store = this;
            this.SessionClass.prototype[name] = function (...args) { return store.call(name, args); };
          }
        }
        this.sessionId = message.session;
        for (const [sub, subscription] of this.subscriptions) {
          subscription.answered = false;
          this.resuming.add(sub);
        }
        // Pending transactions are sent again, in order; the server takes up the resumed
        // subscriptions first, since they came with hello (protocol section 11.1).
        for (const pending of this.pending) this.send(pending.message);
        for (const sub of this.releasedMeanwhile) this.send({ type: "unsubscribe", sub });
        this.releasedMeanwhile.clear();
        return;
      }
      case "reload":
      case "refused":
        if (message.tx !== undefined) return this.refusedTransaction(message);
        this.closedWith = message;
        return;
      case "volatile":
        this.nameCreated(message.created);
        this.applyRecords(message.objects || [], message.stubs);
        this.applyChanges(message.changes || []);
        for (const id of message.left || []) this.drop(id);
        if (this.sessionId !== undefined) this.session = this.objects.get(this.sessionId) || this.session;
        if (this.connectionId !== undefined) this.connection = this.objects.get(this.connectionId) || this.connection;
        if (message.tx !== undefined) this.confirmed(message);
        return;
      case "selection": {
        const subscription = this.subscriptions.get(message.sub);
        if (subscription === undefined) return;
        this.announce(message.pending);
        this.applyRecords(message.objects || [], message.stubs);
        this.setMembers(subscription, new Set(message.members));
        subscription.answered = true;
        subscription.progress.locked = message.lock === "write";
        subscription.selecting = message.selecting === true;
        this.resuming.delete(message.sub);
        for (const id of message.reclaimed || []) this.drop(id);
        this.lastCommit = Math.max(this.lastCommit, message.commit);
        this.settleMembership();
        if (this.lockStates.size > 0) this.settleLocks();
        return;
      }
      case "selected": {
        // The server has computed the selection whole: what is still to come are records.
        const subscription = this.subscriptions.get(message.sub);
        if (subscription !== undefined) subscription.selecting = false;
        return;
      }
      case "locks":
        for (const [id, state] of Object.entries(message.set || {})) this.setLockState(id, state);
        for (const id of message.clear || []) this.setLockState(id, null);
        return;
      case "unlocked": {
        // The server ended the lock (it was broken): the subscription goes on without it.
        const subscription = this.subscriptions.get(message.sub);
        if (subscription !== undefined) {
          subscription.lock = null;
          subscription.progress.locked = false;
        }
        return;
      }
      case "subscribeRefused": {
        const refused = this.subscriptions.get(message.sub);
        if (refused !== undefined) {
          refused.progress.refused = message.reason || "refused";
          // What it was to load from is not being loaded any longer, unless something else holds it.
          const start = this.objects.get(refused.start);
          const startSync = start === undefined ? undefined : this.syncOf(start);
          if (startSync !== undefined && startSync.loaded === "loading" && !this.held.has(refused.start)) startSync.loaded = "unloaded";
        }
        this.dropSubscription(message.sub);
        this.resuming.delete(message.sub);
        this.settleMembership();
        return;
      }
      case "commit": {
        this.nameCreated(message.created);
        if (message.changes === undefined) {
          this.answered(message.tx, message.created || {});
          return;
        }
        this.announce(message.pending);
        this.applyRecords(message.objects || [], message.stubs);
        const recovered = message.tx === undefined ? undefined : this.pending.find((pending) => pending.recovered && pending.message.tx === message.tx);
        if (recovered !== undefined) this.applyRecoveredWrites(resolveTemps(recovered.message, message.created || {}));
        this.applyChanges(message.changes);
        for (const [sub, ids] of Object.entries(message.joined || {})) {
          const subscription = this.subscriptions.get(Number(sub));
          if (subscription) for (const id of ids) this.addMember(subscription, id);
        }
        for (const [sub, ids] of Object.entries(message.left || {})) {
          const subscription = this.subscriptions.get(Number(sub));
          if (subscription) for (const id of ids) this.removeMember(subscription, id);
        }
        for (const id of message.reclaimed || []) this.drop(id);
        if (message.tx !== undefined) this.confirmed(message);
        this.lastCommit = Math.max(this.lastCommit, message.commit);
        this.settleMembership();
        if (this.lockStates.size > 0) this.settleLocks();
        return;
      }
      case "left":
        this.dropSubscription(message.sub);
        this.settleMembership();
        return;
      case "at":
      case "pong":
        for (const id of message.reclaimed || []) this.drop(id);
        this.lastCommit = Math.max(this.lastCommit, message.commit);
        return;
      case "result":
      case "error": {
        const call = this.calls.get(message.call);
        this.calls.delete(message.call);
        this.applyRecords([], message.stubs);
        if (call === undefined) return;
        if (message.type === "error") call.reject(new Error(message.message));
        else call.resolve(this.decode(message.value));
        return;
      }
      default:
    }
  }

  /**
   * After reconnecting: pending writes to volatile objects, and presence objects made, are not
   * sent again; those objects are gone with the old connection (protocol section 12).
   */
  forgetVolatileWrites() {
    const isVolatile = (object) => object instanceof this.Presence || isVolatileId(this.model.identityOf(object));
    for (const pending of [...this.pending]) {
      const message = pending.message;
      const dropped = new Set();
      for (const object of pending.created) if (isVolatile(object)) dropped.add(this.tempOf.get(object));
      pending.created = pending.created.filter((object) => !isVolatile(object));
      message.create = message.create.filter((record) => !dropped.has(record.temp));
      message.writes = message.writes.filter((write) => !isVolatileId(write.id) && !dropped.has(write.id));
      for (const [object, fields] of [...pending.fields]) {
        if (!isVolatile(object)) continue;
        pending.fields.delete(object);
        this.savedFields.delete(object);
        for (const field of fields) this.applyingDo(() => {
          const record = this.world.meta(object, field);
          delete record.saving;
          delete record.saved;
        });
      }
      for (const array of [...pending.arrays]) {
        if (!isVolatile(array)) continue;
        pending.arrays.delete(array);
        this.savedArrays.delete(array);
      }
      if (message.writes.length === 0 && message.create.length === 0) this.pending.splice(this.pending.indexOf(pending), 1);
    }
  }

  /*------------------------------------------------------------------
   *  Records and objects
   *-----------------------------------------------------------------*/

  decode(encoded) {
    return this.model.decodeValue(encoded, {
      strong: (id) => this.objectFor(id),
      weak: (id) => new this.model.WeakReference(undefined, id, (target) => this.objects.get(target)),
    });
  }

  /** The object of an identity: the one there is, or a stub of its class (data model S1). */
  objectFor(id, className = null) {
    const known = this.objects.get(id);
    if (known !== undefined) return known;
    if (this.temps.has(id)) return this.temps.get(id);
    const name = className || this.stubClasses.get(id) || OBJECT_CLASS;
    let target;
    if (name === ARRAY_CLASS) target = [];
    else if (name === OBJECT_CLASS) target = {};
    else {
      // A record of a class this client does not have is an error (data model C4). A stub of
      // one is not: it is what a reference to an object of a server-only class looks like, as
      // each picture's work directory is. Looked up without an error, which would be made, with
      // its stack, for every such reference.
      const entry = this.model.findClass(name) || null;
      if (entry === null && className !== null) this.errors.push("Unknown class \"" + name + "\" of " + id + " (data model C4).");
      target = Object.create(entry ? entry.Class.prototype : Object.prototype);
    }
    const object = this.model.adopt(target);
    this.model.setIdentity(object, id);
    this.objects.set(id, object);
    this.world.meta(object).sync = this.world.observable({ loaded: "unloaded", subscriptions: 0, gated: false, locked: false, left: false });
    return object;
  }

  syncOf(object) {
    return this.world.meta(object).sync;
  }

  markLoading(object) {
    const sync = this.syncOf(object);
    if (sync && sync.loaded === "unloaded") this.applyingDo(() => { sync.loaded = "loading"; });
  }

  /** Makes or fills the objects of records, after making what they refer to known. */
  applyRecords(records, stubs = {}) {
    for (const [id, name] of Object.entries(stubs || {})) {
      if (!this.held.has(id)) this.stubClasses.set(id, name);
    }
    for (const record of records) this.objectFor(record.id, record.$class);
    for (const record of records) this.fill(this.objects.get(record.id), record);
  }

  /** Puts a record's fields into its object: what has pending writes keeps its local value (A1). */
  fill(object, record) {
    const id = record.id;
    if (Array.isArray(object)) {
      const elements = (record.$elements || []).map((item) => this.decode(item));
      if (this.savedArrays.has(object)) {
        this.savedArrays.set(object, elements);
        this.rebuildArray(object);
      } else {
        object.splice(0, object.length, ...elements);
      }
    } else {
      const saved = this.savedFields.get(object);
      const fields = new Map();
      for (const key of Object.keys(record)) {
        if (key === "id" || key === "$class" || key === "$version") continue;
        fields.set(unescapeKey(key), this.decode(record[key]));
      }
      for (const key of Object.keys(object)) {
        if (fields.has(key)) continue;
        if (saved && saved.has(key)) this.setSaved(object, key, undefined);
        else delete object[key];
      }
      for (const [key, value] of fields) {
        if (saved && saved.has(key)) this.setSaved(object, key, value);
        else object[key] = value;
      }
    }
    this.held.add(id);
    this.unsettled.add(id);
    this.stubClasses.delete(id);
    this.arrived(id);
    const sync = this.syncOf(object);
    if (sync) sync.loaded = "loaded";
    if (object instanceof this.Presence && !this.presence.includes(object)) this.presence.push(object);
  }

  /** A presence object is no longer held. */
  forgetPresence(object) {
    const at = this.presence.indexOf(object);
    if (at !== -1) this.presence.splice(at, 1);
  }

  setSaved(object, field, value) {
    this.savedFields.get(object).set(field, value);
    this.world.meta(object, field).saved = value;
  }

  /** Applies a commit's changes, to saved values where the client has pending writes (protocol section 8.2). */
  applyChanges(changes) {
    for (const change of changes) {
      const object = this.objects.get(change.id);
      if (object === undefined || !this.held.has(change.id)) {
        this.errors.push("A change to an object the client does not hold: " + change.id);
        continue;
      }
      if (change.insert || change.remove || change.splice) {
        const saved = this.savedArrays.get(object);
        const list = saved !== undefined ? saved : object;
        if (change.insert) list.splice(change.insert.at, 0, ...change.insert.elements.map((item) => this.decode(item)));
        else if (change.remove) list.splice(change.remove.at, change.remove.count);
        else list.splice(change.splice.at, change.splice.remove, ...change.splice.elements.map((item) => this.decode(item)));
        if (saved !== undefined) this.rebuildArray(object);
        continue;
      }
      const saved = this.savedFields.get(object);
      for (const key of change.delete || []) {
        const field = unescapeKey(key);
        if (saved && saved.has(field)) this.setSaved(object, field, undefined);
        else delete object[field];
      }
      for (const [key, value] of Object.entries(change.set || {})) {
        const field = unescapeKey(key);
        const decoded = this.decode(value);
        if (saved && saved.has(field)) this.setSaved(object, field, decoded);
        else object[field] = decoded;
      }
    }
  }

  /**
   * An array with pending changes: its saved elements, with the pending changes applied again on
   * top. While a message is applied, only noted, and done once at its end. The identities of the
   * elements are kept beside them, so that finding an element compares strings.
   */
  rebuildArray(array) {
    if (this.rebuilding) {
      this.rebuilding.add(array);
      return;
    }
    const elements = [...this.savedArrays.get(array)];
    const ids = elements.map((item) => (item !== null && typeof(item) === "object" ? this.idOf(item) : undefined));
    const idsOf = (items) => items.map((item) => (item !== null && typeof(item) === "object" ? this.idOf(item) : undefined));
    const id = this.idOf(array);
    for (const pending of this.pending) {
      if (!pending.arrays.has(array)) continue;
      for (const write of pending.message.writes) {
        if (write.id !== id) continue;
        if (write.splice) {
          const items = write.splice.insert.map((item) => this.decodeLocal(item));
          const at = Math.min(write.splice.at, elements.length);
          elements.splice(at, write.splice.remove, ...items);
          ids.splice(at, write.splice.remove, ...idsOf(items));
        } else if (write.remove) {
          const at = ids.indexOf(write.remove.element);
          if (at !== -1) {
            elements.splice(at, 1);
            ids.splice(at, 1);
          }
        } else if (write.insert) {
          const items = write.insert.elements.map((item) => this.decodeLocal(item));
          for (const item of items) {
            const at = elements.indexOf(item);
            if (at !== -1) {
              elements.splice(at, 1);
              ids.splice(at, 1);
            }
          }
          const after = write.insert.after == null ? -1 : ids.indexOf(write.insert.after);
          const before = write.insert.before == null ? -1 : ids.indexOf(write.insert.before);
          const at = after !== -1 ? after + 1 : before !== -1 ? before : Math.min(write.insert.at, elements.length);
          elements.splice(at, 0, ...items);
          ids.splice(at, 0, ...idsOf(items));
        }
      }
    }
    array.splice(0, array.length, ...elements);
  }

  /** Decodes a value of the client's own writes: temporary identities name the objects made here. */
  decodeLocal(encoded) {
    const marked = JSON.parse(JSON.stringify(encoded), (key, value) => (value !== null && typeof(value) === "object" && Object.keys(value).length === 1 && value.$temp !== undefined ? { $ref: "\u0000" + value.$temp } : value));
    return this.model.decodeValue(marked, {
      strong: (id) => (id.startsWith("\u0000") ? this.temps.get(id.slice(1)) || this.objects.get(id.slice(1)) : this.objectFor(id)),
      weak: (id) => new this.model.WeakReference(undefined, id, (target) => this.objects.get(target)),
    });
  }

  /** Objects in none of the selections leave (protocol section 8.3); counts are updated (section 13). */
  /**
   * Brings the objects whose membership changed up to date: their counts in their metadata, and
   * those that no subscription holds any more become stubs. Only those: what a message changed,
   * not every object the store has, which made a client with thousands of objects spend tens of
   * milliseconds on each of the server's messages (measured 2026-12-02, the picture library).
   */
  settleMembership() {
    if (this.resuming.size > 0) return;
    const ids = this.unsettled;
    this.unsettled = new Set();
    for (const id of ids) {
      if (isVolatileId(id)) continue;
      const object = this.objects.get(id);
      if (object === undefined) continue;
      const count = this.memberships.get(id) || 0;
      const sync = this.syncOf(object);
      if (sync && sync.subscriptions !== count) sync.subscriptions = count;
      if (count === 0 && this.held.has(id)) this.leaveHeld(id, object);
      else if (count === 0 && this.awaiting.has(id)) {
        // Announced, and left before its record came: no longer loading.
        this.awaiting.delete(id);
        if (sync) sync.loaded = "unloaded";
      }
    }
    // Stubs stay in the identity map, so that an object the application holds a reference
    // to is the one its record fills when it arrives again (O4).
  }

  /** An identity joins a subscription's members. */
  addMember(subscription, id) {
    if (subscription.members.has(id)) return;
    subscription.members.add(id);
    if (this.awaiting.has(id)) subscription.waiting++;
    this.memberships.set(id, (this.memberships.get(id) || 0) + 1);
    this.unsettled.add(id);
  }

  /** An identity leaves a subscription's members. */
  removeMember(subscription, id) {
    if (!subscription.members.delete(id)) return;
    if (this.awaiting.has(id)) subscription.waiting--;
    const count = (this.memberships.get(id) || 0) - 1;
    if (count > 0) this.memberships.set(id, count);
    else this.memberships.delete(id);
    this.unsettled.add(id);
  }

  /** A subscription's members, all of them anew, as a selection gives them. */
  setMembers(subscription, members) {
    for (const id of [...subscription.members]) if (!members.has(id)) this.removeMember(subscription, id);
    for (const id of members) this.addMember(subscription, id);
  }

  /** What the server says of the lock on an object this client holds: "mine", "other", or null for none. */
  setLockState(id, state) {
    if (state === null) this.lockStates.delete(id);
    else this.lockStates.set(id, state);
    const object = this.objects.get(id);
    const sync = object === undefined ? undefined : this.syncOf(object);
    if (sync !== undefined && sync.locked !== (state ?? false)) sync.locked = state ?? false;
  }

  /** The locks the server told of before their objects arrived, put in their metadata now. */
  settleLocks() {
    for (const [id, state] of this.lockStates) {
      const object = this.objects.get(id);
      const sync = object === undefined ? undefined : this.syncOf(object);
      if (sync !== undefined && sync.locked !== state) sync.locked = state;
    }
  }

  /** A subscription ends: its members leave it. */
  dropSubscription(sub) {
    const subscription = this.subscriptions.get(sub);
    if (subscription === undefined) return;
    for (const id of [...subscription.members]) this.removeMember(subscription, id);
    this.subscriptions.delete(sub);
  }

  /** An object that left every selection becomes a stub: its fields are removed (data model S5). */
  leaveHeld(id, object) {
    this.held.delete(id);
    this.stubClasses.set(id, this.model.classNameOf(object));
    if (Array.isArray(object)) object.splice(0, object.length);
    else for (const key of Object.keys(object)) delete object[key];
    this.lockStates.delete(id);
    const sync = this.syncOf(object);
    if (sync) {
      sync.loaded = "unloaded";
      if (sync.locked) sync.locked = false;
      if (this.pending.some((pending) => pending.fields.has(object) || pending.arrays.has(object))) sync.left = true;
    }
  }

  drop(id) {
    const object = this.objects.get(id);
    if (object === undefined) return;
    if (object instanceof this.Presence) {
      this.forgetPresence(object);
      if (this.sharedTimes.has(object)) {
        // This store's own presence object, which has ended: local again, with its fields, so
        // that the application can put it in the list again (presence.md PR7).
        this.objects.delete(id);
        this.held.delete(id);
        this.model.clearIdentity(object);
        this.tempOf.delete(object);
        return;
      }
    }
    if (this.held.has(id)) this.leaveHeld(id, object);
    this.objects.delete(id);
    this.stubClasses.delete(id);
  }

  /*------------------------------------------------------------------
   *  Answers to transactions (protocol sections 7.4 and 8.2)
   *-----------------------------------------------------------------*/

  /** The commit, or volatile message, of the client's own transaction. */
  confirmed(message) {
    const index = this.pending.findIndex((pending) => pending.message.tx === message.tx);
    if (index !== -1) {
      const pending = this.pending[index];
      // Its fields are the server's now (C2): saved where later pending writes still differ.
      for (const [object, fields] of pending.fields) {
        for (const field of fields) {
          const saved = this.savedFields.get(object);
          if (saved && this.pendingCount(object, field) > 1) this.setSaved(object, field, this.world.withoutRecording(() => this.lastWritten(object, field, pending)));
        }
      }
    }
    this.answered(message.tx, message.created || {});
  }

  /** The value a pending transaction wrote to a field, as the client has it. */
  lastWritten(object, field, pending) {
    for (const write of pending.message.writes) {
      if (write.id !== this.idOf(object)) continue;
      if (write.set && write.set[escapeKey(field)] !== undefined) return this.decodeLocal(write.set[escapeKey(field)]);
      if (write.delete && write.delete.includes(escapeKey(field))) return undefined;
    }
    return undefined;
  }

  /**
   * The objects a transaction made are named by the server: the same objects, with the
   * identities they were given (data model O5). First, before the records of the message that
   * names them are applied, so that those fill these objects.
   */
  nameCreated(created) {
    if (!created) return;
    for (const [temp, id] of Object.entries(created)) {
      const object = this.temps.get(temp);
      if (object === undefined) continue;
      this.temps.delete(temp);
      this.model.setIdentity(object, id);
      this.objects.set(id, object);
      this.held.add(id);
      this.unsettled.add(id);
      if (object instanceof this.Presence && !this.presence.includes(object)) this.presence.push(object);
      if (this.syncOf(object) === undefined) this.world.meta(object).sync = this.world.observable({ loaded: "loaded", subscriptions: 0, gated: false, locked: false, left: false });
    }
    if (Object.keys(created).length > 0) for (const other of this.pending) other.message = resolveTemps(other.message, created);
  }

  /** A transaction is no longer pending: counts go down. */
  answered(tx, created) {
    this.nameCreated(created);
    const index = this.pending.findIndex((pending) => pending.message.tx === tx);
    if (index === -1) return;
    const [pending] = this.pending.splice(index, 1);
    this.settlePending(pending);
  }

  /** The fields and arrays of an answered transaction: counted down, and their saved values dropped when nothing is pending. */
  settlePending(pending) {
    for (const [object, fields] of pending.fields) {
      for (const field of fields) {
        const count = this.pendingCount(object, field);
        const record = this.world.meta(object, field);
        if (count === 0) {
          delete record.saving;
          delete record.saved;
          const saved = this.savedFields.get(object);
          if (saved) {
            saved.delete(field);
            if (saved.size === 0) this.savedFields.delete(object);
          }
        } else {
          record.saving = count;
        }
      }
    }
    for (const array of pending.arrays) {
      if (this.pending.some((other) => other.arrays.has(array))) {
        this.rebuildArray(array);
        continue;
      }
      const saved = this.savedArrays.get(array);
      this.savedArrays.delete(array);
      if (saved !== undefined) array.splice(0, array.length, ...saved);
    }
  }

  /** A refusal: the transaction's writes are taken back (protocol section 7.4). */
  refusedTransaction(message) {
    const index = this.pending.findIndex((pending) => pending.message.tx === message.tx);
    if (index === -1) return;
    const pending = this.pending[index];
    for (const entry of message.current || []) {
      const object = this.objects.get(entry.id);
      if (object === undefined) continue;
      for (const [key, value] of Object.entries(entry)) {
        if (key === "id" || key === "$elements") continue;
        const field = unescapeKey(key);
        const decoded = isAbsent(value) ? undefined : this.decode(value);
        const saved = this.savedFields.get(object);
        if (saved && saved.has(field)) saved.set(field, decoded);
      }
      if (entry.$elements && this.savedArrays.has(object)) this.savedArrays.set(object, entry.$elements.map((item) => this.decode(item)));
    }
    this.pending.splice(index, 1);
    // Each field returns to what a later pending transaction wrote, or to its saved value.
    for (const [object, fields] of pending.fields) {
      for (const field of fields) {
        const later = [...this.pending].reverse().find((other) => other.fields.has(object) && other.fields.get(object).has(field));
        const value = later !== undefined ? this.lastWritten(object, field, later) : this.savedFields.get(object).get(field);
        if (value === undefined) delete object[field];
        else object[field] = value;
      }
    }
    // Objects that became shared only through it are local again.
    for (const object of pending.created) {
      const temp = this.tempOf.get(object);
      this.tempOf.delete(object);
      this.temps.delete(temp);
    }
    this.settlePending(pending);
    if (message.at && message.at.id !== undefined && message.at.field !== undefined) {
      const object = this.objects.get(message.at.id);
      if (object !== undefined) this.world.meta(object, message.at.field).error = message.reason;
    }
    this.refusals.push({ tx: message.tx, reason: message.reason, at: message.at });
  }

  /*------------------------------------------------------------------
   *  For tests and diagnosis
   *-----------------------------------------------------------------*/

  /** An object's record, as the server would send it: for comparing with the server's. */
  recordOf(object) {
    const name = this.model.classNameOf(object);
    const id = this.idOf(object);
    return this.world.withoutRecording(() => {
      if (name === ARRAY_CLASS) return { $class: ARRAY_CLASS, $version: 0, $elements: [...object].map((item) => this.encode(item)) };
      const record = { $class: name, $version: name === OBJECT_CLASS ? 0 : this.model.classByName(name).version };
      if (object instanceof this.SessionClass) record.$class = "Fountain.Session";
      for (const key of Object.keys(object)) {
        const value = object[key];
        if (value !== undefined) record[escapeKey(key)] = this.encode(value);
      }
      return record;
    });
  }

  /** The records of what the client holds, by identity. */
  view() {
    const view = new Map();
    for (const id of this.held) view.set(id, this.recordOf(this.objects.get(id)));
    return view;
  }
}
