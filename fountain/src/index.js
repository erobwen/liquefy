/**
 * Fountain's user model: users, the super user, sessions, signing in, the session's remote
 * methods, and authorization through the methods of the application's own classes. Specified
 * in documents/user-model.md; designed in the whitepaper, section 4.
 *
 *   class AppSession extends Session {
 *     publish(document) { ... }                       // every method here is a remote method
 *   }
 *   const fountain = createFountain({ well, Session: AppSession, superUser: { name: "admin", password } });
 *
 *   const session = fountain.createSession();          // anonymous
 *   fountain.call(session, "signIn", ["admin", password]);
 *   fountain.as(session, () => { document.title = "New"; });   // asks document.canWrite(user, ...)
 *
 * There is no network here yet. `call` and `as` are what the protocol will do with a client's
 * calls and writes; until then they are how server code, and tests, act as a user.
 */

import { fork as forkProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { Queries, Query } from "./queries.js";
import { Synchronized, synchronized, Index, registerClasses, model, world } from "@liquefy/deepwell";
import "@liquefy/deepwell/blobs"; // registers Deepwell.Blob, a class every client store has (http.js serves them)
import { AuthenticationError, DEFAULT_SCRYPT, hashPassword, verifyPassword, hashPasswordAsync, verifyPasswordAsync, newToken, tokenHash, jwtVerifier } from "./credentials.js";
import { ChangeSet, ALL, recordReads, touches, makeDelivery, applyDelivery, clientRecord } from "./observation.js";
import { isPart, withParts, wholeSelection } from "./selections.js";
import { ServerConnection, PROTOCOL, classesDigest } from "./protocol.js";
import { Scheduler, DEFAULT_WEIGHTS } from "./scheduler.js";
import { transactionClasses, AppliedTransaction, TempIdentity, AppliedByTx, AppliedByClient, AppliedByTime, AppliedClient, AppliedClientsById, AppliedClientsByTime, TempsByClient, SpliceHistory, isMemberKey, counterOf } from "./transactions.js";
import { Job, JobsBySequence, JobRunner, jobClasses, runProcess } from "./jobs.js";
import { validateFountain } from "./validate.js";
import { killProcess, detachForTree, crashIn, tail } from "./processes.js";
import { AnsweringThread, ThreadError, ThreadEndedError } from "./threads.js";

export { Scheduler, DEFAULT_WEIGHTS };
export { AuthenticationError, jwtVerifier, ChangeSet, ALL, applyDelivery, ServerConnection, PROTOCOL, classesDigest, Job, runProcess, Query, AnsweringThread, ThreadError, ThreadEndedError };

export class AuthorizationError extends Error {
  constructor(message) {
    super(message);
    this.name = "AuthorizationError";
  }
}

/** A write to an object that another client has locked, or a lock that cannot be had (whitepaper 3.12). */
export class LockedError extends Error {
  constructor(message) {
    super(message);
    this.name = "LockedError";
  }
}

/**
 * An error whose message a session's method means for the client: a failed call carries it
 * (protocol M3). Any other error is reported to the client without its message.
 */
export class RemoteError extends Error {
  constructor(message) {
    super(message);
    this.name = "RemoteError";
  }
}

for (const PublicError of [AuthorizationError, RemoteError, AuthenticationError]) PublicError.prototype.isPublic = true;

/*------------------------------------------------------------------
 *  Users (user-model.md section 2)
 *-----------------------------------------------------------------*/

/**
 * A user: an ordinary stored object, which authorization methods are given and compare with
 * references in the data. An application may extend it with fields of its own, and with its
 * own `canRead` and `canWrite`.
 *
 * `name` is what the user is shown as. What the user signs in with is in the account.
 */
export class User extends Synchronized {
  constructor(fields = {}) {
    super();
    this.name = null;
    this.disabled = false;
    this.account = null;
    for (const [key, value] of Object.entries(fields)) this[key] = value;
  }

  /** A user may write their own fields, other than those that are Fountain's to decide. */
  canWrite(user, property) {
    return user === this && property !== "disabled" && property !== "account";
  }
}

/**
 * What a user signs in with, kept apart from the user: no client can read or select it
 * (`serverOnly`). The name the user signs in by, the hash of the password, the identities at
 * external login services, and the tokens that have been issued.
 */
export class Account extends Synchronized {
  static serverOnly = true;

  constructor(user, name) {
    super();
    this.user = user;
    this.name = name;
    this.password = null;
    this.identities = synchronized([]);
    this.tokens = synchronized([]);
  }
}

/** A user as an external login service knows them: the service, and its name for the user. */
export class Identity extends Synchronized {
  static serverOnly = true;

  constructor(account, issuer, subject) {
    super();
    this.account = account;
    this.issuer = issuer;
    this.subject = subject;
  }
}

/** A token that was issued at a sign-in, as the server keeps it: its hash, and when it ends. */
export class Token extends Synchronized {
  static serverOnly = true;

  constructor(account, hash, expires) {
    super();
    this.account = account;
    this.hash = hash;
    this.expires = expires;
  }
}

class AccountsByName extends Index {
  static serverOnly = true;
  keyOf(account) { return account.name; }
}

class IdentitiesBySubject extends Index {
  static serverOnly = true;
  keyOf(identity) { return [identity.issuer, identity.subject]; }
}

/** Tokens by when they expire: the expired are a range at its start, swept in the background. */
class TokensByExpiry extends Index {
  static serverOnly = true;
  keyOf(token) { return token.expires; }
}

class TokensByHash extends Index {
  static serverOnly = true;
  keyOf(token) { return token.hash; }
}

/** Fountain's own part of the database, at `root.fountain`. */
class FountainState extends Synchronized {
  static serverOnly = true;

  constructor() {
    super();
    this.superUser = null;
    this.localUser = null; // the user of every connection without a token, with createFountain({ localUser })
    this.accounts = new AccountsByName();
    this.identities = new IdentitiesBySubject();
    this.tokens = new TokensByHash();
    this.tokensByExpiry = new TokensByExpiry();
    this.applied = new AppliedByTx(); // the table of applied transactions (protocol section 10)
    this.appliedByClient = new AppliedByClient();
    this.appliedByTime = new AppliedByTime();
    this.appliedClients = new AppliedClientsById(); // clients some of whose applied transactions were forgotten
    this.appliedClientsByTime = new AppliedClientsByTime();
    this.temps = new TempsByClient();
    this.jobs = new JobsBySequence(); // the jobs that are queued or running (jobs.md)
    this.nextJob = 1;
  }
}

/*------------------------------------------------------------------
 *  Sessions (user-model.md section 3)
 *-----------------------------------------------------------------*/

/**
 * What the server keeps about a session that is not synchronized state: its grants (M5), the
 * effects of the method that is running, its token, and its views.
 */
const sessionStates = new WeakMap();

/**
 * A view is what one client of a session holds (protocol.md section 5.1). A connection has one;
 * a session has one of its own, for server code and tests that act as its user without a
 * connection. Every function that takes "a session or a connection" works on the view:
 *
 *   subscriptions  its subscriptions, and `subs`, by number
 *   holders        held object → the subscriptions whose selections contain it
 *   outgoing       held object, or the session → the identities it refers to
 *   incoming       identity → the held objects, and the session, that refer to it
 *   pending...     what the client is to be sent (observation.md section 4)
 *
 * `holders`, `outgoing` and `incoming` are what "holds" and "knows of" are answered from,
 * without looking through anything (user-model.md S5). They are kept up to date as selections
 * change, through Deepwell's onChange, and as what is held is written, through its commits.
 */
export const VIEW = Symbol.for("fountain.view");

/** The view of a session (its own one) or of a connection (or a view itself). */
function viewOf(target) {
  if (target !== null && typeof(target) === "object") {
    const state = sessionStates.get(target);
    if (state !== undefined) return state.view;
    const view = target[VIEW];
    if (view !== undefined) return view;
  }
  throw new Error("Expected a session or a connection of a Fountain.");
}

function stateOf(session) {
  const state = sessionStates.get(session);
  if (state === undefined) throw new Error("This session was not made by a Fountain: use fountain.createSession().");
  return state;
}

/**
 * A session: one sign-in. It is a volatile object, synchronized with its own clients and never
 * stored. The application extends it, and every method of the application's class is a
 * remote method (whitepaper section 4.5): trusted code, which runs with full access, as one
 * transaction that is made whole or not at all.
 *
 * `user` is the user that is signed in, or null.
 */
export class Session extends Synchronized {
  static volatile = true;

  /** The methods of this base class that a client may call. In a subclass, every method is one. */
  static remote = ["signIn", "signInWith", "resume", "signOut", "createUser", "changePassword"];

  constructor() {
    super();
    this.user = null;
  }

  /** The Fountain this session belongs to. */
  get fountain() {
    return stateOf(this).fountain;
  }

  /**
   * Signs in with a name and a password. Returns a token for the client to keep, with which
   * the sign-in can be taken up again (`resume`), or null if the name and the password do
   * not belong together. The user interface follows `session.user`.
   */
  signIn(name, password) {
    const fountain = this.fountain;
    const account = fountain.accountNamed(name);
    // The same work whether the name is known or not, so that the time says nothing.
    const stored = account && account.password ? account.password : fountain.decoyPassword;
    const right = fountain.checkPassword(password, stored);
    if (!right || !account || !account.password || account.user.disabled) return null;
    return fountain.bind(this, account);
  }

  /**
   * Signs in with an access token from an external login service. `issuer` names one of the
   * services the Fountain was given a verifier for. Returns a token, or null if the service's
   * user is not known here and the application does not make users for them.
   */
  signInWith(issuer, accessToken) {
    const fountain = this.fountain;
    const verify = fountain.identityProvider(issuer);
    if (verify === null) throw new AuthenticationError("No login service \"" + issuer + "\" is known.");
    // What the service said, asked before the call when the call came from a client (A3a); asked
    // now otherwise, which a service that answers later cannot be.
    let verified;
    const prepared = fountain.takeVerified(issuer, accessToken);
    if (prepared !== undefined) {
      if (prepared.error !== undefined) throw prepared.error;
      verified = prepared.value;
    } else {
      verified = verify(accessToken);
      if (verified !== null && typeof(verified) === "object" && typeof(verified.then) === "function") {
        verified.catch(() => {});
        throw new AuthenticationError("The login service \"" + issuer + "\" answers later: a client's call waits for it; server code calls await fountain.callAsync(session, \"signInWith\", [issuer, accessToken]).");
      }
    }
    if (!verified) return null;
    const account = fountain.accountForIdentity(issuer, verified.subject, verified.claims);
    return account === null ? null : fountain.bind(this, account);
  }

  /** Takes a sign-in up again, with the token it gave. Returns whether the token was good. */
  resume(token) {
    const fountain = this.fountain;
    const found = fountain.state.tokens.get(tokenHash(token))[0];
    if (found === undefined) return false;
    if (found.expires <= fountain.now() || found.account.user.disabled) {
      fountain.forgetToken(found);
      return false;
    }
    fountain.usedToken(found);
    fountain.bind(this, found.account, found);
    return true;
  }

  /** Signs out: the session has no user, its subscriptions end, and its token is good no more. */
  signOut() {
    this.fountain.unbind(this, true);
  }

  /**
   * Creates a user who signs in by `name` with `password`, with the other fields given. The
   * super user may, and whoever `mayCreateUsers()` allows. Names are unique.
   */
  createUser({ name, password, ...fields }) {
    if (!this.mayCreateUsers()) throw new AuthorizationError("This session may not create users.");
    if (typeof(name) !== "string" || name === "") throw new AuthenticationError("A user who signs in with a password needs a name to sign in by.");
    return this.fountain.makeUser({ name, ...fields }, name, password);
  }

  /** Changes the password of the user that is signed in, who gives the present one. */
  changePassword(present, next) {
    const account = this.user && this.user.account;
    if (!account || !account.password || !this.fountain.checkPassword(present, account.password)) return false;
    account.password = this.fountain.passwordHash(next);
    return true;
  }

  /**
   * Whether this session may subscribe with a selector from a starting object (whitepaper
   * section 4.5, "The session also governs subscriptions"). Asked after the starting object has
   * been found to be one the session knows of and may read. `selector` is the selector's name,
   * or null for a table of rules given by server code. Any, by default.
   */
  maySubscribe(selector, start) {
    return true;
  }

  /**
   * Called each time the session is bound to a user: by signing in, and by a token taken up
   * again, also after the server has restarted and the session is made anew. An application
   * sets here the fields that refer to the user's roots (whitepaper section 4.5, "The session is
   * where a client starts"), so that a client that reconnects finds them again.
   */
  signedIn() {}

  /** Whether this session may create users. The super user may; an application may allow others. */
  mayCreateUsers() {
    return this.fountain.isSuperUser(this.user);
  }

  /**
   * Gives this session the right to read an object for as long as it lasts, whatever the
   * object's `canRead` says of its user (whitepaper section 4.5). For a session's own methods.
   */
  grant(object) {
    stateOf(this).grants.add(object);
  }

  /** Registers something to do after the transaction of the method that is running has been stored. */
  afterCommit(effect) {
    stateOf(this).effects.push(effect);
  }
}

/*------------------------------------------------------------------
 *  Connections and presence (protocol section 12; presence.md)
 *-----------------------------------------------------------------*/

/**
 * A connection, as its client sees it: a volatile object, held by that client only. Its
 * `presence` is the list of the client's presence objects; a client adds one by putting it
 * there, and ends it by taking it out. Fountain's own: no client writes anything else of it.
 */
export class Connection extends Synchronized {
  static volatile = true;

  constructor(session, system = null) {
    super();
    this.session = session;
    this.presence = synchronized([]);
    this.system = system; // the server's system object, which every connection holds (maintenance.md)
  }
}

/**
 * The server as its clients see it (maintenance.md): whether it is running or in maintenance,
 * why, how far that has come, and who started it. One for each Fountain, volatile, held by every
 * connection, and written by the server only.
 */
export class System extends Synchronized {
  static volatile = true;

  constructor() {
    super();
    this.state = "running"; // "running", or "maintenance"
    this.reason = null; // why it is in maintenance, such as "validating"
    this.phase = null; // what it is doing now
    this.progress = null; // how far it has come, from 0 to 1, or null if that is not known
    this.by = null; // the name of who started it
    this.since = null; // when it began, in milliseconds
    this.session = null; // the identity of the session that started it, whose messages are taken up
  }

  canWrite() {
    return false;
  }
}

/**
 * A presence object, such as a cursor: volatile, made by a client, and held by every client
 * that holds the object it is `at` (protocol VO4). It ends with its connection (VO5). An
 * application extends it with fields of its own; `user` is the user of the session that made
 * it, set by the server.
 */
export class Presence extends Synchronized {
  static volatile = true;
  static presence = true;

  constructor(at = null) {
    super();
    this.at = at;
    this.user = null;
  }
}

// What the base class has that is not for clients, by any name a subclass might leave it.
const NOT_REMOTE = new Set(["constructor", "mayCreateUsers", "maySubscribe", "signedIn", "grant", "afterCommit", "canRead", "canWrite"]);

/*------------------------------------------------------------------
 *  Fountain
 *-----------------------------------------------------------------*/

let registered = false;

/** How many transactions that wrote volatile objects only are remembered, and temporary identities of what they made. */
const VOLATILE_RECORDS = 100000;

/** For how many clients the refusals they may not know of are remembered (protocol section 7.3). */
const REFUSED_CLIENTS = 10000;

/** How many applied transactions, and clients, a turn of the background work forgets at most (protocol section 10). */
const FORGET_APPLIED = 256;


function isServerOnly(object) {
  return !isPart(object) && Object.getPrototypeOf(object).constructor?.serverOnly === true;
}

/** The identities that an encoded value refers to. */
function encodedReferences(encoded, into) {
  if (encoded === null || typeof(encoded) !== "object") return;
  if (Array.isArray(encoded)) {
    for (const item of encoded) encodedReferences(item, into);
    return;
  }
  const keys = Object.keys(encoded);
  if (keys.length === 1 && (keys[0] === "$ref" || keys[0] === "$weak")) into.add(encoded[keys[0]]);
  else for (const key of keys) encodedReferences(encoded[key], into);
}

/**
 * The identities an object refers to, strongly or weakly, read from its target: without loading
 * a field that was never read, and without being observed. A reference to an object that is not
 * stored has no identity, and is left out: it is a part of what the client made.
 */
/** Stands, among the owners of a part, for a part the server gave a session, which is open (Z2.5). */
const OPEN = Symbol("open");

/**
 * Whether an object holds a part, of identity `id`, as a field's value, or an array as an
 * element: not inside a map, a set, or a weak reference. A field never read is looked at as
 * stored, without loading what it refers to, as in `outgoingIdentities`.
 */
function refersDirectly(object, part, id) {
  return world.withoutRecording(() => {
    if (Array.isArray(object)) return object.includes(part);
    const target = world.innerMeta(object).target;
    for (const key of Object.keys(object)) {
      const descriptor = Object.getOwnPropertyDescriptor(target, key);
      if (descriptor && descriptor.get && descriptor.get.encoded !== undefined) {
        const encoded = descriptor.get.encoded;
        if (encoded !== null && typeof(encoded) === "object" && encoded.$ref === id && Object.keys(encoded).length === 1) return true;
      } else if (object[key] === part) return true;
    }
    return false;
  });
}

function outgoingIdentities(object) {
  const known = outgoingCache.get(object);
  if (known !== undefined) return known;
  const ids = new Set();
  const add = (value) => {
    for (const referred of referencesIn(value, [])) {
      const id = model.identityOf(referred);
      if (id !== undefined) ids.add(id);
    }
  };
  // The target says which fields were never read, without loading them; the values of the rest
  // are read through the object, since a value that a repeater has read lives on its timeline
  // and no longer on the target.
  world.withoutRecording(() => {
    if (Array.isArray(object)) {
      for (const item of object) add(item);
      return;
    }
    const target = world.innerMeta(object).target;
    for (const key of Object.keys(object)) {
      const descriptor = Object.getOwnPropertyDescriptor(target, key);
      if (descriptor && descriptor.get && descriptor.get.encoded !== undefined) encodedReferences(descriptor.get.encoded, ids);
      else add(object[key]);
    }
  });
  outgoingCache.set(object, ids);
  return ids;
}

/**
 * The outgoing identities of objects, shared by the sessions that hold them, until the object is
 * written or stored: each commit forgets those of what it created and changed (Fountain.committed).
 * The sets are shared, and never changed.
 */
const outgoingCache = new WeakMap();

/** The synchronized objects a value holds references to: the value itself, or inside a map, a set or a weak reference. */
function referencesIn(value, into) {
  if (model.isSynchronized(value)) into.push(value);
  else if (value instanceof model.WeakReference) {
    const target = value.deref();
    if (target) into.push(target);
  } else if (value instanceof Map) {
    for (const [key, item] of value) { referencesIn(key, into); referencesIn(item, into); }
  } else if (value instanceof Set) {
    for (const item of value) referencesIn(item, into);
  }
  return into;
}

/** How a Fountain reports, by default, an error that a client is not told of: on the console. */
function logError(error, { what }) {
  console.error("Fountain: " + what + ":", error);
}

export class Fountain {
  constructor({ well, Session: SessionClass = Session, superUser, localUser = null, identityProviders = {}, externalUser = null, scrypt = DEFAULT_SCRYPT, tokenLifetime = 30 * 24 * 60 * 60 * 1000, now = () => Date.now(), code = null, gradual = {}, asyncPasswords = true, maxSubscriptions = 1000, appliedTransactions = {}, onError = logError, onWorkerEnd = null, admit = null, slidingTokens = false, schedule = {} } = {}) {
    if (!well) throw new Error("createFountain() needs a Deepwell store: { well }.");
    if (SessionClass !== Session && !(SessionClass.prototype instanceof Session)) throw new Error("A Fountain's session class extends Session.");
    if (!registered) {
      registerClasses({ "Fountain.User": User, "Fountain.Account": Account, "Fountain.Identity": Identity, "Fountain.Token": Token,
        "Fountain.AccountsByName": AccountsByName, "Fountain.IdentitiesBySubject": IdentitiesBySubject, "Fountain.TokensByHash": TokensByHash, "Fountain.TokensByExpiry": TokensByExpiry,
        "Fountain.State": FountainState, "Fountain.Session": Session, "Fountain.Connection": Connection, "Fountain.Presence": Presence, "Fountain.System": System,
        "Fountain.Query": Query, ...transactionClasses, ...jobClasses });
      registered = true;
    }
    // The application's session class is registered like any class, under a name of its own.
    // Clients are told of every session as a Fountain.Session: they never have its code.
    try {
      model.classNameOf(Object.create(SessionClass.prototype));
    } catch (error) {
      model.registerClass(SessionClass, { name: "Fountain.Session." + SessionClass.name });
    }
    this.well = well;
    this.Session = SessionClass;
    this.identityProviders = identityProviders;
    this.externalUser = externalUser;
    // Asked at every sign-in through a login service (user-model.md A5): (user, issuer, claims),
    // where user is null for one not yet made. False refuses, and disables a user who exists.
    this.admit = admit;
    this.verified = new Map(); // issuer and access token → what their service said, prepared before a call (A3a)
    // With slidingTokens, a token's lifetime is counted from when it was last used (A6).
    this.slidingTokens = slidingTokens;
    this.scrypt = scrypt;
    this.tokenLifetime = tokenLifetime;
    this.now = now;
    this.code = code; // the application's code version, which clients must have (protocol section 4.1)
    this.maxSubscriptions = maxSubscriptions; // how many subscriptions one connection may have (protocol section 6.1)
    // How long applied transactions are remembered (protocol section 10): `keep` is "acknowledged",
    // until the client says it has the answer, or for `unacknowledged` milliseconds if it never
    // does; or a number of milliseconds for every one; or Infinity. What is remembered of a client
    // whose transactions were forgotten is kept for `clients` milliseconds.
    const day = 24 * 60 * 60 * 1000;
    this.keepApplied = { keep: "acknowledged", unacknowledged: 30 * day, clients: 365 * day, ...appliedTransactions };
    const keep = this.keepApplied.keep;
    if (keep !== "acknowledged" && !(typeof(keep) === "number" && keep >= 0)) throw new Error("appliedTransactions.keep is \"acknowledged\", a number of milliseconds, or Infinity.");
    // What the server's own code threw where a client is told only that something failed (protocol
    // M3): a query's computation, and a message the server could not handle. `onError(error, { what })`.
    this.onError = onError;
    // The order in which clients' messages are taken when the server is busy, by their priority
    // classes (scheduling.md): `schedule: { budget, weights }`, or `false` to take each at once.
    this.scheduler = schedule === false ? null : new Scheduler({ ...schedule, onError: (error, context) => this.onError(error, context) });
    // Told of each worker client that ends, with how (workers.md): (end, { session, user, given }).
    this.onWorkerEnd = onWorkerEnd;
    // Gradual delivery (whitepaper 8.18, observation.md D10): when more than `threshold`
    // objects join a session at once, their records are sent `batch` at a time, in turns of
    // their own, and the rest are announced meanwhile. A client's subscription is computed
    // gradually too, `select` objects walked a turn (D11). `gradual: false` does both at once.
    this.gradual = gradual === false ? null : { threshold: 100, batch: 50, select: 500, ...gradual };
    this.unsentViews = new Set(); // the views with records announced and not yet sent
    // Passwords hashed before a call, on Node's thread pool, so that a sign-in does not hold the
    // server up for the 100 ms that scrypt takes on purpose (user-model.md A1): what a check
    // found, by stored hash and password, and hashes made of new passwords, each used once.
    this.asyncPasswords = asyncPasswords;
    this.passwordChecks = new WeakMap(); // stored hash → Map(password → whether it is right)
    this.passwordHashes = new Map(); // password → hashes made of it, not yet used
    this.unsentTimer = null;
    this.connections = new Set();
    // Maintenance (maintenance.md): null while running, or what it is; the system object that
    // every connection holds, made with the first; and the connections whose messages are held.
    this.maintenance = null;
    this.systemObject = null;
    this.heldConnections = new Set();
    this.views = new Set(); // every view not yet closed: released when the Fountain is
    // Locked subscriptions (whitepaper 3.12): volatile, gone with their connections.
    this.locks = new Map(); // object → the subscription that has it locked
    this.lockWaiting = new Map(); // object → the locked subscriptions that hold it, and wait for its lock
    this.lockNoted = new Set(); // the views to be told of locks that changed
    this.lockListeners = new Map(); // view → what tells its client
    this.liveSessions = new Map(); // token hash → the session made for it, while it has connections
    this.workerTokens = new Map(); // token hash → the session of a worker client: never stored (workers.md)
    this.workers = new Set(); // the worker clients started, until they end: stopped when the Fountain closes
    this.threads = new Set(); // the threads that answer (thread()): closed when the Fountain closes
    this.jobChange = () => {}; // the jobs' onChange, kept for cancelJob when no runner runs
    this.actor = null; // the session whose user is acting, or null: the system, with full access
    this.sessions = new Map(); // user → the sessions that are signed in as that user
    this.decoyPassword = hashPassword(newToken(), scrypt);
    this.watchers = new WeakMap(); // object → the views that hold it, or whose session it is

    // Presence (presence.md): whose each is, where each is, and which views hold each.
    this.presenceLists = new WeakMap(); // a connection's presence list → its view
    this.presenceOwner = new Map(); // presence object → the view of the connection that made it
    this.presenceAt = new Map(); // object → the presence objects at it
    this.presencePlace = new Map(); // presence object → the object it is at, as indexed
    this.presenceHolders = new Map(); // presence object → the views that hold it
    this.presenceMaker = new WeakMap(); // presence object → the view that made it, also once it has ended

    this.selectors = new Map(); // name → { name, rules, whole }: see registerSelector()
    this.observers = new Set(); // see observe()
    this.touched = new Set(); // the views whose selections changed since the last commit
    this.changeSetListeners = [];

    // After each commit (observation.md): what a held object refers to is counted again, the
    // commit's change set is made, observers whose reads it touches run again, and each session
    // that holds something it wrote, or whose selections changed, is given its delivery. All of
    // it once the transaction is stored, and its new objects have their identities.
    this.removeCommitListener = well.onCommit((change) => this.committed(change));

    // A new database is made with one user, the super user (U3).
    if (well.root.fountain === undefined) {
      if (!superUser || typeof(superUser.name) !== "string" || typeof(superUser.password) !== "string") {
        throw new Error("A new database needs its super user: createFountain({ well, superUser: { name, password } }).");
      }
      well.atomic(() => {
        well.root.fountain = new FountainState();
        const { name, password, ...fields } = superUser;
        well.root.fountain.superUser = this.makeUser({ name, ...fields }, name, password);
      });
    }
    this.state = well.root.fountain;
    // The trusted local user (user-model.md N6): made the first time it is asked for, and the same
    // user from then on, whatever name the option gives later.
    this.localUser = null;
    if (localUser !== null && localUser !== undefined) {
      if (typeof(localUser) !== "object" || typeof(localUser.name) !== "string" || localUser.name === "") {
        throw new Error("localUser is { name, ...fields }: the user every connection without a token is signed in as.");
      }
      if (!this.state.localUser) well.atomic(() => { this.state.localUser = this.makeUser({ ...localUser }, null); });
      this.localUser = this.state.localUser;
    }
    if (this.state.applied === undefined) {
      well.atomic(() => {
        this.state.applied = new AppliedByTx();
        this.state.temps = new TempsByClient();
      });
    }
    if (this.state.appliedByClient === undefined) {
      // A database from before applied transactions were forgotten: those it has are taken as
      // recorded now.
      well.atomic(() => {
        const state = this.state;
        state.appliedByClient = new AppliedByClient();
        state.appliedByTime = new AppliedByTime();
        state.appliedClients = new AppliedClientsById();
        state.appliedClientsByTime = new AppliedClientsByTime();
        const at = this.now();
        for (const applied of state.applied.members()) {
          applied.at = at;
          applied.temps = Object.freeze(Object.keys(applied.created || {}));
          state.appliedByClient.add(applied);
          state.appliedByTime.add(applied);
        }
      });
    }
    if (this.state.tokensByExpiry === undefined) {
      // A database from before tokens were swept: those it has are filed by expiry now.
      well.atomic(() => {
        this.state.tokensByExpiry = new TokensByExpiry();
        for (const token of this.state.tokens.members()) this.state.tokensByExpiry.add(token);
      });
    }
    if (this.state.jobs === undefined) {
      well.atomic(() => {
        this.state.jobs = new JobsBySequence();
        this.state.nextJob = 1;
      });
    }
    this.jobRunner = null;
    // Writes from clients (protocol section 7): who is writing, the splices of positional
    // arrays since this Fountain started, and the arrays of refused transactions, by client.
    this.writingClient = null;
    this.spliceHistory = new SpliceHistory(well.lastCommit);
    this.refused = new Map();
    // Transactions that wrote volatile objects only, and the temporary identities of what they
    // made, kept in memory instead of stored (O1): tx → record, and client and temp → identity.
    this.volatileApplied = new Map();
    this.volatileTemps = new Map();
    this.removeCheck = well.checkWrites((write) => this.checkWrite(write));
    // Queries (queries.md): computed again in the transactions that touch them, before they are stored.
    this.queries = new Queries(this);
    this.registerSelector("query", { "Fountain.Query": (query, selection) => selection.add(...query.items) });
  }

  /**
   * Makes a query for a session (queries.md): a range of an index, filtered, whose `items` follow
   * the data, computed again in every transaction that touches what it read. For a session
   * method, which returns it; the client subscribes to it with the selector "query".
   * Options: `filter(member)`, `keys: true` to send the keys, `scan`, the most entries one
   * computation examines (ten times the limit), and `maxLimit`, the largest limit a client may
   * write (100).
   */
  query(target, index, range = {}, options = {}) {
    return this.queries.make(viewOf(target).session, index, range, options);
  }

  /*------------------------------------------------------------------
   *  Background work (background.md)
   *-----------------------------------------------------------------*/

  /**
   * Starts the background work of the server: the collector, indexes and migrations
   * (Deepwell's `work`), a few steps at a time between the messages of clients, and the release
   * of external resources, such as the directories of reclaimed objects, several at once.
   *
   *   steps     at most this many steps of work in one turn (64)
   *   budget    milliseconds a turn may take: it stops after the step that passes it (8)
   *   idle      milliseconds between turns when nothing is left to do (200)
   *   releases  how many external resources are released at once (4)
   *   onError   called with what went wrong in a step or a release
   *
   * Returns `{ stop(), settled(), stats() }`; `settled()` is a promise of the moment nothing is
   * left to do, and `stats()` what the turns have done and taken (B7). Stopped when the Fountain
   * is closed.
   */
  startWork({ steps = 64, budget = 8, idle = 200, releases = 4, onError = () => {} } = {}) {
    if (this.worker !== undefined && this.worker !== null) return this.worker;
    const well = this.well;
    let stopped = false;
    let timer = null;
    let underWay = 0;
    let lastCommit = well.lastCommit;
    let waiting = []; // resolvers of settled()
    let remaining = true;
    // What the turns have done and taken, for whoever watches the server (background.md B7).
    const measures = { turns: 0, steps: 0, lastTurn: 0, longestTurn: 0, lastSteps: 0, released: 0, releaseFailures: 0, since: Date.now() };

    // (Not once stopped: a release that ends after the Fountain is closed would read the closed
    // store. Whoever waited was told at the stop.)
    const settle = () => {
      if (stopped || remaining || underWay > 0 || well.hasReleases()) return;
      for (const resolve of waiting.splice(0)) resolve();
    };
    const release = () => {
      while (!stopped && underWay < releases) {
        let next;
        try {
          next = well.releaseNext();
        } catch (error) {
          onError(error);
          return;
        }
        if (next === null) return;
        underWay++;
        next.then(() => { measures.released++; }, (error) => {
          measures.releaseFailures++;
          onError(error);
        }).finally(() => {
          underWay--;
          release();
          settle();
        });
      }
    };
    const turn = () => {
      timer = null;
      if (stopped) return;
      // In maintenance, no background work: whoever started it drives the collector (M3).
      if (this.maintenance !== null) {
        timer = setTimeout(turn, idle);
        if (typeof(timer.unref) === "function") timer.unref();
        return;
      }
      // A cut is deferred for a few transactions, in case what was cut is attached again. When
      // no transaction has come since the last turn, there is nothing to wait for.
      const quiet = well.lastCommit === lastCommit;
      lastCommit = well.lastCommit;
      let progressed = false;
      const began = performance.now();
      let done = 0;
      try {
        // Steps until the turn has taken its time, or done its steps: steps differ much in what
        // they cost, and a turn is bounded by how long clients wait (B1). The collector's steps
        // in a turn share one commit, and what is left is read once, at its end.
        const result = well.work(steps, { flush: quiet, budget });
        remaining = result.remaining;
        progressed = result.steps > 0;
        done = result.steps;
      } catch (error) {
        remaining = false;
        onError(error);
      }
      try {
        // Applied transactions older than they are kept for (protocol section 10), a few a turn.
        const forgot = this.forgetApplied(FORGET_APPLIED);
        if (forgot > 0) progressed = true;
        if (forgot === FORGET_APPLIED) remaining = true;
        // Tokens that have expired, a few a turn (user-model.md A6).
        const swept = this.sweepTokens(FORGET_APPLIED);
        if (swept > 0) progressed = true;
        if (swept === FORGET_APPLIED) remaining = true;
      } catch (error) {
        onError(error);
      }
      const took = performance.now() - began;
      measures.turns++;
      measures.steps += done;
      measures.lastSteps = done;
      measures.lastTurn = took;
      if (took > measures.longestTurn) measures.longestTurn = took;
      release();
      settle();
      // More to do: after the messages that are waiting. Nothing to do now, such as a cut that
      // is deferred and not yet due: after a while, as when nothing is left (B1).
      timer = remaining && progressed ? setTimeout(turn, 0) : setTimeout(turn, idle);
      if (typeof(timer.unref) === "function") timer.unref();
    };
    this.worker = {
      stop: () => {
        stopped = true;
        if (timer !== null) clearTimeout(timer);
        timer = null;
        this.worker = null;
        for (const resolve of waiting.splice(0)) resolve();
      },
      /** A promise of the moment the collector has nothing left to do and nothing is being released. */
      settled: () => new Promise((resolve) => {
        if (stopped) return resolve();
        waiting.push(resolve);
        remaining = true; // not known until the next turn
        if (timer !== null) clearTimeout(timer);
        timer = setTimeout(turn, 0);
      }),
      /**
       * What the turns have done since the work started: how many turns and steps, the
       * milliseconds the last and the longest turn took, the steps of the last, the releases
       * that finished and failed, whether work is left, and how many releases are under way.
       */
      stats: () => ({ ...measures, remaining, releasing: underWay }),
    };
    timer = setTimeout(turn, 0);
    if (typeof(timer.unref) === "function") timer.unref();
    return this.worker;
  }

  /*------------------------------------------------------------------
   *  Jobs (jobs.md)
   *-----------------------------------------------------------------*/

  /**
   * Queues a job, in the transaction that is under way: it runs once that is stored, when its
   * turn comes. Returns the job, for the object it works for to refer to.
   */
  enqueue(job) {
    if (!(job instanceof Job)) throw new Error("enqueue() takes a Job.");
    if (job.sequence !== null && job.sequence !== undefined) throw new Error("This job is queued already.");
    return this.well.atomic(() => {
      job.sequence = this.state.nextJob;
      this.state.nextJob = job.sequence + 1;
      job.state = "queued";
      this.state.jobs.add(job);
      return job;
    });
  }

  /**
   * Starts running jobs: `handlers` has an asynchronous function for each kind of job, called
   * with the job and `{ signal, update, fountain, well }`; `concurrency` is how many run at
   * once (4), and `limits` how many of a kind may, within that (J13); `onChange(job, from, to)` is called in each transaction that changes a job's
   * state after it was queued, for counts that clients see. Returns the runner:
   * `{ settled(), cancel(job), stop() }`.
   */
  startJobs(options = {}) {
    if (this.jobRunner !== null) return this.jobRunner;
    if (typeof(options.onChange) === "function") this.jobChange = options.onChange;
    this.jobRunner = new JobRunner(this, options);
    return this.jobRunner;
  }

  /** Cancels a job that is queued or running. */
  cancelJob(job) {
    if (this.jobRunner !== null) return this.jobRunner.cancel(job);
    if (job.state !== "queued") return;
    this.well.atomic(() => {
      job.state = "cancelled";
      this.jobChange(job, "queued", "cancelled");
      if (this.state.jobs.has(job)) this.state.jobs.delete(job);
    });
  }

  /*------------------------------------------------------------------
   *  Maintenance (maintenance.md)
   *-----------------------------------------------------------------*/

  /** The system object, which every connection holds: made the first time it is asked for. */
  get system() {
    if (this.systemObject === null) {
      const actor = this.actor;
      this.actor = null;
      try {
        this.systemObject = this.well.atomic(() => this.well.volatile(new System()));
      } finally {
        this.actor = actor;
      }
    }
    return this.systemObject;
  }

  /** Writes fields of the system object, as the server (M4). */
  updateSystem(fields) {
    if (this.closed) return;
    const system = this.system;
    const actor = this.actor;
    this.actor = null;
    try {
      this.well.atomic(() => Object.assign(system, fields));
    } finally {
      this.actor = actor;
    }
  }

  /**
   * Enters maintenance (maintenance.md): the server stops taking up clients' messages, but those
   * of `session`'s connections and pings, which it holds in order (M1); starts no job, and gives
   * those running `grace` milliseconds to finish before it stops them and queues them again (M2);
   * and does no background work (M3). Every client sees it on the system object (M4). Returns a
   * promise of the moment the jobs have wound down. Throws if it is in maintenance already.
   */
  async enterMaintenance({ reason = "maintenance", by = null, session = null, grace = 10000 } = {}) {
    if (this.closed) throw new Error("The Fountain is closed.");
    if (this.maintenance !== null) throw new Error("The server is in maintenance already (" + this.maintenance.reason + ").");
    const since = this.now();
    this.maintenance = { reason, by, session, since };
    const sessionId = session === null ? null : model.identityOf(session) ?? null;
    this.updateSystem({ state: "maintenance", reason, by, since, session: sessionId, phase: "winding down jobs", progress: null });
    if (this.jobRunner !== null) await this.jobRunner.pause(grace);
    if (this.maintenance !== null && this.maintenance.since === since) this.updateSystem({ phase: null });
  }

  /** Leaves maintenance: the messages held are taken up in order, and jobs and background work go on. */
  leaveMaintenance() {
    if (this.maintenance === null) return;
    this.maintenance = null;
    this.updateSystem({ state: "running", reason: null, by: null, since: null, session: null, phase: null, progress: null });
    if (this.jobRunner !== null) this.jobRunner.resume();
    const held = [...this.heldConnections];
    this.heldConnections.clear();
    for (const connection of held) connection.releaseHeld();
  }

  /** Whether a connection's messages are held now: in maintenance, unless it is of the session that started it (M1). */
  holdsMessagesOf(connection) {
    const maintenance = this.maintenance;
    if (maintenance === null) return false;
    return maintenance.session === null || connection.view === null || connection.view === undefined || connection.view.session !== maintenance.session;
  }

  /*------------------------------------------------------------------
   *  Validation (validate.js)
   *-----------------------------------------------------------------*/

  /**
   * Checks that what should agree does, in every layer: the collector's metadata, what is stored
   * against what is reached from the root, the records' classes, every index, each file root's
   * directories against its objects, accounts, tokens and jobs, and each subscription's selection.
   * With `{ settle: true }`, the collector is first run until it is idle, and the releases until
   * none wait, which adds the check for leaks. With `{ full: true }`, all of it in maintenance, so
   * that nothing moves meanwhile (maintenance.md). Returns a promise of a report:
   * `{ at, took, full, settled, stopped, ok, findings, counts }`. It changes nothing else.
   */
  validate(options = {}) {
    return validateFountain(this, options);
  }

  close() {
    this.closed = true;
    if (this.jobRunner) this.jobRunner.stop();
    if (this.worker) this.worker.stop();
    for (const worker of [...this.workers]) worker.stop(); // started by fork, in a job or not
    for (const thread of [...this.threads]) thread.close();
    this.threads.clear();
    for (const connection of [...this.connections]) connection.close();
    if (this.scheduler !== null) this.scheduler.close();
    for (const view of [...this.views]) this.closeView(view);
    this.removeCheck();
    this.removeCommitListener();
    this.queries.close();
    this.observers.clear();
    if (this.unsentTimer !== null) clearTimeout(this.unsentTimer);
    this.unsentTimer = null;
    this.unsentViews.clear();
  }

  /*------------------------------------------------------------------
   *  Connections (protocol.md)
   *-----------------------------------------------------------------*/

  /**
   * Deploys new client code (code-versions.md V2): from now on clients must state `code`, and
   * every open connection whose client stated another is told to reload, and closed. Its
   * client saves what it has, reloads, and recovers it with the new code.
   */
  setCode(code) {
    this.code = code;
    for (const connection of [...this.connections]) {
      if (connection.code === code) continue;
      connection.send({ type: "reload", reason: "code", code });
      connection.close();
    }
  }

  /**
   * A thread that answers (workers.md, section 2): `module`, started in a worker thread at the
   * first ask and kept, whose handlers (`answerAsks` of `@liquefy/fountain/thread`) the server
   * asks by name: `await thread.ask(name, ...args)`. For an answer that takes too long to make on
   * the server's thread. It is closed when the Fountain closes. Options: `workerData`, `env`,
   * `execArgv`, and `onEnd({ code, error })`, told when it ends by itself (it is started again at
   * the next ask).
   */
  thread(module, options = {}) {
    const thread = new AnsweringThread(module, options);
    if (this.closed) thread.closed = true;
    else this.threads.add(thread);
    return thread;
  }

  /**
   * Starts a worker client (whitepaper section 8.21): a child process that connects to this
   * server as a client of the protocol, over its IPC channel, signed in as `user`. It works on
   * what it subscribes to, in parallel with the server, and writes what it finds in
   * transactions, which every client sees as it is written. In the child, `connectParent(store)`
   * (`@liquefy/fountain/client/parent`) connects a client store.
   *
   * `thread: true` starts it in a worker thread instead, connected over its port: it starts
   * faster, and its messages are copied by structured clone instead of JSON, but it shares the
   * server's process, and a crash of the process ends both.
   *
   * `give`: objects the worker may subscribe from, by name; `connectParent` gives them to the
   * child under the same names. It is given no rights by this: it reads and writes what its user
   * may. `args`, `env` and `execArgv` go to the child.
   *
   * How it ends (documents/workers.md, "How a worker ends"):
   * - `heartbeat: { every, missed }`: the server pings it every `every` milliseconds, which
   *   `connectParent` answers by itself; after `missed` pings without a word from it, it is
   *   killed, as "unresponsive". `onAlive(time)` is told of each answer.
   * - `timeout`: the most milliseconds it may live, then it is stopped, as "timeout".
   * - `stopGrace`: `stop()` sends SIGTERM, and SIGKILL after this many milliseconds (5000). A
   *   thread is terminated at once.
   * - `killTree`: signals reach the processes it started too, and theirs (its process group on
   *   POSIX, `taskkill /T` on Windows).
   * - `stderr`: how many characters of the end of its stderr are kept (8192). What it writes there
   *   is also written to the server's stderr.
   *
   * Returns `{ child, session, exited, stop(), pid, started }` (`{ worker, ... }` for a thread).
   * `exited` always resolves, with `{ code, signal, reason, error, stderr }`, where `reason` is
   * "done", "failed", "crashed", "stopped", "unresponsive", "timeout" or "spawn-failed". When the
   * worker ends, its connection closes and its sign-in ends. Its token is never stored.
   */
  fork(module, { user, give = {}, args = [], env = {}, execArgv, thread = false, heartbeat = null, timeout = 0, stopGrace = 5000, killTree = false, stderr: keep = 8192, onAlive = null, priority = "worker" } = {}) {
    if (!user || !user.account) throw new Error("A worker client signs in as a user with an account: fork(module, { user }).");
    if (user.disabled) throw new Error("A worker client cannot sign in as a user who is disabled.");
    if (this.scheduler !== null) this.scheduler.check(priority);
    const given = {};
    for (const [name, object] of Object.entries(give)) {
      const id = model.identityOf(object);
      if (id === undefined) throw new Error("A worker is given stored objects: \"" + name + "\" is not one.");
      given[name] = { id, class: model.classNameOf(object) };
    }
    const session = this.createSession();
    this.signInAs(session, user, { token: false });
    // The worker's token is kept in memory only (D5): its sign-in lasts exactly as long as it.
    const token = newToken();
    const hash = tokenHash(token);
    this.workerTokens.set(hash, session);
    for (const object of Object.values(give)) this.give(session, object);
    const workerEnv = { ...process.env, ...env, FOUNTAIN_TOKEN: token, FOUNTAIN_CODE: this.code === null ? "" : this.code, FOUNTAIN_GIVEN: JSON.stringify(given) };

    const started = Date.now();
    let lastSeen = started;
    let reason = null; // set by what ends it: stop(), a missed heartbeat, the timeout
    let error = null; // a thread's uncaught error, or the error of starting it
    let stderr = { text: "" };
    let connection = null;
    let finished = false;
    let kill = () => {};
    const timers = [];
    let settle;
    const exited = new Promise((resolve) => { settle = resolve; });
    const handle = { session, exited, started, pid: undefined, stop: () => exited };
    const finish = ({ code = null, signal = null } = {}) => {
      if (finished) return;
      finished = true;
      for (const timer of timers) clearTimeout(timer);
      if (connection !== null) connection.close();
      this.workerTokens.delete(hash);
      this.workers.delete(handle);
      if (!this.closed) this.unbind(session, false);
      let why = reason;
      let message = error === null ? null : String(error && error.message !== undefined ? error.message : error);
      if (why === null) {
        const crash = code === 0 ? null : crashIn(stderr.text);
        if (message !== null || signal !== null) why = "crashed";
        else if (code === 0) why = "done";
        else if (crash !== null) {
          why = "crashed";
          message = crash;
        } else why = "failed";
      }
      const end = { code, signal, reason: why, error: message, stderr: stderr.text };
      if (this.onWorkerEnd !== null) {
        try {
          this.onWorkerEnd(end, { session, user, given: give });
        } catch (failure) {
          this.onError(failure, { what: "onWorkerEnd" });
        }
      }
      settle(end);
    };
    const later = (ms, action) => {
      const timer = setTimeout(action, ms);
      if (typeof(timer.unref) === "function") timer.unref();
      timers.push(timer);
    };
    const seen = () => { lastSeen = Date.now(); };
    // What the worker's side of the channel says to the server, apart from the protocol.
    const control = (message) => {
      if (message.$worker === "pong" && typeof(onAlive) === "function") onAlive(lastSeen);
    };

    // A module that is not there is not started: Node would start, and fail to load it.
    const file = module instanceof URL || String(module).startsWith("file:") ? fileURLToPath(module) : String(module);
    if (!existsSync(resolvePath(file))) {
      reason = "spawn-failed";
      error = new Error("There is no module at " + file + ".");
      finish();
      return handle;
    }
    this.workers.add(handle);

    if (thread) {
      let worker;
      try {
        worker = new Worker(module, { argv: args, env: workerEnv, stderr: true, ...(execArgv ? { execArgv } : {}) });
      } catch (failure) {
        reason = "spawn-failed";
        error = failure;
        finish();
        return handle;
      }
      let open = true;
      connection = this.connect((message) => {
        if (open) worker.postMessage(message);
      }, { priority });
      stderr = tail(worker.stderr, keep, process.stderr);
      worker.on("message", (message) => {
        seen();
        if (message !== null && typeof(message) === "object" && message.$worker !== undefined) return control(message);
        connection.receive(message);
      });
      worker.on("error", (failure) => { if (error === null) error = failure; }); // uncaught: it ends, with code 1
      worker.on("exit", (code) => {
        open = false;
        finish({ code });
      });
      kill = () => { if (open) worker.terminate(); };
      handle.worker = worker;
      handle.pid = process.pid;
      handle.stop = () => {
        if (!finished && reason === null) reason = "stopped";
        kill();
        return exited;
      };
    } else {
      const child = forkProcess(module, args, {
        env: workerEnv,
        ...(execArgv ? { execArgv } : {}),
        serialization: "json",
        stdio: ["inherit", "inherit", "pipe", "ipc"],
        detached: detachForTree(killTree),
      });
      connection = this.connect((message) => {
        if (child.connected) child.send(message);
      }, { priority });
      stderr = tail(child.stderr, keep, process.stderr);
      child.on("message", (message) => {
        seen();
        if (message !== null && typeof(message) === "object" && message.$worker !== undefined) return control(message);
        connection.receive(message);
      });
      child.on("exit", (code, signal) => {
        // What it wrote last to stderr may still be on its way: until the pipe ends, or a moment,
        // since a process it started may hold the pipe open.
        let done = false;
        const end = () => {
          if (done) return;
          done = true;
          finish({ code, signal });
        };
        if (child.stderr && !child.stderr.readableEnded) {
          child.stderr.once("end", end);
          setTimeout(end, 200).unref();
        } else end();
      });
      child.on("error", (failure) => {
        if (child.pid === undefined) {
          reason = "spawn-failed";
          error = failure;
          finish();
        } else if (error === null) error = failure;
      });
      kill = (signal) => killProcess(child, signal, killTree);
      handle.child = child;
      handle.pid = child.pid;
      handle.stop = () => {
        if (finished) return exited;
        if (reason === null) reason = "stopped";
        kill("SIGTERM");
        later(stopGrace, () => kill("SIGKILL"));
        return exited;
      };
    }

    if (heartbeat !== null && heartbeat !== false) {
      const { every = 5000, missed = 3 } = heartbeat === true ? {} : heartbeat;
      let count = 0;
      const send = handle.child ? (message) => { if (handle.child.connected) handle.child.send(message); } : (message) => handle.worker.postMessage(message);
      const beat = () => {
        if (finished) return;
        if (Date.now() - lastSeen > every * missed) {
          if (reason === null) reason = "unresponsive";
          kill("SIGKILL");
          return;
        }
        send({ $worker: "ping", n: ++count });
        later(every, beat);
      };
      later(every, beat);
    }
    if (timeout > 0) {
      later(timeout, () => {
        if (finished) return;
        if (reason === null) reason = "timeout";
        kill("SIGTERM");
        later(stopGrace, () => kill("SIGKILL"));
      });
    }
    return handle;
  }

  /**
   * A new connection, for one client: `send(message)` is how its messages leave, and the
   * connection's `receive(message)` is how the client's arrive. Call its `close()` when the
   * transport closes. `priority` is its class, by which its messages are taken when the server is
   * busy ("interactive", the default; "worker"; "background": scheduling.md).
   */
  connect(send, options = {}) {
    return new ServerConnection(this, send, options);
  }

  openConnection(connection, session) {
    this.connections.add(connection);
    const view = this.createView(session);
    // The connection's object, which its client holds, with its list of presence objects.
    const system = this.system;
    const object = new Connection(session, system);
    this.well.volatile(object);
    view.connection = object;
    this.presenceLists.set(object.presence, view);
    for (const held of [object, object.presence, system]) {
      view.volatileHeld.add(held);
      this.track(view, held);
      view.pendingJoined.add(held);
    }
    return view;
  }

  closeConnection(connection) {
    this.connections.delete(connection);
    const session = connection.view.session;
    this.endPresence(connection.view); // VO5
    if (this.systemObject !== null) this.untrack(connection.view, this.systemObject); // it outlives the connection
    this.closeView(connection.view);
    // A session that no connection uses any more is made anew from its token, if one comes back.
    const state = stateOf(session);
    if ([...state.views].every((view) => view === state.view)) this.endConnectedSession(session);
  }

  /**
   * Ends a session that connections made, when none uses it any more: it is forgotten, with
   * its own view, which would otherwise be kept, with what it holds, for as long as the Fountain.
   */
  endConnectedSession(session) {
    for (const [hash, live] of this.liveSessions) if (live === session) this.liveSessions.delete(hash);
    this.queries.sessionEnded(session); // its queries end with its last connection (queries.md Q8)
    this.closeView(stateOf(session).view);
    // No longer one of its user's sessions, which would otherwise keep it, one more for each
    // connection that ever came. Its user stays, for code that still has it to see.
    const user = session.user;
    const sessions = user !== null ? this.sessions.get(user) : undefined;
    if (sessions !== undefined && sessions.delete(session) && sessions.size === 0) this.sessions.delete(user);
  }

  /**
   * The session for a token a client presents (protocol section 4.3): the one its connections
   * share, if it has one, or one made anew for the token's user. Null if the token is not good:
   * unknown, expired, or its user disabled, also while connections share a session made from it.
   */
  sessionForToken(token) {
    const hash = tokenHash(token);
    // A worker client's token, kept in memory only: good while the worker lives and its user may.
    const worker = this.workerTokens.get(hash);
    if (worker !== undefined) return worker.user !== null && !worker.user.disabled ? worker : null;
    const live = this.liveSessions.get(hash);
    if (live !== undefined && live.user !== null) {
      const found = this.state.tokens.get(hash)[0];
      if (found !== undefined && found.expires > this.now() && !found.account.user.disabled) {
        this.usedToken(found);
        return live;
      }
      this.liveSessions.delete(hash); // its connections keep it until they close; no new one joins
    }
    const session = this.createSession();
    if (this.call(session, "resume", [token]) === true) return session;
    this.endConnectedSession(session);
    return null;
  }

  /** The object with an identity, stored or volatile, or null. It may be loaded. */
  objectFor(id) {
    if (typeof(id) !== "string") return null;
    const inMemory = this.well.inMemory(id);
    if (inMemory !== undefined) return inMemory;
    if (id.startsWith("v")) return null;
    return this.well.objectFor(id);
  }

  /*------------------------------------------------------------------
   *  Writes from clients (protocol section 7)
   *-----------------------------------------------------------------*/

  /** Runs a client's writes as its user (`as`), noting which client writes, for the splice history. */
  applyAs(target, client, action) {
    const writing = this.writingClient;
    this.writingClient = client;
    try {
      return this.as(target, action);
    } finally {
      this.writingClient = writing;
    }
  }

  /**
   * What a transaction was answered, if it was applied or refused before, or null (O1). One
   * whose record is forgotten, numbered no higher than the last of its client's that was, is
   * answered as refused, with reason `forgotten`: it is not applied again (section 10).
   */
  appliedTransaction(tx, client) {
    const found = this.volatileApplied.get(tx) || this.state.applied.get(tx)[0];
    if (found !== undefined) return found;
    if (client === undefined) client = tx.slice(0, tx.lastIndexOf("."));
    const entry = this.state.appliedClients.get(client)[0];
    if (entry !== undefined && counterOf(tx, client) <= entry.forgotten) {
      return { tx, client, commit: null, created: {}, refused: { reason: "forgotten", at: null }, forgotten: true };
    }
    return null;
  }

  /**
   * A client says every one of its transactions numbered up to `answered` has been answered:
   * it will not send them again, and will not name what they made by temporary identities. Their
   * records are forgotten, if applied transactions are kept until then (section 10). Called as
   * the system, inside the transaction of a client that says it.
   */
  acknowledgeAnswers(client, answered) {
    if (this.keepApplied.keep !== "acknowledged" || answered <= 0) return;
    const state = this.state;
    const entry = state.appliedClients.get(client)[0];
    if (entry !== undefined && answered <= entry.forgotten) return;
    const records = state.appliedByClient.members({ from: [client, 0], to: [client, answered] });
    if (records.length === 0) return; // nothing to forget: a transaction without a record was never applied
    this.forgetRecords(records);
    this.forgotUpTo(client, answered);
  }

  /** Forgets records of applied transactions, and the temporary identities they named. */
  forgetRecords(records) {
    const state = this.state;
    for (const applied of records) {
      const temps = Array.isArray(applied.temps) ? applied.temps : Object.keys(applied.created || {});
      for (const temp of temps) for (const entry of state.temps.get([applied.client, temp])) state.temps.delete(entry);
      state.applied.delete(applied);
      state.appliedByClient.delete(applied);
      state.appliedByTime.delete(applied);
    }
  }

  /** Notes that a client's transactions numbered up to `counter` are forgotten. */
  forgotUpTo(client, counter) {
    const state = this.state;
    const entry = state.appliedClients.get(client)[0];
    if (entry === undefined) {
      const made = new AppliedClient(client, counter, this.now());
      state.appliedClients.add(made);
      state.appliedClientsByTime.add(made);
      return;
    }
    if (counter > entry.forgotten) entry.forgotten = counter;
    entry.at = this.now();
  }

  /**
   * Forgets, as the system, up to `limit` applied transactions that are older than they are
   * kept for, and what is remembered of clients that have been quiet longer than that (section
   * 10). Returns how many it forgot. The background work calls it in every turn.
   */
  forgetApplied(limit = 256) {
    const { keep, unacknowledged, clients } = this.keepApplied;
    const keptFor = keep === "acknowledged" ? unacknowledged : keep;
    if (!(keptFor < Infinity)) return 0;
    const state = this.state;
    const now = this.now();
    const old = state.appliedByTime.members({ before: now - keptFor, limit });
    const quiet = state.appliedClientsByTime.members({ before: now - Math.max(clients, keptFor), limit: limit - old.length });
    if (old.length === 0 && quiet.length === 0) return 0;
    this.well.atomic(() => {
      for (const entry of quiet) {
        state.appliedClients.delete(entry);
        state.appliedClientsByTime.delete(entry);
      }
      const last = new Map(); // client → the highest counter forgotten
      for (const applied of old) {
        const counter = counterOf(applied.tx, applied.client);
        if (counter > (last.get(applied.client) ?? 0)) last.set(applied.client, counter);
      }
      this.forgetRecords(old);
      for (const [client, counter] of last) this.forgotUpTo(client, counter);
    });
    return old.length + quiet.length;
  }

  /**
   * Records, in memory, a transaction that wrote volatile objects only: `{ tx, client, commit,
   * created, refused }`, with the temporary identities of the presence objects it made. Nothing
   * stored changed, and after a restart what it names is gone, so it is not stored (O1). The
   * oldest are forgotten past a bound: a transaction is sent again soon, or not at all.
   */
  rememberVolatileApplied(record) {
    this.volatileApplied.set(record.tx, { ...record, volatile: true });
    for (const [temp, id] of Object.entries(record.created)) this.volatileTemps.set(record.client + "\u0000" + temp, id);
    for (const table of [this.volatileApplied, this.volatileTemps]) {
      while (table.size > VOLATILE_RECORDS) table.delete(table.keys().next().value);
    }
  }

  /**
   * The commit of an applied transaction. Its record is stored in the transaction itself (O1),
   * so it is the commit that last changed the record; a record of a refusal, and one written by
   * earlier code, says it.
   */
  appliedCommit(applied) {
    if (applied.commit !== null && applied.commit !== undefined) return applied.commit;
    return this.well.db.lastChanged(model.identityOf(applied)) ?? this.well.lastCommit;
  }

  /** The identity given to an object a client made, by its temporary identity, or null (W2). */
  tempIdentity(client, temp) {
    const volatile = this.volatileTemps.get(client + "\u0000" + temp);
    if (volatile !== undefined) return volatile;
    const entry = this.state.temps.get([client, temp])[0];
    return entry === undefined || entry.id === null ? null : entry.id;
  }

  /**
   * Records a client's transaction as applied, inside it (O1): the record is stored with what
   * the transaction wrote, or not at all, so that a transaction sent again after a crash is
   * never applied twice. Called inside the transaction's `atomic`, as the system. The
   * identities of what the client made exist only when the transaction is stored, and are
   * filled in then (Deepwell's `whenStoring`); the commit is the one that stores the record.
   */
  recordApplying(tx, client, created) {
    const applied = new AppliedTransaction(tx, client, null, Object.freeze({}), null, this.now(), Object.freeze([...created.keys()]));
    this.addApplied(applied);
    const entries = [];
    for (const [temp, object] of created) {
      const entry = new TempIdentity(client, temp, null);
      this.state.temps.add(entry);
      entries.push([entry, temp, object]);
    }
    if (entries.length === 0) return;
    this.well.whenStoring((identityOf) => {
      const ids = {};
      for (const [entry, temp, object] of entries) {
        const id = identityOf(object);
        if (id === undefined) continue; // made, and referred to by nothing: it stays the client's
        ids[temp] = id;
        this.well.setUnobserved(entry, "id", id);
      }
      this.well.setUnobserved(applied, "created", Object.freeze(ids));
    });
  }

  /**
   * A transaction of a client was refused: the arrays it spliced by position are remembered,
   * with which of the client's refusals it was (protocol section 7.3). `seen` is how many of
   * its refusals the client said it had been told of: the refusal is numbered after those, so
   * that the numbers go on from before a restart, where the client's count does and this one
   * starts again (review of 2026-12-05). A refusal is noted once, by its transaction `tx`: also
   * when it is answered again from the table of applied transactions, after a restart.
   */
  noteRefused(client, arrays, seen = 0, tx = null) {
    const refused = this.refusalsOf(client);
    if (tx !== null && refused.txs.has(tx)) return;
    refused.count = Math.max(refused.count, seen) + 1;
    if (tx !== null) refused.txs.set(tx, refused.count);
    for (const id of arrays) refused.arrays.set(id, refused.count);
  }

  /**
   * A transaction of a client says it was written knowing of `seen` of its refusals. A client's
   * transactions come in the order it wrote them, and each knows of as many refusals as the one
   * before at least, so what is remembered of the refusals it knows of is not needed any more:
   * it is forgotten, and so is the client, once there is nothing else to remember of it. A
   * resume's count does not do this: the pending transactions sent after it may know of fewer.
   */
  acknowledgeRefusals(client, seen) {
    const refused = this.refused.get(client);
    if (refused === undefined || seen <= refused.acknowledged) return;
    refused.acknowledged = seen;
    for (const table of [refused.arrays, refused.txs]) {
      for (const [key, number] of table) if (number <= seen) table.delete(key);
    }
    if (refused.arrays.size === 0 && refused.txs.size === 0 && refused.count <= seen) this.refused.delete(client);
  }

  /** A client says it has been told of `count` refusals: its next is numbered after them. */
  sawRefusals(client, count) {
    const refused = this.refusalsOf(client);
    refused.count = Math.max(refused.count, count);
  }

  /**
   * What is remembered of a client's refusals: `count`, the number of the last; `arrays`, the
   * arrays they spliced by position, by the number of the last refusal that did; `txs`, the
   * refused transactions noted, by number; and `acknowledged`, how many the client's
   * transactions have said they knew of. The clients least recently refused or resumed are
   * forgotten past a bound, as a restart forgets them all.
   */
  refusalsOf(client) {
    let refused = this.refused.get(client);
    if (refused === undefined) refused = { count: 0, arrays: new Map(), txs: new Map(), acknowledged: 0 };
    else this.refused.delete(client);
    this.refused.set(client, refused);
    while (this.refused.size > REFUSED_CLIENTS) this.refused.delete(this.refused.keys().next().value);
    return refused;
  }

  /**
   * Whether a refused transaction of a client spliced an array, in a refusal the client did not
   * know of when it wrote: `seen` is how many of its refusals it had been told of. The positions
   * of such a splice cannot be trusted. One written knowing of the refusal can.
   */
  refusedSince(client, id, seen) {
    const refused = this.refused.get(client);
    return refused !== undefined && (refused.arrays.get(id) ?? 0) > seen;
  }

  /**
   * Records a refused transaction in the table of applied transactions, as the system: it wrote
   * nothing. `answered` is what the transaction said of the answers its client had (section 10).
   */
  recordApplied(tx, client, commit, ids, created, refused, answered = 0) {
    const freeze = (value) => JSON.parse(JSON.stringify(value), (key, item) => (item !== null && typeof(item) === "object" ? Object.freeze(item) : item));
    this.well.atomic(() => {
      this.addApplied(new AppliedTransaction(tx, client, commit, freeze(ids), refused === null ? null : freeze(refused), this.now(), Object.freeze(Object.keys(ids))));
      for (const [temp, id] of Object.entries(ids)) this.state.temps.add(new TempIdentity(client, temp, id));
      this.acknowledgeAnswers(client, answered);
    });
  }

  /** Adds a record to the table of applied transactions, and its indexes. */
  addApplied(applied) {
    this.state.applied.add(applied);
    this.state.appliedByClient.add(applied);
    this.state.appliedByTime.add(applied);
  }

  /** Makes an object a root that a client may name: a session's method returned it (whitepaper section 4.5). */
  give(target, object) {
    stateOf(viewOf(target).session).given.add(object);
  }

  /**
   * Whether the server gave a session an object as a root: the session's own fields refer to it,
   * a method granted it, or a method returned it. Not what the session knows of through what it
   * holds.
   */
  gave(target, object) {
    const session = viewOf(target).session;
    const state = stateOf(session);
    if (state.grants.has(object) || state.given.has(object)) return true;
    return Object.keys(session).some((key) => session[key] === object);
  }

  /*------------------------------------------------------------------
   *  Observation (observation.md)
   *-----------------------------------------------------------------*/

  committed(change) {
    // What the application's callbacks and the transports throw stops none of the rest: each
    // connection is sent its delivery all the same (C1). The first is thrown at the end, and
    // Deepwell gives it to its onError, since the commit is stored (review of 2026-12-05).
    const errors = [];
    const guard = (action) => {
      try {
        action();
      } catch (error) {
        errors.push(error);
      }
    };
    guard(() => this.tellLocks());
    // The splices of arrays, for transforming the positional splices of clients (protocol 7.3).
    if (change.commit !== null) {
      for (const event of change.events) {
        if (event.type !== "splice" || !Array.isArray(event.object)) continue;
        const id = model.identityOf(event.object);
        if (id === undefined) continue;
        this.spliceHistory.record(id, { commit: change.commit, client: this.writingClient, at: Number(event.index), remove: (event.removed || []).length, insert: (event.added || []).length });
      }
    }
    const eventsByState = new Map(); // state → Map(object → its events in this commit)
    for (const event of change.events) {
      const states = this.watchers.get(event.object);
      if (states === undefined) continue;
      for (const state of states) {
        let byObject = eventsByState.get(state);
        if (byObject === undefined) eventsByState.set(state, byObject = new Map());
        if (!byObject.has(event.object)) byObject.set(event.object, []);
        byObject.get(event.object).push(event);
      }
    }
    for (const object of change.created) outgoingCache.delete(object);
    for (const object of change.volatileCreated || []) outgoingCache.delete(object);
    for (const object of change.changed) outgoingCache.delete(object);
    for (const object of change.changed) {
      const states = this.watchers.get(object);
      if (states !== undefined) for (const state of [...states]) this.retrack(state, object);
    }
    guard(() => this.presenceChanged(change));

    const changeSet = ChangeSet.fromCommit(change);
    for (const listener of [...this.changeSetListeners]) guard(() => listener(changeSet));
    for (const observer of [...this.observers]) {
      if (this.observers.has(observer) && touches(changeSet, observer.reads)) guard(() => observer.run(changeSet));
    }

    const states = new Set([...this.touched, ...eventsByState.keys()]);
    this.touched.clear();
    // The client record of an object, encoded once for all the sessions given this commit.
    const records = new Map();
    const recordOf = (object) => {
      let record = records.get(object);
      if (record === undefined) records.set(object, record = clientRecord(this.well, object));
      return record;
    };
    for (const state of states) guard(() => this.deliver(state, change.commit, eventsByState.get(state) || new Map(), recordOf));
    if (errors.length > 0) throw errors[0];
  }

  deliver(state, commit, eventsByObject, recordOf, { whole = false, unsent = 0 } = {}) {
    const gradual = whole || this.gradual === null ? null : this.gradual;
    const delivery = makeDelivery(this.well, state, commit, eventsByObject, recordOf, { gradual, unsent });
    if (state.unsent.size > 0) this.scheduleUnsent(state);
    if (delivery === null) return;
    // Kept until taken only where nothing listens: a connection sends each as it is made.
    if (state.deliveryListeners.length === 0) state.outbox.push(delivery);
    // Every connection of the view is sent it, also when sending to one throws (C1).
    let failed = null;
    for (const listener of [...state.deliveryListeners]) {
      try {
        listener(delivery);
      } catch (error) {
        failed ??= error;
      }
    }
    if (failed !== null) throw failed;
  }

  /**
   * A view has records announced and not yet sent: they go a batch at a time, a batch for each
   * such view in a turn of its own, so that the messages of other clients come between
   * (whitepaper 8.18).
   */
  scheduleUnsent(state) {
    this.unsentViews.add(state);
    if (this.unsentTimer !== null) return;
    this.unsentTimer = setTimeout(() => {
      this.unsentTimer = null;
      this.sendUnsent();
    }, 0);
  }

  /** Sends a batch of the records announced to each view, and goes on in another turn while any are left. */
  sendUnsent() {
    for (const state of [...this.unsentViews]) {
      if (state.closed || state.unsent.size === 0) {
        this.unsentViews.delete(state);
        continue;
      }
      this.deliver(state, null, new Map(), undefined, { unsent: this.gradual === null ? state.unsent.size : this.gradual.batch });
      if (state.unsent.size === 0) this.unsentViews.delete(state);
    }
    if (this.unsentViews.size > 0 && this.unsentTimer === null) {
      this.unsentTimer = setTimeout(() => {
        this.unsentTimer = null;
        this.sendUnsent();
      }, 0);
    }
  }

  /** Sends at once what has been announced to a view and not sent: for tests, and for code that must have it all. */
  sendAllUnsent(target) {
    const state = viewOf(target);
    if (state.unsent.size > 0) this.deliver(state, null, new Map(), undefined, { unsent: state.unsent.size });
    this.unsentViews.delete(state);
  }

  /*------------------------------------------------------------------
   *  Presence (protocol section 12; presence.md)
   *-----------------------------------------------------------------*/

  /**
   * After a transaction: presence objects that entered a connection's list are its, those that
   * left it have ended, and those that moved are held by the views that hold where they are now.
   */
  presenceChanged(change) {
    const lists = new Set();
    const placed = new Set();
    for (const event of change.events) {
      const owner = this.presenceLists.get(event.object);
      if (owner !== undefined) lists.add(owner);
      else if (this.presenceOwner.has(event.object)) placed.add(event.object);
    }
    for (const view of lists) {
      if (view.closed) continue;
      const now = new Set(world.withoutRecording(() => [...view.connection.presence]));
      for (const presence of [...view.ownPresence]) if (!now.has(presence)) this.endOne(presence);
      for (const presence of now) {
        if (!(presence instanceof Presence) || this.presenceOwner.has(presence)) continue;
        if (this.presenceMaker.has(presence) && this.presenceMaker.get(presence) !== view) continue;
        view.ownPresence.add(presence);
        this.presenceOwner.set(presence, view);
        this.presenceMaker.set(presence, view);
        placed.add(presence);
      }
    }
    for (const presence of placed) if (this.presenceOwner.has(presence)) this.place(presence);
  }

  /** Indexes a presence object by where it is, and gives it to the views that hold that (VO4). */
  place(presence) {
    const at = world.withoutRecording(() => presence.at);
    const before = this.presencePlace.get(presence);
    if (before !== at) {
      if (before !== undefined) this.unindexPresence(presence, before);
      if (model.isSynchronized(at)) {
        this.presencePlace.set(presence, at);
        if (!this.presenceAt.has(at)) this.presenceAt.set(at, new Set());
        this.presenceAt.get(at).add(presence);
      }
    }
    const wanted = new Set([this.presenceOwner.get(presence)]);
    if (model.isSynchronized(at)) {
      for (const view of this.watchers.get(at) || []) if (view.holders.has(at)) wanted.add(view);
    }
    const current = this.presenceHolders.get(presence) || new Set();
    for (const view of current) if (!wanted.has(view)) this.releasePresence(view, presence);
    for (const view of wanted) if (!current.has(view)) this.holdPresence(view, presence);
  }

  unindexPresence(presence, at) {
    this.presencePlace.delete(presence);
    const there = this.presenceAt.get(at);
    if (there === undefined) return;
    there.delete(presence);
    if (there.size === 0) this.presenceAt.delete(at);
  }

  holdPresence(view, presence) {
    if (view.closed || view.volatileHeld.has(presence)) return;
    if (!this.presenceHolders.has(presence)) this.presenceHolders.set(presence, new Set());
    this.presenceHolders.get(presence).add(view);
    view.volatileHeld.add(presence);
    this.track(view, presence);
    if (view.pendingLeft.has(presence)) view.pendingLeft.delete(presence); // held all along
    else view.pendingJoined.add(presence);
    this.touched.add(view);
  }

  releasePresence(view, presence) {
    const holders = this.presenceHolders.get(presence);
    if (holders !== undefined) holders.delete(view);
    if (!view.volatileHeld.delete(presence)) return;
    this.untrack(view, presence);
    if (view.pendingJoined.has(presence)) view.pendingJoined.delete(presence); // never sent
    else view.pendingLeft.add(presence);
    this.touched.add(view);
  }

  /** A presence object has ended: every view that held it lets it go (VO5). */
  endOne(presence) {
    const owner = this.presenceOwner.get(presence);
    for (const view of [...(this.presenceHolders.get(presence) || [])]) this.releasePresence(view, presence);
    this.presenceHolders.delete(presence);
    const at = this.presencePlace.get(presence);
    if (at !== undefined) this.unindexPresence(presence, at);
    this.presenceOwner.delete(presence);
    if (owner !== undefined) owner.ownPresence.delete(presence);
  }

  /**
   * Ends the presence objects of a connection's view, by emptying its list, as the system: what
   * the client is sent of it, and what everyone else is, is what a write to the list gives.
   */
  endPresence(view) {
    if (view.connection === null || view.closed) return;
    const list = view.connection.presence;
    if (world.withoutRecording(() => list.length) === 0) return;
    const actor = this.actor;
    this.actor = null;
    try {
      this.well.atomic(() => list.splice(0, list.length));
    } finally {
      this.actor = actor;
    }
  }

  /** The presence objects a view holds: its own and the others' where it is. For tests and diagnosis. */
  presenceOf(target) {
    return [...viewOf(target).volatileHeld].filter((object) => object instanceof Presence);
  }

  /** Calls `listener(changeSet)` after every commit, with what it wrote. Returns a remover. */
  onChangeSet(listener) {
    this.changeSetListeners.push(listener);
    return () => { this.changeSetListeners = this.changeSetListeners.filter((other) => other !== listener); };
  }

  /**
   * Observes a computation by what it reads (observation.md section 3): runs `compute`,
   * records what it read by identity and field, and after every commit whose change set touches
   * that, runs it again and calls `changed(value, changeSet)`. It holds no object in memory:
   * what it read may be unloaded, and is read again when it runs. Returns
   * `{ value, reads, stop() }`.
   */
  observe(compute, changed = () => {}) {
    const fountain = this;
    const observer = {
      value: undefined,
      reads: new Map(),
      run(changeSet) {
        const { value, reads } = recordReads(compute);
        observer.value = value;
        observer.reads = reads;
        if (changeSet !== undefined) changed(value, changeSet);
      },
      stop() { fountain.observers.delete(observer); },
    };
    observer.run();
    this.observers.add(observer);
    return observer;
  }

  /**
   * The deliveries of a session not yet taken, in order: what a client is to be sent
   * (observation.md section 4). What changed since the last commit, such as a new session, is
   * made into a delivery first.
   */
  takeDeliveries(target, { whole = false } = {}) {
    const state = viewOf(target);
    if (state.pendingJoined.size > 0 || state.pendingLeft.size > 0 || state.pendingMemberships.size > 0) {
      this.touched.delete(state);
      this.deliver(state, this.well.lastCommit, new Map(), undefined, { whole });
    }
    const outbox = state.outbox;
    state.outbox = [];
    return outbox;
  }

  /** Calls `listener(delivery)` for each delivery of a session as it is made. Returns a remover. */
  onDelivery(target, listener) {
    const state = viewOf(target);
    state.deliveryListeners.push(listener);
    return () => { state.deliveryListeners = state.deliveryListeners.filter((other) => other !== listener); };
  }

  /** The records of what a session holds, by identity, as its client should have them: for tests and diagnosis. */
  clientView(target) {
    const state = viewOf(target);
    const view = new Map();
    for (const object of [state.session, ...state.volatileHeld, ...state.holders.keys()]) {
      if (state.unsent.has(object)) continue; // announced, its record not yet sent
      const id = model.identityOf(object);
      if (id !== undefined) view.set(id, clientRecord(this.well, object));
    }
    return view;
  }

  get superUser() {
    return this.state.superUser;
  }

  isSuperUser(user) {
    return user !== null && user !== undefined && user === this.state.superUser;
  }

  /*------------------------------------------------------------------
   *  Users and accounts (user-model.md sections 2 and 4)
   *-----------------------------------------------------------------*/

  /** The state at `root.fountain`, while a database is being made: `this.state` is not set yet. */
  get stored() {
    return this.state || this.well.root.fountain;
  }

  accountNamed(name) {
    return typeof(name) === "string" ? this.stored.accounts.get(name)[0] || null : null;
  }

  /**
   * Makes a user, with an account. `signInName` is the name the user signs in by with a
   * password, or null for a user who signs in through an external service only. The user's
   * class is the one registered as the application's, if `fields` is not a user already.
   */
  makeUser(fields, signInName, password) {
    return this.well.atomic(() => {
      if (signInName !== null && this.accountNamed(signInName) !== null) {
        throw new AuthenticationError("There is already a user who signs in as \"" + signInName + "\".");
      }
      const user = fields instanceof User ? fields : new User(fields);
      if (user.account !== null) throw new AuthenticationError("This user has an account already.");
      const account = new Account(user, signInName);
      if (password !== undefined) account.password = this.passwordHash(password);
      user.account = account;
      this.stored.accounts.add(account);
      return user;
    });
  }

  /** Records that a user is the one an external login service calls `subject`. */
  addIdentity(user, issuer, subject) {
    return this.well.atomic(() => {
      if (this.state.identities.get([issuer, subject]).length > 0) throw new AuthenticationError("That identity belongs to a user already.");
      const identity = new Identity(user.account, issuer, subject);
      user.account.identities.push(identity);
      this.state.identities.add(identity);
      return identity;
    });
  }

  /** Disables a user: they cannot sign in, their sessions end, and their tokens are good no more. */
  disable(user) {
    if (!user || !user.account) throw new AuthenticationError("Only a user with an account can be disabled: this one was removed.");
    this.well.atomic(() => {
      user.disabled = true;
      for (const token of [...user.account.tokens]) this.forgetToken(token);
    });
    for (const session of [...(this.sessions.get(user) || [])]) this.unbind(session, false);
  }

  /**
   * A token is used: with sliding tokens, its expiry moves to a lifetime from now, written at
   * most once a minute (user-model.md A6).
   */
  usedToken(token) {
    if (!this.slidingTokens || token === null || token === undefined) return;
    const now = this.now();
    if (now - (token.expires - this.tokenLifetime) < 60 * 1000 || token.expires <= now) return;
    this.well.atomic(() => { token.expires = now + this.tokenLifetime; });
  }

  /**
   * The user a token is good for, or null: unknown, expired, or a disabled user's. A worker's
   * token is good while the worker lives. With sliding tokens, asking counts as a use. For HTTP
   * requests (`authenticate`).
   */
  userOfToken(token) {
    if (typeof(token) !== "string" || token === "") return null;
    const hash = tokenHash(token);
    const worker = this.workerTokens.get(hash);
    if (worker !== undefined) return worker.user !== null && !worker.user.disabled ? worker.user : null;
    const found = this.state.tokens.get(hash)[0];
    if (found === undefined || found.expires <= this.now() || found.account.user.disabled) return null;
    this.usedToken(found);
    return found.account.user;
  }

  /** Ends the sign-in a token stands for: its session, in every connection, and the token. */
  endToken(token) {
    if (typeof(token) !== "string" || token === "") return;
    const hash = tokenHash(token);
    const live = this.liveSessions.get(hash);
    if (live !== undefined) this.unbind(live, true);
    const found = this.state.tokens.get(hash)[0];
    if (found !== undefined) this.forgetToken(found);
  }

  /** A session's connection was used: its token, if it has one, slides (A6). */
  usedSession(session) {
    if (!this.slidingTokens) return;
    const state = sessionStates.get(session);
    if (state !== undefined && state.token !== null) this.usedToken(state.token);
  }

  /** Forgets up to `limit` tokens that have expired, oldest first. Returns how many. Done by startWork. */
  sweepTokens(limit = 64) {
    const expired = this.state.tokensByExpiry.members({ before: this.now(), limit });
    if (expired.length > 0) this.well.atomic(() => { for (const token of expired) this.forgetToken(token); });
    return expired.length;
  }

  /** Enables a user who was disabled: they can sign in again. */
  enable(user) {
    if (!user || !user.account) throw new AuthenticationError("Only a user with an account can be enabled: this one was removed.");
    this.well.atomic(() => { user.disabled = false; });
  }

  /**
   * Removes a user (user-model.md U7): disables them, which ends their sessions and tokens, and
   * forgets their account, with its identities at login services, so that the name they signed
   * in by is free. Nothing is deleted: the user object stays, disabled and without an account,
   * for as long as anything refers to it, such as what they own. The super user and the local
   * user are not removed.
   */
  removeUser(user) {
    if (!(user instanceof User) || user.account === null) throw new AuthenticationError("Only a user with an account can be removed.");
    if (this.isSuperUser(user)) throw new AuthenticationError("The super user is not removed.");
    if (user === this.localUser) throw new AuthenticationError("The local user is not removed.");
    this.disable(user);
    this.well.atomic(() => {
      const account = user.account;
      for (const identity of [...account.identities]) {
        if (this.state.identities.has(identity)) this.state.identities.delete(identity);
      }
      if (this.state.accounts.has(account)) this.state.accounts.delete(account);
      user.account = null;
    });
  }

  /**
   * Sets a user's password, as an administrator's reset: the user then signs in by their name
   * with it. Their sessions and tokens are kept; to end them as well, disable the user and enable
   * them again. A user who signs in through an external service only has no password to set.
   */
  setPassword(user, password) {
    if (!user || !user.account || user.account.name === null) throw new AuthenticationError("Only a user who signs in by a name has a password to set.");
    if (typeof(password) !== "string" || password === "") throw new AuthenticationError("A password is a string that is not empty.");
    this.well.atomic(() => { user.account.password = this.passwordHash(password); });
  }

  /**
   * Signs a session in as a user, for server code that has made sure of who the user is itself:
   * a session method that asked another system, say. Returns a token for the client to keep, as
   * `signIn` does, or null if the user is disabled. With `{ token: false }`, no token is issued,
   * and the sign-in lasts as long as the session.
   */
  signInAs(session, user, { token = true } = {}) {
    if (!user || !user.account) throw new AuthenticationError("signInAs() signs a session in as a user with an account.");
    if (user.disabled) return null;
    return this.well.atomic(() => this.bind(session, user.account, null, { token }));
  }

  /**
   * The account of the user a login service calls `subject`: the one it was found to be before,
   * or one made now, of the fields `externalUser(issuer, claims)` gives. Null if no user is made
   * for it, the user is disabled, or `admit` refuses them, which disables one who exists
   * (user-model.md A5). In a transaction.
   */
  accountForIdentity(issuer, subject, claims = {}) {
    let identity = this.state.identities.get([issuer, subject])[0];
    if (identity === undefined) {
      if (this.admit !== null && this.admit(null, issuer, claims) === false) return null;
      const fields = this.externalUser ? this.externalUser(issuer, claims) : null;
      if (!fields) return null;
      const user = this.makeUser(fields, null);
      identity = this.addIdentity(user, issuer, subject);
      return identity.account;
    }
    const user = identity.account.user;
    if (user.disabled) return null;
    // Whether the user may still come in, from what the service says of them now (A5).
    if (this.admit !== null && this.admit(user, issuer, claims) === false) {
      this.disable(user);
      return null;
    }
    return identity.account;
  }

  /**
   * A session signed in as the user of an identity that the transport verified, such as by a
   * cookie of another system as the WebSocket was opened (websocket.md WS8): found or made as
   * `signInWith` finds or makes it, and asked about by `admit`. No token is issued, as the
   * transport verifies each connection again. Null if there is no user for it.
   */
  sessionForIdentity({ issuer, subject, claims = {} }) {
    const session = this.createSession();
    const actor = this.actor;
    this.actor = null; // trusted code, as a remote method is
    let account;
    try {
      account = this.well.atomic(() => this.accountForIdentity(issuer, subject, claims));
      if (account !== null) this.signInAs(session, account.user, { token: false });
    } finally {
      this.actor = actor;
    }
    if (account !== null) return session;
    this.endConnectedSession(session);
    return null;
  }

  /**
   * The session of a connection that came without a token: anonymous, or signed in as the local
   * user if the Fountain has one (user-model.md N6). No token is issued for it: the next connection
   * is signed in the same way.
   */
  connectionSession() {
    const session = this.createSession();
    const local = this.localUser;
    if (local !== null && !local.disabled) this.signInAs(session, local, { token: false });
    return session;
  }

  forgetToken(token) {
    this.well.atomic(() => {
      this.state.tokens.delete(token);
      if (this.state.tokensByExpiry.has(token)) this.state.tokensByExpiry.delete(token);
      const tokens = token.account.tokens;
      const at = tokens.indexOf(token);
      if (at !== -1) tokens.splice(at, 1);
    });
  }

  /*------------------------------------------------------------------
   *  Sessions (user-model.md section 3)
   *-----------------------------------------------------------------*/

  /** A new session, with no user: what a connection starts with. */
  createSession() {
    const session = new this.Session();
    const state = { fountain: this, session, grants: new Set(), given: new Set(), effects: [], token: null, views: new Set(), view: null };
    sessionStates.set(session, state);
    this.well.volatile(session);
    state.view = this.createView(session);
    return session;
  }

  /** A new view of a session: what one more client of it holds. A connection makes one. */
  createView(session) {
    const view = {
      fountain: this, session, closed: false,
      subscriptions: new Set(), subs: new Map(), nextSub: 1,
      holders: new Map(), outgoing: new Map(), incoming: new Map(),
      // What the client is to be sent (observation.md section 4).
      pendingJoined: new Set([session]), pendingLeft: new Set(), sentIds: new Map(), outbox: [], deliveryListeners: [],
      // Objects announced to the client whose records are still to be sent, and the identities of
      // what was announced, until it is sent or has left (whitepaper 8.18).
      unsent: new Set(), announcedIds: new Map(),
      // What its client said it holds, while it is being resumed: { held, commit } (protocol section 11.2).
      resumed: null,
      // Which of its subscriptions hold what (selections.md section 4).
      pendingMemberships: new Set(),
      // Its connection's object, and the volatile objects it holds besides its session: the
      // connection, its presence list, and presence objects, its own and others' (presence.md).
      connection: null, volatileHeld: new Set(), ownPresence: new Set(),
    };
    view[VIEW] = view;
    stateOf(session).views.add(view);
    this.views.add(view);
    this.track(view, session); // a client knows of what its session refers to (S1)
    return view;
  }

  /** Ends a view: its subscriptions are released, and it is forgotten. */
  closeView(view) {
    if (view.closed) return;
    for (const subscription of [...view.subscriptions]) subscription.release();
    this.lockListeners.delete(view);
    this.lockNoted.delete(view);
    this.untrack(view, view.session);
    view.closed = true;
    this.views.delete(view);
    this.touched.delete(view);
    stateOf(view.session).views.delete(view);
  }

  /*------------------------------------------------------------------
   *  What a session holds, and knows of (user-model.md section 8)
   *-----------------------------------------------------------------*/

  /** Starts counting what an object refers to, for a session that holds it. */
  track(state, object) {
    const ids = outgoingIdentities(object);
    state.outgoing.set(object, ids);
    for (const id of ids) {
      const referrers = state.incoming.get(id);
      if (referrers === undefined) state.incoming.set(id, new Set([object]));
      else referrers.add(object);
    }
    let states = this.watchers.get(object);
    if (states === undefined) this.watchers.set(object, states = new Set());
    states.add(state);
  }

  untrack(state, object) {
    const ids = state.outgoing.get(object);
    if (ids === undefined) return;
    state.outgoing.delete(object);
    for (const id of ids) {
      const referrers = state.incoming.get(id);
      referrers.delete(object);
      if (referrers.size === 0) state.incoming.delete(id);
    }
    const states = this.watchers.get(object);
    if (states !== undefined) states.delete(state);
  }

  /** An object a session holds was written: what it refers to is counted again. */
  retrack(state, object) {
    this.untrack(state, object);
    this.track(state, object);
  }

  /** Objects joined and left the selection of one of a session's subscriptions. */
  selectionChanged(state, subscription, joined, left) {
    // A locked subscription's lock follows its members (L3).
    if (subscription.lock !== null) {
      for (const object of joined) this.takeLock(subscription, object);
      for (const object of left) this.dropLock(subscription, object);
    }
    for (const object of joined) state.pendingMemberships.add(object);
    for (const object of left) state.pendingMemberships.add(object);
    if (joined.length > 0 || left.length > 0) this.touched.add(state);
    for (const object of joined) {
      let holders = state.holders.get(object);
      if (holders === undefined) {
        state.holders.set(object, holders = new Set());
        // Held from now on: if it is locked, the client is told.
        if (this.locks.has(object)) {
          (state.lockNotes ??= new Set()).add(object);
          this.lockNoted.add(state);
        }
        if (!state.outgoing.has(object)) this.track(state, object);
        if (state.pendingLeft.has(object)) {
          state.pendingLeft.delete(object); // held all along
          if (state.announcedIds.has(object)) state.unsent.add(object); // its record still to be sent
        } else {
          state.pendingJoined.add(object);
        }
        this.touched.add(state);
        // The presence objects at what it holds now (VO4).
        for (const presence of this.presenceAt.get(object) || []) this.holdPresence(state, presence);
      }
      holders.add(subscription);
    }
    for (const object of left) {
      const holders = state.holders.get(object);
      if (holders === undefined) continue;
      holders.delete(subscription);
      if (holders.size > 0) continue;
      state.holders.delete(object);
      if (state.lockSent !== undefined) state.lockSent.delete(object); // a stub is not told of locks
      if (object === state.session) continue;
      this.untrack(state, object);
      if (state.pendingJoined.has(object)) {
        state.pendingJoined.delete(object); // never sent
      } else {
        state.unsent.delete(object); // announced, perhaps, and its record not sent: it leaves too
        state.pendingLeft.add(object);
      }
      this.touched.add(state);
      // The presence objects at what it no longer holds, but its own (VO4).
      for (const presence of this.presenceAt.get(object) || []) {
        if (this.presenceOwner.get(presence) !== state) this.releasePresence(state, presence);
      }
    }
  }

  /** A session for a given user, for server code that acts as that user, and for tests. */
  sessionFor(user) {
    const session = this.createSession();
    this.setUser(session, user);
    return session;
  }

  setUser(session, user) {
    const before = session.user;
    if (before === user) return;
    if (before !== null) {
      const sessions = this.sessions.get(before); // none: the session ended with its connections
      if (sessions !== undefined) {
        sessions.delete(session);
        if (sessions.size === 0) this.sessions.delete(before);
      }
    }
    if (user !== null) {
      if (!this.sessions.has(user)) this.sessions.set(user, new Set());
      this.sessions.get(user).add(session);
    }
    session.user = user;
  }

  /**
   * Binds a session to the user of an account, and issues a token unless it resumes one, or is
   * told not to. Server code calls `signInAs`.
   */
  bind(session, account, resumed = null, { token: issue = true } = {}) {
    this.unbind(session, false);
    let token = null;
    if (resumed === null && issue) {
      token = newToken();
      resumed = new Token(account, tokenHash(token), this.now() + this.tokenLifetime);
      account.tokens.push(resumed);
      this.state.tokens.add(resumed);
      this.state.tokensByExpiry.add(resumed);
    }
    stateOf(session).token = resumed;
    if (resumed !== null) this.liveSessions.set(resumed.hash, session);
    this.setUser(session, account.user);
    session.signedIn();
    return token;
  }

  /** Ends a session's sign-in: no user, no subscriptions, no grants. With `forget`, its token ends too. */
  unbind(session, forget) {
    const state = stateOf(session);
    for (const view of state.views) this.endPresence(view); // presence ends with the sign-in
    for (const view of state.views) for (const subscription of [...view.subscriptions]) subscription.release();
    this.queries.sessionEnded(session);
    state.grants.clear();
    state.given.clear();
    if (state.token !== null && this.liveSessions.get(state.token.hash) === session) this.liveSessions.delete(state.token.hash);
    if (forget && state.token !== null && this.state.tokens.has(state.token)) this.forgetToken(state.token);
    state.token = null;
    this.setUser(session, null);
  }

  /** The sessions that are signed in as a user. */
  sessionsOf(user) {
    return [...(this.sessions.get(user) || [])];
  }

  /*------------------------------------------------------------------
   *  Remote methods (user-model.md section 6)
   *-----------------------------------------------------------------*/

  /** The names of the methods a client may call on a session of the given class. */
  remoteMethods(SessionClass = this.Session) {
    const names = new Set(Session.remote);
    for (let scan = SessionClass.prototype; scan !== Session.prototype && scan !== null; scan = Object.getPrototypeOf(scan)) {
      for (const name of Object.getOwnPropertyNames(scan)) {
        const descriptor = Object.getOwnPropertyDescriptor(scan, name);
        if (typeof(descriptor.value) === "function" && !NOT_REMOTE.has(name)) names.add(name);
      }
    }
    return [...names].sort();
  }

  /**
   * Calls a remote method of a session, as a client's call does: trusted code, with full
   * access, as one transaction that is made whole or not at all. What the method registered
   * with `afterCommit` is done when the transaction has been stored.
   */
  call(target, name, args = []) {
    const session = viewOf(target).session;
    const state = stateOf(session);
    if (state.fountain !== this) throw new Error("This session belongs to another Fountain.");
    if (typeof(name) !== "string" || !this.remoteMethods(session.constructor).includes(name)) {
      throw new AuthorizationError("A session has no remote method \"" + String(name) + "\".");
    }
    const actor = this.actor;
    const effects = state.effects;
    state.effects = [];
    let result;
    let after;
    this.actor = null; // a session's method is trusted code
    try {
      result = this.well.atomic(() => session[name](...args));
      after = state.effects;
    } finally {
      this.actor = actor;
      state.effects = effects;
    }
    for (const effect of after) effect();
    return result;
  }

  /** Whether a password is the one stored: what was found before the call, if it was, or found now. */
  checkPassword(password, stored) {
    const known = this.passwordChecks.get(stored);
    if (known !== undefined && known.has(password)) {
      const right = known.get(password);
      known.delete(password);
      return right;
    }
    return verifyPassword(password, stored);
  }

  /** What is stored for a new password: a hash made before the call, if one was, or made now. */
  passwordHash(password) {
    const made = this.passwordHashes.get(password);
    if (made !== undefined && made.length > 0) {
      const hash = made.shift();
      if (made.length === 0) this.passwordHashes.delete(password);
      return hash;
    }
    return hashPassword(password, this.scrypt);
  }

  /**
   * Whether a remote method hashes passwords, and its call is prepared: the built-in ones that
   * sign in, change a password, and make a user.
   */
  preparesCall(name) {
    if (name === "signInWith") return true;
    return this.asyncPasswords && (name === "signIn" || name === "changePassword" || name === "createUser");
  }

  /** The verifier of a login service, or null. */
  identityProvider(issuer) {
    if (typeof(issuer) !== "string" || !Object.hasOwn(this.identityProviders, issuer)) return null;
    const verify = this.identityProviders[issuer];
    return typeof(verify) === "function" ? verify : null;
  }

  /** What a login service said of an access token, asked before the call, used once; or undefined. */
  takeVerified(issuer, accessToken) {
    const key = issuer + "\n" + accessToken;
    const list = this.verified.get(key);
    if (list === undefined) return undefined;
    const entry = list.shift();
    if (list.length === 0) this.verified.delete(key);
    return entry;
  }

  /**
   * Calls a method of a session as a client's call does: prepared first, outside any
   * transaction, with what it waits for (hashing passwords, asking a login service), and then
   * run. For server code and tests; `call` runs at once.
   */
  async callAsync(target, name, args = []) {
    if (!this.preparesCall(name)) return this.call(target, name, args);
    const forget = await this.prepareCall(target, name, args).catch(() => () => {});
    try {
      return this.call(target, name, args);
    } finally {
      forget();
    }
  }

  /**
   * Does, before a call and outside any transaction, the password hashing that the call would
   * do, on Node's thread pool: the method then finds it done (checkPassword, passwordHash), and
   * the server answers others meanwhile. Resolves with a function that forgets what the call did
   * not use. What it finds is the server's own: a client cannot give it. If anything changed by
   * the time the call runs, such as the account's password, the method hashes again itself.
   */
  async prepareCall(target, name, args) {
    const session = viewOf(target).session;
    const checks = [];
    const hashes = [];
    const verifications = [];
    const check = async (password, stored) => {
      if (typeof(password) !== "string" || !stored) return;
      const right = await verifyPasswordAsync(password, stored);
      let known = this.passwordChecks.get(stored);
      if (known === undefined) this.passwordChecks.set(stored, known = new Map());
      known.set(password, right);
      checks.push([stored, password]);
    };
    const hash = async (password) => {
      if (typeof(password) !== "string" || password.length === 0) return;
      const made = await hashPasswordAsync(password, this.scrypt);
      if (!this.passwordHashes.has(password)) this.passwordHashes.set(password, []);
      this.passwordHashes.get(password).push(made);
      hashes.push([password, made]);
    };
    if (name === "signInWith") {
      // A login service may answer later, over the network (A3a): asked here, outside any
      // transaction, while other clients are answered; the call finds its answer.
      const [issuer, accessToken] = args;
      const verify = this.identityProvider(issuer);
      if (verify === null) return () => {};
      let entry;
      try {
        entry = { value: await verify(accessToken) };
      } catch (error) {
        entry = { error };
      }
      const key = issuer + "\n" + accessToken;
      if (!this.verified.has(key)) this.verified.set(key, []);
      this.verified.get(key).push(entry);
      verifications.push([key, entry]);
    } else if (name === "signIn") {
      const [signInName, password] = args;
      const account = this.accountNamed(signInName);
      // The decoy for a name that is not known, as signIn does: the time says nothing.
      await check(password, account && account.password ? account.password : this.decoyPassword);
    } else if (name === "changePassword") {
      const [present, next] = args;
      const account = session.user && session.user.account;
      if (account && account.password) await Promise.all([check(present, account.password), hash(next)]);
    } else if (name === "createUser") {
      const [fields] = args;
      // Only for a session that may make users: the method refuses the others at once, and a
      // hash costs the server, which an anonymous client should not be able to make it spend.
      if (fields && typeof(fields) === "object" && session.mayCreateUsers() === true) await hash(fields.password);
    }
    return () => {
      for (const [key, entry] of verifications) {
        const list = this.verified.get(key);
        if (list === undefined) continue;
        const at = list.indexOf(entry);
        if (at >= 0) list.splice(at, 1);
        if (list.length === 0) this.verified.delete(key);
      }
      for (const [stored, password] of checks) this.passwordChecks.get(stored)?.delete(password);
      for (const [password, made] of hashes) {
        const list = this.passwordHashes.get(password);
        if (list === undefined) continue;
        const at = list.indexOf(made);
        if (at >= 0) list.splice(at, 1);
        if (list.length === 0) this.passwordHashes.delete(password);
      }
    };
  }

  /*------------------------------------------------------------------
   *  Authorization (user-model.md section 7)
   *-----------------------------------------------------------------*/

  /** Whether a session's user may read an object: what a selection may contain, and pass through. */
  mayRead(target, object) {
    const fixed = this.fixedReadRight(target, object);
    return fixed !== undefined ? fixed : object.canRead(viewOf(target).session.user) === true;
  }

  /**
   * Whether a user may read an object, asked without a session: for a plain HTTP request, which
   * comes with a sign-in and no session (`serveBlobs`). It is what `mayRead` says of a session of
   * the user's, in the same order (user-model.md Z5), with a grant of any of the user's sessions
   * counting. With no user, an object is read only if its own `canRead(null)` says so.
   */
  userMayRead(user, object) {
    if (isPart(object) || isServerOnly(object) || object instanceof Session) return false;
    if (this.isSuperUser(user)) return true;
    if (user !== null && this.sessionsOf(user).some((session) => stateOf(session).grants.has(object))) return true;
    if (typeof(object.canRead) === "function") return object.canRead(user) === true;
    return user !== null;
  }

  /**
   * The right to read an object as far as it is settled without the object's `canRead`: true or
   * false, or undefined if `canRead` decides. What decides it here does not change while a
   * subscription lasts: an object's class, the session and its user (a new user releases the
   * subscriptions), and its grants. A subscription watches, in a repeater, only the objects
   * whose `canRead` decides; in an application without `canRead`, none.
   */
  fixedReadRight(target, object) {
    const session = viewOf(target).session;
    if (isPart(object)) return true; // delivered as a part of what it is reached through (Z5)
    if (isServerOnly(object)) return false;
    if (object instanceof Session) return object === session;
    if (this.isSuperUser(session.user)) return true;
    if (stateOf(session).grants.has(object)) return true;
    return typeof(object.canRead) === "function" ? undefined : true;
  }

  /** Whether a session's user may write a property of an object it holds. */
  mayWrite(target, object, property, value) {
    const view = viewOf(target);
    const user = view.session.user;
    // Presence (presence.md PR2): a client changes its own connection's list, adding presence
    // objects it made, and writes its own presence objects, but not whose they are.
    const listOf = this.presenceLists.get(object);
    if (listOf !== undefined) {
      if (listOf !== view) return false;
      return value === undefined || (value instanceof Presence && (model.identityOf(value) === undefined || this.presenceMaker.get(value) === view));
    }
    if (object instanceof Presence) return this.presenceMaker.get(object) === view && property !== "user";
    if (object instanceof Connection) return false;
    if (isPart(object)) {
      // An array or a classless object is written under the objects it is a part of (Z2.5).
      if (!this.holds(view, object)) return false;
      if (this.isSuperUser(user)) return true;
      return this.ownersOf(view, object).some((owner) => owner === OPEN || (!isServerOnly(owner) && !(owner instanceof Session)
        && (typeof(owner.canWrite) !== "function" || owner.canWrite(user) === true)));
    }
    if (isServerOnly(object) || object instanceof Session) return false;
    if (this.isSuperUser(user)) return true;
    return typeof(object.canWrite) === "function" ? object.canWrite(user, property, value) === true : true;
  }

  /**
   * The objects that a part is a part of, as a session holds them (Z2.5): the held objects that
   * refer to it directly, and, for each of those that is a part itself, the objects it is a part
   * of, up to objects of a class, and the session. A part on the way that is the root of a
   * subscription that holds it is one the server gave the session (S1): `OPEN` stands for it.
   */
  ownersOf(target, part) {
    const view = viewOf(target);
    const owners = [];
    const visited = new Set([part]);
    const queue = [part];
    while (queue.length > 0) {
      const current = queue.shift();
      const holders = view.holders.get(current);
      if (holders !== undefined && [...holders].some((subscription) => subscription.root === current)) {
        owners.push(OPEN);
        continue;
      }
      const id = model.identityOf(current);
      for (const referrer of (id === undefined ? undefined : view.incoming.get(id)) ?? []) {
        if (visited.has(referrer) || !refersDirectly(referrer, current, id)) continue;
        visited.add(referrer);
        if (referrer !== view.session && isPart(referrer)) queue.push(referrer);
        else owners.push(referrer);
      }
    }
    return owners;
  }

  /** The roots of the subscriptions of a session whose selections contain an object. */
  rootsHolding(target, object) {
    const holders = viewOf(target).holders.get(object);
    return holders === undefined ? [] : [...holders].map((subscription) => subscription.root);
  }

  /** Whether a session holds an object: it is the session itself, or in one of its selections. */
  holds(target, object) {
    const view = viewOf(target);
    return object === view.session || view.holders.has(object) || view.volatileHeld.has(object);
  }

  /**
   * Whether a session knows of an object: it holds it, was granted it, or it or an object it
   * holds refers to it. A client can refer to, and subscribe from, what it knows of only.
   * Knowing of an object says nothing of whether it may be read (user-model.md E1).
   */
  knows(target, object) {
    const view = viewOf(target);
    const state = stateOf(view.session);
    if (this.holds(view, object) || state.grants.has(object) || state.given.has(object)) return true;
    const id = model.identityOf(object);
    return id !== undefined && view.incoming.has(id);
  }

  /**
   * Runs `action` as the user of a session: every write it makes to an object of the store is
   * a client's write, and is asked about (Z1 to Z4). It is one transaction, made whole or not
   * at all.
   */
  as(target, action) {
    const view = viewOf(target);
    const actor = this.actor;
    this.actor = view;
    try {
      return this.well.atomic(action);
    } finally {
      this.actor = actor;
    }
  }

  /**
   * Whether a session's user may make an object as a client made it, with the fields it set
   * (user-model.md Z8). It is asked of the object as made, since there is nothing before: the
   * class's `canCreate(user)` if it defines one; otherwise, if it defines `canWrite`, whether
   * the user may write each field it set, or, with none, the object as a whole; and otherwise
   * yes. The super user may make anything. Arrays and classless objects are parts, judged where
   * they are attached.
   */
  mayCreate(target, object, fields) {
    if (isPart(object)) return true;
    const user = viewOf(target).session.user;
    if (this.isSuperUser(user)) return true;
    if (typeof(object.canCreate) === "function") return object.canCreate(user) === true;
    if (typeof(object.canWrite) !== "function") return true;
    if (fields.length === 0) return object.canWrite(user) === true;
    return fields.every((key) => object.canWrite(user, key, object[key]) === true);
  }

  checkWrite({ object, key, value }) {
    const session = this.actor;
    if (session === null) return;
    const refuse = (why) => { throw new AuthorizationError(why); };
    // Locked by another client's subscription (whitepaper 3.12, L2).
    const lock = this.locks.get(object);
    if (lock !== undefined && lock.view !== session) throw new LockedError("The object is locked by another client.");
    if (!this.holds(session, object)) refuse("A client can write only to an object that it holds (user-model.md Z3).");
    if (key !== undefined && isMemberKey(object, key)) refuse("A client writes fields, not members of the object's class such as \"" + String(key) + "\" (user-model.md Z7).");
    if (!this.mayWrite(session, object, key, value)) {
      refuse("The user may not write " + (key === undefined ? "this object" : "\"" + String(key) + "\"") + " (user-model.md Z2).");
    }
    for (const referred of referencesIn(value, [])) {
      if (model.identityOf(referred) === undefined) continue; // made by the client itself
      if (!this.knows(session, referred)) refuse("A client can refer only to an object that it knows of (user-model.md Z4).");
    }
  }

  /*------------------------------------------------------------------
   *  Subscriptions (user-model.md section 8)
   *-----------------------------------------------------------------*/

  /**
   * Registers a selector under a name, by which clients subscribe (whitepaper section 3.4): a
   * table of local rules by class name. With `{ whole: true }`, its selection is computed
   * from nothing each time anything it read changes, as one repeater; otherwise each rule is a
   * repeater of its own, and a change runs the rule of the changed object only. The two give
   * the same selection (selections.md R1), so a selector can start out whole.
   */
  registerSelector(name, rules, { whole = false } = {}) {
    if (typeof(name) !== "string" || name === "") throw new Error("A selector is registered under a name.");
    if (rules === null || typeof(rules) !== "object") throw new Error("A selector is a table of rules by class name.");
    if (this.selectors.has(name)) throw new Error("A selector is already registered as \"" + name + "\".");
    // The rules with parts coming along, made once: subscriptions with the same rules share their
    // applications in Deepwell, and run each rule once for all of them.
    this.selectors.set(name, { name, rules, whole, effective: withParts(this.well, rules) });
  }

  /**
   * Subscribes a session to what a selector selects from an object it knows of and may read.
   * `selector` is the name of a registered selector, as a client gives it, or a table of rules,
   * for server code. The selection passes only through objects the user may read, takes the
   * parts of what it selects along, and follows both the data and the rights as they change.
   *
   * Options: `sub`, the subscription's number, which the client chooses, unique within the
   * session (one is given if it is left out); `whole`, for a table of rules; and `gradual`:
   * true to compute the selection a slice at a time, in turns of its own (observation D11), as
   * the protocol does for a client. `subscription.selected` says when it is complete, and
   * `subscription.onSelected`, if set, is called then, after what the last slice joined has been
   * delivered.
   *
   * Returns `{ sub, selector, root, selection, selected, release() }`.
   */
  subscribe(target, start, selector, options = {}) {
    const state = viewOf(target);
    const session = state.session;
    let entry;
    if (typeof(selector) === "string") {
      entry = this.selectors.get(selector);
      if (entry === undefined) throw new AuthorizationError("No selector is registered as \"" + selector + "\" (selections.md N1).");
    } else if (selector !== null && typeof(selector) === "object") {
      entry = { name: null, rules: selector, whole: options.whole === true };
    } else {
      throw new Error("A subscription's selector is the name of a registered selector, or a table of rules by class name.");
    }
    if (!this.knows(state, start)) throw new AuthorizationError("A client can subscribe only from an object that it knows of (user-model.md S1).");
    if (isPart(start) && !this.gave(state, start)) {
      throw new AuthorizationError("A subscription starts from a part only where the server gave it, not from a part of what the session holds (user-model.md S1).");
    }
    if (!this.mayRead(state, start)) throw new AuthorizationError("The user may not read the object to subscribe from (user-model.md S2).");
    if (session.maySubscribe(entry.name, start) !== true) throw new AuthorizationError("The session does not allow this subscription (selections.md N2).");
    const sub = options.sub === undefined ? state.nextSub++ : options.sub;
    if (state.subs.has(sub)) throw new Error("There is a subscription numbered " + String(sub) + " already.");

    const subscription = {
      sub,
      selector: entry.name,
      whole: entry.whole,
      root: start,
      handle: null,
      onSelected: null,
      view: state,
      lock: null, // "write" while the subscription has its members locked
      locked: new Set(), // the objects it has locked
      lockWaits: new Set(), // its members that another subscription has locked
      get selection() { return subscription.handle.selection; },
      get selected() { return subscription.handle === null || subscription.handle.selected !== false; },
      release: () => {
        if (!state.subscriptions.has(subscription)) return;
        state.subscriptions.delete(subscription);
        state.subs.delete(sub);
        subscription.handle.release();
        this.endLock(subscription);
        this.queries.released(session, start); // a query that nothing holds any longer stops (queries.md Q8)
      },
    };
    this.queries.subscribed(session, start);
    state.subscriptions.add(subscription);
    state.subs.set(sub, subscription);
    const filter = (object) => this.mayRead(state, object);
    const fixedFilter = (object) => this.fixedReadRight(state, object);
    const onChange = (joined, left) => this.selectionChanged(state, subscription, joined, left);
    const gradual = options.gradual === true && this.gradual !== null ? { batch: this.gradual.select } : null;
    const onProgress = () => this.selectionProgress(state, subscription);
    try {
      subscription.handle = entry.whole
        ? this.well.load(start, (from, selection) => wholeSelection(this.well, from, entry.rules, filter, selection), { onChange })
        : this.well.load(start, entry.effective || withParts(this.well, entry.rules), { filter, fixedFilter, onChange, gradual, onProgress });
      subscription.handle.rules = entry.rules;
    } catch (error) {
      state.subscriptions.delete(subscription);
      state.subs.delete(sub);
      throw error;
    }
    if (options.lock !== undefined && options.lock !== null) {
      // All or nothing (L1): every member is free, or this view's already, and the user may
      // write it. Otherwise there is no subscription.
      let refusal = null;
      if (options.lock !== "write") refusal = new Error("A subscription's lock is \"write\".");
      else if (!subscription.selected) refusal = new Error("A locked subscription's selection is computed whole.");
      else {
        for (const object of subscription.selection) {
          const holder = this.locks.get(object);
          if (holder !== undefined && holder.view !== state) refusal = new LockedError("Something in the selection is locked by another client.");
          else if (!this.isVolatileObject(object) && !this.mayWrite(state, object)) refusal = new AuthorizationError("A lock covers only what the user may write (whitepaper 3.12).");
          if (refusal !== null) break;
        }
      }
      if (refusal !== null) {
        subscription.release();
        throw refusal;
      }
      subscription.lock = "write";
      for (const object of subscription.selection) this.takeLock(subscription, object);
      this.tellLocks();
    }
    return subscription;
  }

  /*------------------------------------------------------------------
   *  Locked subscriptions (whitepaper section 3.12)
   *-----------------------------------------------------------------*/

  /** Whether an object is volatile: by its identity, or by its class while it is new and has none. */
  isVolatileObject(object) {
    const id = model.identityOf(object);
    if (id !== undefined) return typeof(id) === "string" && id.startsWith("v");
    const prototype = Object.getPrototypeOf(object);
    return Boolean(prototype && prototype.constructor && prototype.constructor.volatile === true);
  }

  /** Who has an object locked: `{ session, sub }`, or null. */
  lockOf(object) {
    const holder = this.locks.get(object);
    return holder === undefined ? null : { session: holder.view.session, sub: holder.sub };
  }

  /** A member of a locked subscription: locked by it, unless another has it, and then waited for (L3). */
  takeLock(subscription, object) {
    if (this.isVolatileObject(object)) return;
    const holder = this.locks.get(object);
    if (holder === subscription) return;
    if (holder !== undefined) {
      subscription.lockWaits.add(object);
      if (!this.lockWaiting.has(object)) this.lockWaiting.set(object, new Set());
      this.lockWaiting.get(object).add(subscription);
      return;
    }
    this.locks.set(object, subscription);
    subscription.locked.add(object);
    this.noteLock(object);
  }

  /** An object is no longer a member of a locked subscription: its lock goes to one that waited for it, or ends. */
  dropLock(subscription, object) {
    const waiting = this.lockWaiting.get(object);
    if (this.locks.get(object) !== subscription) {
      subscription.lockWaits.delete(object);
      if (waiting !== undefined) {
        waiting.delete(subscription);
        if (waiting.size === 0) this.lockWaiting.delete(object);
      }
      return;
    }
    subscription.locked.delete(object);
    this.locks.delete(object);
    if (waiting !== undefined) {
      const [next] = waiting;
      waiting.delete(next);
      if (waiting.size === 0) this.lockWaiting.delete(object);
      next.lockWaits.delete(object);
      next.locked.add(object);
      this.locks.set(object, next);
    }
    this.noteLock(object);
  }

  /** Ends a subscription's lock: everything it had locked is free, or another's. The subscription goes on. */
  endLock(subscription) {
    if (subscription.lock === null) return;
    subscription.lock = null;
    for (const object of [...subscription.locked, ...subscription.lockWaits]) this.dropLock(subscription, object);
    this.tellLocks();
  }

  /**
   * Breaks the lock on an object, for server code that must (an operator, a holder that does
   * not answer): the whole lock of the subscription that has it ends, and its client is told.
   * Returns whether there was one.
   */
  breakLock(object) {
    const holder = this.locks.get(object);
    if (holder === undefined) return false;
    const listener = this.lockListeners.get(holder.view);
    this.endLock(holder);
    if (listener !== undefined) listener({ type: "unlocked", sub: holder.sub });
    return true;
  }

  /** The lock on an object changed: every view that holds it is to be told. */
  noteLock(object) {
    for (const view of this.views) {
      if (!view.holders.has(object)) continue;
      (view.lockNotes ??= new Set()).add(object);
      this.lockNoted.add(view);
    }
  }

  /** Tells each client what changed of the locks on what it holds: its own, and others' (L4). */
  tellLocks() {
    if (this.lockNoted.size === 0) return;
    const noted = [...this.lockNoted];
    this.lockNoted.clear();
    for (const view of noted) {
      const sent = (view.lockSent ??= new Map());
      const set = {};
      const clear = [];
      const later = []; // new in a transaction under way: told of when it is stored
      for (const object of view.lockNotes) {
        const id = model.identityOf(object);
        if (id === undefined) {
          if (view.holders.has(object)) later.push(object);
          continue;
        }
        const holder = view.holders.has(object) ? this.locks.get(object) : undefined;
        const value = holder === undefined ? null : holder.view === view ? "mine" : "other";
        if ((sent.get(object) ?? null) === value) continue;
        if (value === null) sent.delete(object);
        else sent.set(object, value);
        if (value === null) clear.push(id);
        else set[id] = value;
      }
      view.lockNotes.clear();
      if (later.length > 0) {
        for (const object of later) view.lockNotes.add(object);
        this.lockNoted.add(view);
      }
      const listener = this.lockListeners.get(view);
      if (listener !== undefined && (clear.length > 0 || Object.keys(set).length > 0)) listener({ type: "locks", set, clear });
    }
  }

  /** `listener(message)` is given what a view's client is to be told of locks. Returns a function that ends it. */
  onLocks(target, listener) {
    const view = viewOf(target);
    this.lockListeners.set(view, listener);
    return () => { if (this.lockListeners.get(view) === listener) this.lockListeners.delete(view); };
  }

  /**
   * A slice of a selection that is computed gradually has been walked, outside any transaction
   * (observation D11): what it joined is delivered now, and when the selection is complete, the
   * subscription says so.
   */
  selectionProgress(state, subscription) {
    if (subscription.handle === null || !state.subscriptions.has(subscription)) return;
    if (this.touched.has(state)) {
      this.touched.delete(state);
      this.deliver(state, null, new Map());
    }
    this.tellLocks();
    if (subscription.selected && subscription.onSelected !== null) {
      const onSelected = subscription.onSelected;
      subscription.onSelected = null;
      onSelected(subscription);
    }
  }

  subscriptionsOf(target) {
    return [...viewOf(target).subscriptions];
  }

  /** The subscription of a session with a given number, or undefined. */
  subscription(target, sub) {
    return viewOf(target).subs.get(sub);
  }

  /** The numbers of the subscriptions of a session that hold an object, in order. */
  subscriptionsHolding(target, object) {
    const holders = viewOf(target).holders.get(object);
    return holders === undefined ? [] : [...holders].map((subscription) => subscription.sub).sort(compareSubs);
  }

  /**
   * What a session's subscriptions hold, as its client should know it: for each object held
   * through a subscription, by identity, the numbers of the subscriptions that hold it. For
   * tests and diagnosis.
   */
  membershipsOf(target) {
    const memberships = new Map();
    for (const object of viewOf(target).holders.keys()) {
      const id = model.identityOf(object);
      if (id !== undefined) memberships.set(id, this.subscriptionsHolding(target, object));
    }
    return memberships;
  }

  /**
   * The selection of a subscription computed from nothing, with the rights as they are now:
   * what the incremental one must equal (selections.md R1). For tests and diagnosis.
   */
  recomputeSelection(target, subscription) {
    const entry = subscription.selector === null ? null : this.selectors.get(subscription.selector);
    const rules = entry !== null ? entry.rules : subscription.handle.rules;
    return world.withoutRecording(() => wholeSelection(this.well, subscription.root, rules, (object) => this.mayRead(target, object)));
  }
}

function compareSubs(a, b) {
  return typeof(a) === "number" && typeof(b) === "number" ? a - b : String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
}

export function createFountain(options) {
  return new Fountain(options);
}
