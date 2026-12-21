/**
 * The tools the MCP server offers an agent, over a connection to an application
 * (connection.js). An object is held by a subscription of the inspector's selector while it is
 * read, and let go when the tool has answered. Each reads, and none writes, unless the tools are
 * made with `write`: then there are two more, which write a field and call a session method,
 * as the signed-in user, checked by the server as any client's.
 *
 *   const tools = createTools(link);
 *   const text = await tools.find((tool) => tool.name === "liquefy_object").run({ path: "board.cards.0" });
 *
 * What a tool gives is JSON, in which a reference to an object is `{ "$ref": id, "class": name }`.
 */

import { INSPECT } from "../src/names.js";
import { isLoaded } from "../src/inspection.js";
import { deepFreeze } from "../src/values.js";

/** The most elements of an array, entries of a map or members of a set shown, unless asked for otherwise. */
const ELEMENTS = 50;
const MAX_ELEMENTS = 500;
/** The most characters of a string shown. */
const TEXT = 2000;
/** The most objects one call follows references into (`depth`). */
const MAX_FOLLOWED = 60;
const MAX_DEPTH = 3;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** What a tool says went wrong, as its answer: not a fault of the server's. */
export class ToolError extends Error {}

/** One call's reading: the subscriptions it holds until it has answered. */
class Reading {
  constructor(store, timeout) {
    this.store = store;
    this.timeout = timeout;
    this.held = [];
    this.followed = 0;
  }

  idOf(object) {
    return this.store.model.identityOf(object);
  }

  isShared(value) {
    return value !== null && typeof(value) === "object" && this.store.model.isSynchronized(value);
  }

  isPart(object) {
    const name = this.store.classNameOf(object);
    return name === "Object" || name === "Array";
  }

  /** Subscribes from an object, and waits for what the selector selects from it. */
  async hold(object, selector = INSPECT) {
    const store = this.store;
    let arrived = false;
    const subscription = store.subscribe(object, selector, () => { arrived = true; });
    this.held.push(subscription);
    const end = Date.now() + this.timeout;
    while (!arrived) {
      const refused = subscription.progress.refused;
      if (refused !== null && refused !== undefined) {
        throw new ToolError(store.classNameOf(object) + " " + this.idOf(object) + " cannot be read by this session: the server refused the subscription (" + refused + "). If its class is server only, liquefy_record gives its stored record.");
      }
      if (store.closedWith !== null || !store.open) throw new ToolError("The connection to the server was lost while reading. Ask again.");
      if (Date.now() > end) throw new ToolError("Timed out reading " + store.classNameOf(object) + " " + this.idOf(object) + ".");
      await sleep(5);
    }
    return subscription;
  }

  /** Has an object's fields here: a part that came with what it is a part of is here already. */
  async load(object) {
    if (!this.isShared(object) || this.idOf(object) === undefined || object === this.store.session) return;
    if (this.isPart(object) && isLoaded(this.store, object)) return;
    await this.hold(object);
  }

  release() {
    for (const subscription of this.held.splice(0)) {
      try {
        subscription.release();
      } catch (error) {
        // gone with a lost connection
      }
    }
  }
}

/** The steps of a path: "library.pictures.0", or ["library", "pictures", 0]. */
function stepsOf(path) {
  if (path === undefined || path === null || path === "") return [];
  if (Array.isArray(path)) return path.map(String);
  if (typeof(path) === "string") return path.split(".").filter((step) => step !== "");
  throw new ToolError("A path is a string of field names and places, with dots between them, or an array of them.");
}

/** A reference, as the tools write it. */
function reference(reading, object) {
  return { $ref: reading.idOf(object), class: reading.store.classNameOf(object) };
}

function clip(text) {
  return text.length <= TEXT ? text : text.slice(0, TEXT) + "… (" + (text.length - TEXT) + " more characters)";
}

/** A window of a list: the elements from `offset`, at most `limit`, and what it leaves out. */
function windowOf(length, offset, limit) {
  const from = Math.max(0, Math.min(length, offset));
  const to = Math.min(length, from + limit);
  return { from, to, whole: from === 0 && to === length };
}

/**
 * A value as JSON: a primitive as it is; a date, a map, a set and binary data marked; a part
 * that is here written out; and an object of a class as a reference, or written out too while
 * `depth` lasts.
 */
