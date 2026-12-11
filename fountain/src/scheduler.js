/**
 * The order in which the server takes its clients' messages (scheduling.md).
 *
 * Every client's connection has a priority class: "interactive" for a person's (a WebSocket's, by
 * default), "worker" for a worker client's (fork's, by default), "background" for work that may
 * wait. A message is taken at once while the server keeps up. When it does not - more than
 * `budget` milliseconds of messages taken since the event loop last came round, or others of the
 * same class or above already waiting - it waits in its connection's inbox, and the scheduler
 * takes the waiting messages in turns of `budget` milliseconds, between which Node reads what has
 * arrived. A turn picks the next connection by stride scheduling over the classes, by their
 * `weights`, so that each class gets its share of the server's time, and none is shut out:
 * with the default weights, 8 to 2 to 1, people get most of it, and workers still go on. Within
 * a class, connections take turns, one message each. A client's own messages are always taken
 * in the order sent.
 */

export const DEFAULT_WEIGHTS = { interactive: 8, worker: 2, background: 1 };

export class Scheduler {
  /**
   * - `budget`: milliseconds of messages taken before the event loop is let round (10).
   * - `weights`: the classes and their shares ({ interactive: 8, worker: 2, background: 1 }).
   *   An application may name classes of its own.
   * - `onError(error, { what })`: what a message throws that its connection did not handle.
   * - `now()`: the time in milliseconds, for tests.
   */
  constructor({ budget = 10, weights = DEFAULT_WEIGHTS, onError = () => {}, now = () => performance.now() } = {}) {
    // Check the options
    if (!(typeof(budget) === "number" && budget > 0)) throw new Error("schedule.budget is a number of milliseconds above 0.");
    if (weights === null || typeof(weights) !== "object" || Object.keys(weights).length === 0) throw new Error("schedule.weights names the priority classes, each with its share: { interactive: 8, worker: 2, background: 1 }.");
    for (const [name, weight] of Object.entries(weights)) {
      if (!(typeof(weight) === "number" && weight > 0 && Number.isFinite(weight))) throw new Error("schedule.weights: the share of \"" + name + "\" is a number above 0.");
    }
    // The classes, each with its queue of connections that have messages waiting, and its pass
    this.budget = budget;
    this.onError = onError;
    this.now = now;
    this.classes = new Map();
    for (const [name, weight] of Object.entries(weights)) this.classes.set(name, { name, weight, stride: 1 / weight, pass: 0, ready: [] });
    // How much of the budget is spent since the event loop last came round, and the turn that comes next
    this.spent = 0;
    this.tick = null;
    this.closed = false;
    this.counts = { direct: 0, queued: 0 };
  }

  /** Whether a priority class is one of the scheduler's. */
  has(priority) {
    return this.classes.has(priority);
  }

  /** Refuses a priority class that is not one of the scheduler's: for options given when starting. */
  check(priority) {
    if (!this.classes.has(priority)) throw new Error(this.unknown(priority));
    return priority;
  }

  /**
   * The class a connection is given for the priority it asks for: that one, or, for one that is
   * not a class, the one with the least share, which is reported: a connection is never refused,
   * nor raised above others, for a name it got wrong.
   */
  classFor(priority) {
    // Its own, if there is one
    if (this.classes.has(priority)) return priority;
    // Or the least
    this.onError(new Error(this.unknown(priority) + " The connection is given the class with the least share."), { what: "a connection's priority" });
    let least = null;
    for (const each of this.classes.values()) if (least === null || each.weight < least.weight) least = each;
    return least.name;
  }

  unknown(priority) {
    return "No priority class \"" + String(priority) + "\": the classes are " + [...this.classes.keys()].join(", ") + " (createFountain({ schedule: { weights } })).";
  }

  /**
   * Whether a message of a connection, which has none waiting, may be taken at once: the budget
   * is not spent, and no connection of its class or of one with a larger share waits.
   */
  mayTakeNow(connection) {
    if (this.closed) return true;
    if (this.spent >= this.budget) return false;
    const own = this.classes.get(connection.priority);
    for (const each of this.classes.values()) {
      if (each.weight >= own.weight && each.ready.length > 0) return false;
    }
    return true;
  }

