/**
 * The server's side of the protocol: one connection per client, whatever carries its messages.
 * Specified in documents/protocol.md; what is implemented of it is listed in
 * documents/protocol-status.md.
 *
 *   const connection = fountain.connect((text) => socket.send(text), { text: true });
 *   socket.on("message", (text) => connection.receive(JSON.parse(text)));
 *   socket.on("close", () => connection.close());
 *
 * Messages are plain JSON values; values inside them are encoded as in the data model. Without
 * `text`, the connection gives them as values, for the transport to serialize.
 */

import { createHash } from "node:crypto";
import { model } from "@liquefy/deepwell";
import { recordReferences } from "./observation.js";
import { applyTransaction, appliedAnswer, noteStoredRefusal, createdIds, resolveTemps, ABSENT, ProtocolError, isTxOf, counterOf } from "./transactions.js";
import { isPart } from "./selections.js";

export const PROTOCOL = 1;

/** A client identity: letters, digits, "_" and "-", at most 64 of them, so that no dot is in it (section 2). */
export const CLIENT_IDENTITY = /^[A-Za-z0-9_-]{1,64}$/;

/** How many messages of a client wait while one of its calls is prepared, before the connection is closed. */
const MAX_WAITING = 1000;
/** How many messages of a client wait in its inbox for the scheduler, before the connection is closed (scheduling.md). */
const MAX_QUEUED = 100000;
// The most messages a client's list of what it holds may be sent in (section 11.1)
const MAX_RESUME_PARTS = 1000;

/** The key under which a connection gives its view: see index.js. */
const VIEW = Symbol.for("fountain.view");

/** Why a reference in a message could not be followed. Never says whether the object exists (F1). */
class Missing extends Error {
  constructor() {
    super("missing");
  }
}

/**
 * The objects that deliveries send, in the protocol's form, and their JSON text. The records of
 * one commit are shared by the deliveries of every session (observation.md D7), and so are these:
 * a hundred connections given the same new picture copy and serialize it once, not a hundred
 * times. Both are kept by the record, and go with it.
 */
const objectForms = new WeakMap(); // record → { $id: id, ...record }
const objectTexts = new WeakMap(); // { $id: id, ...record } → its JSON

function objectForm(id, record) {
  let form = objectForms.get(record);
  if (form === undefined || form.$id !== id) objectForms.set(record, form = { $id: id, ...record });
  return form;
}

/** A message as JSON text, with the text of the objects it sends taken from what was made before. */
function messageText(message) {
  const objects = message.objects;
  if (!Array.isArray(objects) || objects.length === 0) return JSON.stringify(message);
  const texts = objects.map((form) => {
    let text = objectTexts.get(form);
    if (text === undefined) objectTexts.set(form, text = JSON.stringify(form));
    return text;
  });
  // The objects first, where their place in the text is known: `{"objects":[`.
  const { objects: _, ...others } = message;
  const rest = JSON.stringify({ objects: [], ...others });
  const at = "{\"objects\":[".length;
  return rest.slice(0, at) + texts.join(",") + rest.slice(at);
}

/** What a delivery announced, without sending it yet, as a message gives it: identity → class. Null if nothing. */
function pendingOf(delivery) {
  if (!delivery.announced || delivery.announced.length === 0) return null;
  const pending = {};
  for (const { id, class: name } of delivery.announced) if (!isVolatileId(id)) pending[id] = name;
  return Object.keys(pending).length > 0 ? pending : null;
}

/** Whether an identity is a volatile object's (protocol VO1). */
function isVolatileId(id) {
  return typeof(id) === "string" && id.startsWith("v");
}

/**
 * Whether a client has a class: it is not the server's only, and not volatile, unless it is a
 * class of presence objects, which clients make (presence.md). Sessions and connections are of
 * classes built into every client.
 */
function isClientClass(Class) {
  return Class.serverOnly !== true && (Class.volatile !== true || Class.presence === true || Class.clients === true);
}

/**
 * The digest of the classes a client should have registered: every registered class, except
 * those that are the server's only and the application's session class (protocol section 4.1).
 */
export function classesDigest() {
  const names = model.classesSignature().split(",").filter((entry) => {
    if (entry === "") return false;
    const name = entry.slice(0, entry.lastIndexOf(":"));
    const Class = model.classByName(name).Class;
    return isClientClass(Class);
  });
  return createHash("sha256").update(names.join(",")).digest("hex");
}

