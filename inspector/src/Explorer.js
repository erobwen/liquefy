/**
 * The explorer: the shared objects as a tree, from the persistent root for who may inspect, and
 * from their own session for anyone else. A node of an object opens to its fields; a field that
 * refers to an object is a node of its own, closed until it is opened, when it is subscribed to.
 * Fields are edited in place, removed, and added; a reference is held in the hand and put
 * elsewhere. Every change is a plain write, which the server checks as any client's: a refusal
 * shows on the field (`meta(object, field).error`).
 *
 *   objectExplorer(store)             // in a page of the application's, on its client store
 */

import { Component } from "@liquefy/cascade.component";
import { div, span, input, text } from "@liquefy/cascade.dom";
import { button } from "@liquefy/cascade.ui";
import { inspectionOf, fieldStep, elementStep, memberStep, keyOf } from "./inspection.js";
import { display, typeOf, isEditable, parseEdit, literal } from "./values.js";

/** How many elements of an array are shown at once. */
const ELEMENTS_SHOWN = 200;

const colours = {
  text: "#212529", muted: "#868e96", faint: "#adb5bd", line: "#e9ecef", accent: "#1971c2",
  error: "#c92a2a", saving: "#e67700", held: "#fff3bf", index: "#5f3dc4", serverOnly: "#a61e4d",
};

