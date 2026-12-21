/**
 * The inspector's side of the server: remote methods for the application's session class, and
 * the selector the explorer subscribes with. The inspector adds no route and no message: it is a
 * client like any other, and reads and writes as its user may (documents/plan-inspector.md).
 *
 *   class AppSession extends inspectable(Session) { ... }
 *   const fountain = createFountain({ well, Session: AppSession, ... });
 *   mountInspector(fountain);
 */

import { model, Index, Synchronized, registerClasses } from "@liquefy/deepwell";
import { RemoteError, User, AuthenticationError, AuthorizationError } from "@liquefy/fountain";
import { INSPECT } from "./names.js";
import { defineInspectorClasses, STATUS, VALIDATION } from "./status.js";
import { measure, freeze } from "./measures.js";
import { classGraph, classSource, classReferences } from "./classGraph.js";

export { INSPECT, STATUS, classGraph, classSource, classReferences, measure };

/**
 * The inspector's classes, as the server has them: registered once this module is imported. A
 * second copy of this module, as Node loads on Windows when one file is reached under two
 * spellings of its drive, takes those the first registered.
 */
export const inspectorClasses = (() => {
  const defined = defineInspectorClasses({ Synchronized });
  const classes = {};
  for (const [name, Class] of Object.entries(defined)) {
    let registered = null;
    try {
      registered = model.findClass(name).Class;
    } catch (error) {
      registered = null;
    }
    classes[name] = registered || Class;
    if (registered === null) registerClasses({ [name]: Class });
  }
  return classes;
})();
const InspectorStatus = inspectorClasses[STATUS];
const InspectorValidation = inspectorClasses[VALIDATION];

/** The most members of an index a page of its list shows. */
const MAX_LIMIT = 200;

/** The bounds a list of an index may be asked for with: a query's range, but its limit. */
const RANGE_BOUNDS = ["from", "to", "after", "before", "reverse", "pageAfter", "pageBefore"];

/** Fields of a stored record that the inspector never shows: what a password or a token is checked against. */
const HIDDEN = { "Fountain.Account": ["password"], "Fountain.Token": ["hash"] };
const SECRET = /password|secret/i; // in any class


/**
 * The inspector's remote methods, added to a session class: `inspectable(Session)`, or
 * `inspectable(AppSessionBase)`. Each asks `mayInspect()` first, which allows the super user by
 * default; an application's session class overrides it to allow others. Like every method of a
 * session class, `mayInspect` is a remote method too: a page asks it whether to show the
 * inspector at all.
 */