async function show(reading, value, { depth = 0, limit = ELEMENTS, offset = 0 } = {}) {
  if (value === undefined) return { $undefined: true };
  if (value === null || typeof(value) === "boolean" || typeof(value) === "number") return value;
  if (typeof(value) === "string") return clip(value);
  if (typeof(value) === "bigint") return { $bigint: String(value) };
  if (typeof(value) !== "object") return String(value);
  if (value instanceof Date) return { $date: isNaN(value.getTime()) ? "Invalid Date" : value.toISOString() };
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return { $binary: value.byteLength + " bytes" };
  const inner = { depth, limit };
  if (value instanceof Map) {
    const entries = [];
    for (const [key, each] of value) {
      if (entries.length === limit) break;
      entries.push([await show(reading, key, inner), await show(reading, each, inner)]);
    }
    return value.size > entries.length ? { $map: entries, size: value.size } : { $map: entries };
  }
  if (value instanceof Set) {
    const members = [];
    for (const each of value) {
      if (members.length === limit) break;
      members.push(await show(reading, each, inner));
    }
    return value.size > members.length ? { $set: members, size: value.size } : { $set: members };
  }
  if (reading.isShared(value)) {
    const part = reading.isPart(value);
    if (!part || !isLoaded(reading.store, value)) {
      if (depth <= 0 || reading.idOf(value) === undefined || reading.followed >= MAX_FOLLOWED) return reference(reading, value);
      reading.followed++;
      try {
        await reading.load(value);
      } catch (error) {
        if (!(error instanceof ToolError)) throw error;
        return { ...reference(reading, value), unread: error.message };
      }
      if (!part) return { ...reference(reading, value), fields: await fieldsOf(reading, value, { depth: depth - 1, limit }) };
      depth--;
    }
  }
  if (Array.isArray(value)) {
    const { from, to, whole } = windowOf(value.length, offset, limit);
    const elements = [];
    for (let at = from; at < to; at++) elements.push(await show(reading, value[at], inner));
    return whole ? elements : { $elements: elements, from, length: value.length };
  }
  return fieldsOf(reading, value, inner);
}

async function fieldsOf(reading, object, options) {
  const fields = {};
  for (const key of Object.keys(object)) {
    const value = object[key];
    if (value !== undefined) fields[key] = await show(reading, value, options);
  }
  return fields;
}

/** An integer argument within bounds, or what it is when not given. */
function integer(value, otherwise, least, most, name) {
  if (value === undefined || value === null) return otherwise;
  if (!Number.isInteger(value)) throw new ToolError("`" + name + "` is a whole number.");
  return Math.max(least, Math.min(most, value));
}

function identity(id, name = "id") {
  if (typeof(id) !== "string" || id === "") throw new ToolError("`" + name + "` is an object's identity, a string, as a `$ref` gives it.");
  return id;
}

/** What the server's reasons for refusing a transaction mean (protocol section 7.4). */
const REFUSALS = {
  authorization: "the object's canWrite, or the new object's canCreate, does not allow this user",
  value: "the value is not one a field may hold, or a stored object would refer to a volatile one",
  missing: "an object written, or referred to, is gone or is not one this session holds",
  locked: "another connection has the object locked",
  limit: "the transaction is over a limit of the server's",
};

/**
 * A value given to a tool as JSON, as a value to write or to call with: a primitive as it is;
 * {"$ref": id} the object of that identity; {"$date": text} a date; {"$part": {...}} or
 * {"$part": [...]} a new object or array without a class, which can be changed afterwards; any
 * other object or array a frozen plain value, which is replaced whole.
 */
async function valueOf(given, store, session) {
  if (given === null || typeof(given) !== "object") return given;
  const keys = Object.keys(given);
  if (!Array.isArray(given) && keys.length === 1 && keys[0] === "$ref") {
    const object = await session.inspectObject(identity(given.$ref, "$ref"));
    if (object === null || object === undefined) throw new ToolError("There is no object " + given.$ref + " to refer to: it was reclaimed, or never was.");
    return object;
  }
  if (!Array.isArray(given) && keys.length === 1 && keys[0] === "$date") {
    const date = new Date(given.$date);
    if (isNaN(date.getTime())) throw new ToolError("\"" + given.$date + "\" is not a date: write it as 2026-12-20T10:00:00Z.");
    return date;
  }
  if (!Array.isArray(given) && keys.length === 1 && keys[0] === "$part") {
    const inner = given.$part;
    if (inner === null || typeof(inner) !== "object") throw new ToolError("A $part is an object or an array.");
    const made = Array.isArray(inner) ? [] : {};
    for (const key of Object.keys(inner)) made[key] = await valueOf(inner[key], store, session);
    return made;
  }
  // A plain value, frozen when it is written (settled).
  const plain = Array.isArray(given) ? [] : {};
  for (const key of keys) plain[key] = await valueOf(given[key], store, session);
  return plain;
}