/**
 * Whether a client's classes, given as their signature rather than its digest, are the
 * server's: each is registered here, at the same version, and is one a client may have. A
 * client in a browser sends the signature, which it can make without waiting (protocol-status.md).
 */
function classesCompatible(signature) {
  if (typeof(signature) !== "string" || !signature.includes(":")) return false;
  for (const entry of signature.split(",")) {
    const colon = entry.lastIndexOf(":");
    const name = entry.slice(0, colon);
    let registered;
    try {
      registered = model.classByName(name);
    } catch (error) {
      return false;
    }
    if (registered === undefined || String(registered.version) !== entry.slice(colon + 1)) return false;
    if (!isClientClass(registered.Class)) return false;
  }
  return true;
}

/** A delivery's array change as the protocol's insert, remove or splice (protocol section 8.1). */
function arrayChange(id, splice) {
  if (splice.removed === 0) return { id, insert: { at: splice.index, elements: splice.added } };
  if (splice.added.length === 0) return { id, remove: { at: splice.index, count: splice.removed } };
  return { id, splice: { at: splice.index, remove: splice.removed, elements: splice.added } };
}

/** What may be said of a failed call (protocol M3): what the method chose to say, nothing internal. */
function publicMessage(error) {
  return error && error.isPublic === true ? String(error.message) : "The call failed.";
}

export class ServerConnection {
  constructor(fountain, send, { text = false, token = null, identity = null, priority = "interactive" } = {}) {
    this.fountain = fountain;
    // Its priority class, by which the scheduler takes its messages when the server is busy (scheduling.md)
    this.priority = fountain.scheduler === null ? priority : fountain.scheduler.classFor(priority);
    this.scheduled = false; // in the scheduler's queue of its class
    this.readySince = 0;
    this.cookieToken = token; // the token the transport found in a cookie, for a hello without one
    this.identity = identity; // who the transport verified the client to be, if it did: { issuer, subject, claims }
    this.transmit = send;
    this.text = text; // whether the transport is given JSON text, rather than values
    this.onClose = null; // called once when the connection closes, from either side: the transport closes
    this.preparing = false; // a call is being prepared: messages wait (receive)
    this.waiting = [];
    this.held = []; // messages held while the server is in maintenance, in order (maintenance.md M1)
    this.phase = "hello"; // "hello", "open", "closed"
    this.resuming = null; // while what a reconnecting client had is taken up: see hello and resume
    this.view = null;
    this.client = null;
    this.stubs = new Set(); // identities the client knows as stubs, as far as this connection told it
    this.memberships = new Map(); // stored identity → Set of subscription numbers, as the client was told
    this.lastCommit = 0; // the last commit the client was told of
    this.answering = null; // deliveries gathered while a subscription is answered
    this.removeDeliveryListener = null;
    this.currentTx = null; // the client's transaction being applied, whose commit message is to carry it
  }

  /** The connection's view, so that the Fountain's functions take a connection as they take a session. */
  get [VIEW]() {
    return this.view;
  }

  send(message) {
    if (this.phase !== "closed") this.transmit(this.text ? messageText(message) : message);
  }

  /**
   * Takes one message from the client. Never throws: what goes wrong is answered, or closes the
   * connection. While a call is being prepared (passwords hashed off this thread), the client's
   * later messages wait, so that they are taken in the order sent; other clients go on. While the
   * server is busy, they wait in the same inbox for the scheduler, which takes them by the
   * client's priority (scheduling.md).
   */
  receive(message) {
    // Gone, or waiting for a prepared call?
    if (this.phase === "closed") return;
    if (this.preparing) {
      // A client that sends on and on while a password is hashed is not waited for without end.
      if (this.waiting.length >= MAX_WAITING) return this.tooMany("Too many messages while a call is prepared.");
      this.waiting.push(message);
      return;
    }
    // Taken at once, while the server keeps up
    const scheduler = this.fountain.scheduler;
    if (scheduler === null) return this.take(message);
    if (this.waiting.length === 0 && scheduler.mayTakeNow(this)) return scheduler.run(() => this.take(message));
    // Or in its turn
    if (this.waiting.length >= MAX_QUEUED) return this.tooMany("Too many messages waiting for the server.");
    this.waiting.push(message);
    scheduler.ready(this);
  }

  /** After maintenance, or once the client is resumed: the messages held are taken up first, in order, before those that came since (M1). */
  releaseHeld() {
    if (this.phase === "closed" || this.held.length === 0) return;
    this.waiting = [...this.held, ...this.waiting];
    this.held = [];
    this.takeWaiting();
  }

