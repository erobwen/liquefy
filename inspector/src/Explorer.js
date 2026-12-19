/**
 * The explorer: shared objects as a tree. A node of an object opens to its fields; a field that
 * refers to an object is a node of its own, closed until it is opened, when it is subscribed to.
 * Fields are edited in place, removed, and added; a reference is held in the hand and put
 * elsewhere. Every change is a plain write, which the server checks as any client's: a refusal
 * shows on the field (`meta(object, field).error`).
 *
 *   objectExplorer(store)                      // the inspector's: from the root, or the user's session
 *   objectExplorer(store, { start: project })  // from any object the client knows of
 *   objectExplorer(store, { readOnly: true })  // shown, with nothing to change it by
 */

import { Component } from "@liquefy/cascade.component";
import { div, span, text } from "@liquefy/cascade.dom";
import { inspectionOf, ExplorerTree, fieldStep, elementStep, memberStep, keyOf } from "./inspection.js";
import { colours, mono, note, tag, small, writeState, ValueRow, AddRow } from "./parts.js";
import { waterScope } from "./brand.js";
import { display } from "./values.js";

/** How many elements of an array are shown at once. */
const ELEMENTS_SHOWN = 200;

/**
 * The explorer, for a client store. Without `start`, it is the inspector's: from the persistent
 * root for a session that may inspect, and otherwise from the session. With `start`, it is from
 * that object, as a part of an application's page, labelled `label`. `readOnly` shows without
 * editing; not given, the inspector's is so for a session that may not edit (`mayEdit`).
 */
export function objectExplorer(store, properties = {}) {
  return new ObjectExplorer({ ...properties, store });
}

export class ObjectExplorer extends Component {
  setProperties({ store, start = null, label = null, readOnly = null }) {
    this.store = store;
    this.start = start;
    this.label = label;
    this.readOnly = readOnly;
    this.inspection = inspectionOf(store);
  }

  initialUntracked() {
    return { tree: null };
  }

  /** The tree of a start: a new one when the start changes, as after another sign-in, or whether it is read only. */
  treeFor(start, readOnly) {
    const untracked = this.untracked;
    if (untracked.tree === null || untracked.tree.start !== start || untracked.tree.readOnly !== readOnly) untracked.tree = new ExplorerTree(this.inspection, start, readOnly);
    return untracked.tree;
  }

  build() {
    const { store, inspection } = this;
    const state = inspection.state;
    const own = this.start !== null && this.start !== undefined;
    const start = own ? this.start : state.start;
    const session = store.session;
    const readOnly = this.readOnly !== null ? this.readOnly === true : !own && state.inspecting && !state.editing;
    let body;
    if (!own && session === null) body = note("Connecting…");
    else if (!own && session.user === null) body = note("Sign in to explore.");
    else if (start === null) body = note("Asking where to start…");
    else {
      const id = store.model.identityOf(start);
      body = new NodeView({
        key: "start-" + (id === undefined ? store.model.localIdOf(start) : id),
        tree: this.treeFor(start, readOnly), value: start, steps: [],
        label: own ? (this.label || "") : state.inspecting ? "root" : "session",
      });
    }
    return div(
      { style: { display: "flex", flexDirection: "column", gap: "8px", padding: "12px 16px", ...waterScope, overflow: "auto", minHeight: 0, flex: "1 1 auto" } },
      header(inspection, !own, readOnly),
      body,
    );
  }
}

/** Where the explorer starts, what is held in the hand, and what the last action found. */
export function header(inspection, describeStart = false, readOnly = false) {
  const state = inspection.state;
  const store = inspection.store;
  const held = state.held;
  return div(
    { style: { display: "flex", flexDirection: "column", gap: "6px" } },
    !describeStart || state.start === null ? null : note(state.inspecting
      ? "From the persistent root. " + (readOnly
        ? "You may look at everything here, and change nothing."
        : "You may change what is not server only, as far as the application's rules allow; they are not asked for the super user.")
      : "From your session: what you may read, and change what you may write."),
    held === null ? null : div(
      { style: { display: "flex", gap: "8px", alignItems: "center", background: colours.held, padding: "4px 8px", borderRadius: "4px", ...mono } },
      text("In the hand: " + inspection.classNameOf(held) + " " + (store.model.identityOf(held) || "new") + (readOnly ? "." : ". Put it in a field, or")),
      small("let go", () => inspection.hold(null)),
    ),
    state.message === null ? null : div(
      { style: { display: "flex", gap: "8px", alignItems: "center", background: colours.told, padding: "4px 8px", borderRadius: "4px", ...mono } },
      span({ style: { flex: "1 1 auto" } }, text(state.message)),
      small("ok", () => inspection.dismiss()),
    ),
  );
}

/**
 * A node: an object, at a place in the tree. Closed, it is a row: what holds it there, its
 * class and its identity. Open, its fields follow, indented, and the component holds the
 * object's subscription until it is closed or goes.
 */
class NodeView extends Component {
  setProperties({ tree, value, steps, label, holder = null, field = null, weak = false, extra = null }) {
    this.tree = tree;
    this.inspection = tree.inspection;
    this.value = value;
    this.steps = steps;
    this.label = label;
    this.holder = holder;
    this.field = field;
    this.weak = weak;
    this.extra = extra; // what else the row says, such as a listed member's key
    queueMicrotask(() => this.hold());
  }

  initialUntracked() {
    return { attached: null, gone: false };
  }

  onEstablish() {
    super.onEstablish();
    queueMicrotask(() => this.hold());
  }

