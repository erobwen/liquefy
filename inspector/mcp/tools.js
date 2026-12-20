/**
 * The tools the MCP server offers an agent, over a connection to an application
 * (connection.js). Each reads, and none writes: an object is held by a subscription of the
 * inspector's selector while it is read, and let go when the tool has answered.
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

export function createTools(link, { timeout = 10000 } = {}) {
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
          mayManageUsers: await asked("mayManageUsers"),
          session: { id: read.idOf(session), fields },
          methods: store.methods ? [...store.methods] : methods,
        };
      }),
    },
  ];
  return tools;
}
