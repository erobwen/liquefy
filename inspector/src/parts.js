/**
 * What the explorer and the editor have in common: the look, the loading wrapper, a field's
 * value edited in place, and the row that adds a field.
 */

import { Component } from "@liquefy/cascade.component";
import { div, span, input, text, select, option } from "@liquefy/cascade.dom";
import { button } from "@liquefy/cascade.ui";
import { isLoaded } from "./inspection.js";
import { display, typeOf, isEditable, parseEdit, literal } from "./values.js";
import { water } from "./brand.js";

/**
 * The colours, light on dark water (brand.js): `card` is what a panel lies on, which the ground
 * shows through a little; `box`, the same without showing anything through, for what lies over a
 * drawing; `code`, what text as it is stored lies on, and a field typed in.
 */
export const colours = {
  text: water.text, muted: water.soft, faint: water.faint, line: water.cardBorder, accent: water.cascade,
  error: water.coral, saving: "#ffc078", held: "#4d4420", index: "#b3b9ff", serverOnly: "#f79ac0",
  placeholder: "#2f4357", card: "rgba(34, 49, 63, 0.9)", box: water.card, code: water.abyss, told: "rgba(149, 216, 248, 0.14)",
};

export const mono = { fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace", fontSize: "12px" };

/** A field typed in, or chosen in. */
export const fieldStyle = { ...mono, color: colours.text, background: colours.code, border: "1px solid " + colours.line, borderRadius: "3px", padding: "1px 4px" };

export function note(message, colour = colours.muted) {
  return div({ style: { ...mono, color: colour, padding: "2px 0" } }, text(message));
}

export function tag(label, colour, title = null) {
  return span({ title, style: { ...mono, fontSize: "11px", color: colour, border: "1px solid " + colour, borderRadius: "3px", padding: "0 4px", lineHeight: "16px" } }, text(label));
}

export function small(label, action, title = null) {
  return button({ title, style: { padding: "0 6px", fontSize: "11px", lineHeight: "18px", minHeight: 0 } }, text(label), action);
}

/** Why the last write to a field was refused, and whether one is being saved: shown on its row. */
export function writeState(store, holder, field) {
  if (holder === null || holder === undefined) return null;
  const fieldMeta = store.world.meta(holder, String(field));
  if (fieldMeta.error) return span({ style: { ...mono, color: colours.error } }, text("refused: " + fieldMeta.error));
  if (fieldMeta.saving) return span({ style: { ...mono, color: colours.saving } }, text("saving…"));
  return null;
}

/** A grey block of a size: where a view will be when its object arrives. */
export function placeholder({ width = "100%", height = 18 } = {}) {
  return div({
    title: "loading",
    style: { width: typeof(width) === "number" ? width + "px" : width, height: height + "px", background: colours.placeholder, borderRadius: "4px" },
  });
}

/**
 * The loading wrapper (the guide, section 2.3): `build(object)` when the object's fields are
 * here, and a placeholder of that size until then. Nothing for no object.
 */
export function loading(store, object, build, size = {}) {
  if (object === null || object === undefined) return null;
  return isLoaded(store, object) ? build(object) : placeholder(size);
}

/**
 * The name an object is known by, for a short label: its class, its identity, and the first of
 * `name`, `title` and `text` it has as a string, when it is here.
 */
export function labelOf(inspection, object) {
  const store = inspection.store;
  const id = store.model.identityOf(object);
  let label = inspection.classNameOf(object) + " " + (id === undefined ? "new" : id);
  if (isLoaded(store, object)) {
    for (const field of ["name", "title", "text"]) {
      const value = object[field];
      if (typeof(value) === "string" && value !== "") {
        label += " “" + (value.length > 40 ? value.slice(0, 40) + "…" : value) + "”";
        break;
      }
    }
  }
  return label;
}

/** A field whose value is not a reference: shown, and edited in place where it can be. */
export class ValueRow extends Component {
  setProperties({ inspection, holder, field, label, gone = null, readOnly = false, indent = true }) {
    this.inspection = inspection;
    this.holder = holder;
    this.field = field;
    this.label = label;
    this.gone = gone; // the identity a weak reference named, whose object is not here
    this.readOnly = readOnly;
    this.indent = indent; // a space where a node of the tree has its toggle
  }

  build() {
    const { inspection, holder, field } = this;
    const store = inspection.store;
    const value = holder[field];
    let editor;
    if (this.gone !== null) {
      editor = span({ style: { color: colours.muted } }, text("weak → " + (this.gone || "?") + ", not here"));
    } else if (this.readOnly || !isEditable(value) && typeof(value) !== "boolean") {
      editor = span({ style: { color: colours.text } }, text(display(value)));
    } else if (typeof(value) === "boolean") {
      editor = input({ type: "checkbox", checked: value, onchange: (event) => inspection.write(holder, field, event.target.checked) });
    } else {
      editor = input({
        value: display(value),
        onchange: (event) => inspection.write(holder, field, parseEdit(event.target.value, value)),
        style: { ...fieldStyle, minWidth: "160px", flex: "0 1 360px" },
      });
    }
    return div(
      { style: { display: "flex", gap: "6px", alignItems: "center", padding: "1px 0", ...mono } },
      this.indent ? span({ style: { width: "14px", flex: "none" } }) : null,
      span({ style: { fontWeight: 600 } }, text(this.label)),
      editor,
      span({ style: { color: colours.faint } }, text(typeOf(value))),
      this.readOnly ? null : small("✕", () => inspection.remove(holder, field), "Remove this field"),
      writeState(store, holder, field),
    );
  }
}

/**
 * Adds a field to an object, or an element to an array: a literal (JSON, or else a string), an
 * empty object or array, a new object of a class this client has, or the reference held in the
 * hand.
 */
export class AddRow extends Component {
  setProperties({ inspection, holder, indent = 20 }) {
    this.inspection = inspection;
    this.holder = holder;
    this.indent = indent;
  }

  initialState() {
    return { name: "", value: "", adding: false, className: "" };
  }

  build() {
    const { inspection, holder } = this;
    const store = inspection.store;
    const isArray = Array.isArray(holder);
    const padding = "2px 0 2px " + this.indent + "px";
    if (!this.adding) {
      return div({ style: { padding } }, small(isArray ? "+ element" : "+ field", () => { this.adding = true; }));
    }
    const named = () => {
      const name = this.name.trim();
      return isArray || name !== "" ? name : null;
    };
    const done = () => {
      this.name = "";
      this.value = "";
      this.adding = false;
    };
    const add = (value) => {
      const name = named();
      if (name === null) return;
      inspection.add(holder, name, value);
      done();
    };
    const create = () => {
      const name = named();
      if (name === null || this.className === "") return;
      if (inspection.create(holder, name, this.className) !== null) done();
    };
    const classes = inspection.creatableClasses();
    const held = inspection.state.held;
    const box = fieldStyle;
    return div(
      { style: { display: "flex", gap: "6px", alignItems: "center", padding, flexWrap: "wrap", ...mono } },
      isArray ? null : input({ placeholder: "name", value: this.name, oninput: (event) => { this.name = event.target.value; }, style: { ...box, width: "120px" } }),
      input({ placeholder: "value: JSON, or text", value: this.value, oninput: (event) => { this.value = event.target.value; }, style: { ...box, width: "200px" } }),
      small("add", () => add(literal(this.value))),
      small("{ }", () => add(store.synchronized({})), "An empty object, without a class"),
      small("[ ]", () => add(store.synchronized([])), "An empty array"),
      held === null ? null : small("the held reference", () => add(held)),
      classes.length === 0 ? null : select(
        { title: "A class to make an object of", value: this.className, onchange: (event) => { this.className = event.target.value; }, style: { ...box, padding: "0 2px" } },
        option({ value: "" }, text("class…")),
        ...classes.map((name) => option({ key: name, value: name, selected: name === this.className }, text(name))),
      ),
      classes.length === 0 ? null : small("new", create, "A new object of the class chosen, made by its constructor without arguments"),
      small("cancel", () => { this.adding = false; }),
    );
  }
}