  /** Takes a message now, counting its time against the budget. */
  run(take) {
    // Take it, and count what it cost
    const started = this.now();
    try {
      take();
    } finally {
      this.spent += this.now() - started;
      this.counts.direct++;
      this.scheduleTick();
    }
  }

  /** A connection has messages waiting: it is put in its class's queue, once. */
  ready(connection) {
    // Is it there already, or gone?
    if (connection.scheduled || connection.phase === "closed") return;
    // Queue it; a class that was idle starts at the pass of the others, with no credit saved up
    const own = this.classes.get(connection.priority);
    if (own.ready.length === 0) own.pass = Math.max(own.pass, this.minimumPass());
    connection.scheduled = true;
    connection.readySince = this.now();
    own.ready.push(connection);
    this.scheduleTick();
  }

  /** The least pass of the classes that have connections waiting, or of all, if none has. */
  minimumPass() {
    let least = Infinity;
    for (const each of this.classes.values()) if (each.ready.length > 0) least = Math.min(least, each.pass);
    if (least === Infinity) for (const each of this.classes.values()) least = Math.min(least, each.pass);
    return least;
  }

  /** A turn after Node has read what arrived, unless one is coming. */
  scheduleTick() {
    if (this.tick !== null || this.closed) return;
    this.tick = setImmediate(() => this.turn());
  }

  /** A turn: the budget is new, and waiting messages are taken until it is spent or none waits. */
  turn() {
    // A new budget
    this.tick = null;
    this.spent = 0;
    // Take waiting messages, the next class by its pass, the next connection in it
    while (this.spent < this.budget && !this.closed) {
      const next = this.nextClass();
      if (next === null) return;
      this.takeOne(next);
    }
    // Come back after Node has read what arrived, if anything waits
    if (this.waits()) this.scheduleTick();
  }

  /** The class with connections waiting whose pass is least, or null. */
  nextClass() {
    let chosen = null;
    for (const each of this.classes.values()) {
      if (each.ready.length > 0 && (chosen === null || each.pass < chosen.pass)) chosen = each;
    }
    return chosen;
  }

  /** Takes one message of the first connection of a class, and puts the connection last if it has more. */
  takeOne(own) {
    // The connection, if it still has a message to take
    const connection = own.ready.shift();
    connection.scheduled = false;
    if (connection.phase === "closed" || connection.preparing || connection.waiting.length === 0) return;
    // Its oldest message, which the class pays for
    const message = connection.waiting.shift();
    own.pass += own.stride;
    const started = this.now();
    try {
      connection.take(message);
    } catch (error) {
      this.onError(error, { what: "a message waiting in a client's inbox" });
    } finally {
      this.spent += this.now() - started;
      this.counts.queued++;
    }
    // Last in its class, if more wait: the class goes on as it was, and is not new
    if (connection.waiting.length > 0 && !connection.preparing && connection.phase !== "closed") {
      connection.scheduled = true;
      own.ready.push(connection);
    }
  }

  /** Whether any connection has messages waiting. */
  waits() {
    for (const each of this.classes.values()) if (each.ready.length > 0) return true;
    return false;
  }

  /**
   * What waits, by class: how many connections and messages, and for how many milliseconds the
   * one that has waited longest has. And how many messages were taken at once, and how many
   * after waiting, since the server started. For a status page, and for finding out whether
   * clients wait on the server.
   */
  stats() {
    const now = this.now();
    const classes = {};
    for (const each of this.classes.values()) {
      const live = each.ready.filter((connection) => connection.phase !== "closed");
      classes[each.name] = {
        connections: live.length,
        messages: live.reduce((sum, connection) => sum + connection.waiting.length, 0),
        longestWait: live.length === 0 ? 0 : Math.max(...live.map((connection) => now - connection.readySince)),
      };
    }
    return { classes, taken: { ...this.counts } };
  }

  /** Stops: nothing more is taken. */
  close() {
    this.closed = true;
    if (this.tick !== null) clearImmediate(this.tick);
    this.tick = null;
    for (const each of this.classes.values()) {
      for (const connection of each.ready) connection.scheduled = false;
      each.ready = [];
    }
  }
}