export function inspectable(Base) {
  class InspectableSession extends Base {
    /** Whether this session may inspect: by default, when it is signed in as the super user. */
    mayInspect() {
      return this.user !== null && this.user !== undefined && this.user === this.fountain.superUser;
    }

    /**
     * Whether the inspector lets this session change objects: by default, whoever may inspect. When
     * it says no, the inspector shows everything and offers no change, so that someone who looks
     * around changes nothing by mistake. It is not what protects an object: a write is a plain
     * write of a client's, which `canWrite` allows or refuses, in the inspector or out of it.
     */
    mayEdit() {
      return this.mayInspect();
    }

    /**
     * The names of the session's remote methods that only read, or that only work out what can be
     * worked out again from what is there and keep it: those that a tool which may change nothing
     * may still call (the MCP server's liquefy_ask, without `--write`). None by default: an
     * application's session class lists its own. It is not what protects anything: each method
     * still decides, at every call, whether this session may have what it asks for. A frozen
     * array, as every value a remote method returns.
     */
    inspectReadingMethods() {
      return Object.freeze([]);
    }

    /** The persistent root, which the explorer starts from. */
    inspectRoot() {
      allowed(this);
      return this.fountain.well.root;
    }

    /**
     * The object of an identity, stored or volatile, as a reference, or null if there is none:
     * for a tool that is told of an object by its identity, in a log, a record or a finding, and
     * has not come to it from the root. Returned, it is one the session may subscribe from; what
     * it reads of it is still what `canRead` allows its user.
     */
    inspectObject(id) {
      allowed(this);
      if (typeof(id) !== "string" || id === "") throw new RemoteError("An object is named by its identity.");
      let object;
      try {
        object = this.fountain.objectFor(id);
      } catch (error) {
        throw new RemoteError("Object " + id + " could not be read: " + (error && error.message));
      }
      return object === undefined ? null : object;
    }

    /**
     * What the server knows of the classes it has registered, by name: whether each is an index,
     * server only (never read by a client) or volatile (never stored). A client that inspects may
     * not have all of them itself.
     */
    inspectClasses() {
      allowed(this);
      return describeClasses();
    }

    /**
     * A live query over an index, for the explorer to list its members, `limit` at a time, with
     * their keys. The client subscribes to it with the selector "query", and pages by writing
     * its cursors (Fountain's queries.md). With `range`, it starts within bounds: `from`, `to`,
     * `after` and `before`, each a key or a cursor, `reverse`, and `pageAfter` and `pageBefore`,
     * cursors: for a tool that asks for one page at a time, and not the first.
     */
    inspectIndex(index, limit = 50, range = null) {
      allowed(this);
      if (!(index instanceof Index)) throw new RemoteError("That is not an index.");
      const size = Number.isInteger(limit) ? Math.max(1, Math.min(MAX_LIMIT, limit)) : 50;
      const bounds = {};
      if (range !== null && range !== undefined) {
        if (typeof(range) !== "object" || Array.isArray(range)) throw new RemoteError("A range is an object of bounds.");
        for (const field of Object.keys(range)) {
          if (!RANGE_BOUNDS.includes(field)) throw new RemoteError("A range has the bounds " + RANGE_BOUNDS.join(", ") + ": not \"" + field + "\".");
          bounds[field] = range[field];
        }
      }
      try {
        return this.fountain.query(this, index, { ...bounds, limit: size }, { keys: true, maxLimit: MAX_LIMIT });
      } catch (error) {
        if (Object.keys(bounds).length > 0 && /range cannot have/.test(String(error && error.message))) throw new RemoteError(error.message);
        throw error;
      }
    }

    /**
     * What keeps an object alive: the path of references from the root to it, as
     * `[{ id, class, field }, ..., { id, class }]`, or null if nothing does and the collector will
     * reclaim it. A path whose first field is `$pins` means that only a load holds it, such as a
     * subscription (Deepwell's `whyAlive`). It reads every record it has to: for an inspector.
     *
     * The object is named by its identity, a string: an object just taken out of what the client
     * holds is one the session may no longer know of, and a reference to it in a call's
     * arguments would be refused (protocol F1).
     */
    inspectWhyAlive(id) {
      allowed(this);
      if (typeof(id) !== "string") throw new RemoteError("An object is named by its identity.");
      const well = this.fountain.well;
      const object = well.objectFor(id);
      if (object === null || object === undefined) return null;
      return whyAliveOf(well, object);
    }

    /**
     * The status object: what the layers say of themselves, measured again every `every`
     * milliseconds (mountInspector's option) while a subscription of any client holds it, and
     * not at all when none does. One for the server, given to each session that asks.
     */
    inspectStatus() {
      allowed(this);
      const monitor = monitorOf(this.fountain);
      const status = monitor.status();
      this.fountain.give(this, status);
      return status;
    }

    /**
     * A record as it is stored, for any identity, of any class: `{ id, class, record, tombstone }`
     * with `record` the stored fields as JSON text, references as `{ "$ref": id }`, and fields
     * that hold passwords and token hashes left out. Null if there is no record of the identity
     * and no tombstone. `tombstone` is the record a release is waiting with, if one is.
     */
    inspectRecord(id) {
      allowed(this);
      if (typeof(id) !== "string" || id === "") throw new RemoteError("A record is named by its identity.");
      const db = this.fountain.well.db;
      const record = db.get(id);
      const tombstone = db.tombstone(id);
      if (record === undefined && (tombstone === undefined || tombstone === null)) return null;
      const stored = record === undefined ? (tombstone.record === undefined ? null : tombstone.record) : record;
      return Object.freeze({
        id,
        class: stored !== null && typeof(stored.$class) === "string" ? stored.$class : null,
        record: record === undefined ? null : JSON.stringify(hideSecrets(record), null, 2),
        tombstone: tombstone === undefined || tombstone === null ? null : JSON.stringify(hideSecrets(tombstone.record === undefined ? {} : tombstone.record), null, 2),
      });
    }

    /**
     * The registered classes and every class they extend, as a tree to draw: see `classGraph`
     * in classes.js. What a client reads of them it may not have itself.
     */
    inspectClassGraph() {
      allowed(this);
      return classGraph();
    }

    /**
     * The references between the classes, found in a sample of the stored records: see
     * `classReferences` in classGraph.js. For the class inspector to draw a diagram of what
     * refers to what. It reads some thousands of records, so it is asked for when it is shown.
     */
    inspectClassReferences() {
      allowed(this);
      return classReferences(this.fountain.well);
    }

    /**
     * The source of a class of the graph, by its id there; with `member`, of that member of its
     * prototype, or of the class itself with `isStatic`. Null if there is none.
     */
    inspectSource(id, member = null, isStatic = false) {
      allowed(this);
      if (typeof(id) !== "string") throw new RemoteError("A class is named by its id in the graph.");
      if (member !== null && typeof(member) !== "string") throw new RemoteError("A member is named by a string.");
      return classSource(id, member, isStatic === true);
    }

    /*------------------------------------------------------------------
     *  Validation: for whoever `mayValidate()` allows, who may inspect by default
     *-----------------------------------------------------------------*/

    /** Whether this session may validate the server: by default, whoever may inspect. */
    mayValidate() {
      return this.mayInspect();
    }

    /**
     * Starts a validation of the server (`fountain.validate()`), and returns its report object at
     * once: the server writes its phase as it goes, and its findings when it is done. Only one
     * runs at a time: while one does, it is the one given. With `settle: true`, the collector is
     * first brought to idle, which adds the check for leaks, and which holds up the server while
     * it works: for a quiet server. With `full: true`, it runs in maintenance (Fountain's
     * maintenance.md): every client is told, their messages are held, jobs are wound down and
     * background work stops, until it is done; only this session's messages are taken up.
     * `grace` is the milliseconds running jobs are given to finish (10000, at most a minute).
     */
    inspectValidate({ settle = false, full = false, grace = 10000 } = {}) {
      if (!this.mayValidate()) throw new RemoteError("This session may not validate the server.");
      const validations = validationsOf(this.fountain);
      const allowed = typeof(grace) === "number" && grace >= 0 ? Math.min(grace, 60000) : 10000;
      const report = validations.start(this, settle === true, full === true, allowed);
      this.fountain.give(this, report);
      return report;
    }

    /**
     * Stops the validation that runs, at its next phase; one in maintenance then leaves it. In
     * maintenance, only the session that started it is heard, so only it can. Gives the report.
     */
    inspectStopValidation() {
      if (!this.mayValidate()) throw new RemoteError("This session may not validate the server.");
      const validations = validationsOf(this.fountain);
      const report = validations.last;
      if (report === null || report.state !== "running") return report;
      validations.stop(report);
      this.fountain.give(this, report);
      return report;
    }

    /** The report of the last validation since the server started, or null: for whoever may inspect, too. */
    inspectLastValidation() {
      if (!this.mayValidate() && !this.mayInspect()) throw new RemoteError("This session may not validate the server.");
      const report = validationsOf(this.fountain).last;
      if (report !== null) this.fountain.give(this, report);
      return report;
    }

    /*------------------------------------------------------------------
     *  Users: for whoever `mayCreateUsers()` allows, the super user by default
     *-----------------------------------------------------------------*/

    /** Whether this session may manage users: what `mayCreateUsers()` says, which is not remote itself. */
    mayManageUsers() {
      return this.user !== null && this.user !== undefined && this.mayCreateUsers() === true;
    }

    /**
     * A page of the users, by the name they sign in by: `{ users, next }`, where each of `users`
     * is a row of plain data with the user's identity (see `userRow`), and `next` the cursor
     * to give as `after` for the next page, or null at the end. With `prefix`, the users whose
     * name to sign in by begins so. A snapshot, not a live query: Fountain's only index of users
     * is of their accounts, which no client reads.
     */
    inspectUsers({ prefix = "", after = null, limit = 25 } = {}) {
      managing(this);
      if (typeof(prefix) !== "string") throw new RemoteError("A prefix is a string.");
      const size = Number.isInteger(limit) ? Math.max(1, Math.min(MAX_LIMIT, limit)) : 25;
      const range = { limit: size + 1 };
      if (prefix !== "") {
        range.from = prefix;
        range.before = prefix + "￿";
      }
      if (after !== null) {
        if (typeof(after) !== "object" || !Number.isInteger(after.sequence)) throw new RemoteError("A cursor is what the last page gave as next.");
        delete range.from;
        range.after = { key: after.key, sequence: after.sequence };
      }
      const entries = this.fountain.state.accounts.entries(range);
      const more = entries.length > size;
      const page = more ? entries.slice(0, size) : entries;
      const last = page[page.length - 1];
      return Object.freeze({
        users: Object.freeze(page.map((entry) => userRow(this.fountain, entry.member.user))),
        next: more ? Object.freeze({ key: last.key, sequence: last.sequence }) : null,
      });
    }

    /** One user's row, as `inspectUsers` gives it, by the user's identity: again after a change. */
    inspectUser(id) {
      managing(this);
      return userRow(this.fountain, userOf(this, id));
    }

    /**
     * The user of an identity, as a reference: given to the session, which may then subscribe to
     * it, to edit its fields. A row names its user by identity, as a frozen value holds no reference.
     */
    inspectUserObject(id) {
      managing(this);
      return userOf(this, id);
    }

    /** Disables a user: they cannot sign in, and their sessions and tokens end. Not oneself. */
    inspectDisableUser(id) {
      managing(this);
      const user = userOf(this, id);
      if (user === this.user) throw new RemoteError("You cannot disable yourself.");
      if (this.fountain.isSuperUser(user)) throw new RemoteError("The super user is not disabled.");
      publicly(() => this.fountain.disable(user));
      return userRow(this.fountain, user);
    }

    /** Enables a user who was disabled. */
    inspectEnableUser(id) {
      managing(this);
      const user = userOf(this, id);
      publicly(() => this.fountain.enable(user));
      return userRow(this.fountain, user);
    }

    /** Sets a user's password, as an administrator's reset: their sessions and tokens are kept. */
    inspectSetPassword(id, password) {
      managing(this);
      const user = userOf(this, id);
      publicly(() => this.fountain.setPassword(user, password));
      return userRow(this.fountain, user);
    }

    /**
     * Removes a user (Fountain's user model, U7): disabled, their account forgotten, their name
     * free. Nothing is deleted. Returns the user's row. What still keeps the user object is asked
     * afterwards (`inspectWhyAlive`), of what is stored once this has been.
     */
    inspectRemoveUser(id) {
      managing(this);
      const user = userOf(this, id);
      if (user === this.user) throw new RemoteError("You cannot remove yourself.");
      publicly(() => this.fountain.removeUser(user));
      return userRow(this.fountain, user);
    }
  }
  return InspectableSession;
}

