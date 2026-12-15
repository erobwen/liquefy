/**
 * The class inspector: the classes the server has registered, which records are read into and
 * written from, drawn as the tree of what extends what, with the classes they extend that are
 * not registered themselves. A class clicked shows its members, the fields its constructor
 * sets, and what it extends and is extended by; a member clicked shows its source.
 *
 *   classInspector(store)
 *
 * The classes are the server's (`inspectClassGraph`), asked once for each session; the source
 * is asked for when it is shown (`inspectSource`). Single inheritance makes the graph a tree,
 * drawn from left to right: what a class extends is to its left.
 */

import { Component } from "@liquefy/cascade.component";
import { div, span, text, pre, input, label } from "@liquefy/cascade.dom";
import { inspectionOf } from "./inspection.js";
import { colours, mono, note, small, tag } from "./parts.js";

/** The prefixes of the registered names of the stack's own classes. */
const STACK = ["Fountain.", "Deepwell.", "Inspector."];

const BOX = { width: 196, height: 22, gap: 44, row: 28 };

export function classInspector(store, properties = {}) {
  return new ClassInspector({ ...properties, store });
}

export class ClassInspector extends Component {
  setProperties({ store }) {
    this.store = store;
    this.inspection = inspectionOf(store);
  }

  initialState() {
    return {
      graph: null, // the nodes, as the server gives them
      error: null,
      selected: null, // the id of the class shown
      stack: true, // whether the stack's own classes are drawn, besides those the application's extend
      source: null, // { title, text } of what is shown, or null
    };
  }

  initialUntracked() {
    return { session: null, gone: false };
  }

  onDispose() {
    this.untracked.gone = true;
    super.onDispose();
  }

  /** Asks for the graph, for the session there is now. */
  async load(session) {
    if (this.untracked.session === session) return;
    this.untracked.session = session;
    try {
      const graph = await this.inspection.classGraph();
      if (this.untracked.gone || session !== this.store.session) return;
      this.graph = graph;
      this.error = null;
    } catch (error) {
      if (!this.untracked.gone) this.error = error.message;
      this.untracked.session = null;
    }
  }

  build() {
    const { inspection } = this;
    if (!inspection.state.inspecting) return frame(note("Only a session that may inspect sees the classes."));
    const session = this.store.session;
    if (this.untracked.session !== session) queueMicrotask(() => this.load(session));
    if (this.error !== null) return frame(note("The server did not give its classes: " + this.error, colours.error));
    const graph = this.graph;
    if (graph === null) return frame(note("asking for the classes…"));
    const byId = new Map(graph.map((node) => [node.id, node]));
    const shown = visible(graph, byId, this.stack);
    const selected = this.selected === null ? null : byId.get(this.selected) || null;
    return frame(
      div(
        { style: { display: "flex", gap: "12px", alignItems: "baseline", ...mono } },
        span({ style: { fontWeight: 700, fontSize: "13px" } }, text("Classes")),
        span({ style: { color: colours.muted } }, text(graph.filter((node) => node.registered !== null).length + " registered, " + graph.filter((node) => node.registered === null).length + " extended only")),
        label(
          { style: { display: "flex", gap: "4px", alignItems: "center", color: colours.muted } },
          input({ type: "checkbox", checked: this.stack, onchange: (event) => { this.stack = event.target.checked; } }),
          text("the stack's own classes"),
        ),
        legend(),
      ),
      div(
        { style: { display: "flex", gap: "12px", alignItems: "flex-start", flexWrap: "wrap" } },
        div(
          { style: { overflow: "auto", maxHeight: "70vh", maxWidth: "100%", border: "1px solid " + colours.line, borderRadius: "6px", background: "#ffffff", padding: "8px" } },
          drawing(this, shown, byId),
        ),
        selected === null ? note("Click a class to see its members.") : details(this, selected, byId, graph),
      ),
    );
  }

  select(id) {
    this.store.world.transaction(() => {
      this.selected = id;
      this.source = null;
    });
  }

  /** Shows the source of a class, or of a member of it. */
  async show(node, member = null, isStatic = false) {
    const title = (node.registered || node.name) + (member === null ? "" : (isStatic ? "." : ".prototype.") + member);
    this.source = { title, text: "asking…" };
    let found;
    try {
      found = await this.inspection.source(node.id, member, isStatic);
    } catch (error) {
      found = "Could not ask: " + error.message;
    }
    if (!this.untracked.gone && this.source !== null && this.source.title === title) this.source = { title, text: found === null ? "No source." : found };
  }
}

function frame(...children) {
  return div({ style: { display: "flex", flexDirection: "column", gap: "10px", padding: "10px 12px", color: colours.text } }, ...children);
}

