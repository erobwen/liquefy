/**
 * The class inspector's side of the server: the classes registered with Deepwell's model, which
 * are what records are read into and written from, with every class they extend, as plain data
 * for a client to draw; and the source of a class or of one of its members, when asked for.
 * Server only: it reads the server's own classes, which a client may not have.
 */

import { model, Index } from "@liquefy/deepwell";
import { freeze } from "./measures.js";

/** The most characters of source given at once. */
const MAX_SOURCE = 200000;

/** The graph, made once for the set of classes registered, and again when it changes. */
let cached = null; // { signature, graph, classes: Map(id → Class) }

/**
 * Every registered class, and every class it extends, as nodes of a tree:
 *
 *   { id, name, registered, version, parent, index, weak, serverOnly, volatile, clients,
 *     presence, statics, members, fields }
 *
 * `id` names the node in this server's run; `registered` is the name records give it, or null
 * for a class only extended; `parent` is the id of the class it extends, or null. `members` are
 * the methods and accessors its prototype defines itself, `statics` what the class does, each
 * `{ name, kind }` with kind "method", "get", "set", "get set", "class" or "value" (a static
 * value's `value` is given if it is a number, a string or a boolean). `fields` are the fields
 * its own constructor assigns, read from its source: a good guess, not a declaration.
 */
export function classGraph() {
  const signature = model.classesSignature();
  if (cached !== null && cached.signature === signature) return cached.graph;
  const ids = new Map(); // Class → id
  const classes = new Map(); // id → Class
  const nodes = [];
  const registeredNames = new Map(); // Class → { name, version }
  for (const entry of signature.split(",")) {
    if (entry === "") continue;
    const name = entry.slice(0, entry.lastIndexOf(":"));
    const { Class, version } = model.findClass(name);
    if (!registeredNames.has(Class)) registeredNames.set(Class, { name, version });
  }
  const visit = (Class) => {
    if (ids.has(Class)) return ids.get(Class);
    const parentClass = Object.getPrototypeOf(Class);
    const parent = isClass(parentClass) ? visit(parentClass) : null;
    const id = "c" + (classes.size + 1);
    ids.set(Class, id);
    classes.set(id, Class);
    const registered = registeredNames.get(Class) || null;
    nodes.push({
      id,
      name: Class.name || "(anonymous)",
      registered: registered === null ? null : registered.name,
      version: registered === null ? null : registered.version,
      parent,
      index: Class === Index || Class.prototype instanceof Index,
      weak: Class.weak === true,
      serverOnly: Class.serverOnly === true,
      volatile: Class.volatile === true,
      clients: Class.clients === true,
      presence: Class.presence === true,
      statics: membersOf(Class, ["length", "name", "prototype"]),
      members: membersOf(Class.prototype, ["constructor"]),
      fields: constructorFields(Class),
    });
    return id;
  };
  for (const Class of registeredNames.keys()) visit(Class);
  nodes.sort((a, b) => (a.registered || a.name).localeCompare(b.registered || b.name));
  const graph = freeze(nodes);
  cached = { signature, graph, classes };
  return graph;
}

/**
 * The source of a class of the graph, or of one of its members (`isStatic` for a member of the
 * class itself): as the engine gives it, cut at a length. Null if there is no such class or
 * member.
 */
export function classSource(id, member = null, isStatic = false) {
  classGraph();
  const Class = cached.classes.get(id);
  if (Class === undefined) return null;
  if (member === null || member === undefined) return cut(Function.prototype.toString.call(Class));
  const holder = isStatic ? Class : Class.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(holder, member);
  if (descriptor === undefined) return null;
  const parts = [];
  if (typeof(descriptor.value) === "function") parts.push(Function.prototype.toString.call(descriptor.value));
  else if (descriptor.value !== undefined) parts.push(describeValue(descriptor.value));
  if (typeof(descriptor.get) === "function") parts.push(Function.prototype.toString.call(descriptor.get));
  if (typeof(descriptor.set) === "function") parts.push(Function.prototype.toString.call(descriptor.set));
  return cut(parts.join("\n\n"));
}

