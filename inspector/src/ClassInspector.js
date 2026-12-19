/**
 * The class inspector: the classes the server has registered, which records are read into and
 * written from, drawn as a graph with two kinds of edges, each shown or not:
 *
 *   - inheritance: what extends what, with the classes they extend that are not registered
 *     themselves. Alone, single inheritance makes the graph a tree, drawn from left to right:
 *     what a class extends is to its left.
 *   - references: which class's records refer to which, by a field, a list, a set, a map or the
 *     entries of an index, found in a sample of the stored records. Alone, it is a diagram of
 *     the entities of the database and their relations; the classes are then laid out in
 *     layers, what refers to the left of what it refers to, as far as cycles let it.
 *
 * The graph lies on a canvas (Canvas.js): all of it is shown at first, zoomed out; the wheel zooms
 * where the pointer is, and dragging moves it.
 *
 * A class clicked shows, over the canvas, its members, the fields its constructor sets, what it extends and is
 * extended by, and what it refers to and is referred to by; a member clicked shows its source.
 *
 *   classInspector(store)
 *
 * The classes are the server's (`inspectClassGraph`), asked once for each session; the
 * references are asked for when they are first shown (`inspectClassReferences`), and again when
 * asked to; the source is asked for when it is shown (`inspectSource`).
 */

import { Component } from "@liquefy/cascade.component";
import { div, span, text, pre, input, label, img } from "@liquefy/cascade.dom";
import { inspectionOf } from "./inspection.js";
import { canvas } from "./Canvas.js";
import { colours, mono, note, small, tag } from "./parts.js";
import { waterScope } from "./brand.js";

/** The prefixes of the registered names of the stack's own classes. */
const STACK = ["Fountain.", "Deepwell.", "Inspector."];

