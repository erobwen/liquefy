/**
 * Queries (documents/queries.md): a range of an index, filtered, given to one session as a
 * volatile object whose `items` is the result in order, and computed again in every transaction
 * that writes something its last computation read, before that transaction is stored, so that
 * the change and the new result reach clients in one delivery.
 *
 *   // In a session method:
 *   return this.fountain.query(this, root.picturesByName, { from: "har", before: "has", limit: 100 });
 *
 *   // On the client:
 *   store.subscribe(query, "query");
 *   query.items;                       // the result, in order
 *   query.after = query.end;           // the next page
 */

import { Synchronized, synchronized, model, world, compareKeys } from "@liquefy/deepwell";

/**
 * The fields of a query that the client of its session may write (Q7): the range, and the
 * cursors it pages by, which leave the range's bounds as they are.
 */
export const RANGE_FIELDS = ["from", "to", "after", "before", "limit", "reverse", "pageAfter", "pageBefore"];

const ALL = Symbol("all fields");

/** What a query is made of on the server, and not sent: its index, filter, session and reads. */
const definitions = new WeakMap(); // query → Definition

/**
 * A query, as every side has it: a volatile object of the session it was made for. The index and
 * the filter are not fields: a client knows a query by what it gives (whitepaper section 5.6).
 */
export class Query extends Synchronized {
  static volatile = true;
  static clients = true; // a volatile class that clients have, and hold (protocol section 4.1)

  constructor() {
    super();
    this.from = null;
    this.to = null;
    this.after = null;
    this.before = null;
    this.limit = 50;
    this.reverse = false;
    this.pageAfter = null; // a cursor: the page that begins after that entry, in the query's order
    this.pageBefore = null; // a cursor: the page that ends before that entry (when pageAfter is null)
    this.items = synchronized([]);
    this.keys = null; // with `keys: true`, the key of each item, a frozen array
    this.more = false; // whether the range has more after the last item
    this.start = null; // the entry of the first item, { key, sequence }: a cursor
    this.end = null; // the entry of the last item: a cursor
    this.stale = false; // whether the index has stale members (Deepwell indexes.md D3)
    this.error = null; // what the last computation threw, or null (Q9)
  }

  /** The client of its session may write the range, and nothing else (Q7). */
  canWrite(user, field, value) {
    const definition = definitions.get(this);
    if (definition === undefined || definition.stopped || !RANGE_FIELDS.includes(field)) return false;
    if (definition.session.user !== user) return false;
    return validRangeValue(field, value, definition.maxLimit);
  }
}

/** Whether a value is one a range field may hold. */
function validRangeValue(field, value, maxLimit) {
  if (field === "limit") return Number.isInteger(value) && value >= 1 && value <= maxLimit;
  if (field === "reverse") return value === true || value === false;
  if (field === "pageAfter" || field === "pageBefore") return value === null || isCursor(value);
  return value === null || isKeyLike(value) || isCursor(value);
}

const isKeyLike = (value) => value === null || typeof(value) === "boolean" || typeof(value) === "string"
  || (typeof(value) === "number" && !Number.isNaN(value)) || value instanceof Date
  || (Array.isArray(value) && value.every(isKeyLike));

const isCursor = (value) => value !== null && typeof(value) === "object" && !Array.isArray(value) && !(value instanceof Date)
  && Object.prototype.hasOwnProperty.call(value, "key") && Number.isInteger(value.sequence);

const sameCursor = (a, b) => (a === null || b === null ? a === b : a.sequence === b.sequence && compareKeys(a.key, b.key) === 0);

const cursorOf = (entry) => Object.freeze({ key: entry.key, sequence: entry.sequence });

/**
 * The queries of a Fountain: made, computed, computed again when touched, and stopped. One for
 * each Fountain, made by it.
 */
export class Queries {
  constructor(fountain) {
    this.fountain = fountain;
    this.well = fountain.well;
    // What each live query read: by identity, or, for an object made in the transaction under
    // way and not stored yet, by the object, until the commit gives it its identity.
    this.readers = new Map(); // identity or object → Set of queries
    this.removeStep = this.well.addFlushStep((events) => this.settle(events));
    this.removeCommitListener = this.well.onCommit((change) => this.named(change));
  }

  /** Makes a query for a session, computes it, and gives it to the session (queries.md section 2). */
  make(session, index, range = {}, { filter = null, keys = false, scan = null, maxLimit = 100 } = {}) {
    if (index === null || typeof(index) !== "object" || typeof(index.entries) !== "function") throw new Error("A query reads an index: query(session, index, range).");
    for (const field of Object.keys(range)) {
      if (!RANGE_FIELDS.includes(field)) throw new Error("A query's range has the fields " + RANGE_FIELDS.join(", ") + ": not \"" + field + "\".");
      if (!validRangeValue(field, range[field], Math.max(maxLimit, Number.isInteger(range.limit) ? range.limit : 0))) throw new Error("A query's range cannot have " + field + " = " + String(range[field]) + ".");
    }
    const query = new Query();
    const definition = { query, session, index, filter, keys, scan, maxLimit, reads: new Map(), holders: 0, held: false, stopped: false };
    definitions.set(query, definition);
    this.well.atomic(() => {
      for (const [field, value] of Object.entries(range)) query[field] = value;
      this.well.volatile(query);
      this.compute(definition);
    });
    this.fountain.give(session, query);
    this.ofSession(session).add(query);
    return query;
  }