  onDispose() {
    const untracked = this.untracked;
    untracked.gone = true;
    const attached = untracked.attached;
    untracked.attached = null;
    const { tree, steps } = this;
    queueMicrotask(() => {
      if (attached !== null) attached.tree.detach(attached.key);
      tree.unlist(steps);
    });
    super.onDispose();
  }

  /** Holds what an open node shows, and lets go of what a closed one, or another object, held. */
  hold() {
    const untracked = this.untracked;
    if (untracked.gone) return;
    const want = this.tree.isOpen(this.steps) ? { tree: this.tree, key: keyOf(this.steps), object: this.value } : null;
    const had = untracked.attached;
    if (had !== null && want !== null && had.tree === want.tree && had.key === want.key && had.object === want.object) return;
    if (had !== null) had.tree.detach(had.key);
    if (want === null) this.tree.unlist(this.steps);
    untracked.attached = want;
    if (want !== null) want.tree.attach(want.key, want.object);
  }

  toggle() {
    this.tree.toggle(this.steps);
    this.hold();
  }

  build() {
    const { inspection, tree, value, steps } = this;
    const store = inspection.store;
    const state = inspection.state;
    state.classesKnown; // built again when the server has said what its classes are
    const open = tree.isOpen(steps);
    // Opened or closed other than by its toggle, as by closing what is above it: held to match.
    if (open !== (this.untracked.attached !== null)) queueMicrotask(() => this.hold());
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
        onclick: openable ? () => this.toggle() : null,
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
      !part && id !== undefined && value !== store.session && openable ? small("hold", () => inspection.hold(value), tree.readOnly ? "Hold this reference, to look it up on the system page" : "Hold this reference, to put it in another field") : null,
      this.holder !== null && !tree.readOnly ? small("✕", () => inspection.remove(this.holder, this.field), "Take this reference out. Nothing is deleted: what nothing else keeps is reclaimed later.") : null,
      writeState(store, this.holder, this.field),
    );
    if (!open) return div(row);
    if (!loaded) return div(row, indented(note(sync && sync.loaded === "loading" ? "loading…" : "not loaded")));
    return div(
      row,
      indented(
        ...fieldsOf(tree, value, steps),
        tree.readOnly ? null : new AddRow({ key: "add", inspection, holder: value }),
        described && described.index && state.inspecting ? membersOf(tree, value, steps) : null,
      ),
    );
  }
}

function indented(...children) {
  return div({ style: { paddingLeft: "18px", borderLeft: "1px solid " + colours.line, marginLeft: "6px" } }, ...children);
}

/** The rows of an object's fields, or of an array's elements. */
function fieldsOf(tree, holder, steps) {
  const store = tree.store;
  const rows = [];
  if (Array.isArray(holder)) {
    const shown = Math.min(holder.length, ELEMENTS_SHOWN);
    for (let index = 0; index < shown; index++) rows.push(fieldRow(tree, holder, index, String(index), steps.concat([elementStep(store, holder, index)]), "element-" + index));
    if (holder.length > shown) rows.push(note("… and " + (holder.length - shown) + " more. A long collection is better an index."));
    if (holder.length === 0) rows.push(note("empty"));
  } else {
    const names = Object.keys(holder);
    for (const name of names) rows.push(fieldRow(tree, holder, name, name, steps.concat([fieldStep(name)]), "field-" + name));
    if (names.length === 0) rows.push(note("no fields"));
  }
  return rows;
}

/** One field: a node, for a reference; a value to edit, for anything else. */
function fieldRow(tree, holder, field, label, steps, key) {
  const store = tree.store;
  const inspection = tree.inspection;
  const value = holder[field];
  if (store.model.isSynchronized(value)) return new NodeView({ key, tree, value, steps, label, holder, field });
  if (value instanceof store.model.WeakReference) {
    const target = value.deref();
    if (target !== undefined && target !== null && store.model.isSynchronized(target)) return new NodeView({ key, tree, value: target, steps, label, holder, field, weak: true });
    return new ValueRow({ key, inspection, holder, field, label, gone: value.id, readOnly: tree.readOnly });
  }
  return new ValueRow({ key, inspection, holder, field, label, readOnly: tree.readOnly });
}

/** An index's members, a page at a time, from a live query of the server's. */
function membersOf(tree, index, steps) {
  const store = tree.store;
  const inspection = tree.inspection;
  const query = tree.state.listed[keyOf(steps)];
  if (query === undefined) {
    return div({ key: "members", style: { padding: "2px 0 2px 20px" } }, small("list members", () => tree.list(steps, index), "A live query over the index"));
  }
  if (!inspection.isLoaded(query) || !query.items) return div({ key: "members" }, note("listing…"));
  const keys = query.keys || [];
  const pages = tree.pages(query);
  return div(
    { key: "members", style: { paddingTop: "4px" } },
    div(
      { style: { display: "flex", gap: "6px", alignItems: "center", ...mono, color: colours.index } },
      text("members"),
      pages.previous ? small("‹ previous", () => tree.turn(query, false)) : null,
      pages.next ? small("next ›", () => tree.turn(query, true)) : null,
      small("stop listing", () => tree.unlist(steps)),
      query.error ? span({ style: { color: colours.error } }, text(String(query.error))) : null,
    ),
    indented(
      ...[...query.items].map((member, at) => new NodeView({
        key: "member-" + store.model.identityOf(member),
        tree, value: member, steps: steps.concat([memberStep(store, member)]),
        label: "@", extra: at < keys.length ? display(keys[at]) : null,
      })),
      query.items.length === 0 ? note("none") : null,
    ),
  );
}