/** Throws unless the session may manage users. */
function managing(session) {
  if (!session.mayManageUsers()) throw new RemoteError("This session may not manage users.");
}

/** The user of an identity, or a refusal if it names no user. */
function userOf(session, id) {
  if (typeof(id) !== "string") throw new RemoteError("A user is named by their identity.");
  const user = session.fountain.well.objectFor(id);
  if (!(user instanceof User)) throw new RemoteError("That is not a user.");
  return user;
}
/** Runs an operation of Fountain's, and says why it refused, if it did, to the client. */
function publicly(operation) {
  try {
    return operation();
  } catch (error) {
    if (error instanceof AuthenticationError || error instanceof AuthorizationError) throw new RemoteError(error.message);
    throw error;
  }
}

/**
 * What the users page shows of a user: their identity, the name they are shown as and the name they
 * sign in by, whether they are disabled, the super user or the local user, whether they have a
 * password, their identities at login services, their tokens (how many, and when the last one
 * ends: never the hashes), and their sessions now, with how many connections those have.
 */
export function userRow(fountain, user) {
  const account = user.account;
  const sessions = fountain.sessionsOf(user);
  let connections = 0;
  for (const view of fountain.views) if (view.connection !== null && view.connection !== undefined && sessions.includes(view.session)) connections++;
  let tokens = 0;
  let lastExpiry = null;
  if (account !== null) {
    for (const token of account.tokens) {
      tokens++;
      if (lastExpiry === null || token.expires > lastExpiry) lastExpiry = token.expires;
    }
  }
  return Object.freeze({
    id: model.identityOf(user),
    name: typeof(user.name) === "string" ? user.name : null,
    signInName: account === null ? null : account.name,
    removed: account === null,
    disabled: user.disabled === true,
    superUser: fountain.isSuperUser(user),
    local: user === fountain.localUser,
    password: account !== null && account.password !== null && account.password !== undefined,
    identities: Object.freeze(account === null ? [] : [...account.identities].map((identity) => Object.freeze({ issuer: identity.issuer, subject: identity.subject }))),
    tokens,
    lastExpiry,
    sessions: sessions.length,
    connections,
  });
}

