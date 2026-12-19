/**
 * The editor: one object's fields as a form, edited in place. A placeholder in an application
 * under development, for an object that has no view of its own yet, and a view of the selected
 * object in the inspector.
 *
 *   objectEditor(store, card)
 *   objectEditor(store, card, { fields: ["text", "colour"], onOpen: (other) => show(other) })
 *
 * While it is shown, it holds the object with the selector "inspect" (the object and its parts),
 * so it needs no subscription of the application's; the server must have `mountInspector`.
 * Its parts, arrays and objects without a class, are edited in place; a reference to an object
 * of a class is a link, which `onOpen` follows. Every change is a plain write, which the server
 * checks as any client's: a refusal shows on the field.
 */

import { Component } from "@liquefy/cascade.component";
import { div, span, text } from "@liquefy/cascade.dom";
import { inspectionOf, isLoaded } from "./inspection.js";
import { colours, mono, note, small, writeState, loading, labelOf, ValueRow, AddRow } from "./parts.js";
import { waterScope } from "./brand.js";
import { INSPECT } from "./names.js";

/** How many elements of an array the editor shows. */
const ELEMENTS_SHOWN = 100;

/**
 * The editor of an object. `fields` names the fields shown, in order, and keeps the others and
 * adding out of sight; `readOnly` shows without editing; `onOpen(object)` is called when a
 * reference is clicked; `title` replaces the class name at the top; `subscribe: false` holds
 * nothing, for an object the application holds itself.
 */
export function objectEditor(store, object, properties = {}) {
  return new ObjectEditor({ ...properties, store, object });
}

export class ObjectEditor extends Component {
  setProperties({ store, object, fields = null, readOnly = false, onOpen = null, title = null, subscribe = true }) {
    this.store = store;
    this.object = object;
    this.fields = fields;
    this.readOnly = readOnly;
    this.onOpen = onOpen;
    this.title = title;
    this.subscribe = subscribe;
    this.inspection = inspectionOf(store);
    queueMicrotask(() => this.hold());
  }

  initialUntracked() {
    return { held: null, gone: false };
  }

  onEstablish() {
    super.onEstablish();
    queueMicrotask(() => this.hold());
  }

  onDispose() {
    const untracked = this.untracked;
    untracked.gone = true;
    const held = untracked.held;
    untracked.held = null;
    if (held !== null) queueMicrotask(() => held.subscription.release());
    super.onDispose();
  }

  /** Holds the object while the editor is shown: a subscription of its own, let go when it goes. */
  hold() {
    const untracked = this.untracked;
    if (untracked.gone) return;
    const store = this.store;
    const object = this.object;
    const wanted = this.subscribe && object !== null && object !== undefined && object !== store.session && store.model.identityOf(object) !== undefined;
    if (untracked.held !== null && wanted && untracked.held.object === object) return;
    if (untracked.held !== null) untracked.held.subscription.release();
    untracked.held = wanted ? { object, subscription: store.subscribe(object, INSPECT) } : null;
  }

  build() {
    const { store, inspection, object } = this;
    if (object === null || object === undefined) return null;
    // An object named by the server only after the editor was made, as one this client made: held then.
    if (this.subscribe && this.untracked.held === null && store.model.identityOf(object) !== undefined) queueMicrotask(() => this.hold());
    // A subscription the server refused: the session does not know of the object any more, or may not read it.
    const refused = this.untracked.held !== null ? this.untracked.held.subscription.progress.refused : null;
    return div(
      { style: { display: "flex", flexDirection: "column", gap: "4px", padding: "10px 12px", border: "1px solid " + colours.line, borderRadius: "6px", background: colours.card, ...waterScope } },
      div(
        { style: { display: "flex", gap: "8px", alignItems: "baseline", ...mono } },
        span({ style: { fontWeight: 700, fontSize: "13px" } }, text(this.title || inspection.classNameOf(object))),
        span({ style: { color: colours.faint } }, text(store.model.identityOf(object) || "new")),
      ),
      refused && !isLoaded(store, object) ? note("Not here: the server refused it (" + refused + ").", colours.error) : loading(store, object, () => div(
        { style: { display: "flex", flexDirection: "column", gap: "2px" } },
        ...fieldRows(this, object),
        this.readOnly || this.fields !== null ? null : new AddRow({ key: "add", inspection, holder: object, indent: 0 }),
      ), { height: 60 }),
    );
  }
}

