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
 * It depends on @liquefy/reactive and Deepwell's data model only, and runs in a browser.
 */

import { newWorld } from "@liquefy/reactive";
import { createDataModel } from "@liquefy/deepwell/dataModel";

const PROTOCOL = 1;
// How many identities a message lists of what a client that connects again holds (protocol section 11.1)
const RESUME_PART = 10000;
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

/** The key of an array's own changes, where a field's name is the key of a field's. */
const ARRAY = Symbol("array");

/** The writes of a transaction, or of several put together: by object, its fields and its array changes. */
function newBuffer() {
  return { order: [], entries: new Map() };
}

function bufferEntry(buffer, object) {
  let entry = buffer.entries.get(object);
  if (entry === undefined) {
    entry = { set: new Map(), deleted: new Set(), before: new Map(), ops: [], elementsBefore: null };
    buffer.entries.set(object, entry);
    buffer.order.push(object);
  }
  return entry;
}

/** Puts a field's write in a buffer. `earlier`: it was made before what the buffer has, which stands. */
function putField(buffer, object, field, source, earlier = false) {
  const entry = bufferEntry(buffer, object);
  const has = entry.set.has(field) || entry.deleted.has(field);
  if (earlier || !entry.before.has(field)) entry.before.set(field, source.before.get(field));
  if (has && earlier) return;
  if (source.set.has(field)) {
    entry.set.set(field, source.set.get(field));
    entry.deleted.delete(field);
  } else {
    entry.deleted.add(field);
    entry.set.delete(field);
  }
}

/** Puts an array's changes in a buffer, after those it has, or before them. */
function putOps(buffer, object, source, earlier = false) {
  const entry = bufferEntry(buffer, object);
  if (earlier) {
    entry.ops = [...source.ops, ...entry.ops];
    entry.elementsBefore = source.elementsBefore;
  } else {
    entry.ops.push(...source.ops);
    if (entry.elementsBefore === null) entry.elementsBefore = source.elementsBefore;
  }
}

/** Takes a field's write, or an array's changes, out of a buffer. */
function takeKey(buffer, object, key) {
  const entry = buffer.entries.get(object);
  if (entry === undefined) return;
  if (key === ARRAY) {
    entry.ops = [];
    entry.elementsBefore = null;
  } else {
    entry.set.delete(key);
    entry.deleted.delete(key);
    entry.before.delete(key);
  }
  if (entry.set.size === 0 && entry.deleted.size === 0 && entry.ops.length === 0) {
    buffer.entries.delete(object);
    buffer.order.splice(buffer.order.indexOf(object), 1);
  }
}

export function createClientStore(options) {
  return new ClientStore(options);
}

export class ClientStore {
  constructor({ code = null, client = randomId(), token = null, recover = null, onReload = null, world = null, blobs = "/fountain/blob" } = {}) {
    this.code = code;
    this.blobs = blobs; // where the server serves the bytes of blobs (`serveBlobs` of @liquefy/fountain/http)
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
    // The server as its clients see it: running, or in maintenance (maintenance.md M4).
    class ClientSystem extends this.model.Synchronized {}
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
    this.model.registerClass(ClientSystem, { name: "Fountain.System" });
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
    // A blob (Deepwell's blobs.js), as a client sees it: its type, its size and its hash. Its
    // bytes are not sent: `blobUrl` says where they are. An application's blob classes extend it.
    class Blob extends this.model.Synchronized {
      canWrite() { return false; }
    }
    this.model.registerClass(Blob, { name: "Deepwell.Blob" });
    this.Blob = Blob;
    this.User = User;
    this.SessionClass = ClientSession;
    this.Connection = ClientConnection;
    this.Presence = Presence;

    this.objects = new Map(); // identity → object: held, or a stub (one instance per identity, O4)
    this.held = new Set(); // identities whose fields are present
    this.stubClasses = new Map(); // identity → class name, for stubs
    this.unknownClasses = new WeakMap(); // object → the name of its class on the server, which this store does not have
    this.temps = new Map(); // temporary identity → object made here, not yet named by the server
    this.tempOf = new WeakMap(); // object → its temporary identity
    this.sharedTimes = new WeakMap(); // object → how many times it has been made shared
    this.subscriptions = new Map(); // number → { selector, start, members, action, answered }
    this.memberships = new Map(); // identity → how many subscriptions hold it, kept as members join and leave
    this.unsettled = new Set(); // identities whose count, or whose being held, changed since membership was last settled
    this.awaiting = new Set(); // identities of members announced, whose records are still to come (whitepaper 8.18)
    // { message, buffer, fields: Map(object → Set(field)), arrays: Set(array), created: [object] }.
    // `unsent`: not sent, and not to be until the application says: the draft of a
    // subscription that sends explicitly (`sub`), or what a gated refusal left (`kept`).
    this.pending = [];
    this.marks = new Map(); // object → Set(field, or ARRAY): what is out of sync (whitepaper 3.10)
    this.changedSaved = null; // while a message is applied: the saved values it changed
    this.refusalCount = 0; // how many of its transactions the client has been told were refused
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
    // The commit each array brought up to date while subscriptions are being resumed is as of,
    // by identity: later than lastCommit, which waits for them all (protocol section 11.1).
    this.arrayCommits = new Map();
    this.resumePart = RESUME_PART;
    this.messageCommit = 0; // that of the message being applied
    this.lockStates = new Map(); // identity → "mine" or "other": what is locked of what this client holds (whitepaper 3.12)
    this.releasedMeanwhile = new Set(); // subscriptions released after hello went out with them, before welcome
    this.helloSubs = new Set(); // the subscriptions the last hello took up
    this.errors = []; // what could not be applied, such as an unknown class (data model C4)
    this.refusals = []; // { tx, reason, at }: the client's refused transactions
    this.removeTransactionEndListener = this.world.onTransactionEnd(() => this.transactionEnded());
    this.recovered = null; // what the application kept across a reload, from saveState(local)
    this.database = null; // the identity of the server's database, from welcome
    this.otherDatabase = false; // the server's database is not the one this store knew: what it has is not to be kept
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
    // Told to reload because the database is another, or an earlier copy of the one it knew
    // (restored from a backup): its subscriptions, transactions and commit name objects of that
    // one, and are dropped. The application's own state is kept; ids in it may mean other objects.
    if (this.otherDatabase) {
      return JSON.parse(JSON.stringify({ format: 1, client: this.client, token: this.token, generation: this.generation, database: this.database, lastCommit: 0, nextTx: this.nextTx, nextSub: this.nextSub, refusals: 0, subscriptions: [], pending: [], local }));
    }
    return JSON.parse(JSON.stringify({
      format: 1,
      client: this.client,
      token: this.token,
      generation: this.generation,
      database: this.database,
      lastCommit: this.lastCommit,
      nextTx: this.nextTx,
      nextSub: this.nextSub,
      refusals: this.refusalCount,
      // A subscription released is not taken up by the new page, whether or not its answer came.
      subscriptions: [...this.subscriptions.values()].filter((subscription) => !subscription.released).map((subscription) => this.subscriptionForm(subscription)),
      // What is not sent, a draft or what a gated refusal left, is not kept across a reload.
      pending: this.pending.filter((pending) => !pending.unsent).map((pending) => this.withoutVolatile(pending.message)).filter((message) => message.writes.length > 0 || message.create.length > 0),
      local,
    }));
  }