/** Makes of what valueOf gave what a field holds: a $part synchronized, and all else plain frozen. */
function settled(value, given, store) {
  if (given === null || typeof(given) !== "object" || value instanceof Date || store.model.isSynchronized(value)) return value;
  if (!Array.isArray(given) && Object.keys(given).length === 1 && given.$part !== undefined) {
    for (const key of Object.keys(value)) value[key] = settled(value[key], given.$part[key], store);
    return store.synchronized(value);
  }
  return deepFreeze(value);
}

export function createTools(link, { timeout = 10000, write = false } = {}) {
  /** Runs a tool's reading on the store, and lets go of what it held. */
  async function reading(action) {
    for (let attempt = 1; ; attempt++) {
      const store = await link.ready();
      const read = new Reading(store, timeout);
      try {
        return await action(read, store, store.session);
      } catch (error) {
        // A server that restarted, or deployed other code, while it was asked: asked again, of
        // the new connection. Every tool reads, so asking twice changes nothing.
        const lost = store.closedWith !== null || !store.open || link.state !== "open";
        if (!lost || attempt === 3) throw error;
        await sleep(50);
      } finally {
        read.release();
      }
    }
  }

  /**
   * Runs a tool that writes: once, and never again by itself, since what was sent may have been
   * applied. Only for a session that the inspector lets edit (`mayEdit`).
   */
  async function writing(action) {
    const store = await link.ready();
    const session = store.session;
    if (typeof(session.mayEdit) !== "function" || (await session.mayEdit()) !== true) {
      throw new ToolError("This session may look and not change: its mayEdit() says no. Sign the tools in as a user who may edit.");
    }
    return acting(store, session, action);
  }

  /**
   * Runs a tool that calls a method the application says only reads: of a session that may look,
   * whether or not it may edit. Not tried again when the connection is lost, as a write is not:
   * the method may keep what it worked out.
   */
  async function asking(action) {
    const store = await link.ready();
    return acting(store, store.session, action);
  }

  async function acting(store, session, action) {
    const read = new Reading(store, timeout);
    try {
      return await action(read, store, session);
    } catch (error) {
      if (error instanceof ToolError) throw error;
      if (store.closedWith !== null || !store.open || link.state !== "open") {
        throw new ToolError("The connection to the server was lost meanwhile. It was not tried again: read the object to see whether the change was made.");
      }
      throw error;
    } finally {
      read.release();
    }
  }

  /**
   * Makes writes in one transaction, and waits for the server's answer to it. Gives whether
   * anything was written; a refusal is thrown, with the server's reason.
   */
  async function transact(store, action) {
    const before = new Set(store.pending);
    const refusals = store.refusals.length;
    try {
      store.world.transaction(action);
    } catch (error) {
      throw new ToolError("The write could not be made: " + ((error && error.message) || error));
    }
    const sent = store.pending.filter((entry) => !before.has(entry));
    if (sent.length === 0) return false;
    const end = Date.now() + timeout;
    while (sent.some((entry) => store.pending.includes(entry))) {
      if (store.closedWith !== null || !store.open) throw new ToolError("The connection to the server was lost before it answered the write. Read the object to see whether it was made.");
      if (Date.now() > end) throw new ToolError("The server has not answered the write after " + timeout + " ms. It may still be made: read the object to see.");
      await sleep(5);
    }
    const refused = store.refusals.slice(refusals).find((refusal) => sent.some((entry) => entry.message.tx === refusal.tx));
    if (refused !== undefined) {
      const at = refused.at && typeof(refused.at.id) === "string" ? " at " + refused.at.id + (typeof(refused.at.field) === "string" ? "." + refused.at.field : "") : "";
      throw new ToolError("The server refused the write (" + refused.reason + at + ")" + (REFUSALS[refused.reason] ? ": " + REFUSALS[refused.reason] : "") + ". Nothing was changed.");
    }
    return true;
  }

  /**
   * Where a tool starts: the object of `id`, or the persistent root, and from it along `path`.
   * Gives the object or value there, loaded, and how it was come to.
   */
  async function locate(read, session, { id, path }) {
    const steps = stepsOf(path);
    let at;
    let trail;
    if (id === undefined || id === null || id === "root") {
      at = await session.inspectRoot();
      trail = "root";
    } else if (id === "session") {
      at = session;
      trail = "session";
    } else {
      at = await session.inspectObject(identity(id));
      if (at === null || at === undefined) throw new ToolError("There is no object " + id + ": it was reclaimed, or never was.");
      trail = id;
    }
    await read.load(at);
    for (const step of steps) {
      if (at === null || typeof(at) !== "object") throw new ToolError(trail + " is " + JSON.stringify(at) + ": it has no \"" + step + "\".");
      let next;
      if (at instanceof Map) next = at.get(step);
      else if (Array.isArray(at)) next = /^\d+$/.test(step) ? at[Number(step)] : undefined;
      else next = Object.prototype.hasOwnProperty.call(at, step) ? at[step] : undefined;
      if (next === undefined) {
        const has = Array.isArray(at) ? "an array of " + at.length : at instanceof Map ? "a map with the keys " + [...at.keys()].slice(0, 40).map(String).join(", ") : "the fields " + Object.keys(at).slice(0, 80).join(", ");
        throw new ToolError(trail + " has no \"" + step + "\": it is " + has + ".");
      }
      at = next;
      trail += "." + step;
      await read.load(at);
    }
    return { at, trail };
  }

  const where = {
    id: { type: "string", description: "The identity of the object to start from, as a `$ref` gives it. Left out: the persistent root. \"session\": this session's own object." },
    path: { type: "string", description: "Fields and places to follow from there, with dots between them: \"library.pictures.0\"." },
  };

  const tools = [
    {
      name: "liquefy_object",
      description: "Reads a live object of the running application: its class, its identity and its fields, as the server has them now. Starts from the persistent root, or from an object's identity, and follows a path of fields. Parts without a class (arrays, plain objects) are written out; a reference to another object is {\"$ref\": id, \"class\": name}, which `id` takes. Start with no arguments to see the root.",
      inputSchema: {
        type: "object",
        properties: {
          ...where,
          depth: { type: "integer", description: "How many references to follow and write out in place: 0 (the default) to " + MAX_DEPTH + ". At most " + MAX_FOLLOWED + " objects are followed." },
          limit: { type: "integer", description: "The most elements of each array shown: " + ELEMENTS + " unless given, at most " + MAX_ELEMENTS + "." },
          offset: { type: "integer", description: "When the object is an array: the place of the first element shown." },
        },
      },
      run: (args) => reading(async (read, store, session) => {
        const { at, trail } = await locate(read, session, args);
        const depth = integer(args.depth, 0, 0, MAX_DEPTH, "depth");
        const limit = integer(args.limit, ELEMENTS, 1, MAX_ELEMENTS, "limit");
        const offset = integer(args.offset, 0, 0, Number.MAX_SAFE_INTEGER, "offset");
        if (!read.isShared(at)) return { at: trail, value: await show(read, at, { depth, limit, offset }) };
        const result = { at: trail, id: read.idOf(at), class: store.classNameOf(at) };
        if (Array.isArray(at)) {
          const { from, to } = windowOf(at.length, offset, limit);
          result.length = at.length;
          if (from !== 0 || to !== at.length) result.from = from;
          result.elements = [];
          for (let place = from; place < to; place++) result.elements.push(await show(read, at[place], { depth, limit }));
        } else {
          result.fields = await fieldsOf(read, at, { depth, limit });
        }
        return result;
      }),
    },
    {
      name: "liquefy_index",
      description: "Lists a page of the members of an index (a long collection of the application's), in the index's order, each with its key. Give the index by `id` or `path`, as for liquefy_object. The answer's `next` is the cursor of the page after it: give it as `pageAfter`.",
      inputSchema: {
        type: "object",
        properties: {
          ...where,
          limit: { type: "integer", description: "The most members in the page: 25 unless given, at most 200." },
          from: { description: "The first key of the range: members of this key and after it." },
          to: { description: "The last key of the range." },
          reverse: { type: "boolean", description: "From the end of the index backwards." },
          pageAfter: { type: "object", description: "The cursor an earlier page gave as `next`: {\"key\": ..., \"sequence\": ...}." },
          fields: { type: "boolean", description: "Whether to write out each member's own fields too, and not only its reference and key." },
        },
      },
      run: (args) => reading(async (read, store, session) => {
        const { at, trail } = await locate(read, session, args);
        if (!read.isShared(at)) throw new ToolError(trail + " is not an object.");
        const limit = integer(args.limit, 25, 1, 200, "limit");
        const range = {};
        for (const field of ["from", "to", "reverse", "pageAfter"]) if (args[field] !== undefined && args[field] !== null) range[field] = args[field];
        const query = await session.inspectIndex(at, limit, Object.keys(range).length > 0 ? deepFreeze(range) : null);
        await read.hold(query, "query");
        const keys = query.keys || [];
        const members = [];
        let place = 0;
        for (const member of query.items) {
          const row = { key: await show(read, keys[place++]), ...reference(read, member) };
          if (args.fields === true) row.fields = isLoaded(store, member) ? await fieldsOf(read, member, { limit: 10 }) : null;
          members.push(row);
        }
        const result = { at: trail, id: read.idOf(at), class: store.classNameOf(at), members, more: query.more === true, next: query.more === true ? query.end : null };
        if (query.error) result.error = String(query.error);
        return result;
      }),
    },
    {
      name: "liquefy_record",
      description: "The record of an object as it is stored in the database, by identity: its fields with references as {\"$ref\": id}, and the tombstone if a release waits with one. For what no client may read (server-only classes), and to compare what is stored with what is live. Passwords and token hashes are left out.",
      inputSchema: { type: "object", properties: { id: { type: "string", description: "The object's identity." } }, required: ["id"] },
      run: (args) => reading(async (read, store, session) => {
        const found = await session.inspectRecord(identity(args.id));
        if (found === null) return { id: args.id, record: null, note: "No record and no tombstone of this identity: it was reclaimed, never was, or is volatile (never stored)." };
        return {
          id: found.id,
          class: found.class,
          record: found.record === null ? null : JSON.parse(found.record),
          tombstone: found.tombstone === null ? null : JSON.parse(found.tombstone),
        };
      }),
    },
    {
      name: "liquefy_why_alive",
      description: "What keeps an object from being collected: the path of references from the persistent root to it, or that nothing does. Use it after taking a reference out, to see whether the object will be reclaimed, and to find what still refers to an object.",
      inputSchema: { type: "object", properties: { id: { type: "string", description: "The object's identity." } }, required: ["id"] },
      run: (args) => reading(async (read, store, session) => {
        const path = await session.inspectWhyAlive(identity(args.id));
        if (path === null) return { id: args.id, kept: false, note: "Nothing keeps it (or there is no such object): the collector reclaims it." };
        const pinned = path.length > 0 && path[0].field === "$pins";
        return { id: args.id, kept: true, by: pinned ? "only a subscription or another load that holds it" : "references from the root", path };
      }),
    },
    {
      name: "liquefy_classes",
      description: "The classes the server has registered: what each extends, whether it is stored, an index, volatile or server only, and the fields its constructor sets. With `name`, one class with its methods too, and with `source` its source as the server runs it. With `references`, which class refers to which and by what field, found in a sample of the stored records: the shape of the database.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: "One class, by the name records give it." },
          source: { type: "boolean", description: "With `name`: the class's source." },
          references: { type: "boolean", description: "The references between the classes, from a sample of the records." },
          all: { type: "boolean", description: "Also the stack's own classes (Fountain.*, Deepwell.*, Inspector.*), left out otherwise." },
        },
      },
      run: (args) => reading(async (read, store, session) => {
        const graph = await session.inspectClassGraph();
        const byId = new Map(graph.map((node) => [node.id, node]));
        const nameOf = (node) => node.registered || node.name;
        const kindOf = (node) => (node.registered === null ? "not registered" : node.index ? "index" : node.serverOnly ? "server only" : node.volatile ? "volatile" : "stored");
        const brief = (node) => {
          const parent = node.parent === null ? null : byId.get(node.parent);
          const row = { name: nameOf(node), extends: parent ? nameOf(parent) : null, kind: kindOf(node), version: node.version, fields: [...node.fields] };
          if (node.weak) row.weak = true;
          if (node.standIn) row.standIn = true;
          return row;
        };
        const result = {};
        if (typeof(args.name) === "string" && args.name !== "") {
          const node = graph.find((each) => each.registered === args.name) || graph.find((each) => each.name === args.name);
          if (node === undefined) throw new ToolError("No class \"" + args.name + "\" is registered. The classes: " + graph.filter((each) => each.registered !== null).map(nameOf).join(", ") + ".");
          result.class = { ...brief(node), members: node.members.map((member) => member.name + (member.kind === "method" ? "()" : " (" + member.kind + ")")), statics: node.statics.map((member) => (member.value !== undefined ? member.name + " = " + JSON.stringify(member.value) : member.name)) };
          result.class.extendedBy = graph.filter((each) => each.parent === node.id).map(nameOf);
          if (args.source === true) result.class.source = await session.inspectSource(node.id);
        } else {
          const own = (node) => args.all === true || !/^(Fountain|Deepwell|Inspector)\./.test(nameOf(node));
          result.classes = graph.filter((node) => node.registered !== null && own(node)).map(brief);
        }
        if (args.references === true) {
          const found = await session.inspectClassReferences();
          const about = result.class ? result.class.name : null;
          const marks = { list: "[]", set: "{}", map: "{:}", entries: "[…]" };
          result.references = found.edges
            .filter((edge) => about === null || edge.from === about || edge.to === about)
            .map((edge) => edge.from + "." + (edge.weak ? "~" : "") + edge.field + (marks[edge.via] || "") + " → " + edge.to + " (" + edge.count + ")");
          result.referencesNote = "From " + found.read + " records read" + (found.complete ? ": all there are from the root." : ", a sample: an edge is evidence, and its absence is not.") + " name[] is a list, name{} a set, name{:} a map's values, entries[…] an index's members, ~ a weak reference.";
        }
        return result;
      }),
    },
    {
      name: "liquefy_status",
      description: "What the server's layers say of themselves now: Aquifer (commits, tombstones, the collector's backlog), Deepwell (objects in memory, releases, indexes and migrations at work, memory) and Fountain (code version, connections, sessions and what each holds, jobs, the scheduler, background work).",
      inputSchema: { type: "object", properties: {} },
      run: () => reading(async (read, store, session) => {
        const status = await session.inspectStatus();
        await read.hold(status);
        return fieldsOf(read, status, { limit: MAX_ELEMENTS });
      }),
    },
    {
      name: "liquefy_users",
      description: "A page of the application's users, by the name they sign in by: identity, names, whether disabled, sessions and connections now. Never passwords or tokens. `next` is the cursor of the page after: give it as `after`.",
      inputSchema: {
        type: "object",
        properties: {
          prefix: { type: "string", description: "Only users whose name to sign in by begins so." },
          after: { type: "object", description: "The cursor an earlier page gave as `next`." },
          limit: { type: "integer", description: "The most users in the page: 25 unless given, at most 200." },
        },
      },
      run: (args) => reading(async (read, store, session) => {
        const asked = { limit: integer(args.limit, 25, 1, 200, "limit") };
        if (typeof(args.prefix) === "string") asked.prefix = args.prefix;
        if (args.after !== undefined && args.after !== null) asked.after = args.after;
        return session.inspectUsers(deepFreeze(asked));
      }),
    },
    {
      name: "liquefy_validate",
      description: "Checks the running server against itself, every layer: the store's integrity and lost objects, records against their classes, indexes, blobs and file roots, users and tokens, jobs, and each subscription's selection computed from nothing. Changes nothing but what the collector would have done anyway. Gives the findings, each an error or a warning with the identities it names. With `settle`, the collector is brought to idle first, which adds the check for leaks and holds up the server while it works.",
      inputSchema: { type: "object", properties: { settle: { type: "boolean", description: "Settle the collector first: for a quiet server." } } },
      run: (args) => reading(async (read, store, session) => {
        const report = await session.inspectValidate(Object.freeze({ settle: args.settle === true }));
        await read.hold(report);
        const end = Date.now() + 120000;
        while (report.state === "running") {
          if (store.closedWith !== null || !store.open) throw new ToolError("The connection to the server was lost while it validated.");
          if (Date.now() > end) return { state: "running", phase: report.phase, note: "Still validating after two minutes: ask again for the report." };
          await sleep(25);
        }
        return fieldsOf(read, report, { limit: MAX_ELEMENTS });
      }),
    },
    {
      name: "liquefy_ask",
      description: "Calls one of the session's remote methods that the application says only read, or only work out and keep what can be worked out again (its session's inspectReadingMethods(): liquefy_session lists them as readingMethods), such as one that has the details of something made on request. Gives what the method returned; an object it returned is a reference, which liquefy_object reads. Work that takes time is often only asked for here: read the object it returned again until it says it is done.",
      inputSchema: {
        type: "object",
        properties: {
          method: { type: "string", description: "The method's name: one of liquefy_session's readingMethods." },
          arguments: { type: "array", description: "Its arguments, in order, each as JSON: {\"$ref\": id} for an object, {\"$date\": text} for a date; any other object or array is a frozen plain value." },
        },
        required: ["method"],
      },
      run: (args) => asking(async (read, store, session) => {
        const reads = await readingMethods(session);
        return called(read, store, session, args, reads, "The application does not say that \"" + String(args.method) + "\" only reads. The methods it says only read: " + (reads.join(", ") || "none") + ".");
      }),
    },
    {
      name: "liquefy_session",
      description: "Who this tool is to the application: the server it is connected to, the user it is signed in as, what that user may do in the inspector, the session's remote methods and the session's own fields (what the application gives each user to start from).",
      inputSchema: { type: "object", properties: {} },
      run: () => reading(async (read, store, session) => {
        const asked = async (method) => (typeof(session[method]) === "function" ? (await session[method]()) === true : false);
        const methods = Object.keys(session).filter((key) => typeof(session[key]) === "function");
        const fields = {};
        for (const key of Object.keys(session)) if (typeof(session[key]) !== "function") fields[key] = await show(read, session[key]);
        let name = null;
        if (session.user) {
          try {
            if (!isLoaded(store, session.user)) await read.load(session.user);
            name = typeof(session.user.name) === "string" ? session.user.name : null;
          } catch (error) {
            if (!(error instanceof ToolError)) throw error; // a user object its own user may not read
          }
        }
        return {
          server: link.url,
          code: link.code,
          connection: link.state,
          user: session.user ? { ...reference(read, session.user), name, signedInAs: link.user } : null,
          mayInspect: await asked("mayInspect"),
          mayEdit: await asked("mayEdit"),
          mayValidate: await asked("mayValidate"),
          writeTools: write,
          mayManageUsers: await asked("mayManageUsers"),
          session: { id: read.idOf(session), fields },
          methods: store.methods ? [...store.methods] : methods,
          readingMethods: await readingMethods(session),
        };
      }),
    },
  ];
  if (write) tools.push(...writeTools());
  return tools;

  function writeTools() {
    const value = { description: "The value, as JSON: a string, a number, true, false or null; {\"$ref\": id} for a reference to an object; {\"$date\": \"2026-12-20T10:00:00Z\"} for a date; {\"$part\": {...}} or {\"$part\": [...]} for a new object or array without a class, whose fields and elements can be written afterwards; any other object or array is a frozen plain value, replaced whole." };
    return [
      {
        name: "liquefy_write",
        writes: true,
        description: "Writes one field of a live object, or one element of an array, as the signed-in user: a plain write of a client's, which the server checks (canWrite) and every client that holds the object sees. Give the object or the array by `id` or `path`, as for liquefy_object, and the `field`. With `value` it is set; with `remove` it is taken out, which deletes nothing: what was referred to is reclaimed by the collector when nothing else keeps it (liquefy_why_alive). It cannot make an object of a class: call a session method of the application's for that (liquefy_call). Answers when the server has applied the write, or says why it refused it.",
        inputSchema: {
          type: "object",
          properties: {
            ...where,
            field: { description: "The field's name, or, in an array, the place of the element. Left out for an array: at its end." },
            value,
            remove: { type: "boolean", description: "Take the field or the element out, instead of setting it." },
            insert: { type: "boolean", description: "In an array: put the value in before the element at the place, instead of in its stead." },
          },
        },
        run: (args) => writing(async (read, store, session) => {
          const { at: holder, trail } = await locate(read, session, args);
          if (!read.isShared(holder) || holder instanceof Map || holder instanceof Set) throw new ToolError(trail + " is not an object or an array that can be written to: give the object that has the field, and the field as `field`.");
          const removing = args.remove === true;
          if (removing === (args.value !== undefined)) throw new ToolError("Give either a `value` to set, or `remove`: true.");
          const isArray = Array.isArray(holder);
          let field = args.field;
          let inserting = false;
          if (isArray) {
            if (field === undefined || field === null) {
              if (removing) throw new ToolError("Give the place of the element to remove as `field`.");
              field = holder.length;
            }
            if (typeof(field) === "string" && /^\d+$/.test(field)) field = Number(field);
            if (!Number.isInteger(field) || field < 0 || field > holder.length) throw new ToolError(trail + " is an array of " + holder.length + ": `field` is a place in it, from 0.");
            inserting = args.insert === true || field === holder.length;
            if (removing && field === holder.length) throw new ToolError(trail + " is an array of " + holder.length + ": it has no element " + field + ".");
          } else {
            if (typeof(field) === "number") field = String(field);
            if (typeof(field) !== "string" || field === "") throw new ToolError("Give the name of the field as `field`.");
            if (field.startsWith("$")) throw new ToolError("A field's name does not begin with $.");
            if (removing && !Object.prototype.hasOwnProperty.call(holder, field)) throw new ToolError(trail + " has no \"" + field + "\": it is the fields " + Object.keys(holder).slice(0, 80).join(", ") + ".");
          }
          const was = holder[field];
          const result = { at: trail, id: read.idOf(holder), class: store.classNameOf(holder), field, was: was === undefined ? undefined : await show(read, was) };
          let next;
          if (!removing) next = await valueOf(args.value, store, session);
          const changed = await transact(store, () => {
            if (!removing) next = settled(next, args.value, store);
            if (isArray) {
              if (removing) holder.splice(field, 1);
              else holder.splice(field, inserting ? 0 : 1, next);
            } else if (removing) delete holder[field];
            else holder[field] = next;
          });
          if (!changed) return { ...result, written: false, note: "Nothing was written: it is that already." };
          result.written = true;
          if (removing) {
            result.removed = true;
            if (read.isShared(was) && !read.isPart(was)) result.note = "Nothing was deleted: liquefy_why_alive says whether something else still keeps " + read.idOf(was) + ".";
          } else {
            result.now = await show(read, holder[field]);
          }
          if (isArray) result.length = holder.length;
          return result;
        }),
      },
      {
        name: "liquefy_call",
        writes: true,
        description: "Calls a remote method of the session, as the signed-in user: what the application's own page calls to do anything that needs the server, such as making an object. liquefy_session lists the methods, and liquefy_classes with the session class's name and `source` shows what they take. Gives what the method returned; an object it returned is a reference, which liquefy_object reads. What the method changes is changed for every client.",
        inputSchema: {
          type: "object",
          properties: {
            method: { type: "string", description: "The method's name." },
            arguments: { type: "array", description: "Its arguments, in order, each as JSON: {\"$ref\": id} for an object, {\"$date\": text} for a date; any other object or array is a frozen plain value." },
          },
          required: ["method"],
        },
        run: (args) => writing((read, store, session) => called(read, store, session, args, store.methods ? [...store.methods] : [], null)),
      },
    ];
  }

  /**
   * Calls a remote method of the session with the arguments a tool was given, one of `allowed`
   * (else refused with `refusal`, or as no method of the session's): what it returned, shown.
   */
  async function called(read, store, session, args, allowed, refusal) {
    const name = args.method;
    const methods = store.methods ? [...store.methods] : [];
    if (typeof(name) !== "string" || !methods.includes(name) || typeof(session[name]) !== "function") {
      throw new ToolError("The session has no remote method \"" + String(name) + "\". Its methods: " + methods.join(", ") + ".");
    }
    if (!allowed.includes(name)) throw new ToolError(refusal);
    if (name === "signIn" || name === "signInWith" || name === "signOut") throw new ToolError("The tools' own sign-in is not changed through them: start them as the other user.");
    const given = args.arguments === undefined || args.arguments === null ? [] : args.arguments;
    if (!Array.isArray(given)) throw new ToolError("`arguments` is an array: the method's arguments in order.");
    const values = [];
    for (const each of given) {
      if (each !== null && typeof(each) === "object" && !Array.isArray(each) && Object.keys(each).length === 1 && each.$part !== undefined) throw new ToolError("An argument is a value or a reference: not a $part.");
      values.push(settled(await valueOf(each, store, session), each, store));
    }
    let late;
    const overdue = new Promise((resolve, reject) => {
      late = setTimeout(() => reject(new ToolError("The server has not answered " + name + "() after " + timeout + " ms. It may still be done: read the objects to see.")), timeout);
    });
    let returned;
    try {
      returned = await Promise.race([session[name](...values), overdue]);
    } catch (error) {
      if (error instanceof ToolError) throw error;
      if (store.closedWith !== null || !store.open) throw error; // said by writing() or asking()
      throw new ToolError(name + "() failed: " + ((error && error.message) || error));
    } finally {
      clearTimeout(late);
    }
    return { method: name, returned: returned === undefined ? null : await show(read, returned, { depth: 1 }) };
  }
}

/** The session's methods that its application says only read (inspectReadingMethods), or none. */
async function readingMethods(session) {
  if (typeof(session.inspectReadingMethods) !== "function") return [];
  const said = await session.inspectReadingMethods();
  return Array.isArray(said) ? said.filter((name) => typeof(name) === "string") : [];
}