  ofSession(session) {
    let queries = this.bySession.get(session);
    if (queries === undefined) this.bySession.set(session, queries = new Set());
    return queries;
  }

  get bySession() {
    if (this._bySession === undefined) this._bySession = new WeakMap(); // session → Set of its live queries
    return this._bySession;
  }

  /*------------------------------------------------------------------
   *  Computing (Q1, Q3, Q4, Q5, Q9)
   *-----------------------------------------------------------------*/

  /** Computes a query, records what it read, and writes what differs. In a transaction. */
  compute(definition) {
    const { query } = definition;
    let result;
    let error = null;
    const sources = readsOf(() => {
      try {
        result = this.result(definition);
      } catch (thrown) {
        // Clients read it: only an error meant for them says what it is (protocol M3).
        error = thrown && thrown.isPublic === true ? String(thrown.message) : "The query could not be computed.";
        if (thrown?.isPublic !== true) this.fountain.onError(thrown, { what: "a query could not be computed", query });
      }
    });
    // What the range is read from is always a read, also when the computation stopped early.
    for (const field of RANGE_FIELDS) addRead(sources, query, field);
    this.setReads(definition, sources);
    const actor = this.fountain.actor;
    this.fountain.actor = null; // the query's own writes are the system's (as an index's are, Deepwell indexes.md T5)
    // Not inside withoutRecording(): a write runs the repeaters that read what it wrote at once,
    // such as the rule of the "query" selector, and they must record what they read.
    try {
      if (error !== null) {
        if (query.error !== error) query.error = error;
        return;
      }
      if (query.error !== null) query.error = null;
      splice(query.items, result.items);
      if (definition.keys) {
        if (query.keys === null || query.keys.length !== result.keys.length || query.keys.some((key, i) => compareKeys(key, result.keys[i]) !== 0)) query.keys = Object.freeze(result.keys);
      }
      if (query.more !== result.more) query.more = result.more;
      if (!sameCursor(query.start, result.start)) query.start = result.start;
      if (!sameCursor(query.end, result.end)) query.end = result.end;
      if (query.stale !== result.stale) query.stale = result.stale;
    } finally {
      this.fountain.actor = actor;
    }
  }

  /**
   * The result of Q1: the members of the range that the filter accepts and the user may read, in
   * order, the first `limit`, read in chunks until one more is found, or `scan` entries have been
   * examined (Q4). With `pageAfter`, the page that begins after that entry; with `pageBefore`,
   * the page that ends before it: the last `limit` before it, read from the other end, and
   * given in the query's order. The range's own bounds still hold.
   */
  result(definition) {
    const { query, index, filter, session } = definition;
    const limit = query.limit;
    const scan = definition.scan === null ? 10 * limit : definition.scan;
    const range = {};
    for (const field of ["from", "to", "after", "before"]) if (query[field] !== null) range[field] = query[field];
    // A bound that a cursor replaces: the low one when reading in index order, the high one otherwise.
    const bound = (low, cursor) => {
      if (low) {
        delete range.from;
        range.after = cursor;
      } else {
        delete range.to;
        range.before = cursor;
      }
    };
    let backwards = false;
    if (query.pageAfter !== null) bound(!query.reverse, query.pageAfter);
    else if (query.pageBefore !== null) {
      bound(query.reverse, query.pageBefore);
      backwards = true;
    }
    const reverse = backwards ? !query.reverse : query.reverse;
    const accepted = [];
    let examined = 0;
    let exhausted = false;
    let last = null;
    while (accepted.length <= limit && examined < scan) {
      const chunkRange = { ...range, reverse, limit: Math.min(limit + 1, scan - examined) };
      if (last !== null) {
        if (reverse) chunkRange.before = cursorOf(last);
        else chunkRange.after = cursorOf(last);
        if (reverse) delete chunkRange.to;
        else delete chunkRange.from;
      }
      const entries = index.entries(chunkRange);
      for (const entry of entries) {
        examined++;
        last = entry;
        if ((filter === null || filter(entry.member)) && this.fountain.mayRead(session, entry.member)) {
          accepted.push(entry);
          if (accepted.length > limit) break;
        }
      }
      if (entries.length < chunkRange.limit) {
        exhausted = true;
        break;
      }
    }
    const more = accepted.length > limit || (!exhausted && examined >= scan);
    const page = accepted.slice(0, limit);
    if (backwards) page.reverse();
    return {
      items: page.map((entry) => entry.member),
      keys: page.map((entry) => entry.key),
      more,
      start: page.length === 0 ? null : cursorOf(page[0]),
      end: page.length === 0 ? null : cursorOf(page[page.length - 1]),
      stale: index.stale === true,
    };
  }

  /*------------------------------------------------------------------
   *  What each query read, and what touches it (Q2)
   *-----------------------------------------------------------------*/