function isClass(value) {
  return typeof(value) === "function" && value !== Function.prototype && value.prototype !== undefined;
}

function cut(text) {
  return text.length > MAX_SOURCE ? text.slice(0, MAX_SOURCE) + "\n… (" + (text.length - MAX_SOURCE) + " more characters)" : text;
}

function describeValue(value) {
  try {
    return typeof(value) === "string" ? JSON.stringify(value) : String(value);
  } catch (error) {
    return "(a value that cannot be shown)";
  }
}

/** The members an object defines itself, by name, sorted: methods, accessors and values. */
function membersOf(holder, skip) {
  const members = [];
  for (const name of Object.getOwnPropertyNames(holder)) {
    if (skip.includes(name)) continue;
    const descriptor = Object.getOwnPropertyDescriptor(holder, name);
    let kind;
    if (typeof(descriptor.value) === "function") kind = /^class\b/.test(Function.prototype.toString.call(descriptor.value)) ? "class" : "method";
    else if (descriptor.get || descriptor.set) kind = [descriptor.get ? "get" : null, descriptor.set ? "set" : null].filter(Boolean).join(" ");
    else kind = "value";
    const member = { name, kind };
    if (kind === "value" && ["number", "string", "boolean"].includes(typeof(descriptor.value))) member.value = descriptor.value;
    members.push(member);
  }
  return members.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The fields a class's own constructor assigns, `this.name = ...`, in the order they are first
 * assigned: read from the source, skipping strings and comments, so a good guess.
 */
export function constructorFields(Class) {
  const source = Function.prototype.toString.call(Class);
  if (!/^class\b/.test(source)) return [];
  const body = constructorBody(source);
  if (body === null) return [];
  const fields = [];
  for (const match of body.matchAll(/\bthis\.([A-Za-z_$][\w$]*)\s*=(?![=>])/g)) {
    if (!fields.includes(match[1])) fields.push(match[1]);
  }
  return fields;
}

/** The body of the constructor in a class's source, with strings and comments blanked, or null. */
function constructorBody(source) {
  const code = blank(source);
  // The class's own body: after the first brace, which follows `class Name extends X`.
  const open = code.indexOf("{");
  if (open < 0) return null;
  // The constructor is a member at depth 1 of the class body.
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    const c = code[i];
    if (c === "{") depth++;
    else if (c === "}") depth--;
    else if (depth === 1 && c === "c" && !/[\w$.]/.test(code[i - 1] || "") && /^constructor\s*\(/.test(code.slice(i, i + 40))) {
      const parameters = code.indexOf("(", i);
      const close = matching(code, parameters, "(", ")");
      if (close < 0) return null;
      const start = code.indexOf("{", close);
      const end = matching(code, start, "{", "}");
      return end < 0 ? null : code.slice(start + 1, end);
    }
  }
  return null;
}

function matching(code, at, open, close) {
  let depth = 0;
  for (let i = at; i < code.length; i++) {
    if (code[i] === open) depth++;
    else if (code[i] === close && --depth === 0) return i;
  }
  return -1;
}

/** The source with what is inside strings, templates and comments replaced by spaces. */
function blank(source) {
  let out = "";
  for (let i = 0; i < source.length;) {
    const c = source[i];
    const next = source[i + 1];
    if (c === "/" && next === "/") {
      const end = source.indexOf("\n", i);
      const stop = end < 0 ? source.length : end;
      out += " ".repeat(stop - i);
      i = stop;
    } else if (c === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      const stop = end < 0 ? source.length : end + 2;
      out += " ".repeat(stop - i);
      i = stop;
    } else if (c === "\"" || c === "'" || c === "`") {
      let j = i + 1;
      while (j < source.length && source[j] !== c) j += source[j] === "\\" ? 2 : 1;
      const stop = Math.min(j + 1, source.length);
      out += " ".repeat(stop - i);
      i = stop;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}