  /** Closes a connection that sends more than is waited for. */
  tooMany(told) {
    this.send({ type: "protocolError", message: told });
    this.close();
  }

  /** Takes the messages that waited for a prepared call, until one starts preparing again; or gives them to the scheduler. */
  takeWaiting() {
    const scheduler = this.fountain.scheduler;
    if (scheduler !== null) {
      if (!this.preparing && this.waiting.length > 0) scheduler.ready(this);
      return;
    }
    while (!this.preparing && this.waiting.length > 0 && this.phase !== "closed") this.take(this.waiting.shift());
  }

  take(message) {
    // In maintenance, held in order, where they would have been taken; a ping of an open
    // connection is answered, so that its client does not take it as lost (maintenance.md M1).
    if (this.fountain.holdsMessagesOf(this) && !(this.phase === "open" && message !== null && typeof(message) === "object" && message.type === "ping")) {
      if (this.held.length >= MAX_QUEUED) return this.tooMany("Too many messages waiting while the server is in maintenance.");
      this.held.push(message);
      this.fountain.heldConnections.add(this);
      return;
    }
    // While a client is being resumed, too, in the same way: what it sends may name what its
    // subscriptions have not reached yet (section 11.2).
    if (this.resuming !== null && !(message !== null && typeof(message) === "object" && (message.type === "ping" || message.type === "resume"))) {
      if (this.held.length >= MAX_QUEUED) return this.tooMany("Too many messages waiting while the client is resumed.");
      this.held.push(message);
      return;
    }
    if (this.view !== null && this.view !== undefined) this.fountain.usedSession(this.view.session);
    try {
      if (message === null || typeof(message) !== "object" || typeof(message.type) !== "string") throw new ProtocolError("A message is an object with a type.");
      if (this.phase === "hello") {
        if (message.type !== "hello") throw new ProtocolError("Nothing before hello (protocol L1).");
        return this.hello(message);
      }
      switch (message.type) {
        case "ping": return this.send({ type: "pong", commit: this.fountain.well.lastCommit });
        case "resume": return this.resumePart(message);
        case "subscribe": return this.subscribe(message);
        case "unsubscribe": return this.unsubscribe(message);
        case "call": return this.call(message);
        case "transaction": return applyTransaction(this, message);
        default: throw new ProtocolError("No message of type \"" + String(message.type).slice(0, 64) + "\".");
      }
    } catch (error) {
      this.failed(error, message?.type);
    }
  }

  /** A message could not be handled: said, and the connection is closed. */
  failed(error, type) {
    // What the server's own code threw, such as a selector, canRead or maySubscribe, is not
    // told: only what the protocol, or authorization, means for the client (M3, review of
    // 2026-12-05).
    const told = error && error.isPublic === true ? String(error.message) : "The server could not handle the message.";
    if (error?.isPublic !== true) this.fountain.onError(error, { what: "a message of type " + JSON.stringify(String(type).slice(0, 64)) + " could not be handled" });
    this.send({ type: "protocolError", message: told });
    this.close();
  }

  close() {
    if (this.phase === "closed") return;
    this.phase = "closed";
    this.waiting = []; // what the scheduler had not taken goes with it
    this.held = [];
    this.fountain.heldConnections.delete(this);
    if (this.removeDeliveryListener) this.removeDeliveryListener();
    if (this.view !== null) this.fountain.closeConnection(this);
    if (this.onClose !== null) this.onClose();
  }

  /*------------------------------------------------------------------
   *  Hello (protocol section 4)
   *-----------------------------------------------------------------*/