/** Whether a class is the stack's own: the application's session class is registered as "Fountain.Session.<name>", and is not. */
function isStack(node) {
  if (node.registered === null || node.registered.startsWith("Fountain.Session.")) return false;
  return STACK.some((prefix) => node.registered.startsWith(prefix));
}

/**
 * The nodes drawn: all of them, or, without the stack's own, the application's classes and what
 * they extend. A class only extended, by nothing drawn, is not drawn either.
 */
function visible(graph, byId, stack) {
  const shown = new Set();
  for (const node of graph) {
    if (node.registered === null) continue;
    if (!stack && isStack(node)) continue;
    for (let at = node; at !== undefined && !shown.has(at.id); at = byId.get(at.parent)) shown.add(at.id);
  }
  return graph.filter((node) => shown.has(node.id));
}

/** The colour of a class's kind. */
function kindColour(node) {
  if (node.index) return colours.index;
  if (node.serverOnly) return colours.serverOnly;
  if (node.volatile) return colours.saving;
  if (node.registered === null) return colours.faint;
  return colours.accent;
}

function legend() {
  return span(
    { style: { display: "flex", gap: "6px" } },
    tag("stored", colours.accent),
    tag("index", colours.index),
    tag("server only", colours.serverOnly),
    tag("volatile", colours.saving),
    tag("extended only", colours.faint),
  );
}

/*------------------------------------------------------------------
 *  The drawing: boxes, and the lines between them
 *-----------------------------------------------------------------*/

/** Where each node goes: its depth from a root, and its row, leaves in order and a parent by its children's middle. */
function layout(nodes) {
  const ids = new Set(nodes.map((node) => node.id));
  const children = new Map();
  const roots = [];
  for (const node of nodes) {
    if (node.parent !== null && ids.has(node.parent)) {
      if (!children.has(node.parent)) children.set(node.parent, []);
      children.get(node.parent).push(node);
    } else roots.push(node);
  }
  const place = new Map(); // id → { depth, row }
  let rows = 0;
  let depths = 0;
  const visit = (node, depth) => {
    depths = Math.max(depths, depth + 1);
    const below = children.get(node.id) || [];
    if (below.length === 0) {
      place.set(node.id, { depth, row: rows++ });
      return;
    }
    for (const child of below) visit(child, depth + 1);
    const first = place.get(below[0].id).row;
    const last = place.get(below[below.length - 1].id).row;
    place.set(node.id, { depth, row: (first + last) / 2 });
  };
  for (const root of roots) visit(root, 0);
  return { place, children, rows, depths };
}

function drawing(inspector, nodes, byId) {
  const { place, children, rows, depths } = layout(nodes);
  const x = (depth) => depth * (BOX.width + BOX.gap);
  const y = (row) => row * BOX.row;
  const middle = BOX.height / 2;
  const line = (left, top, width, height) => div({ style: { position: "absolute", left: left + "px", top: top + "px", width: width + "px", height: height + "px", background: colours.faint } });
  const lines = [];
  for (const [parentId, below] of children) {
    const at = place.get(parentId);
    const right = x(at.depth) + BOX.width;
    const elbow = right + BOX.gap / 2;
    const rowsBelow = below.map((child) => place.get(child.id).row);
    const top = y(Math.min(at.row, ...rowsBelow)) + middle;
    const bottom = y(Math.max(at.row, ...rowsBelow)) + middle;
    lines.push(line(right, y(at.row) + middle, BOX.gap / 2, 1));
    lines.push(line(elbow, top, 1, bottom - top + 1));
    for (const row of rowsBelow) lines.push(line(elbow, y(row) + middle, BOX.gap / 2, 1));
  }
  const boxes = nodes.map((node) => {
    const at = place.get(node.id);
    const colour = kindColour(node);
    const chosen = inspector.selected === node.id;
    return div({
      title: titleOf(node),
      onclick: () => inspector.select(node.id),
      style: {
        position: "absolute", left: x(at.depth) + "px", top: y(at.row) + "px", width: BOX.width + "px", height: BOX.height + "px",
        boxSizing: "border-box", padding: "0 6px", lineHeight: (BOX.height - 2) + "px", overflow: "hidden", whiteSpace: "nowrap", textOverflow: "ellipsis",
        ...mono, cursor: "pointer",
        border: "1px " + (node.registered === null ? "dashed " : "solid ") + colour, borderLeft: "4px solid " + colour, borderRadius: "4px",
        background: chosen ? colours.held : "#ffffff",
        color: node.registered === null ? colours.muted : colours.text,
        fontStyle: node.registered === null ? "italic" : "normal",
        fontWeight: chosen ? 700 : 400,
      },
    }, text(node.registered || node.name));
  });
  return div(
    { style: { position: "relative", width: Math.max(1, depths) * (BOX.width + BOX.gap) - BOX.gap + "px", height: Math.max(1, rows) * BOX.row + "px" } },
    ...lines,
    ...boxes,
  );
}