/** The path that keeps an object alive, as frozen data, or null. */
function whyAliveOf(well, object) {
  const path = well.whyAlive(object);
  if (path === null) return null;
  return Object.freeze(path.map((step) => {
    const copy = { id: step.id, class: step.class };
    if (step.field !== undefined) copy.field = step.field;
    return Object.freeze(copy);
  }));
}

/** A stored record with what a password or a token is checked against left out. */
function hideSecrets(record) {
  const hidden = HIDDEN[record.$class] || [];
  const copy = {};
  for (const [key, value] of Object.entries(record)) {
    copy[key] = hidden.includes(key) || (SECRET.test(key) && value !== null) ? "(hidden)" : value;
  }
  return copy;
}

/*------------------------------------------------------------------
 *  Validations: one at a time, reported in a volatile object
 *-----------------------------------------------------------------*/

/** The most findings a report holds: the rest are counted in `more`. */
const MAX_FINDINGS = 500;

const validations = new WeakMap(); // fountain → Validations

function validationsOf(fountain) {
  let found = validations.get(fountain);
  if (found === undefined) validations.set(fountain, found = new Validations(fountain));
  return found;
}

class Validations {
  constructor(fountain) {
    this.fountain = fountain;
    this.last = null;
    this.controllers = new WeakMap(); // report → the AbortController that stops it
  }