  hello(message) {
    const fountain = this.fountain;
    const refuse = (type, reason) => {
      this.send({ type, reason });
      this.close();
    };
    if (message.protocol !== PROTOCOL) return refuse("refused", "protocol");
    if (fountain.code !== null && message.code !== fountain.code) {
      // The version it should have is no secret: it is in the page the server gives. A client that
      // is not a page, such as a tool, takes it from here and connects again (code-versions.md V1).
      this.send({ type: "reload", reason: "code", code: fountain.code });
      return this.close();
    }
    if (message.classes !== classesDigest() && !classesCompatible(message.classes)) return refuse("reload", "classes");
    // A client that knew another database, or this one at a commit it has not reached, would
    // resume with commit numbers and ids that mean other things here: a database restored from
    // a backup hands them out again. It starts over, as a reload does (protocol section 4.2).
    const database = fountain.well.db.identity;
    const ahead = message.resume && typeof(message.resume.commit) === "number" && message.resume.commit > fountain.well.lastCommit;
    if ((typeof(message.database) === "string" && message.database !== database) || ahead) {
      this.send({ type: "reload", reason: "database", database });
      return this.close();
    }
    // A client identity names records the server stores (O1): a short plain string (section 2).
    if (message.client !== undefined && message.client !== null && !(typeof(message.client) === "string" && CLIENT_IDENTITY.test(message.client))) {
      return refuse("refused", "client");
    }
    // Whom the transport verified, the session is signed in as: a token the client kept is not
    // asked about, as it might be another user's (websocket.md WS8).
    let session;
    if (this.identity !== null) {
      session = fountain.sessionForIdentity(this.identity);
      if (session === null) return refuse("refused", "identity");
    } else if (message.token !== undefined && message.token !== null) {
      session = fountain.sessionForToken(message.token);
      if (session === null) return refuse("refused", "token");
    } else if (this.cookieToken !== null) {
      // Signed in by the browser's cookie (A7); one whose sign-in has ended is anonymous.
      session = fountain.sessionForToken(this.cookieToken) || fountain.connectionSession();
    } else {
      session = fountain.connectionSession(); // anonymous, or the local user (user-model.md N6)
    }
    this.client = typeof(message.client) === "string" ? message.client : null;
    this.code = message.code === undefined ? null : message.code; // the client's code version (code-versions.md)
    this.view = fountain.openConnection(this, session);
    this.phase = "open";
    this.removeDeliveryListener = fountain.onDelivery(this.view, (delivery) => this.delivered(delivery));
    // What changes of the locks on what the client holds (whitepaper 3.12).
    fountain.onLocks(this.view, (locks) => { if (this.phase === "open") this.send(locks); });
    this.lastCommit = fountain.well.lastCommit;
    this.send({ type: "welcome", database, commit: this.lastCommit, session: model.identityOf(session), connection: model.identityOf(this.view.connection), methods: fountain.remoteMethods(session.constructor) });
    fountain.takeDeliveries(this.view); // the session, in a volatile message (protocol section 4.3)
    if (message.resume) this.startResume(message.resume);
  }

  /*------------------------------------------------------------------
   *  Deliveries as messages (protocol sections 8 and 12)
   *-----------------------------------------------------------------*/

  delivered(delivery) {
    if (this.answering !== null) {
      this.answering.push(delivery);
      return;
    }
    this.sendDelivery(delivery);
  }

  /** The changes of a delivery, as the protocol's: set and delete, insert, remove and splice. */
  changesOf(delivery, volatile) {
    const changes = [];
    for (const change of delivery.changed) {
      if (isVolatileId(change.id) !== volatile) continue;
      if (change.splices) {
        for (const splice of change.splices) changes.push(arrayChange(change.id, splice));
        continue;
      }
      const entry = { id: change.id };
      if (Object.keys(change.fields).length > 0) entry.set = change.fields;
      if (change.deleted.length > 0) entry.delete = change.deleted;
      changes.push(entry);
    }
    return changes;
  }

  /** Stubs the client is not yet told of, among a delivery's. */
  newStubs(stubs) {
    const result = {};
    for (const { id, class: name } of stubs) {
      if (this.stubs.has(id) || this.memberships.has(id)) continue;
      this.stubs.add(id);
      result[id] = name;
    }
    return result;
  }

  /**
   * Updates what the client was told of which subscriptions hold what, from a delivery, and
   * returns what joined and left each subscription.
   */
  membershipChanges(delivery) {
    const joined = {};
    const left = {};
    const add = (table, sub, id) => {
      const key = String(sub);
      (table[key] || (table[key] = [])).push(id);
    };
    for (const id of delivery.left) {
      if (isVolatileId(id)) continue;
      const before = this.memberships.get(id);
      if (before !== undefined) for (const sub of before) add(left, sub, id);
      this.memberships.delete(id);
    }
    for (const [id, subs] of Object.entries(delivery.memberships || {})) {
      const before = this.memberships.get(id);
      if (before === undefined) {
        // What joins for the first time, as most of what a delivery's memberships name.
        for (const sub of subs) add(joined, sub, id);
        this.memberships.set(id, new Set(subs));
        this.stubs.delete(id);
        continue;
      }
      const after = new Set(subs);
      for (const sub of after) if (!before.has(sub)) add(joined, sub, id);
      for (const sub of before) if (!after.has(sub)) add(left, sub, id);
      this.memberships.set(id, after);
      this.stubs.delete(id);
    }
    return { joined, left };
  }