function titleOf(node) {
  const words = ["class " + node.name];
  if (node.registered !== null) words.push("registered as " + node.registered + ", version " + node.version);
  else words.push("not registered: only extended");
  for (const flag of ["index", "weak", "serverOnly", "volatile", "clients", "presence"]) if (node[flag]) words.push(flag);
  return words.join("; ");
}

/*------------------------------------------------------------------
 *  A class: what it is, its members, and the source asked for
 *-----------------------------------------------------------------*/

function details(inspector, node, byId, graph) {
  const parent = node.parent === null ? null : byId.get(node.parent) || null;
  const extendedBy = graph.filter((other) => other.parent === node.id);
  const flags = [];
  if (node.index) flags.push(tag(node.weak ? "weak index" : "index", colours.index));
  if (node.serverOnly) flags.push(tag("server only", colours.serverOnly));
  if (node.volatile) flags.push(tag(node.clients ? "volatile, clients hold it" : "volatile", colours.saving));
  if (node.presence) flags.push(tag("presence", colours.saving));
  if (node.registered === null) flags.push(tag("not registered", colours.faint));
  const linkTo = (other) => span({
    onclick: () => inspector.select(other.id),
    style: { color: colours.accent, cursor: "pointer", textDecoration: "underline" },
  }, text(other.registered || other.name));
  const section = (title, ...rows) => div(
    { style: { display: "flex", flexDirection: "column", gap: "1px" } },
    div({ style: { ...mono, color: colours.muted, marginTop: "4px" } }, text(title)),
    ...rows,
  );
  const memberRow = (member, isStatic) => {
    const showable = member.kind !== "value" || member.value === undefined;
    return div(
      { style: { display: "flex", gap: "8px", ...mono, padding: "0 0 0 8px" } },
      span({
        onclick: showable ? () => inspector.show(node, member.name, isStatic) : null,
        title: showable ? "Show its source" : null,
        style: { color: showable ? colours.accent : colours.text, cursor: showable ? "pointer" : "default" },
      }, text(member.name + (member.kind === "method" ? "()" : ""))),
      span({ style: { color: colours.faint } }, text(member.kind === "method" ? "" : member.kind)),
      member.value === undefined ? null : span(text("= " + JSON.stringify(member.value))),
    );
  };
  const source = inspector.source;
  return div(
    { style: { display: "flex", flexDirection: "column", gap: "4px", border: "1px solid " + colours.line, borderRadius: "6px", padding: "8px 10px", background: "#ffffff", minWidth: "320px", flex: "1 1 420px", maxWidth: "900px" } },
    div(
      { style: { display: "flex", gap: "8px", alignItems: "baseline", flexWrap: "wrap", ...mono } },
      span({ style: { fontWeight: 700, fontSize: "13px" } }, text(node.registered || node.name)),
      node.registered !== null && node.registered !== node.name ? span({ style: { color: colours.muted } }, text("class " + node.name)) : null,
      node.version !== null ? span({ style: { color: colours.muted } }, text("version " + node.version)) : null,
      ...flags,
      small("source", () => inspector.show(node), "The source of the whole class"),
    ),
    div({ style: { display: "flex", gap: "6px", ...mono } },
      span({ style: { color: colours.muted } }, text("extends")),
      parent === null ? text("nothing drawn") : linkTo(parent)),
    extendedBy.length === 0 ? null : div({ style: { display: "flex", gap: "6px", flexWrap: "wrap", ...mono } },
      span({ style: { color: colours.muted } }, text("extended by")),
      ...extendedBy.map(linkTo)),
    section("fields its constructor sets", node.fields.length === 0 ? note("none of its own") : div({ style: { ...mono, paddingLeft: "8px" } }, text(node.fields.join(", ")))),
    section("methods and accessors", ...(node.members.length === 0 ? [note("none of its own")] : node.members.map((member) => memberRow(member, false)))),
    node.statics.length === 0 ? null : section("of the class itself (static)", ...node.statics.map((member) => memberRow(member, true))),
    source === null ? null : div(
      { style: { display: "flex", flexDirection: "column", gap: "2px", marginTop: "6px" } },
      div({ style: { display: "flex", gap: "8px", alignItems: "center", ...mono } },
        span({ style: { fontWeight: 600 } }, text(source.title)),
        small("✕", () => { inspector.source = null; })),
      pre({ style: { ...mono, margin: 0, padding: "6px 8px", background: "#f8f9fa", borderRadius: "4px", maxHeight: "480px", overflow: "auto", whiteSpace: "pre" } }, text(source.text)),
    ),
  );
}