  /** The report of the validation running, or of one started now. */
  start(session, settle, full = false, grace = 10000) {
    if (this.last !== null && this.last.state === "running") return this.last;
    if (full && this.fountain.maintenance !== null) throw new RemoteError("The server is in maintenance already.");
    const fountain = this.fountain;
    const well = fountain.well;
    const user = session.user;
    let report;
    well.atomic(() => {
      report = new InspectorValidation();
      well.volatile(report);
      report.by = user === null || user === undefined ? null : fountain.isSuperUser(user) ? "the super user" : String(user.name);
      report.settle = settle || full;
      report.full = full;
      report.at = Date.now();
    });
    this.last = report;
    const controller = new AbortController();
    this.controllers.set(report, controller);
    // After the session's method has returned and its transaction is stored: a method does not wait.
    setImmediate(() => this.run(report, settle, full ? { full, by: report.by, session, grace } : {}, controller.signal));
    return report;
  }

  /** Stops a validation at its next phase. */
  stop(report) {
    const controller = this.controllers.get(report);
    if (controller !== undefined) controller.abort();
  }

  async run(report, settle, maintenance, signal) {
    const fountain = this.fountain;
    const write = (fields) => {
      if (fountain.closed) return;
      const actor = fountain.actor;
      fountain.actor = null; // the server's own writes
      try {
        fountain.well.atomic(() => Object.assign(report, fields));
      } finally {
        fountain.actor = actor;
      }
    };
    try {
      const result = await fountain.validate({ settle, ...maintenance, signal, onProgress: (phase) => write({ phase }) });
      if (fountain.closed) return;
      const shown = result.findings.slice(0, MAX_FINDINGS).map((each) => ({ layer: each.layer, rule: each.rule, severity: each.severity, message: each.message, ids: each.ids.slice(0, 20) }));
      write({
        state: "done", phase: null, took: result.took, settled: result.settled, ok: result.ok, stopped: result.stopped,
        counts: freeze(result.counts), findings: freeze(shown), more: Math.max(0, result.findings.length - MAX_FINDINGS),
      });
    } catch (error) {
      fountain.onError(error, { what: "a validation failed" });
      write({ state: "failed", phase: null, took: Date.now() - report.at, error: String(error && error.message) });
    }
  }
}