  /**
   * The changes of the commit of the client's own transaction, without the fields it wrote
   * itself, which it has (protocol C2): those whose value is still what it wrote.
   */
  withoutOwnWrites(changes, tx) {
    const ids = createdIds(tx.created);
    return changes.filter((change) => {
      const wrote = tx.written.get(change.id);
      if (wrote === undefined || (change.set === undefined && change.delete === undefined)) return true;
      if (change.set !== undefined) {
        const set = { ...change.set };
        for (const key of Object.keys(set)) {
          const value = wrote.get(key);
          if (value !== undefined && value !== ABSENT && JSON.stringify(resolveTemps(value, ids)) === JSON.stringify(set[key])) delete set[key];
        }
        if (Object.keys(set).length > 0) change.set = set;
        else delete change.set;
      }
      if (change.delete !== undefined) {
        const remaining = change.delete.filter((key) => wrote.get(key) !== ABSENT);
        if (remaining.length > 0) change.delete = remaining;
        else delete change.delete;
      }
      return change.set !== undefined || change.delete !== undefined;
    });
  }

  sendDelivery(delivery) {
    const tx = this.currentTx !== null && !this.currentTx.answered ? this.currentTx : null;
    const storedObjects = delivery.joined.filter(({ id }) => !isVolatileId(id)).map(({ id, record }) => objectForm(id, record));
    const volatileObjects = delivery.joined.filter(({ id }) => isVolatileId(id)).map(({ id, record }) => objectForm(id, record));
    let storedChanges = this.changesOf(delivery, false);
    let volatileChanges = this.changesOf(delivery, true);
    if (tx !== null) {
      storedChanges = this.withoutOwnWrites(storedChanges, tx);
      volatileChanges = this.withoutOwnWrites(volatileChanges, tx);
    }
    const { joined, left } = this.membershipChanges(delivery);
    const stubs = this.newStubs(delivery.stubs);
    const volatileLeft = delivery.left.filter(isVolatileId);
    const pending = pendingOf(delivery);

    if (storedObjects.length > 0 || storedChanges.length > 0 || Object.keys(joined).length > 0 || Object.keys(left).length > 0 || pending !== null) {
      // A delivery made for something other than a commit, such as a selection that changed
      // with a volatile object, is sent at the last commit: commit numbers never go back.
      const commit = delivery.commit === null ? this.lastCommit : Math.max(delivery.commit, this.lastCommit);
      this.lastCommit = commit;
      const message = { type: "commit", commit, changes: storedChanges, objects: storedObjects, stubs, joined, left };
      if (pending !== null) message.pending = pending;
      if (tx !== null && delivery.commit !== null) {
        message.tx = tx.tx;
        message.created = createdIds(tx.created);
        tx.answered = true;
      }
      this.send(message);
    } else if (Object.keys(stubs).length > 0 && volatileObjects.length === 0 && volatileChanges.length === 0) {
      this.send({ type: "volatile", objects: [], changes: [], left: [], stubs });
      return;
    }
    if (volatileObjects.length > 0 || volatileChanges.length > 0 || volatileLeft.length > 0) {
      const message = { type: "volatile", objects: volatileObjects, changes: volatileChanges, left: volatileLeft };
      if (storedObjects.length === 0 && storedChanges.length === 0) message.stubs = stubs;
      // The client's own transaction, when all it wrote that it is sent is volatile: answered here.
      // (Its commit stores the record that it was applied, whatever else it stored.)
      if (tx !== null && !tx.answered) {
        message.tx = tx.tx;
        message.created = createdIds(tx.created);
        tx.answered = true;
      }
      this.send(message);
    }
  }

  /*------------------------------------------------------------------
   *  Subscriptions (protocol section 6)
   *-----------------------------------------------------------------*/

  /** The object a client names by an identity, if the client may name it (F1). */
  known(id) {
    const object = typeof(id) === "string" ? this.fountain.objectFor(id) : null;
    if (object === null || object === undefined || !this.fountain.knows(this.view, object)) throw new Missing();
    return object;
  }