const mono = { fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace", fontSize: "12px" };

function note(message, colour = colours.muted) {
  return div({ style: { ...mono, color: colour, padding: "2px 0" } }, text(message));
}

function tag(label, colour, title = null) {
  return span({ title, style: { ...mono, fontSize: "11px", color: colour, border: "1px solid " + colour, borderRadius: "3px", padding: "0 4px", lineHeight: "16px" } }, text(label));
}

function small(label, action, title = null) {
  return button({ title, style: { padding: "0 6px", fontSize: "11px", lineHeight: "18px", minHeight: 0 } }, text(label), action);
}

/** Why the last write to a field was refused, and whether one is being saved: shown on its row. */
function writeState(store, holder, field) {
  if (holder === null || holder === undefined) return null;
  const fieldMeta = store.world.meta(holder, String(field));
  if (fieldMeta.error) return span({ style: { ...mono, color: colours.error } }, text("refused: " + fieldMeta.error));
  if (fieldMeta.saving) return span({ style: { ...mono, color: colours.saving } }, text("saving…"));
  return null;
}

/** The explorer, for a client store: `objectExplorer(store)`. */
export function objectExplorer(store, properties = {}) {
  return new ObjectExplorer({ ...properties, store });
}

export class ObjectExplorer extends Component {
  setProperties({ store }) {
    this.store = store;
    this.inspection = inspectionOf(store);
  }

  build() {
    const { store, inspection } = this;
    const state = inspection.state;
    const session = store.session;
    let body;
    if (session === null) body = note("Connecting…");
    else if (session.user === null) body = note("Sign in to explore.");
    else if (state.start === null) body = note("Asking where to start…");
    else body = new NodeView({ key: "start", inspection, value: state.start, steps: [], label: state.inspecting ? "root" : "session" });
    return div(
      { style: { display: "flex", flexDirection: "column", gap: "8px", padding: "12px 16px", color: colours.text, overflow: "auto", minHeight: 0, flex: "1 1 auto" } },
      header(inspection),
      body,
    );
  }
}

/** What the explorer starts from, what is held in the hand, and what the last action found. */
function header(inspection) {
  const state = inspection.state;
  const store = inspection.store;
  const held = state.held;
  return div(
    { style: { display: "flex", flexDirection: "column", gap: "6px" } },
    state.start === null ? null : note(state.inspecting
      ? "From the persistent root. You may change anything that is not server only: the application's rules are not asked for the super user."
      : "From your session: what you may read, and change what you may write."),
    held === null ? null : div(
      { style: { display: "flex", gap: "8px", alignItems: "center", background: colours.held, padding: "4px 8px", borderRadius: "4px", ...mono } },
      text("In the hand: " + inspection.classNameOf(held) + " " + (store.model.identityOf(held) || "new") + ". Put it in a field below, or"),
      small("let go", () => inspection.hold(null)),
    ),
    state.message === null ? null : div(
      { style: { display: "flex", gap: "8px", alignItems: "center", background: "#e7f5ff", padding: "4px 8px", borderRadius: "4px", ...mono } },
      span({ style: { flex: "1 1 auto" } }, text(state.message)),
      small("ok", () => inspection.dismiss()),
    ),
  );
}

/**
 * A node: an object, at a place in the tree. Closed, it is a row: what holds it there, its
 * class and its identity. Open, its fields follow, indented.
 */
class NodeView extends Component {
  setProperties({ inspection, value, steps, label, holder = null, field = null, weak = false, extra = null }) {
    this.inspection = inspection;
    this.value = value;
    this.steps = steps;
    this.label = label;
    this.holder = holder;
    this.field = field;
    this.weak = weak;
    this.extra = extra; // what else the row says, such as a listed member's key
  }

  build() {
    const { inspection, value, steps } = this;
    const store = inspection.store;
    const state = inspection.state;
    state.classesKnown; // built again when the server has said what its classes are
    const open = inspection.isOpen(steps);
    const id = store.model.identityOf(value);
    const className = inspection.classNameOf(value);
    const part = className === "Object" || className === "Array";
    const loaded = inspection.isLoaded(value);
    const described = inspection.classOf(value);
    const openable = inspection.canOpen(value);
    const sync = store.world.meta(value).sync;
    const shape = className === "Array" ? (loaded ? "[" + value.length + "]" : "[…]") : part ? "{…}" : className;

    const row = div(
      { style: { display: "flex", gap: "6px", alignItems: "center", padding: "1px 0", ...mono } },
      span({
        onclick: openable ? () => inspection.toggle(steps, value) : null,
        title: openable ? (open ? "Close" : "Open") : "No client reads it",
        style: { width: "14px", flex: "none", cursor: openable ? "pointer" : "default", color: openable ? colours.text : colours.faint, userSelect: "none" },
      }, text(openable ? (open ? "▾" : "▸") : "·")),
      span({ style: { fontWeight: 600 } }, text(this.label)),
      this.extra === null ? null : span({ style: { color: colours.muted } }, text(this.extra)),
      span({ style: { color: part ? colours.muted : colours.accent } }, text(shape)),
      span({ style: { color: colours.faint } }, text(id === undefined ? "new" : id)),
      this.weak ? tag("weak", colours.muted, "A weak reference: it does not keep the object") : null,
      described && described.index ? tag("index", colours.index) : null,
      described && described.serverOnly ? tag("server only", colours.serverOnly, "No client reads an object of this class") : null,
      sync && sync.subscriptions > 0 && !part ? span({ style: { color: colours.faint }, title: "Subscriptions of this client that hold it" }, text("×" + sync.subscriptions)) : null,
      !part && id !== undefined && value !== store.session && openable ? small("hold", () => inspection.hold(value), "Hold this reference, to put it in another field") : null,
      this.holder !== null ? small("✕", () => inspection.remove(this.holder, this.field, steps), "Take this reference out. Nothing is deleted: what nothing else keeps is reclaimed later.") : null,
      writeState(store, this.holder, this.field),
    );
    if (!open) return div(row);
    if (!loaded) return div(row, indented(note(sync && sync.loaded === "loading" ? "loading…" : "not loaded")));
    return div(
      row,
      indented(
        ...fieldsOf(inspection, value, steps),
        new AddRow({ key: "add", inspection, holder: value }),
        described && described.index && state.inspecting ? membersOf(inspection, value, steps) : null,
      ),
    );
  }
}

function indented(...children) {
  return div({ style: { paddingLeft: "18px", borderLeft: "1px solid " + colours.line, marginLeft: "6px" } }, ...children);
}

/** The rows of an object's fields, or of an array's elements. */
function fieldsOf(inspection, holder, steps) {
  const store = inspection.store;
  const rows = [];
  if (Array.isArray(holder)) {
    const shown = Math.min(holder.length, ELEMENTS_SHOWN);
    for (let index = 0; index < shown; index++) rows.push(fieldRow(inspection, holder, index, String(index), steps.concat([elementStep(store, holder, index)]), "element-" + index));
    if (holder.length > shown) rows.push(note("… and " + (holder.length - shown) + " more. A long collection is better an index."));
    if (holder.length === 0) rows.push(note("empty"));
  } else {
    const names = Object.keys(holder);
    for (const name of names) rows.push(fieldRow(inspection, holder, name, name, steps.concat([fieldStep(name)]), "field-" + name));
    if (names.length === 0) rows.push(note("no fields"));
  }
  return rows;
}

/** One field: a node, for a reference; a value to edit, for anything else. */
function fieldRow(inspection, holder, field, label, steps, key) {
  const store = inspection.store;
  const value = holder[field];
  if (store.model.isSynchronized(value)) return new NodeView({ key, inspection, value, steps, label, holder, field });
  if (value instanceof store.model.WeakReference) {
    const target = value.deref();
    if (target !== undefined && target !== null && store.model.isSynchronized(target)) return new NodeView({ key, inspection, value: target, steps, label, holder, field, weak: true });
    return new ValueRow({ key, inspection, holder, field, label, gone: value.id });
  }
  return new ValueRow({ key, inspection, holder, field, label });
}

/** A field whose value is not a reference: shown, and edited in place where it can be. */
class ValueRow extends Component {
  setProperties({ inspection, holder, field, label, gone = null }) {
    this.inspection = inspection;
    this.holder = holder;
    this.field = field;
    this.label = label;
    this.gone = gone; // the identity a weak reference named, whose object is not here
  }

  build() {
    const { inspection, holder, field } = this;
    const store = inspection.store;
    const value = holder[field];
    let editor;
    if (this.gone !== null) {
      editor = span({ style: { color: colours.muted } }, text("weak → " + (this.gone || "?") + ", not here"));
    } else if (typeof(value) === "boolean") {
      editor = input({ type: "checkbox", checked: value, onchange: (event) => inspection.write(holder, field, event.target.checked) });
    } else if (isEditable(value)) {
      editor = input({
        value: display(value),
        onchange: (event) => inspection.write(holder, field, parseEdit(event.target.value, value)),
        style: { ...mono, border: "1px solid " + colours.line, borderRadius: "3px", padding: "1px 4px", minWidth: "160px", flex: "0 1 360px" },
      });
    } else {
      editor = span({ style: { color: colours.muted } }, text(display(value)));
    }
    return div(
      { style: { display: "flex", gap: "6px", alignItems: "center", padding: "1px 0", ...mono } },
      span({ style: { width: "14px", flex: "none" } }),
      span({ style: { fontWeight: 600 } }, text(this.label)),
      editor,
      span({ style: { color: colours.faint } }, text(typeOf(value))),
      small("✕", () => inspection.remove(holder, field), "Remove this field"),
      writeState(store, holder, field),
    );
  }
}

/**
 * Adds a field to an object, or an element to an array: a literal (JSON, or else a string), an
 * empty object or array, or the reference held in the hand.
 */
class AddRow extends Component {
  setProperties({ inspection, holder }) {
    this.inspection = inspection;
    this.holder = holder;
  }

  initialState() {
    return { name: "", value: "", adding: false };
  }

  build() {
    const { inspection, holder } = this;
    const store = inspection.store;
    const isArray = Array.isArray(holder);
    if (!this.adding) {
      return div({ style: { padding: "2px 0 2px 20px" } }, small(isArray ? "+ element" : "+ field", () => { this.adding = true; }));
    }
    const add = (value) => {
      const name = this.name.trim();
      if (!isArray && name === "") return;
      inspection.add(holder, name, value);
      this.name = "";
      this.value = "";
      this.adding = false;
    };
    const held = inspection.state.held;
    const box = { ...mono, border: "1px solid " + colours.line, borderRadius: "3px", padding: "1px 4px" };
    return div(
      { style: { display: "flex", gap: "6px", alignItems: "center", padding: "2px 0 2px 20px", flexWrap: "wrap", ...mono } },
      isArray ? null : input({ placeholder: "name", value: this.name, oninput: (event) => { this.name = event.target.value; }, style: { ...box, width: "120px" } }),
      input({ placeholder: "value: JSON, or text", value: this.value, oninput: (event) => { this.value = event.target.value; }, style: { ...box, width: "200px" } }),
      small("add", () => add(literal(this.value))),
      small("{ }", () => add(store.synchronized({})), "An empty object, without a class"),
      small("[ ]", () => add(store.synchronized([])), "An empty array"),
      held === null ? null : small("the held reference", () => add(held)),
      small("cancel", () => { this.adding = false; }),
    );
  }
}

/** An index's members, a page at a time, from a live query of the server's. */
function membersOf(inspection, index, steps) {
  const store = inspection.store;
  const query = inspection.state.listed[keyOf(steps)];
  if (query === undefined) {
    return div({ key: "members", style: { padding: "2px 0 2px 20px" } }, small("list members", () => inspection.list(steps, index), "A live query over the index"));
  }
  if (!inspection.isLoaded(query) || !query.items) return div({ key: "members" }, note("listing…"));
  const keys = query.keys || [];
  const pages = inspection.pages(query);
  return div(
    { key: "members", style: { paddingTop: "4px" } },
    div(
      { style: { display: "flex", gap: "6px", alignItems: "center", ...mono, color: colours.index } },
      text("members"),
      pages.previous ? small("‹ previous", () => inspection.turn(query, false)) : null,
      pages.next ? small("next ›", () => inspection.turn(query, true)) : null,
      small("stop listing", () => inspection.unlist(steps)),
      query.error ? span({ style: { color: colours.error } }, text(String(query.error))) : null,
    ),
    indented(
      ...[...query.items].map((member, at) => new NodeView({
        key: "member-" + store.model.identityOf(member),
        inspection, value: member, steps: steps.concat([memberStep(store, member)]),
        label: "@", extra: at < keys.length ? display(keys[at]) : null,
      })),
      query.items.length === 0 ? note("none") : null,
    ),
  );
}