/*------------------------------------------------------------------
 *  The status object, measured while it is held
 *-----------------------------------------------------------------*/

const monitors = new WeakMap(); // fountain → Monitor

/** Whether the status of a Fountain is being measured now: for tests and tools. */
export function measuring(fountain) {
  const monitor = monitors.get(fountain);
  return monitor !== undefined && monitor.timer !== null;
}

function monitorOf(fountain) {
  const monitor = monitors.get(fountain);
  if (monitor === undefined) throw new Error("The inspector is not mounted on this Fountain: call mountInspector(fountain).");
  return monitor;
}

/**
 * Keeps a Fountain's status object: makes it when it is first asked for, and measures again
 * every `every` milliseconds while a subscription holds it. When none has for `idle` ticks, it
 * stops ticking until it is asked for again.
 */
class Monitor {
  constructor(fountain, { every = 1000, idle = 10 } = {}) {
    this.fountain = fountain;
    this.every = every;
    this.idle = idle;
    this.object = null;
    this.timer = null;
    this.quiet = 0;
  }

  status() {
    const well = this.fountain.well;
    if (this.object === null) {
      well.atomic(() => {
        this.object = new InspectorStatus();
        well.volatile(this.object);
        this.object.every = this.every;
        this.write();
      });
    } else {
      well.atomic(() => this.write());
    }
    this.start();
    return this.object;
  }

  start() {
    this.quiet = 0;
    if (this.timer !== null || this.fountain.closed) return;
    this.timer = setInterval(() => this.tick(), this.every);
    if (typeof(this.timer.unref) === "function") this.timer.unref();
  }

  stop() {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  /** Whether any subscription of any client starts from the status object. */
  held() {
    for (const view of this.fountain.views) {
      for (const subscription of view.subscriptions) if (subscription.root === this.object) return true;
    }
    return false;
  }

  tick() {
    if (this.fountain.closed) return this.stop();
    if (!this.held()) {
      if (++this.quiet >= this.idle) this.stop();
      return;
    }
    this.quiet = 0;
    try {
      this.fountain.well.atomic(() => this.write());
    } catch (error) {
      this.fountain.onError(error, { what: "the inspector's status could not be measured" });
    }
  }

  /** Measures, and writes what was measured. In a transaction. */
  write() {
    const status = this.object;
    const actor = this.fountain.actor;
    this.fountain.actor = null; // the server's own writes, as a query's are
    try {
      const measured = measure(this.fountain);
      status.aquifer = measured.aquifer;
      status.deepwell = measured.deepwell;
      status.fountain = measured.fountain;
      if (status.error !== null) status.error = null;
    } catch (error) {
      status.error = String(error && error.message);
    } finally {
      status.at = Date.now();
      this.fountain.actor = actor;
    }
  }
}

/** Throws unless the session may inspect. */
function allowed(session) {
  if (!session.mayInspect()) throw new RemoteError("This session may not inspect.");
}

/** The registered classes as plain data, sorted by name. */
export function describeClasses() {
  const names = model.classesSignature().split(",").filter((entry) => entry !== "").map((entry) => entry.slice(0, entry.lastIndexOf(":")));
  return Object.freeze(names.map((name) => {
    const { Class, version } = model.findClass(name);
    return Object.freeze({
      name,
      version,
      index: Class.prototype instanceof Index,
      serverOnly: Class.serverOnly === true,
      volatile: Class.volatile === true,
    });
  }));
}

/**
 * Makes a Fountain ready for the inspector: registers its selector, and keeps its status object.
 * The Fountain's session class must be made with `inspectable`, so that the inspector's methods
 * are remote methods. `every` is how many milliseconds apart the status is measured while it is
 * shown (1000).
 */
export function mountInspector(fountain, { every = 1000 } = {}) {
  if (!fountain.remoteMethods().includes("inspectRoot")) {
    throw new Error("The Fountain's session class is not inspectable: make it with `class AppSession extends inspectable(Session)`.");
  }
  if (monitors.has(fountain)) return fountain;
  fountain.registerSelector(INSPECT, {});
  monitors.set(fountain, new Monitor(fountain, { every }));
  return fountain;
}