  /**
   * Answers a subscription. `resume`, for one a reconnecting client had: `{ held, commit,
   * gradual }`. Returns the Fountain's subscription, or undefined if it was refused.
   */
  subscribe(message, resume = null) {
    const fountain = this.fountain;
    const sub = message.sub;
    const refuse = (reason) => this.send({ type: "subscribeRefused", sub, reason });
    if (typeof(message.selector) !== "string" || !fountain.selectors.has(message.selector)) return refuse("selector");
    if (fountain.subscription(this.view, sub) !== undefined) return refuse("sub");
    if (this.view.subscriptions.size >= fountain.maxSubscriptions) return refuse("limit");
    let start;
    try {
      start = this.known(message.start);
    } catch (error) {
      return refuse("missing");
    }
    if (!fountain.mayRead(this.view, start)) return refuse("start");
    // A part is a start only where the server gave it (user-model.md S1).
    if (isPart(start) && !fountain.gave(this.view, start)) return refuse("start");
    if (this.view.session.maySubscribe(message.selector, start) !== true) return refuse("selector");

    const lock = message.lock === undefined || message.lock === null ? null : message.lock;
    this.answering = [];
    let subscription;
    let gathered;
    // Computed gradually, as delivered gradually, unless the client asks for it whole, or
    // resumes and does not take that gradually (observation D11), or locks it: a lock is had on
    // all of it or not at all.
    const gradual = message.whole !== true && (resume === null || resume.gradual) && lock === null;
    try {
      try {
        subscription = fountain.subscribe(this.view, start, message.selector, { sub, lock, gradual });
      } catch (error) {
        if (lock === null || !error || (error.name !== "LockedError" && error.name !== "AuthorizationError")) throw error;
        // The lock cannot be had (L1): there is no subscription, and nothing joined.
        fountain.takeDeliveries(this.view);
        this.answering = null;
        return refuse(error.name === "LockedError" ? "locked" : "lock");
      }
      fountain.takeDeliveries(this.view, { whole: message.whole === true || (resume !== null && !resume.gradual) });
    } finally {
      gathered = this.answering;
      this.answering = null;
    }
    // What a commit made meanwhile changed of what the client held is sent first, as commits;
    // what joined is the selection.
    const joinedObjects = [];
    const stubs = [];
    const pending = {};
    for (const delivery of gathered) {
      joinedObjects.push(...delivery.joined);
      stubs.push(...delivery.stubs);
      Object.assign(pending, pendingOf(delivery) || {});
      this.membershipChanges(delivery);
      if (delivery.changed.length > 0 || delivery.left.length > 0) this.sendDelivery({ ...delivery, joined: [], memberships: {}, stubs: [] });
    }
    const members = [...subscription.selection].map((object) => model.identityOf(object)).filter((id) => id !== undefined);
    const objects = [];
    const volatileObjects = []; // presence objects at what joined, sent after the selection
    for (const { id, record } of joinedObjects) {
      if (isVolatileId(id)) {
        volatileObjects.push({ $id: id, ...record });
        continue;
      }
      objects.push({ $id: id, ...record });
    }
    for (const id of members) {
      if (!this.memberships.has(id)) this.memberships.set(id, new Set());
      this.memberships.get(id).add(sub);
    }
    this.lastCommit = Math.max(this.lastCommit, fountain.well.lastCommit);
    const selection = { type: "selection", sub, commit: this.lastCommit, members, objects, stubs: this.newStubs(stubs) };
    if (subscription.lock !== null) selection.lock = subscription.lock;
    // Members whose records come later, by class: the client makes them, not yet loaded (8.18).
    if (Object.keys(pending).length > 0) selection.pending = pending;
    // Still being computed: more members join in commit messages, and `selected` says when
    // the server has walked it whole (S1).
    if (!subscription.selected) {
      selection.selecting = true;
      subscription.onSelected = () => {
        this.send({ type: "selected", sub, commit: this.lastCommit });
        if (resume === null) return;
        try {
          this.resumeOn();
        } catch (error) {
          this.failed(error, "resume");
        }
      };
    }
    this.send(selection);
    if (volatileObjects.length > 0) this.send({ type: "volatile", objects: volatileObjects, changes: [], left: [] });
    fountain.tellLocks(); // what is locked of what joined
    return subscription;
  }