  setReads(definition, reads) {
    for (const target of definition.reads.keys()) this.unread(target, definition.query);
    definition.reads = reads;
    for (const target of reads.keys()) {
      let queries = this.readers.get(target);
      if (queries === undefined) this.readers.set(target, queries = new Set());
      queries.add(definition.query);
    }
  }

  unread(target, query) {
    const queries = this.readers.get(target);
    if (queries === undefined) return;
    queries.delete(query);
    if (queries.size === 0) this.readers.delete(target);
  }

  /** The flush step: the queries that the transaction's writes touch are computed again (Q2). */
  settle(events) {
    if (this.readers.size === 0) return;
    const touched = new Set();
    for (const event of events) {
      const object = event.object;
      const id = model.identityOf(object);
      const field = event.type === "splice" ? ALL : String(event.property);
      for (const target of id === undefined ? [object] : [id, object]) {
        const queries = this.readers.get(target);
        if (queries === undefined) continue;
        for (const query of queries) {
          if (touched.has(query)) continue;
          const fields = definitions.get(query).reads.get(target);
          if (fields === ALL || field === ALL || (fields !== undefined && fields.has(field))) touched.add(query);
        }
      }
    }
    for (const query of touched) {
      const definition = definitions.get(query);
      if (!definition.stopped) this.compute(definition);
    }
  }

  /** After a commit: what was read of objects that the commit stored is known by identity from now on. */
  named(change) {
    for (const object of [...(change.created || []), ...(change.volatileCreated || [])]) {
      const queries = this.readers.get(object);
      if (queries === undefined) continue;
      const id = model.identityOf(object);
      if (id === undefined) continue;
      this.readers.delete(object);
      let byId = this.readers.get(id);
      if (byId === undefined) this.readers.set(id, byId = new Set());
      for (const query of queries) {
        byId.add(query);
        const reads = definitions.get(query).reads;
        const fields = reads.get(object);
        reads.delete(object);
        const existing = reads.get(id);
        reads.set(id, existing === ALL || fields === ALL ? ALL : new Set([...(existing || []), ...fields]));
      }
    }
  }

  /*------------------------------------------------------------------
   *  Lifetime (Q8)
   *-----------------------------------------------------------------*/

  /** A subscription of a session was made from an object: a query it starts from is held. */
  subscribed(session, root) {
    const definition = definitions.get(root);
    if (definition === undefined || definition.session !== session) return;
    definition.holders++;
    definition.held = true;
  }

  /** A subscription was released: a query that no subscription holds any longer, after one has, stops. */
  released(session, root) {
    const definition = definitions.get(root);
    if (definition === undefined || definition.session !== session) return;
    definition.holders--;
    if (definition.holders <= 0 && definition.held) this.stop(root);
  }

  /** The session has ended, or has no connection left: its queries stop. */
  sessionEnded(session) {
    const queries = this.bySession.get(session);
    if (queries === undefined) return;
    for (const query of [...queries]) this.stop(query);
  }

  stop(query) {
    const definition = definitions.get(query);
    if (definition === undefined || definition.stopped) return;
    definition.stopped = true;
    for (const target of definition.reads.keys()) this.unread(target, query);
    definition.reads = new Map();
    const queries = this.bySession.get(definition.session);
    if (queries) queries.delete(query);
  }

  /** Whether a query is computed: made, and not stopped. */
  isLive(query) {
    const definition = definitions.get(query);
    return definition !== undefined && !definition.stopped;
  }

  /** The number of objects whose writes are looked at for queries: for tests. */
  get watched() {
    return this.readers.size;
  }

  close() {
    this.removeStep();
    this.removeCommitListener();
    this.readers.clear();
  }
}

/** Runs `compute`, and gives what it read: object or identity → Set of fields, or ALL. */
function readsOf(compute) {
  const invalidator = world.invalidateOnChange("query", compute, () => {});
  let sources;
  try {
    sources = world.sourcesOf(invalidator);
  } finally {
    invalidator.dispose();
  }
  const reads = new Map();
  for (const source of sources) {
    if (source.kind === "prototype") continue;
    if (!model.isSynchronized(source.object)) continue;
    addRead(reads, source.object, source.kind === "property" ? String(source.key) : ALL);
  }
  return reads;
}

function addRead(reads, object, field) {
  const id = model.identityOf(object);
  const target = id === undefined ? object : id;
  const fields = reads.get(target);
  if (fields === ALL) return;
  if (field === ALL) reads.set(target, ALL);
  else if (fields === undefined) reads.set(target, new Set([field]));
  else fields.add(field);
}

/** Changes an array to a list by one splice: of what lies between their common beginning and end. */
function splice(array, list) {
  let head = 0;
  while (head < array.length && head < list.length && array[head] === list[head]) head++;
  let tail = 0;
  while (tail < array.length - head && tail < list.length - head && array[array.length - 1 - tail] === list[list.length - 1 - tail]) tail++;
  const removed = array.length - head - tail;
  const inserted = list.slice(head, list.length - tail);
  if (removed === 0 && inserted.length === 0) return;
  array.splice(head, removed, ...inserted);
}