  /** A transaction without what concerns volatile objects, which are gone with the connection. */
  withoutVolatile(message) {
    const isPresenceClass = (name) => {
      const entry = this.model.findClass(name);
      return entry !== undefined && entry.Class.prototype instanceof this.Presence;
    };
    const dropped = new Set((message.create || []).filter((record) => isPresenceClass(record.$class)).map((record) => record.$temp));
    return {
      ...message,
      create: (message.create || []).filter((record) => !dropped.has(record.$temp)),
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
    this.database = typeof(state.database) === "string" ? state.database : null;
    this.lastCommit = state.lastCommit || 0;
    this.nextTx = state.nextTx || 1;
    this.nextSub = state.nextSub || 1;
    this.refusalCount = state.refusals || 0;
    for (const { sub, selector, start, lock = null, options = null } of state.subscriptions || []) {
      this.subscriptions.set(sub, this.newSubscription({ sub, selector, start, action: null, recovered: true, lock, gated: Boolean(options && options.gated), explicit: Boolean(options && options.send === "explicit") }));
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
      // As any value from the server: a field this page has written since, and not yet had
      // confirmed, keeps its local value, and the recovered one is its saved value (A1). The
      // server applied the recovered transaction first, and this page's write after it.
      const saved = this.savedFields.get(object);
      const apply = (key, value) => {
        if (saved && saved.has(key)) {
          this.setSaved(object, key, value);
          this.noteSaved(object, key);
        } else if (value === undefined) delete object[key];
        else object[key] = value;
      };
      for (const key of write.delete || []) apply(unescapeKey(key), undefined);
      for (const [key, value] of Object.entries(write.set || {})) apply(unescapeKey(key), this.decode(value));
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

  /**
   * The server as it says it is, once the connection's object has arrived: `state` ("running" or
   * "maintenance"), `reason`, `phase`, `progress`, `by` and `since` (maintenance.md M4).
   * Observable. Null before, and from a server that has none.
   */
  get system() {
    const connection = this.connection;
    const system = connection === null || connection === undefined ? undefined : connection.system;
    return system === undefined || system === null ? null : system;
  }

  /**
   * The server's maintenance, as this client is concerned: null while it runs, or
   * `{ reason, phase, progress, by, since, mine }`, where `mine` says this client's session
   * started it, and its messages are taken up; others' wait until it ends (maintenance.md).
   * Observable: what an application shows over everything while it lasts.
   */
  get maintenance() {
    const system = this.system;
    if (system === null || system.state !== "maintenance") return null;
    const session = this.session;
    const mine = session !== null && system.session !== null && system.session !== undefined && this.model.identityOf(session) === system.session;
    return { reason: system.reason ?? null, phase: system.phase ?? null, progress: system.progress ?? null, by: system.by ?? null, since: system.since ?? null, mine };
  }

  /** This connection's object, with its list of presence objects, once it has arrived: observable. */
  get connection() { return this.live.connection; }
  set connection(connection) { if (this.live.connection !== connection) this.live.connection = connection; }

  registerClasses(classes) {
    this.model.registerClasses(classes);
  }

  /**
   * The URL of a blob's bytes, or null while the blob has not arrived: for an `<img src>`, a
   * link, or a `fetch`. It names the blob and its content, which never changes, so a browser
   * keeps what it has fetched, and does not ask again. The server answers it with `serveBlobs`,
   * by the sign-in of the session cookie.
   */
  blobUrl(blob) {
    if (!(blob instanceof this.Blob) || this.isStub(blob)) return null;
    const id = this.model.identityOf(blob);
    return id === undefined || typeof(blob.hash) !== "string" ? null : this.blobs + "/" + id + "/" + blob.hash;
  }

  /**
   * A blob's bytes, fetched from the server: a promise of a Uint8Array, or of null if the blob
   * has not arrived or the server does not give it. Where a URL will not do. It is signed in by
   * the session cookie, and by the store's token if it keeps one.
   */
  async blobBytes(blob) {
    const url = this.blobUrl(blob);
    if (url === null) return null;
    const headers = typeof(this.token) === "string" && this.token !== "" ? { Authorization: "Bearer " + this.token } : {};
    const response = await fetch(url, { credentials: "same-origin", headers });
    return response.ok ? new Uint8Array(await response.arrayBuffer()) : null;
  }

  /** A blob's bytes as text, read as UTF-8: a promise of a string, or of null (see `blobBytes`). */
  async blobText(blob) {
    const bytes = await this.blobBytes(blob);
    return bytes === null ? null : new TextDecoder().decode(bytes);
  }

  /** The classes this client has, for `hello`: every registered class, but its session's and its connection's. */
  signature() {
    return this.model.classesSignature().split(",").filter((entry) => entry !== "" && !entry.startsWith("Fountain.Session:") && !entry.startsWith("Fountain.Connection:") && !entry.startsWith("Fountain.System:")).join(",");
  }

  /*------------------------------------------------------------------
   *  The connection (protocol sections 4 and 11)
   *-----------------------------------------------------------------*/

  connect(send) {
    this.send = send;
    this.open = false;
    this.releasedMeanwhile.clear();
    this.closedWith = null;
    // A subscription released whose answer the lost connection did not bring is gone with it on
    // the server: it is not taken up again, and leaves here.
    const released = [...this.subscriptions.values()].filter((subscription) => subscription.released);
    if (released.length > 0) {
      // What leaves is the store's doing, not the application's: no write is sent of it.
      this.applyingDo(() => {
        for (const subscription of released) {
          this.dropSubscription(subscription.sub);
          this.resuming.delete(subscription.sub);
        }
        this.settleMembership();
      });
    }
    // What hello takes up: the server answers each, after welcome. One made later is sent then.
    this.helloSubs = new Set(this.subscriptions.keys());
    const hello = { type: "hello", protocol: PROTOCOL, code: this.code, classes: this.signature(), client: this.client };
    if (this.token !== null) hello.token = this.token;
    if (this.database !== null) hello.database = this.database;
    const parts = [];
    if (this.subscriptions.size > 0 || this.held.size > 0) {
      const held = [...this.held].filter((id) => !isVolatileId(id));
      const stubs = [...this.objects.keys()].filter((id) => !this.held.has(id) && !isVolatileId(id));
      // Many are listed in messages of their own, after hello: in one, a client that holds tens
      // of thousands of objects sent more than the server takes, and never connected again.
      if (held.length + stubs.length > this.resumePart) {
        while (held.length > 0) parts.push({ type: "resume", held: held.splice(0, this.resumePart), stubs: [] });
        while (stubs.length > 0) parts.push({ type: "resume", held: [], stubs: stubs.splice(0, this.resumePart) });
      }
      hello.resume = {
        gradual: true, // it takes its selections gradually, as new ones
        commit: this.lastCommit,
        subscriptions: [...this.subscriptions.values()].map((subscription) => this.subscriptionForm(subscription)),
        held,
        stubs,
        // Its transactions not yet answered: those the server applied are answered before the
        // selections, which may hold records of what they made (protocol R2).
        pending: this.pending.filter((pending) => !pending.unsent && typeof(pending.message.tx) === "string").map((pending) => pending.message.tx),
      };
      // How many of its refusals it has been told of: a server that restarted numbers those it
      // answers now after them (protocol section 7.3).
      if (this.refusalCount > 0) hello.resume.refusals = this.refusalCount;
    }
    if (parts.length > 0) hello.resume.parts = parts.length;
    send(hello);
    for (const part of parts) if (this.send === send) send(part);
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
    // `{ gated: true }`, and `send: "explicit"` for a draft (whitepaper 3.10). A draft is gated.
    const send = options !== null && options.send !== undefined ? options.send : "immediate";
    if (send !== "immediate" && send !== "explicit") throw new Error("A subscription sends \"immediate\" or \"explicit\".");
    const explicit = send === "explicit";
    const gated = explicit || (options !== null && options.gated === true);
    const id = this.model.identityOf(start);
    if (id === undefined) throw new Error("A subscription starts from an object the server has named.");
    // The same subscription, taken up across a reload, is the one asked for (code-versions.md V4).
    for (const recovered of this.subscriptions.values()) {
      if (!recovered.recovered || recovered.adopted || recovered.selector !== selector || recovered.start !== id || recovered.lock !== lock || recovered.gated !== gated || recovered.explicit !== explicit) continue;
      recovered.adopted = true;
      recovered.action = action;
      if (recovered.answered && !recovered.selecting && recovered.waiting === 0 && action !== null && !recovered.acted) {
        recovered.acted = true;
        action(recovered);
      }
      return recovered;
    }
    const sub = this.nextSub++;
    const subscription = this.newSubscription({ sub, selector, start: id, action, lock, gated, explicit });
    this.subscriptions.set(sub, subscription);
    this.markLoading(start);
    if (this.open) this.send({ type: "subscribe", ...this.subscriptionForm(subscription) });
    return subscription;
  }

  /** A subscription as the server is told of it, and as it is kept across a reload. */
  subscriptionForm({ sub, selector, start, lock, gated, explicit }) {
    const form = { sub, selector, start };
    if (lock !== null) form.lock = lock;
    if (gated) form.options = explicit ? { gated: true, send: "explicit" } : { gated: true };
    return form;
  }

  /**
   * Ends a subscription. Connected, the server is told, and its answer says what left; if the
   * connection is lost first, the subscription is not taken up again. Not connected, nothing
   * would answer: the subscription ends here at once, and is not taken up when the connection
   * is back. If hello has gone out with it already, the server takes it up all the same: its
   * selection is taken, since it may bring records that other subscriptions hold, and the
   * server is told once it has welcomed.
   */
  unsubscribe(sub) {
    const subscription = this.subscriptions.get(sub);
    if (subscription === undefined) return;
    if (this.open) {
      subscription.released = true;
      this.send({ type: "unsubscribe", sub });
      return;
    }
    if (this.send !== null && this.helloSubs.has(sub)) {
      subscription.released = true;
      this.releasedMeanwhile.add(sub);
      return;
    }
    this.applyingDo(() => {
      this.dropSubscription(sub);
      this.resuming.delete(sub);
      this.settleMembership();
    });
  }

  /**
   * A subscription: its members, and, observable, how far its selection has arrived (whitepaper
   * 8.18). A large selection arrives gradually: its members are named at once, and their records
   * follow. `progress.whole` says whether every member has arrived, `progress.arrived` and
   * `progress.total` how many of how many; the action runs when it is whole.
   */
  newSubscription({ sub, selector, start, action, recovered = false, lock = null, gated = false, explicit = false }) {
    const subscription = {
      sub, selector, start, members: new Set(), action, answered: false,
      lock, // "write" for a locked subscription: what it asks for
      gated, // its writes succeed only against what their writer saw (whitepaper 3.10)
      explicit, // its writes are a draft, sent when the application says
      send: () => this.sendDraft(subscription),
      pull: () => this.pull(subscription),
      force: () => this.force(subscription),
      waiting: 0, // members announced whose records have not arrived
      selecting: false, // the server is still computing the selection: more members are to come
      confirmed: null, // while it is resumed gradually: the members the server has named so far
      // `locked`: whether the lock is had, observable; `refused`: why the server would not have
      // the subscription ("locked": another client has something of it locked), or null.
      // `outOfSync`: how many of its fields and arrays are out of sync; `unsent`: whether it has a
      // draft that is not sent.
      progress: this.world.observable({ whole: false, arrived: 0, total: 0, locked: false, refused: null, outOfSync: 0, unsent: false }),
      release: () => this.unsubscribe(sub),
    };
    if (recovered) subscription.recovered = true;
    return subscription;
  }

  /** Calls a remote method of the session. Returns a promise of its result (protocol section 9). */
  call(method, args = []) {
    const encoded = args.map((arg) => this.model.encodeValue(arg, {
      holder: "A call's argument",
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
      if (name === ARRAY_CLASS) return { $temp: this.tempOf.get(object), $class: ARRAY_CLASS, $version: 0, $elements: [...object].map((item) => this.encode(item)) };
      const record = { $temp: this.tempOf.get(object), $class: name, $version: name === OBJECT_CLASS ? 0 : this.model.classByName(name).version };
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

  /**
   * At the end of a transaction that changed shared objects: one message (protocol section 7.1).
   * What it wrote to an object of a subscription that sends explicitly joins that subscription's
   * draft instead, and what it wrote to a field that is out of sync stays with what is kept of
   * that field, unsent (whitepaper 3.10).
   */
  transactionEnded() {
    if (this.buffer === null) return;
    const buffer = this.buffer;
    this.buffer = null;
    const immediate = newBuffer();
    const unsent = new Set();
    const anyUnsent = this.pending.some((pending) => pending.unsent) || [...this.subscriptions.values()].some((subscription) => subscription.explicit);
    for (const object of buffer.order) {
      const source = buffer.entries.get(object);
      let home; // where this object's writes go when nothing unsent has them: a draft, or null for at once
      const to = (key) => {
        if (!anyUnsent) return immediate;
        let entry = this.unsentWith(object, key);
        if (entry === null) {
          if (home === undefined) {
            home = this.unsentCreating(object);
            const explicit = home === null && this.model.identityOf(object) !== undefined ? this.explicitOf(this.idOf(object)) : null;
            if (explicit !== null) home = this.draftOf(explicit);
          }
          entry = home;
        }
        if (entry === null) return immediate;
        unsent.add(entry);
        return entry.buffer;
      };
      for (const field of [...source.set.keys(), ...source.deleted]) putField(to(field), object, field, source);
      if (source.ops.length > 0) putOps(to(ARRAY), object, source);
    }
    for (const entry of unsent) this.compose(entry);
    if (immediate.order.length > 0) {
      const entry = this.newEntry(immediate);
      entry.message.tx = this.client + "." + this.nextTx++;
      this.pending.push(entry);
      this.compose(entry);
      if (entry.message.writes.length === 0 && entry.message.create.length === 0) this.pending.pop();
      else if (this.open) this.send(entry.message);
    }
    if (unsent.size > 0) this.settleGated();
  }

  /**
   * The counter up to which every transaction of this client has been answered: before the
   * first that was sent, or numbered, and not answered. The server forgets their records once
   * told (protocol section 10).
   */
  answeredUpTo() {
    let first = this.nextTx;
    for (const pending of this.pending) {
      if (pending.unsent || typeof(pending.message.tx) !== "string") continue;
      first = Math.min(first, Number(pending.message.tx.slice(this.client.length + 1)));
    }
    return first - 1;
  }

  newEntry(buffer = newBuffer()) {
    return { message: { type: "transaction", tx: null, base: this.lastCommit, create: [], writes: [] }, buffer, fields: new Map(), arrays: new Set(), created: [], unsent: false, kept: false, sub: null, bases: null, arrayBases: new Map() };
  }

  /**
   * Makes a pending entry's message from its writes, and counts its fields and arrays as
   * pending. Local objects that its writes refer to become shared. A gated write carries the
   * value it replaced (`was`, protocol G1): what the field held before the transaction, or, for
   * a draft that is sent and for what is forced, the value the server is known to have.
   */
  compose(entry) {
    const { buffer, message } = entry;
    for (const object of [...buffer.order]) {
      if (!this.isShared(object)) {
        // Made by a transaction that was refused, and local again: nothing is sent of it.
        buffer.entries.delete(object);
        buffer.order.splice(buffer.order.indexOf(object), 1);
        continue;
      }
      const source = buffer.entries.get(object);
      for (const value of source.set.values()) for (const referred of this.referencesIn(value)) this.share(referred, entry.created);
      for (const op of source.ops) for (const added of op.added) for (const referred of this.referencesIn(added)) this.share(referred, entry.created);
    }
    message.create = entry.created.map((object) => this.createRecord(object));
    message.writes = [];
    if (!entry.unsent && this.refusalCount > 0) message.refusals = this.refusalCount;
    if (!entry.unsent) {
      const answered = this.answeredUpTo();
      if (answered > 0) message.answered = answered;
      else delete message.answered;
    }
    const fromSaved = entry.bases === "saved";
    for (const object of buffer.order) {
      const source = buffer.entries.get(object);
      const id = this.idOf(object);
      const gated = !entry.unsent && this.model.identityOf(object) !== undefined && (fromSaved || this.gatedOf(id));
      const wasOf = (fields) => {
        const was = {};
        for (const field of fields) was[escapeKey(field)] = this.encodeWas(fromSaved ? this.baseValue(object, field, entry) : source.before.get(field));
        return was;
      };
      if (source.set.size > 0) {
        const set = {};
        for (const [field, value] of source.set) set[escapeKey(field)] = this.encode(value);
        message.writes.push(gated ? { id, set, was: wasOf(source.set.keys()) } : { id, set });
      }
      if (source.deleted.size > 0) message.writes.push(gated ? { id, delete: [...source.deleted].map(escapeKey), was: wasOf(source.deleted) } : { id, delete: [...source.deleted].map(escapeKey) });
      for (const field of [...source.set.keys(), ...source.deleted]) this.notePending(object, field, source.before.get(field), entry);
      if (source.ops.length > 0) {
        this.notePendingArray(object, source.elementsBefore, entry);
        const copy = [...source.elementsBefore];
        const anchored = this.isAnchored([source.elementsBefore, this.world.withoutRecording(() => [...object]), ...source.ops.map((op) => op.added)]);
        // The commit the array was as of, when that is later than the transaction's base: found
        // the first time, as the message may be made again.
        if (!entry.arrayBases.has(object)) entry.arrayBases.set(object, this.arrayCommits.get(id));
        const base = entry.arrayBases.get(object);
        const push = (write) => {
          if (base !== undefined && base > message.base) write.base = base;
          message.writes.push(gated ? { ...write, gated: true } : write);
        };
        for (const op of source.ops) {
          copy.splice(op.index, op.removed.length, ...op.added);
          if (!anchored) {
            push({ id, splice: { at: op.index, remove: op.removed.length, insert: op.added.map((item) => this.encode(item)) } });
            continue;
          }
          for (const removed of op.removed) push({ id, remove: { element: this.idOf(removed), at: op.index } });
          if (op.added.length > 0) {
            const after = op.index > 0 ? this.idOf(copy[op.index - 1]) : null;
            const nextItem = copy[op.index + op.added.length];
            push({ id, insert: { after, before: nextItem === undefined ? null : this.idOf(nextItem), at: op.index, elements: op.added.map((item) => this.encode(item)) } });
          }
        }
      }
    }
  }

  /** A value as a write says what it replaced: an absent field is said so, and what cannot be named matches nothing. */
  encodeWas(value) {
    if (value === undefined) return { $absent: true };
    try {
      return this.world.withoutRecording(() => this.encode(value));
    } catch (error) {
      return { $unknown: true };
    }
  }

  same(one, other) {
    return JSON.stringify(this.encodeWas(one)) === JSON.stringify(this.encodeWas(other));
  }

  /** What the server has in a field once everything sent is applied: what the last sent write gave it, or its saved value. */
  baseValue(object, field, except = null) {
    for (let index = this.pending.length - 1; index >= 0; index--) {
      const pending = this.pending[index];
      if (pending === except || pending.unsent) continue;
      if (pending.fields.has(object) && pending.fields.get(object).has(field)) return this.world.withoutRecording(() => this.lastWritten(object, field, pending));
    }
    const saved = this.savedFields.get(object);
    return saved !== undefined && saved.has(field) ? saved.get(field) : this.world.withoutRecording(() => object[field]);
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
      record.saved = saved.get(field);
      delete record.error;
      this.settleField(object, field);
    });
  }

  /**
   * A field's metadata, from what is pending for it: `saving`, how many sent transactions wrote
   * it; `draft`, whether a write to it is not sent; and nothing, with its saved value dropped,
   * when nothing is pending.
   */
  settleField(object, field) {
    let total = 0;
    let sent = 0;
    for (const pending of this.pending) {
      if (!pending.fields.has(object) || !pending.fields.get(object).has(field)) continue;
      total++;
      if (!pending.unsent) sent++;
    }
    const record = this.world.meta(object, field);
    if (total === 0) {
      delete record.saving;
      delete record.saved;
      delete record.draft;
      this.unmark(object, field);
      const saved = this.savedFields.get(object);
      if (saved) {
        saved.delete(field);
        if (saved.size === 0) this.savedFields.delete(object);
      }
      return;
    }
    if (sent > 0) record.saving = sent;
    else delete record.saving;
    if (total > sent) record.draft = true;
    else delete record.draft;
  }

  /*------------------------------------------------------------------
   *  Gated synchronization (whitepaper section 3.10, protocol section 7.5)
   *-----------------------------------------------------------------*/

  /** Whether an object is in a gated subscription. */
  gatedOf(id) {
    for (const subscription of this.subscriptions.values()) if (subscription.gated && subscription.members.has(id)) return true;
    return false;
  }

  /** The subscription that sends explicitly and holds an object, or null. */
  explicitOf(id) {
    for (const subscription of this.subscriptions.values()) if (subscription.explicit && subscription.members.has(id)) return subscription;
    return null;
  }

  /** The unsent entry that has a write to a field, or changes of an array (`ARRAY`). */
  unsentWith(object, key) {
    for (const pending of this.pending) {
      if (!pending.unsent) continue;
      if (key === ARRAY ? pending.arrays.has(object) : pending.fields.has(object) && pending.fields.get(object).has(key)) return pending;
    }
    return null;
  }

  /** The unsent entry that made an object shared. */
  unsentCreating(object) {
    if (!this.tempOf.has(object)) return null;
    for (const pending of this.pending) if (pending.unsent && pending.created.includes(object)) return pending;
    return null;
  }

  /** The draft of a subscription that sends explicitly: made when there is none, in the given place among what is pending. */
  draftOf(subscription, at = this.pending.length) {
    let draft = this.pending.find((pending) => pending.unsent && !pending.kept && pending.sub === subscription.sub);
    if (draft === undefined) {
      draft = this.newEntry();
      draft.unsent = true;
      draft.sub = subscription.sub;
      this.pending.splice(at, 0, draft);
    }
    return draft;
  }

  /** What gated refusals left, of subscriptions that send at once: writes kept as local values, unsent. */
  keptEntry(at = this.pending.length) {
    let kept = this.pending.find((pending) => pending.kept);
    if (kept === undefined) {
      kept = this.newEntry();
      kept.unsent = true;
      kept.kept = true;
      this.pending.splice(at, 0, kept);
    }
    return kept;
  }

  mark(object, key) {
    let keys = this.marks.get(object);
    if (keys === undefined) this.marks.set(object, keys = new Set());
    if (keys.has(key)) return;
    keys.add(key);
    this.applyingDo(() => {
      if (key !== ARRAY) this.world.meta(object, key).outOfSync = true;
      const sync = this.syncOf(object);
      if (sync && sync.outOfSync !== true) sync.outOfSync = true;
    });
  }

  unmark(object, key) {
    const keys = this.marks.get(object);
    if (keys === undefined || !keys.delete(key)) return;
    this.applyingDo(() => {
      if (key !== ARRAY) delete this.world.meta(object, key).outOfSync;
      if (keys.size > 0) return;
      this.marks.delete(object);
      const sync = this.syncOf(object);
      if (sync && sync.outOfSync !== false) sync.outOfSync = false;
    });
  }

  /**
   * An unsent entry's message again, after writes were taken out of it: what it made shared is
   * local again, and shared anew by what still refers to it. An entry with nothing left is gone.
   */
  recompose(entry) {
    for (const object of entry.created) {
      const temp = this.tempOf.get(object);
      this.tempOf.delete(object);
      this.temps.delete(temp);
    }
    entry.created = [];
    entry.fields = new Map();
    entry.arrays = new Set();
    if (entry.buffer.order.length > 0) this.compose(entry);
    if (entry.buffer.order.length === 0) {
      const index = this.pending.indexOf(entry);
      if (index !== -1) this.pending.splice(index, 1);
    }
  }

  /**
   * Takes a field's write, or an array's changes, out of an unsent entry. `restore`: the field
   * returns to what the server has, or will have when what is sent is applied.
   */
  dropPiece(entry, object, key, restore) {
    takeKey(entry.buffer, object, key);
    this.recompose(entry);
    this.unmark(object, key);
    if (key === ARRAY) {
      if (this.pending.some((pending) => pending.arrays.has(object))) {
        this.rebuildArray(object);
        return;
      }
      const saved = this.savedArrays.get(object);
      this.savedArrays.delete(object);
      if (restore && saved !== undefined) object.splice(0, object.length, ...saved);
      return;
    }
    if (restore) {
      const value = this.baseValue(object, key);
      if (value === undefined) delete object[key];
      else object[key] = value;
    }
    this.settleField(object, key);
  }

  /** What is out of sync, of an object, of one of its fields, or of everything a subscription holds: [object, key] pairs. */
  marksOf(target, field = null) {
    const found = [];
    if (target !== null && typeof(target) === "object" && target.members instanceof Set && this.subscriptions.get(target.sub) === target) {
      for (const [object, keys] of this.marks) if (target.members.has(this.idOf(object))) for (const key of keys) found.push([object, key]);
      return found;
    }
    const keys = this.marks.get(target);
    if (keys === undefined) return found;
    if (field === null) for (const key of keys) found.push([target, key]);
    else if (keys.has(field)) found.push([target, field]);
    return found;
  }

  /** What is out of sync: `{ object, field }` for each field, with `field` null for an array. Of a subscription, or of everything. */
  outOfSync(subscription = null) {
    const found = [];
    for (const [object, keys] of this.marks) {
      if (subscription !== null && !subscription.members.has(this.idOf(object))) continue;
      for (const key of keys) found.push({ object, field: key === ARRAY ? null : key });
    }
    return found;
  }

  /**
   * Pull (G3): the local value is given up for the server's. Of a field, `pull(object, field)`;
   * of everything out of sync in an object or an array, `pull(object)`; or in a subscription,
   * `pull(subscription)`. Returns how many were resolved.
   */
  pull(target, field = null) {
    return this.resolve(target, field, true);
  }

  /**
   * Force (G3): the local value is to be written over the server's, knowingly. Where writes are
   * sent at once it is sent now, in a new transaction that says the server's current value is the
   * one it replaces; in a draft it is no longer out of sync, and goes with the draft.
   */
  force(target, field = null) {
    return this.resolve(target, field, false);
  }

  resolve(target, field, pull) {
    const keys = this.marksOf(target, field);
    if (keys.length === 0) return 0;
    this.applyingDo(() => this.world.transaction(() => {
      const forced = newBuffer();
      const changed = new Set();
      for (const [object, key] of keys) {
        const entry = this.unsentWith(object, key);
        if (entry === null) {
          this.unmark(object, key);
          continue;
        }
        if (pull) {
          this.dropPiece(entry, object, key, true);
          continue;
        }
        this.unmark(object, key);
        const source = entry.buffer.entries.get(object);
        if (key === ARRAY) {
          // The array as it is here replaces the array as the server has it.
          const saved = [...(this.savedArrays.get(object) || [])];
          source.ops = [{ index: 0, removed: saved, added: this.world.withoutRecording(() => [...object]) }];
          source.elementsBefore = saved;
        }
        if (entry.kept) {
          if (key === ARRAY) putOps(forced, object, source);
          else putField(forced, object, key, source);
          takeKey(entry.buffer, object, key);
        }
        changed.add(entry);
      }
      for (const entry of changed) this.recompose(entry);
      if (forced.order.length > 0) {
        const entry = this.newEntry(forced);
        entry.bases = "saved";
        entry.message.tx = this.client + "." + this.nextTx++;
        this.pending.push(entry);
        this.compose(entry);
        if (this.open) this.send(entry.message);
      }
    }));
    this.settleGated();
    return keys.length;
  }

  /**
   * Sends a subscription's draft, as one transaction that says of each field which value it
   * replaces: the server's, as this client knows it. Nothing is sent, and false returned, while
   * something in the draft is out of sync: that is pulled or forced first.
   */
  sendDraft(subscription) {
    const draft = this.pending.find((pending) => pending.unsent && !pending.kept && pending.sub === subscription.sub);
    if (draft === undefined) return true;
    for (const [object, fields] of draft.fields) for (const field of fields) if (this.marks.has(object) && this.marks.get(object).has(field)) return false;
    for (const array of draft.arrays) if (this.marks.has(array)) return false;
    this.pending.splice(this.pending.indexOf(draft), 1);
    this.pending.push(draft);
    draft.unsent = false;
    draft.bases = "saved";
    draft.message.tx = this.client + "." + this.nextTx++;
    draft.message.base = this.lastCommit;
    draft.arrayBases.clear();
    this.applyingDo(() => {
      this.compose(draft);
      for (const [object, fields] of draft.fields) for (const field of fields) this.settleField(object, field);
    });
    if (this.open) this.send(draft.message);
    this.settleGated();
    return true;
  }

  /** Each subscription's progress says how much of it is out of sync, and whether it has a draft unsent. */
  settleGated() {
    for (const subscription of this.subscriptions.values()) {
      if (!subscription.gated) continue;
      let count = 0;
      for (const [object, keys] of this.marks) if (subscription.members.has(this.idOf(object))) count += keys.size;
      const unsent = this.pending.some((pending) => pending.unsent && !pending.kept && pending.sub === subscription.sub);
      if (subscription.progress.outOfSync !== count) subscription.progress.outOfSync = count;
      if (subscription.progress.unsent !== unsent) subscription.progress.unsent = unsent;
    }
  }

  /**
   * The incoming hold (G2): the server changed what this client has written and not sent. The
   * local value stands, and is out of sync; if the server's value has become the same, there is
   * nothing left to send. An array's unsent changes are applied again on what the server has.
   */
  settleHeld(changed) {
    for (const [object, key] of changed) {
      const entry = this.unsentWith(object, key);
      if (entry === null) continue;
      if (key === ARRAY) {
        this.mark(object, ARRAY);
        continue;
      }
      // What a sent transaction wrote there is answered first.
      if (this.pending.some((pending) => !pending.unsent && pending.fields.has(object) && pending.fields.get(object).has(key))) continue;
      const local = this.world.withoutRecording(() => object[key]);
      if (this.same(local, this.savedFields.get(object).get(key))) this.dropPiece(entry, object, key, false);
      else this.mark(object, key);
    }
    this.settleGated();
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
        this.changedSaved = [];
        try {
          this.handle(message);
        } finally {
          const arrays = this.rebuilding;
          this.rebuilding = null;
          for (const array of arrays) if (this.savedArrays.has(array)) this.rebuildArray(array);
          const changed = this.changedSaved;
          this.changedSaved = null;
          if (changed.length > 0) this.settleHeld(changed);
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
        if (subscription.answered && !subscription.selecting && subscription.waiting === 0 && subscription.action && !subscription.acted && !subscription.released) {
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

  /**
   * The client has what a commit says. Not while a subscription is being resumed: what it holds
   * is as of the commit it resumed from until the last resumed selection has come, and a client
   * that loses this connection meanwhile resumes from that commit again (protocol section 11.1).
   * Found by the full-stack simulation: a client cut off after `welcome` resumed from the
   * welcome's commit, and the server, taking it to have the changes up to it, did not send them.
   */
  advanceCommit(commit) {
    if (this.resuming.size > 0) return;
    this.lastCommit = Math.max(this.lastCommit, commit);
    this.arrayCommits.clear();
  }

  handle(message) {
    if (typeof(message.commit) === "number") this.messageCommit = message.commit;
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
        this.database = message.database === undefined ? null : message.database;
        this.methods = message.methods;
        for (const name of message.methods) {
          if (!(name in this.SessionClass.prototype)) {
            const store = this;
            this.SessionClass.prototype[name] = function (...args) { return store.call(name, args); };
          }
        }
        this.sessionId = message.session;
        // What hello took up is answered by the server; a subscription made after hello went out
        // was not sent, and is sent now, as a new one.
        const made = [];
        for (const [sub, subscription] of this.subscriptions) {
          subscription.answered = false;
          subscription.confirmed = null;
          if (this.helloSubs.has(sub)) this.resuming.add(sub);
          else made.push(subscription);
        }
        this.advanceCommit(message.commit);
        // Pending transactions are sent again, in order; the server takes up the resumed
        // subscriptions first, since they came with hello (protocol section 11.1).
        for (const pending of this.pending) if (!pending.unsent) this.send(pending.message);
        for (const subscription of made) this.send({ type: "subscribe", ...this.subscriptionForm(subscription) });
        for (const sub of this.releasedMeanwhile) this.send({ type: "unsubscribe", sub });
        this.releasedMeanwhile.clear();
        return;
      }
      case "reload":
      case "refused":
        if (message.tx !== undefined) return this.refusedTransaction(message);
        if (message.type === "reload" && message.reason === "database") {
          this.database = message.database;
          this.otherDatabase = true;
        }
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
        subscription.answered = true;
        subscription.progress.locked = message.lock === "write";
        subscription.selecting = message.selecting === true;
        if (subscription.selecting && this.resuming.has(message.sub)) {
          // Resumed gradually: what it had stays until the server has said all it has now.
          subscription.confirmed = new Set(message.members);
          for (const id of message.members) this.addMember(subscription, id);
        } else {
          this.setMembers(subscription, new Set(message.members));
          this.resuming.delete(message.sub);
        }
        for (const id of message.reclaimed || []) this.drop(id);
        this.advanceCommit(message.commit);
        this.settleMembership();
        if (this.lockStates.size > 0) this.settleLocks();
        return;
      }
      case "selected": {
        // The server has computed the selection whole: what is still to come are records.
        const subscription = this.subscriptions.get(message.sub);
        if (subscription === undefined) return;
        subscription.selecting = false;
        if (subscription.confirmed === null) return;
        // A subscription resumed: what the server did not name has left it.
        this.setMembers(subscription, subscription.confirmed);
        subscription.confirmed = null;
        this.resuming.delete(message.sub);
        this.advanceCommit(message.commit);
        this.settleMembership();
        if (this.lockStates.size > 0) this.settleLocks();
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
          if (subscription) for (const id of ids) {
            this.addMember(subscription, id);
            subscription.confirmed?.add(id);
          }
        }
        for (const [sub, ids] of Object.entries(message.left || {})) {
          const subscription = this.subscriptions.get(Number(sub));
          if (subscription) for (const id of ids) {
            this.removeMember(subscription, id);
            subscription.confirmed?.delete(id);
          }
        }
        for (const id of message.reclaimed || []) this.drop(id);
        if (message.tx !== undefined) this.confirmed(message);
        this.advanceCommit(message.commit);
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
        this.advanceCommit(message.commit);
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
      if (pending.unsent) continue;
      const message = pending.message;
      const dropped = new Set();
      for (const object of pending.created) if (isVolatile(object)) dropped.add(this.tempOf.get(object));
      pending.created = pending.created.filter((object) => !isVolatile(object));
      message.create = message.create.filter((record) => !dropped.has(record.$temp));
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
    let unknown = false;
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
      unknown = entry === null;
    }
    const object = this.model.adopt(target);
    if (unknown) this.unknownClasses.set(object, name);
    this.model.setIdentity(object, id);
    this.objects.set(id, object);
    this.world.meta(object).sync = this.world.observable({ loaded: "unloaded", subscriptions: 0, gated: false, locked: false, left: false, outOfSync: false });
    return object;
  }

  syncOf(object) {
    return this.world.meta(object).sync;
  }

  /**
   * The name of an object's class as the server has it: "Object" or "Array" for a part, and the
   * name of a class this store does not have for an object of one, which is made without a class
   * (data model C4). For a generic client, such as the inspector, that shows what it does not know.
   */
  classNameOf(object) {
    const unknown = this.unknownClasses.get(object);
    return unknown !== undefined ? unknown : this.model.classNameOf(object);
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
    for (const record of records) this.objectFor(record.$id, record.$class);
    for (const record of records) this.fill(this.objects.get(record.$id), record);
  }

  /** Puts a record's fields into its object: what has pending writes keeps its local value (A1). */
  fill(object, record) {
    const id = record.$id;
    if (Array.isArray(object)) {
      const elements = (record.$elements || []).map((item) => this.decode(item));
      if (this.resuming.size > 0) this.arrayCommits.set(id, this.messageCommit);
      if (this.savedArrays.has(object)) {
        this.savedArrays.set(object, elements);
        this.rebuildArray(object); // its pending changes, again on what the server has
        this.noteSaved(object, ARRAY);
      } else {
        object.splice(0, object.length, ...elements);
      }
      // Back, after it left every selection with changes pending: it is whole again.
      const sync = this.syncOf(object);
      if (sync && sync.left) sync.left = false;
    } else {
      const saved = this.savedFields.get(object);
      const fields = new Map();
      for (const key of Object.keys(record)) {
        if (key === "$id" || key === "$class" || key === "$version") continue;
        fields.set(unescapeKey(key), this.decode(record[key]));
      }
      for (const key of Object.keys(object)) {
        if (fields.has(key)) continue;
        if (saved && saved.has(key)) {
          this.setSaved(object, key, undefined);
          this.noteSaved(object, key);
        } else delete object[key];
      }
      for (const [key, value] of fields) {
        if (saved && saved.has(key)) {
          this.setSaved(object, key, value);
          this.noteSaved(object, key);
        } else object[key] = value;
      }
      // It left every selection while writes to it were pending, which took its fields away
      // (leaveHeld): a field with a pending write shows what the application wrote last, again.
      // Found by the full-stack simulation, where the field stayed missing once the write was
      // confirmed.
      const sync = this.syncOf(object);
      if (sync && sync.left) {
        for (const key of saved ? saved.keys() : []) {
          const later = [...this.pending].reverse().find((pending) => pending.fields.has(object) && pending.fields.get(object).has(key));
          if (later === undefined) continue;
          const value = this.lastWritten(object, key, later);
          if (value === undefined) delete object[key];
          else object[key] = value;
        }
        sync.left = false;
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

  /** The server changed the saved value of a field with pending writes, or an array with pending changes. */
  noteSaved(object, key) {
    if (this.changedSaved !== null) this.changedSaved.push([object, key]);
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
        if (this.resuming.size > 0) this.arrayCommits.set(change.id, this.messageCommit);
        const saved = this.savedArrays.get(object);
        const list = saved !== undefined ? saved : object;
        if (change.insert) list.splice(change.insert.at, 0, ...change.insert.elements.map((item) => this.decode(item)));
        else if (change.remove) list.splice(change.remove.at, change.remove.count);
        else list.splice(change.splice.at, change.splice.remove, ...change.splice.elements.map((item) => this.decode(item)));
        if (saved !== undefined) {
          this.rebuildArray(object);
          this.noteSaved(object, ARRAY);
        }
        continue;
      }
      const saved = this.savedFields.get(object);
      for (const key of change.delete || []) {
        const field = unescapeKey(key);
        if (saved && saved.has(field)) {
          this.setSaved(object, field, undefined);
          this.noteSaved(object, field);
        } else delete object[field];
      }
      for (const [key, value] of Object.entries(change.set || {})) {
        const field = unescapeKey(key);
        const decoded = this.decode(value);
        if (saved && saved.has(field)) {
          this.setSaved(object, field, decoded);
          this.noteSaved(object, field);
        } else object[field] = decoded;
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
        // An element made by a transaction that was refused names nothing any more: it is left
        // out, until the server refuses this one too (an array has no undefined elements, A2).
        if (write.splice) {
          const items = write.splice.insert.map((item) => this.decodeLocal(item)).filter((item) => item !== undefined);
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
          const items = write.insert.elements.map((item) => this.decodeLocal(item)).filter((item) => item !== undefined);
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
    const anyGated = [...this.subscriptions.values()].some((subscription) => subscription.gated);
    for (const id of ids) {
      if (isVolatileId(id)) continue;
      const object = this.objects.get(id);
      if (object === undefined) continue;
      const count = this.memberships.get(id) || 0;
      const sync = this.syncOf(object);
      if (sync && sync.subscriptions !== count) sync.subscriptions = count;
      const gated = anyGated && this.gatedOf(id);
      if (sync && sync.gated !== gated) sync.gated = gated;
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
    this.stubClasses.set(id, this.classNameOf(object));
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
      if (this.syncOf(object) === undefined) this.world.meta(object).sync = this.world.observable({ loaded: "loaded", subscriptions: 0, gated: false, locked: false, left: false, outOfSync: false });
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
    for (const [object, fields] of pending.fields) for (const field of fields) this.settleField(object, field);
    for (const array of pending.arrays) {
      if (this.pending.some((other) => other.arrays.has(array))) {
        if (!this.isStub(array)) this.rebuildArray(array);
        continue;
      }
      const saved = this.savedArrays.get(array);
      this.savedArrays.delete(array);
      // A stub stays empty: its elements come with its record if it comes back.
      if (saved !== undefined && !this.isStub(array)) array.splice(0, array.length, ...saved);
    }
    // What left with this transaction pending, and has nothing pending now, is a plain stub.
    for (const object of new Set([...pending.fields.keys(), ...pending.arrays])) {
      const sync = this.syncOf(object);
      if (!sync || !sync.left) continue;
      if (!this.pending.some((other) => other.fields.has(object) || other.arrays.has(object))) sync.left = false;
    }
  }

  /** Whether an object the server has named is a stub: in no selection, its fields gone (data model S5). */
  isStub(object) {
    const id = this.model.identityOf(object);
    return id !== undefined && this.objects.get(id) === object && !this.held.has(id);
  }

  /** A refusal: the transaction's writes are taken back (protocol section 7.4). */
  refusedTransaction(message) {
    this.applyRecords([], message.stubs);
    const index = this.pending.findIndex((pending) => !pending.unsent && pending.message.tx === message.tx);
    if (index === -1) return;
    this.refusalCount++;
    const pending = this.pending[index];
    for (const entry of message.current || []) {
      const object = this.objects.get(entry.$id);
      if (object === undefined) continue;
      for (const [key, value] of Object.entries(entry)) {
        if (key === "$id" || key === "$elements") continue;
        const field = unescapeKey(key);
        const decoded = isAbsent(value) ? undefined : this.decode(value);
        const saved = this.savedFields.get(object);
        if (saved && saved.has(field)) saved.set(field, decoded);
      }
      if (entry.$elements && this.savedArrays.has(object)) this.savedArrays.set(object, entry.$elements.map((item) => this.decode(item)));
    }
    this.pending.splice(index, 1);
    if (message.reason === "gated" && pending.buffer !== undefined) return this.keepRefused(pending, message, index);
    // Each field returns to what a later pending transaction wrote, or to its saved value.
    // An object that has left every selection is a stub, and stays one: its fields come with its
    // record if it comes back.
    for (const [object, fields] of pending.fields) {
      if (this.isStub(object)) continue;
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
    if (message.at && typeof(message.at.id) === "string" && typeof(message.at.field) === "string") {
      // At an object the server has named, or one this client made, by its temporary identity.
      const object = this.objects.get(message.at.id) ?? this.temps.get(message.at.id);
      if (object !== undefined) this.world.meta(object, message.at.field).error = message.reason;
    }
    this.refusals.push({ tx: message.tx, reason: message.reason, at: message.at });
  }

  /**
   * A gated refusal (protocol section 7.4): the transaction is no longer pending, and its
   * writes stay as local values, unsent: in the draft of the subscription that sent it, or in
   * what is kept of subscriptions that send at once. Every field whose local value differs from
   * the server's is out of sync, and so is every array it changed, until the application pulls
   * or forces it.
   */
  keepRefused(pending, message, index) {
    for (const object of pending.created) {
      const temp = this.tempOf.get(object);
      this.tempOf.delete(object);
      this.temps.delete(temp);
    }
    const homes = new Set();
    const pieces = [];
    for (const object of pending.buffer.order) {
      if (!this.isShared(object)) continue; // made by it: local again
      const source = pending.buffer.entries.get(object);
      const home = (key) => {
        let entry = this.unsentWith(object, key);
        if (entry === null) {
          const subscription = pending.sub === null ? undefined : this.subscriptions.get(pending.sub);
          entry = subscription !== undefined ? this.draftOf(subscription, Math.min(index, this.pending.length)) : this.keptEntry(Math.min(index, this.pending.length));
        }
        homes.add(entry);
        pieces.push([object, key]);
        return entry.buffer;
      };
      for (const field of [...source.set.keys(), ...source.deleted]) putField(home(field), object, field, source, true);
      if (source.ops.length > 0) putOps(home(ARRAY), object, source, true);
    }
    for (const entry of homes) this.recompose(entry);
    this.settlePending(pending);
    for (const [object, key] of pieces) {
      const entry = this.unsentWith(object, key);
      if (entry === null) continue;
      if (key === ARRAY) {
        this.mark(object, ARRAY);
        continue;
      }
      const local = this.world.withoutRecording(() => object[key]);
      if (this.same(local, this.baseValue(object, key))) this.dropPiece(entry, object, key, false);
      else this.mark(object, key);
    }
    this.refusals.push({ tx: message.tx, reason: message.reason, at: message.at });
    this.settleGated();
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