  unsubscribe(message) {
    const subscription = this.fountain.subscription(this.view, message.sub);
    if (subscription === undefined) return this.send({ type: "left", sub: message.sub, ids: [] });
    this.answering = [];
    let gathered;
    try {
      subscription.release();
      this.fountain.takeDeliveries(this.view);
    } finally {
      gathered = this.answering;
      this.answering = null;
    }
    this.fountain.tellLocks();
    const ids = [];
    const volatileLeft = []; // presence objects at what left, sent after
    for (const delivery of gathered) {
      for (const id of delivery.left) {
        if (isVolatileId(id)) {
          volatileLeft.push(id);
          continue;
        }
        ids.push(id);
        this.memberships.delete(id);
      }
      for (const [id, subs] of Object.entries(delivery.memberships || {})) this.memberships.set(id, new Set(subs));
    }
    for (const [id, subs] of this.memberships) subs.delete(message.sub);
    this.send({ type: "left", sub: message.sub, ids });
    if (volatileLeft.length > 0) this.send({ type: "volatile", objects: [], changes: [], left: volatileLeft });
  }

  /*------------------------------------------------------------------
   *  Reconnecting (protocol section 11)
   *-----------------------------------------------------------------*/

  /**
   * A client that was connected before says what it has, with hello: the lists of what it holds
   * and knows in it, or, for many, in `parts` messages of type `resume` that follow.
   */
  startResume(resume) {
    const parts = Number.isSafeInteger(resume.parts) && resume.parts > 0 ? resume.parts : 0;
    if (parts > MAX_RESUME_PARTS) throw new ProtocolError("What the client holds is said in too many messages.");
    this.resuming = { resume, parts, held: new Set(), named: new Set(), context: null, waiting: [] };
    this.takeHeld(resume);
    if (parts === 0) this.resume(resume);
  }

  /** The next of the messages that say what a reconnecting client holds. */
  resumePart(message) {
    if (this.resuming === null || this.resuming.parts === 0) throw new ProtocolError("No list of what the client holds is expected.");
    this.takeHeld(message);
    if (--this.resuming.parts === 0) this.resume(this.resuming.resume);
  }

  takeHeld({ held, stubs }) {
    const { resuming } = this;
    for (const id of Array.isArray(held) ? held : []) {
      resuming.held.add(id);
      resuming.named.add(id);
    }
    for (const id of Array.isArray(stubs) ? stubs : []) resuming.named.add(id);
  }

  resume(resume) {
    const { resuming } = this;
    // The client's transactions that were applied, and whose answers it did not get: answered
    // first, in the short form, so that the objects they made are named before records of them
    // arrive in the selections, and fill the client's own objects (R2). Found by the full-stack
    // simulation: answered after the selections, the client had made new objects for those
    // records, and its own, named late, replaced them with what had changed meanwhile lost.
    // The refusals it has been told of: those answered now, and those it is told of after, are
    // numbered after them (section 7.3).
    const seen = Number.isSafeInteger(resume.refusals) && resume.refusals > 0 ? resume.refusals : 0;
    this.fountain.sawRefusals(this.client, seen);
    const pending = Array.isArray(resume.pending) ? resume.pending.filter((tx) => isTxOf(tx, this.client)) : [];
    for (const tx of pending) {
      const before = this.fountain.appliedTransaction(tx, this.client);
      if (before === null || before.client !== this.client) continue;
      noteStoredRefusal(this.fountain, before, seen);
      this.send(appliedAnswer(this.fountain, before));
    }
    // Every other transaction it sent has been answered: their records are not needed (section 10).
    if (Array.isArray(resume.pending)) this.acknowledgeResumed(pending);
    // Its subscriptions, made again, gradually if the client takes that. What it holds, and has
    // as it is now, joins them without its record (makeDelivery).
    resuming.context = { held: resuming.held, commit: typeof(resume.commit) === "number" ? resume.commit : -1, gradual: resume.gradual === true };
    this.view.resumed = resuming.context;
    resuming.waiting = Array.isArray(resume.subscriptions) ? [...resume.subscriptions] : [];
    this.resumeOn();
  }

  /**
   * Makes the subscriptions of a resuming client, in order, each once the one before is
   * complete: one may start from what an earlier one selects, and the first slices of them all
   * would otherwise be walked in one turn. After the last, the client is resumed.
   */
  resumeOn() {
    const { resuming } = this;
    if (resuming === null || this.phase === "closed") return;
    while (resuming.waiting.length > 0) {
      // A locked subscription is taken up with its lock, if that is still to be had (L5).
      const subscription = this.subscribe({ type: "subscribe", ...resuming.waiting.shift() }, resuming.context);
      if (subscription !== undefined && !subscription.selected) return; // its onSelected goes on
    }
    this.resumed();
  }