/** The rows of an object's fields, or of the fields asked for, in their order. */
function fieldRows(editor, object) {
  const names = editor.fields !== null ? editor.fields : Object.keys(object);
  if (names.length === 0) return [note("no fields")];
  return names.map((name) => fieldRow(editor, object, name, name, "field-" + name));
}

/** One field: a value edited in place, a part edited in place, or a reference as a link. */
function fieldRow(editor, holder, field, label, key) {
  const { inspection, store } = editor;
  const value = holder[field];
  if (value instanceof store.model.WeakReference) {
    const target = value.deref();
    if (target === undefined || target === null) return new ValueRow({ key, inspection, holder, field, label, gone: value.id, readOnly: editor.readOnly, indent: false });
    return referenceRow(editor, holder, field, label, target, key, true);
  }
  if (!store.model.isSynchronized(value)) return new ValueRow({ key, inspection, holder, field, label, readOnly: editor.readOnly, indent: false });
  if (inspection.isPart(value)) return new PartEditor({ key, editor, holder, field, label, part: value });
  return referenceRow(editor, holder, field, label, value, key, false);
}

/** A reference to an object of a class: its label, a link when `onOpen` is given. */
function referenceRow(editor, holder, field, label, target, key, weak) {
  const { inspection, store } = editor;
  return div(
    { key, style: { display: "flex", gap: "6px", alignItems: "center", padding: "1px 0", ...mono } },
    span({ style: { fontWeight: 600 } }, text(label)),
    link(editor, target),
    weak ? span({ style: { color: colours.faint } }, text("weak")) : null,
    editor.readOnly ? null : small("hold", () => inspection.hold(target), "Hold this reference, to put it in another field"),
    editor.readOnly ? null : small("✕", () => inspection.remove(holder, field), "Take this reference out. Nothing is deleted."),
    writeState(store, holder, field),
  );
}

function link(editor, target) {
  const onOpen = editor.onOpen;
  return span({
    onclick: onOpen ? () => onOpen(target) : null,
    title: onOpen ? "Open" : null,
    style: { color: colours.accent, cursor: onOpen ? "pointer" : "default", textDecoration: onOpen ? "underline" : "none" },
  }, text("→ " + labelOf(editor.inspection, target)));
}

/**
 * A part, an array or an object without a class: its fields or elements, edited in place. A
 * component of its own, so that its rows have keys of their own.
 */
class PartEditor extends Component {
  setProperties({ editor, holder, field, label, part }) {
    this.editor = editor;
    this.holder = holder;
    this.field = field;
    this.label = label;
    this.part = part;
  }

  build() {
    const { editor, holder, field, part } = this;
    const { inspection, store } = editor;
    let rows;
    if (!isLoaded(store, part)) rows = [note("loading…")];
    else if (Array.isArray(part)) {
      const shown = Math.min(part.length, ELEMENTS_SHOWN);
      rows = [];
      for (let index = 0; index < shown; index++) rows.push(fieldRow(editor, part, index, String(index), "element-" + index));
      if (part.length > shown) rows.push(note("… and " + (part.length - shown) + " more"));
      if (part.length === 0) rows.push(note("empty"));
    } else {
      rows = Object.keys(part).map((name) => fieldRow(editor, part, name, name, "field-" + name));
      if (rows.length === 0) rows.push(note("no fields"));
    }
    return div(
      div(
        { style: { display: "flex", gap: "6px", alignItems: "center", padding: "1px 0", ...mono } },
        span({ style: { fontWeight: 600 } }, text(this.label)),
        span({ style: { color: colours.muted } }, text(Array.isArray(part) ? "[" + part.length + "]" : "{…}")),
        editor.readOnly ? null : small("✕", () => inspection.remove(holder, field), "Remove this field"),
        writeState(store, holder, field),
      ),
      div(
        { style: { paddingLeft: "14px", borderLeft: "1px solid " + colours.line, marginLeft: "4px" } },
        ...rows,
        editor.readOnly ? null : new AddRow({ key: "add", inspection, holder: part, indent: 0 }),
      ),
    );
  }
}