const BOX = { width: 196, height: 22, gap: 44, row: 28 };
/** Between layers when references are drawn: room for their labels. */
const WIDE_GAP = 190;
const WIDE_ROW = 32;
/** The pseudo-class of the persistent root, which refers to what is stored. */
const ROOT = "(root)";
/** The colours of the edges. */
const EDGE = { reference: "#5fd4c4", weak: "#3f9488", inheritance: "#8fa3b8" };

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
      inheritance: true, // whether the edges of what extends what are drawn
      references: false, // whether the edges of what refers to what are drawn
      found: null, // the references, as the server gives them, once asked for: { edges, read, complete }
      foundError: null,
      asking: false,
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
    const references = this.references && this.found !== null ? this.found.edges : null;
    const { byId, byName } = withReferenced(graph, references);
    const { nodes: shown, edges, unlinked } = visible(byId, byName, this.stack, this.inheritance, references);
    const selected = this.selected === null ? null : byId.get(this.selected) || null;
    const checkbox = (checked, change, words, title = null) => label(
      { title, style: { display: "flex", gap: "4px", alignItems: "center", color: colours.muted } },
      input({ type: "checkbox", checked, onchange: (event) => change(event.target.checked) }),
      text(words),
    );
    return frame(
      div(
        { style: { display: "flex", gap: "12px", alignItems: "baseline", ...mono } },
        span({ style: { fontWeight: 700, fontSize: "13px" } }, text("Classes")),
        span({ style: { color: colours.muted } }, text(graph.filter((node) => node.registered !== null).length + " registered, " + graph.filter((node) => node.registered === null).length + " extended only")),
        checkbox(this.stack, (checked) => { this.stack = checked; }, "the stack's own classes"),
        checkbox(this.inheritance, (checked) => { this.inheritance = checked; }, "inheritance", "What extends what"),
        checkbox(this.references, (checked) => this.showReferences(checked), "references", "What refers to what, in a sample of the stored records"),
        legend(this.inheritance, this.references),
      ),
      this.references ? referenceNote(this, unlinked) : null,
      div(
        { key: "graph", style: { position: "relative", flex: "1 1 auto", minHeight: "320px", border: "1px solid " + colours.line, borderRadius: "6px", background: colours.code, overflow: "hidden" } },
        drawing(this, shown, edges, references !== null),
        selected === null ? null : details(this, selected, byId, graph, references),
      ),
    );
  }

  /** Asks for the references, again if they were asked for before. */
  async sample() {
    if (this.asking) return;
    const session = this.store.session;
    this.asking = true;
    let found = null;
    let error = null;
    try {
      found = await this.inspection.classReferences();
    } catch (failure) {
      error = failure.message;
    }
    if (this.untracked.gone) return;
    this.store.world.transaction(() => {
      this.asking = false;
      if (session !== this.store.session) return;
      if (error === null) this.found = found;
      this.foundError = error;
    });
  }

  showReferences(shown) {
    this.references = shown;
    if (shown && this.found === null) this.sample();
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

/** As tall as its place, which the canvas takes what is left of. */
function frame(...children) {
  return div({ style: { display: "flex", flexDirection: "column", gap: "10px", padding: "10px 12px", boxSizing: "border-box", flex: "1 1 auto", minHeight: "420px", ...waterScope } }, ...children);
}

/** Whether a class is the stack's own: the application's session class is registered as "Fountain.Session.<name>", and is not. */
function isStack(node) {
  if (node.registered === null || node.registered.startsWith("Fountain.Session.")) return false;
  return STACK.some((prefix) => node.registered.startsWith(prefix));
}

/**
 * The graph's nodes by id and by registered name, with nodes for what the references name that
 * the graph has not: the persistent root, and a class the server has records of and does not
 * have itself.
 */
function withReferenced(graph, references) {
  const byId = new Map(graph.map((node) => [node.id, node]));
  const byName = new Map();
  for (const node of graph) if (node.registered !== null) byName.set(node.registered, node);
  const pseudo = (name, unknown) => {
    const node = {
      id: unknown ? "unknown:" + name : "root", name, registered: name, version: null, parent: null, pseudo: true, unknown,
      index: false, weak: false, serverOnly: false, volatile: false, clients: false, presence: false, statics: [], members: [], fields: [],
    };
    byId.set(node.id, node);
    byName.set(name, node);
  };
  if (references !== null) {
    for (const edge of references) {
      for (const name of [edge.from, edge.to]) if (!byName.has(name)) pseudo(name, name !== ROOT);
    }
  }
  return { byId, byName };
}

/**
 * The nodes drawn, and the edges between them. Without the stack's own classes, those are left
 * out. With inheritance, the registered classes and what they extend are drawn (a class only
 * extended, by nothing drawn, is not); with references, the classes they join; with references
 * only, nothing else. `unlinked` counts the registered classes not drawn for that.
 */
function visible(byId, byName, stack, inheritance, references) {
  const shown = new Set();
  const all = [...byId.values()];
  const drawn = (node) => stack || !isStack(node);
  if (inheritance || references === null) {
    for (const node of all) {
      if (node.registered === null || node.pseudo || !drawn(node)) continue;
      for (let at = node; at !== undefined && !shown.has(at.id); at = byId.get(at.parent)) shown.add(at.id);
    }
  }
  const edges = [];
  let unlinked = 0;
  if (references !== null) {
    const pairs = new Map(); // "from to" → edge
    for (const reference of references) {
      const from = byName.get(reference.from);
      const to = byName.get(reference.to);
      if (!drawn(from) || !drawn(to)) continue;
      shown.add(from.id);
      shown.add(to.id);
      const key = from.id + " " + to.id;
      if (!pairs.has(key)) pairs.set(key, { kind: "reference", from: from.id, to: to.id, labels: [], weak: true });
      const edge = pairs.get(key);
      edge.labels.push(referenceLabel(reference));
      edge.weak = edge.weak && reference.weak;
    }
    edges.push(...pairs.values());
    if (!inheritance) unlinked = all.filter((node) => node.registered !== null && !node.pseudo && drawn(node) && !shown.has(node.id)).length;
  }
  if (inheritance || references === null) {
    for (const id of shown) {
      const node = byId.get(id);
      if (node.parent !== null && shown.has(node.parent)) edges.push({ kind: "inheritance", from: node.id, to: node.parent });
    }
  }
  const nodes = all.filter((node) => shown.has(node.id));
  nodes.sort((a, b) => (a.id === "root" ? -1 : b.id === "root" ? 1 : (a.registered || a.name).localeCompare(b.registered || b.name)));
  return { nodes, edges, unlinked };
}

/** How a reference is named on its edge: its field, marked by what holds it. */
function referenceLabel(reference) {
  const marks = { field: "", list: "[]", set: "{}", map: "{:}", entries: "[…]" };
  return (reference.weak ? "~" : "") + reference.field + (marks[reference.via] || "");
}

/** The colour of a class's kind. */
function kindColour(node) {
  if (node.unknown) return colours.error;
  if (node.pseudo) return colours.text;
  if (node.index) return colours.index;
  if (node.serverOnly) return colours.serverOnly;
  if (node.volatile) return colours.saving;
  if (node.registered === null) return colours.faint;
  return colours.accent;
}

function legend(inheritance, references) {
  return span(
    { style: { display: "flex", gap: "6px", flexWrap: "wrap" } },
    tag("stored", colours.accent),
    tag("index", colours.index),
    tag("server only", colours.serverOnly),
    tag("volatile", colours.saving),
    inheritance ? tag("extended only", colours.faint) : null,
    references ? tag("→ refers to", EDGE.reference, "name: a field; name[]: in a list; name{}: in a set; name{:}: in a map's values; entries[…]: an index's members") : null,
    references ? tag("⇢ ~ weakly", EDGE.weak, "A weak reference, or a weak index's members") : null,
    references && inheritance ? tag("▷ extends", EDGE.inheritance) : null,
  );
}

/** What the references shown were found in, and asking for them again. */
function referenceNote(inspector, unlinked) {
  const row = (...children) => div({ style: { display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap", ...mono, color: colours.muted } }, ...children);
  if (inspector.foundError !== null) return row(span({ style: { color: colours.error } }, text("The server did not give the references: " + inspector.foundError)), small("ask again", () => inspector.sample()));
  const found = inspector.found;
  if (found === null) return row(text("reading a sample of the stored records…"));
  return row(
    text(found.edges.length + " kinds of reference, in " + found.read + " records read" + (found.complete ? ", all there are from the root" : ": a sample, so one not found may still be there")),
    unlinked > 0 ? text("· " + unlinked + " classes with no reference found are not drawn") : null,
    small(inspector.asking ? "reading…" : "read again", () => inspector.sample(), "Read a sample of the stored records again"),
  );
}

/*------------------------------------------------------------------
 *  The drawing: boxes, and the edges between them in an image under them
 *-----------------------------------------------------------------*/

/** The tree of inheritance: each node's depth from a root, and its row, leaves in order and a parent by its children's middle. */
function treeLayout(nodes) {
  const ids = new Set(nodes.map((node) => node.id));
  const children = new Map();
  const roots = [];
  for (const node of nodes) {
    if (node.parent !== null && ids.has(node.parent)) {
      if (!children.has(node.parent)) children.set(node.parent, []);
      children.get(node.parent).push(node);
    } else roots.push(node);
  }
  const place = new Map(); // id → { layer, row }
  let rows = 0;
  const visit = (node, depth) => {
    const below = children.get(node.id) || [];
    if (below.length === 0) {
      place.set(node.id, { layer: depth, row: rows++ });
      return;
    }
    for (const child of below) visit(child, depth + 1);
    const first = place.get(below[0].id).row;
    const last = place.get(below[below.length - 1].id).row;
    place.set(node.id, { layer: depth, row: (first + last) / 2 });
  };
  for (const root of roots) visit(root, 0);
  return { place, children };
}

/**
 * Layers for a directed graph, left to right: cycles are broken where a depth-first search
 * finds them, and each node goes one layer to the right of the furthest that leads to it. An
 * edge that crosses layers passes a point in each layer between, which is ordered with the
 * nodes there, so that it goes between them rather than through them. The nodes and points of a
 * layer are ordered by where their neighbours are, a few times over, so that fewer edges cross.
 * An edge of inheritance leads from what is extended to what extends it.
 *
 * Returns `{ place, routes }`: each node's `{ layer, row }`, and for each edge that crosses
 * layers the places of its points, in order from its `from` to its `to`.
 */
export function layeredLayout(nodes, edges) {
  const ids = nodes.map((node) => node.id);
  const out = new Map(ids.map((id) => [id, []]));
  for (const edge of edges) {
    const [from, to] = edge.kind === "inheritance" ? [edge.to, edge.from] : [edge.from, edge.to];
    if (from !== to && out.has(from) && out.has(to)) out.get(from).push(to);
  }
  // Depth first, from the nodes in order: an edge back to a node being visited closes a cycle, and is not followed.
  const state = new Map(); // id → 1 visiting, 2 done
  const finished = [];
  const kept = new Map(ids.map((id) => [id, []]));
  for (const start of ids) {
    if (state.has(start)) continue;
    const stack = [[start, 0]];
    state.set(start, 1);
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      const next = out.get(top[0]);
      if (top[1] < next.length) {
        const to = next[top[1]++];
        if (state.get(to) === 1) continue; // back: a cycle
        kept.get(top[0]).push(to);
        if (!state.has(to)) {
          state.set(to, 1);
          stack.push([to, 0]);
        }
      } else {
        state.set(top[0], 2);
        finished.push(top[0]);
        stack.pop();
      }
    }
  }
  const order = finished.reverse(); // a topological order of what is kept
  const layerOf = new Map(ids.map((id) => [id, 0]));
  for (const id of order) for (const to of kept.get(id)) layerOf.set(to, Math.max(layerOf.get(to), layerOf.get(id) + 1));
  const layers = [];
  const put = (id) => {
    const layer = layerOf.get(id);
    while (layers.length <= layer) layers.push([]);
    layers[layer].push(id);
  };
  for (const id of order) put(id);
  // The points of the edges that cross layers, and which node or point is next to which.
  const near = new Map(ids.map((id) => [id, new Set()]));
  const join = (a, b) => {
    near.get(a).add(b);
    near.get(b).add(a);
  };
  const chains = new Map(); // edge → the ids of its points
  let points = 0;
  for (const edge of edges) {
    const { from, to } = edge;
    if (from === to || !layerOf.has(from) || !layerOf.has(to)) continue;
    const first = layerOf.get(from);
    const last = layerOf.get(to);
    if (first === last) continue;
    const step = last > first ? 1 : -1;
    const chain = [];
    let previous = from;
    for (let layer = first + step; layer !== last; layer += step) {
      const point = "\u0000" + points++;
      layerOf.set(point, layer);
      near.set(point, new Set());
      put(point);
      join(previous, point);
      chain.push(point);
      previous = point;
    }
    join(previous, to);
    if (chain.length > 0) chains.set(edge, chain);
  }
  // Each by the middle of its neighbours in the layer next to it, sweeping right and then left.
  const position = new Map();
  for (const layer of layers) layer.forEach((id, index) => position.set(id, index));
  const sweep = (layer, beside) => {
    const centre = (id) => {
      const around = [...near.get(id)].filter((other) => layerOf.get(other) === beside);
      return around.length === 0 ? position.get(id) : around.reduce((sum, other) => sum + position.get(other), 0) / around.length;
    };
    const centres = new Map(layers[layer].map((id) => [id, centre(id)]));
    layers[layer].sort((a, b) => centres.get(a) - centres.get(b) || position.get(a) - position.get(b));
    layers[layer].forEach((id, index) => position.set(id, index));
  };
  for (let round = 0; round < 6; round++) {
    for (let layer = 1; layer < layers.length; layer++) sweep(layer, layer - 1);
    for (let layer = layers.length - 2; layer >= 0; layer--) sweep(layer, layer + 1);
  }
  const tallest = Math.max(1, ...layers.map((layer) => layer.length));
  const place = new Map();
  layers.forEach((layer, index) => {
    const offset = Math.floor((tallest - layer.length) / 2);
    layer.forEach((id, row) => place.set(id, { layer: index, row: row + offset }));
  });
  const routes = new Map();
  for (const [edge, chain] of chains) routes.set(edge, chain.map((point) => place.get(point)));
  for (const id of [...place.keys()]) if (id.startsWith("\u0000")) place.delete(id);
  return { place, routes, rows: tallest };
}

function drawing(inspector, nodes, edges, layered) {
  const gap = layered ? WIDE_GAP : BOX.gap;
  const row = layered ? WIDE_ROW : BOX.row;
  const laid = layered ? layeredLayout(nodes, edges) : treeLayout(nodes);
  const { place } = laid;
  const x = (layer) => layer * (BOX.width + gap);
  const y = (at) => at * row + 4;
  let width = 0;
  let height = layered ? y(laid.rows) : 0;
  for (const at of place.values()) {
    width = Math.max(width, x(at.layer) + BOX.width);
    height = Math.max(height, y(at.row) + row);
  }
  const svg = [];
  if (!layered) {
    // The tree: an elbow from each class to what extends it.
    for (const [parentId, below] of laid.children) {
      const at = place.get(parentId);
      const right = x(at.layer) + BOX.width;
      const elbow = right + gap / 2;
      const rowsBelow = below.map((child) => place.get(child.id).row);
      const middle = BOX.height / 2;
      const top = y(Math.min(at.row, ...rowsBelow)) + middle;
      const bottom = y(Math.max(at.row, ...rowsBelow)) + middle;
      const path = ["M" + right + "," + (y(at.row) + middle) + "H" + elbow, "M" + elbow + "," + top + "V" + bottom];
      for (const each of rowsBelow) path.push("M" + elbow + "," + (y(each) + middle) + "H" + (elbow + gap / 2));
      svg.push("<path d=\"" + path.join("") + "\" fill=\"none\" stroke=\"" + colours.faint + "\" stroke-width=\"1\" shape-rendering=\"crispEdges\"/>");
    }
  } else {
    width += 90; // the arcs of a class to itself
    // What is not chosen first, so that what is lies on top.
    const touching = (edge) => inspector.selected === null || edge.from === inspector.selected || edge.to === inspector.selected;
    const ordered = [...edges.filter((edge) => !touching(edge)), ...edges.filter(touching)];
    for (const edge of ordered) {
      if (!place.has(edge.from) || !place.has(edge.to)) continue;
      svg.push(edgePath(edge, place.get(edge.from), place.get(edge.to), laid.routes.get(edge) || [], x, y, inspector.selected));
    }
  }
  const image = svg.length === 0 ? null : img({
    alt: "",
    "aria-hidden": "true",
    src: "data:image/svg+xml;charset=utf-8," + encodeURIComponent(
      "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"" + width + "\" height=\"" + height + "\" font-family=\"ui-monospace, Menlo, Consolas, monospace\" font-size=\"11\">" +
      markers() + svg.join("") + "</svg>"),
    style: { position: "absolute", left: "0px", top: "0px", width: width + "px", height: height + "px", pointerEvents: "none" },
  });
  const boxes = nodes.map((node) => {
    const at = place.get(node.id);
    const colour = kindColour(node);
    const chosen = inspector.selected === node.id;
    return div({
      title: titleOf(node),
      onclick: () => inspector.select(node.id),
      style: {
        position: "absolute", left: x(at.layer) + "px", top: y(at.row) + "px", width: BOX.width + "px", height: BOX.height + "px",
        boxSizing: "border-box", padding: "0 6px", lineHeight: (BOX.height - 2) + "px", overflow: "hidden", whiteSpace: "nowrap", textOverflow: "ellipsis",
        ...mono, cursor: "pointer",
        border: "1px " + (node.registered === null ? "dashed " : "solid ") + colour, borderLeft: "4px solid " + colour, borderRadius: "4px",
        background: chosen ? colours.held : colours.box,
        color: node.registered === null ? colours.muted : colours.text,
        fontStyle: node.registered === null || node.pseudo ? "italic" : "normal",
        fontWeight: chosen ? 700 : 400,
      },
    }, text(node.registered || node.name));
  });
  const size = { width: Math.max(1, width), height: Math.max(row, height) };
  return canvas(
    {
      key: "canvas", ...size,
      // Another graph, and not the same with a class chosen: shown whole again.
      of: [layered, inspector.stack, inspector.inheritance, size.width, size.height].join(" "),
      onBackground: () => inspector.select(null),
      hint: "Click a class to see its members" + (layered ? " and its references." : "."),
    },
    image,
    ...boxes,
  );
}

function markers() {
  const arrow = (id, colour) => "<marker id=\"" + id + "\" viewBox=\"0 0 10 10\" refX=\"10\" refY=\"5\" markerWidth=\"7\" markerHeight=\"7\" orient=\"auto\"><path d=\"M0,0L10,5L0,10z\" fill=\"" + colour + "\"/></marker>";
  return "<defs>" + arrow("reference", EDGE.reference) + arrow("weak", EDGE.weak) +
    "<marker id=\"extends\" viewBox=\"0 0 12 12\" refX=\"12\" refY=\"6\" markerWidth=\"10\" markerHeight=\"10\" orient=\"auto\"><path d=\"M0,0L12,6L0,12z\" fill=\"" + colours.code + "\" stroke=\"" + EDGE.inheritance + "\"/></marker></defs>";
}

const escapeXml = (value) => String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * An edge of the layered drawing: curves from one box to another, from the right side to the
 * left when it goes right and the other way when it goes back, through the points of its route
 * in the layers between, where it runs level; or an arc on the right of a class, to itself or
 * to one in its layer. Its label is at the middle of its first curve.
 */
function edgePath(edge, from, to, route, x, y, selected) {
  const half = BOX.height / 2;
  const curve = (a, b) => {
    const d = Math.max(24, Math.abs(b[0] - a[0]) / 2) * (b[0] > a[0] ? 1 : -1);
    return [[a[0] + d, a[1]], [b[0] - d, b[1]], b];
  };
  const parts = [];
  let start;
  let firstCurve;
  if (edge.from === edge.to) {
    const right = x(from.layer) + BOX.width;
    const top = y(from.row);
    start = [right, top + 5];
    firstCurve = [[right + 50, top - 16], [right + 50, top + BOX.height + 16], [right, top + BOX.height - 5]];
    parts.push(firstCurve);
  } else if (from.layer === to.layer) {
    const right = x(from.layer) + BOX.width;
    start = [right, y(from.row) + half - 3];
    const end = [right, y(to.row) + half + 3];
    const d = 30 + Math.abs(end[1] - start[1]) / 5;
    firstCurve = [[right + d, start[1]], [right + d, end[1]], end];
    parts.push(firstCurve);
  } else {
    const forward = to.layer > from.layer;
    const shift = forward ? -3 : 3;
    const exit = (at) => (forward ? x(at.layer) + BOX.width : x(at.layer));
    const entry = (at) => (forward ? x(at.layer) : x(at.layer) + BOX.width);
    start = [exit(from), y(from.row) + half + shift];
    let at = start;
    for (const point of route) {
      const level = y(point.row) + half;
      parts.push(curve(at, [entry(point), level]));
      at = [exit(point), level];
      parts.push([at]);
    }
    parts.push(curve(at, [entry(to), y(to.row) + half + shift]));
    firstCurve = parts[0];
  }
  const touches = selected === null || edge.from === selected || edge.to === selected;
  const opacity = touches ? 1 : 0.15;
  const strong = selected !== null && touches;
  const d = "M" + start.join(",") + parts.map((part) => (part.length === 1 ? "L" + part[0].join(",") : "C" + part.map((point) => point.join(",")).join(" "))).join("");
  if (edge.kind === "inheritance") {
    return "<path d=\"" + d + "\" fill=\"none\" stroke=\"" + EDGE.inheritance + "\" stroke-width=\"1\" stroke-dasharray=\"4 3\" marker-end=\"url(#extends)\" opacity=\"" + opacity + "\"/>";
  }
  const colour = edge.weak ? EDGE.weak : EDGE.reference;
  // The middle of the first curve, or beside the arc of a class to itself.
  const p0 = start;
  const [p1, p2, p3] = firstCurve;
  const middle = edge.from === edge.to ? [p1[0] - 8, (p0[1] + p3[1]) / 2] : [0, 1].map((i) => (p0[i] + 3 * p1[i] + 3 * p2[i] + p3[i]) / 8);
  const labels = edge.labels.length > 3 ? [...edge.labels.slice(0, 3), "+" + (edge.labels.length - 3) + " more"] : edge.labels;
  const top = middle[1] - (labels.length - 1) * 6.5 - 3;
  const lines = labels.map((line, index) => "<tspan x=\"" + middle[0] + "\" y=\"" + (top + index * 13) + "\">" + escapeXml(line) + "</tspan>").join("");
  return "<g opacity=\"" + opacity + "\">" +
    "<path d=\"" + d + "\" fill=\"none\" stroke=\"" + colour + "\" stroke-width=\"" + (strong ? 2 : 1.2) + "\"" + (edge.weak ? " stroke-dasharray=\"5 3\"" : "") + " marker-end=\"url(#" + (edge.weak ? "weak" : "reference") + ")\"/>" +
    "<text text-anchor=\"" + (edge.from === edge.to ? "start" : "middle") + "\" fill=\"" + colour + "\" stroke=\"" + colours.code + "\" stroke-width=\"3\" paint-order=\"stroke\">" + lines + "</text></g>";
}

function titleOf(node) {
  if (node.id === "root") return "The persistent root, which keeps what is stored";
  if (node.unknown) return "A class the server has records of, and has not registered";
  const words = ["class " + node.name];
  if (node.registered !== null) words.push("registered as " + node.registered + ", version " + node.version);
  else words.push("not registered: only extended");
  for (const flag of ["index", "weak", "serverOnly", "volatile", "clients", "presence", "standIn"]) if (node[flag]) words.push(flag);
  return words.join("; ");
}

/*------------------------------------------------------------------
 *  A class: what it is, its members, and the source asked for
 *-----------------------------------------------------------------*/

/** What a class refers to and is referred to by, in the sample read: each kind of reference with how many were found. */
function referenceRows(inspector, node, byId, references, section) {
  const name = node.registered;
  const named = (other) => [...byId.values()].find((each) => each.registered === other);
  const link = (other) => {
    const target = named(other);
    return target === undefined ? text(other) : span({
      onclick: () => inspector.select(target.id),
      style: { color: colours.accent, cursor: "pointer", textDecoration: "underline" },
    }, text(other));
  };
  const field = (reference) => span({ style: { color: reference.weak ? EDGE.weak : EDGE.reference } }, text(referenceLabel(reference)));
  const row = (...children) => div({ style: { display: "flex", gap: "8px", ...mono, paddingLeft: "8px" } }, ...children);
  const count = (reference) => span({ style: { color: colours.faint } }, text("×" + reference.count));
  const out = references.filter((reference) => reference.from === name);
  const into = references.filter((reference) => reference.to === name);
  return div(
    { style: { display: "flex", flexDirection: "column", gap: "1px" } },
    section("refers to, in the records read", ...(out.length === 0 ? [note("nothing found")] : out.map((reference) => row(field(reference), text("→"), link(reference.to), count(reference))))),
    section("referred to by, in the records read", ...(into.length === 0 ? [note("nothing found")] : into.map((reference) => row(link(reference.from), field(reference), count(reference))))),
  );
}

function details(inspector, node, byId, graph, references) {
  const parent = node.parent === null ? null : byId.get(node.parent) || null;
  const extendedBy = graph.filter((other) => other.parent === node.id);
  const flags = [];
  if (node.index) flags.push(tag(node.weak ? "weak index" : "index", colours.index));
  if (node.serverOnly) flags.push(tag("server only", colours.serverOnly));
  if (node.volatile) flags.push(tag(node.clients ? "volatile, clients hold it" : "volatile", colours.saving));
  if (node.presence) flags.push(tag("presence", colours.saving));
  if (node.registered === null) flags.push(tag("not registered", colours.faint));
  if (node.standIn) flags.push(tag("stand-in", colours.error, "Registered by the standalone inspector in place of the application's class, which it was not given: none of its methods"));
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
    {
      key: "details",
      style: {
        position: "absolute", top: "8px", right: "8px", width: "min(520px, 60%)", maxHeight: "calc(100% - 16px)", overflow: "auto", boxSizing: "border-box",
        display: "flex", flexDirection: "column", gap: "4px", border: "1px solid " + colours.line, borderRadius: "6px", padding: "8px 10px", background: colours.box, boxShadow: "0 4px 16px rgba(0, 0, 0, 0.4)",
      },
    },
    div(
      { style: { display: "flex", gap: "8px", alignItems: "baseline", flexWrap: "wrap", ...mono } },
      span({ style: { fontWeight: 700, fontSize: "13px" } }, text(node.registered || node.name)),
      node.registered !== null && node.registered !== node.name ? span({ style: { color: colours.muted } }, text("class " + node.name)) : null,
      node.version !== null ? span({ style: { color: colours.muted } }, text("version " + node.version)) : null,
      ...flags,
      node.pseudo ? null : small("source", () => inspector.show(node), "The source of the whole class"),
      span({ style: { flex: "1 1 auto" } }),
      small("close", () => inspector.select(null)),
    ),
    references === null ? null : referenceRows(inspector, node, byId, references, section),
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
      pre({ style: { ...mono, margin: 0, padding: "6px 8px", background: colours.code, borderRadius: "4px", maxHeight: "480px", overflow: "auto", whiteSpace: "pre" } }, text(source.text)),
    ),
  );
}