  /** A client's subscriptions are all made again, and their selections complete. */
  resumed() {
    const { named } = this.resuming;
    this.resuming = null;
    this.view.resumed = null;
    // What the client named and does not know of now is gone to it, once its subscriptions are
    // taken up: what no longer exists, and what exists but is no longer in its reach. Which of
    // the two is not said: the client chooses what it names, and listing only what no longer
    // exists told anyone whether an identity exists, behind protected objects too
    // (user-model.md E1, review of 2026-12-05). What it knew as stubs it may still name, as far
    // as it knows them; the server tells it again what it needs.
    const fountain = this.fountain;
    const knows = (id) => {
      if (this.view.incoming.has(id)) return true;
      const object = fountain.well.inMemory(id);
      return object !== undefined && fountain.knows(this.view, object);
    };
    const reclaimed = [...named].filter((id) => typeof(id) === "string" && !isVolatileId(id) && !knows(id));
    if (reclaimed.length > 0) this.send({ type: "at", commit: this.lastCommit, reclaimed });
    // What it sent meanwhile, in order
    this.releaseHeld();
  }

  /**
   * A resuming client listed the transactions it sent and was not answered: the records of its
   * transactions numbered before the first of them, or all of them if it listed none, are of
   * answers it has, and are forgotten if applied transactions are kept until then (section 10).
   */
  acknowledgeResumed(pending) {
    const fountain = this.fountain;
    if (fountain.keepApplied.keep !== "acknowledged") return;
    let answered;
    if (pending.length > 0) answered = Math.min(...pending.map((tx) => counterOf(tx, this.client))) - 1;
    else {
      const last = fountain.state.appliedByClient.members({ from: [this.client, 0], to: [this.client, Number.MAX_SAFE_INTEGER], reverse: true, limit: 1 })[0];
      answered = last === undefined ? 0 : counterOf(last.tx, this.client);
    }
    if (answered > 0) fountain.well.atomic(() => fountain.acknowledgeAnswers(this.client, answered));
  }

  /*------------------------------------------------------------------
   *  Calls (protocol section 9)
   *-----------------------------------------------------------------*/

  call(message) {
    const fountain = this.fountain;
    let args;
    try {
      args = (Array.isArray(message.args) ? message.args : []).map((arg) => model.decodeValue(arg, {
        strong: (id) => this.known(id),
        weak: (id) => new model.WeakReference(this.known(id)),
      }));
    } catch (error) {
      return this.send({ type: "error", call: message.call, message: error instanceof Missing ? "missing" : "The arguments could not be read." });
    }
    // A call that hashes passwords is prepared first, off this thread; then it runs as any does.
    if (fountain.preparesCall(message.method)) {
      this.preparing = true;
      fountain.prepareCall(this.view, message.method, args).catch(() => () => {}).then((forget) => {
        this.preparing = false;
        try {
          if (this.phase !== "closed") this.answerCall(message, args);
        } finally {
          forget();
        }
        this.takeWaiting();
      });
      return;
    }
    this.answerCall(message, args);
  }

  /** Runs a call, and answers it. */
  answerCall(message, args) {
    const fountain = this.fountain;
    let value;
    try {
      value = fountain.call(this.view, message.method, args);
    } catch (error) {
      // What the method did not mean for the client is given to the server instead (M3).
      if (error?.isPublic !== true) fountain.onError(error, { what: "the call of " + JSON.stringify(String(message.method).slice(0, 64)) + " failed" });
      return this.send({ type: "error", call: message.call, message: publicMessage(error) });
    }
    // A reference that a method returns gives the client an identity, and a root it may
    // subscribe from (whitepaper section 4.5), not access.
    const stubs = [];
    let encoded;
    try {
      encoded = model.encodeValue(value, {
        identify: (object) => {
          const id = model.identityOf(object);
          if (id === undefined) throw new Error("A method returned an object that is not stored.");
          fountain.give(this.view, object);
          stubs.push({ id, class: model.classNameOf(object) });
          return id;
        },
      });
    } catch (error) {
      fountain.onError(error, { what: "the result of the call of " + JSON.stringify(String(message.method).slice(0, 64)) + " could not be sent" });
      return this.send({ type: "error", call: message.call, message: "The result could not be sent." });
    }
    this.send({ type: "result", call: message.call, value: encoded === undefined ? null : encoded, stubs: this.newStubs(stubs) });
  }
}
