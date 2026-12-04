/**
 * The picture library's page: counts and the connection at the top, and three tabs below.
 * Explore shows the originals, a page of a hundred, of the library or of a search, with a toolbar
 * for those selected. Convert shows one original as the root of a tree of everything converted
 * from it, and converts the node picked in it. Batch convert is not made yet.
 *
 * Everything shown is read from shared objects, through `loading` where an object may not have
 * arrived; everything done is a call of a session method, answered at once, whose work shows
 * where it is being done.
 */

import { Component } from "@liquefy/cascade.component";
import { div, span, h1, img, select, option, input, text } from "@liquefy/cascade.dom";
import { button, tabBar } from "@liquefy/cascade.ui";
import { store, transport, ui, Picture, signIn, signOut, TABS, openConvert, inTree, toggleSelected, selectedNodes, clearSelection, withSelected, typeSearch, pageTurns, turnPage } from "./state.js";
import { loading, isLoaded, spinner, placeholder } from "./loading.js";
import { FORMATS, OPERATIONS, PAGE_SIZE } from "../shared/classes.js";

const idOf = (object) => store.model.localIdOf(object);
const colours = { queued: "#868e96", running: "#1971c2", done: "#2f9e44", failed: "#c92a2a", cancelled: "#868e96" };

function chip(label, value, colour = "#495057") {
  return span(
    { style: { display: "inline-flex", alignItems: "baseline", gap: "4px", fontSize: "12px", color: "#555" } },
    span({ style: { fontWeight: 700, color: colour, fontSize: "14px", fontVariantNumeric: "tabular-nums" } }, text(String(value))),
    text(label),
  );
}

/** A job's state, with a bar while it runs. Nothing once it is done. */
function jobBadge(job) {
  return loading(job, () => {
    if (job.state === "done") return null;
    return span(
      { title: job.error || job.state, style: { display: "inline-flex", alignItems: "center", gap: "4px", fontSize: "11px", color: colours[job.state] } },
      job.state === "running" ? spinner(10) : null,
      text(job.state === "failed" ? "failed" : job.state),
      job.state === "running"
        ? span({ style: { display: "inline-block", width: "36px", height: "4px", background: "#dee2e6", borderRadius: "2px", overflow: "hidden" } },
          span({ style: { display: "block", height: "100%", width: Math.round((job.progress || 0) * 100) + "%", background: colours.running } }))
        : null,
    );
  }, { width: 40, height: 12 });
}

/** A thumbnail, as an image: its BMP bytes as a data URL, made once for each thumbnail. */
function thumbnailImage(thumbnail, size) {
  return loading(thumbnail, () => {
    const untracked = store.world.untrackedMeta(thumbnail);
    if (untracked.url === undefined) {
      let binary = "";
      for (const byte of thumbnail.data) binary += String.fromCharCode(byte);
      untracked.url = "data:image/bmp;base64," + btoa(binary);
    }
    const scale = size / Math.max(thumbnail.width, thumbnail.height);
    return img({ src: untracked.url, width: Math.round(thumbnail.width * scale), height: Math.round(thumbnail.height * scale), style: { imageRendering: "pixelated", display: "block" } });
  }, { width: size, height: size });
}

/** Where a node's picture is shown: its thumbnail, or why there is none. */
function pictureBox(node, size) {
  const working = node.job && isLoaded(node.job) && (node.job.state === "queued" || node.job.state === "running");
  return div(
    { style: { width: size + "px", height: size + "px", display: "flex", alignItems: "center", justifyContent: "center", background: "#f1f3f5", borderRadius: "4px", flex: "none" } },
    node.thumbnail ? thumbnailImage(node.thumbnail, size) : working ? spinner() : span({ style: { fontSize: "10px", color: "#adb5bd" } }, text(node.broken ? "broken" : "no preview")),
  );
}

function header() {
  const session = store.session;
  const user = session ? session.user : null;
  const library = session ? session.home : null;
  const stats = library && isLoaded(library) ? library.stats : null;
  const state = transport.status.state;
  return div(
    { style: { display: "flex", alignItems: "center", gap: "16px", padding: "10px 20px", background: "#ffffff", borderBottom: "1px solid #dde1e6", flexWrap: "wrap" } },
    h1({ style: { fontSize: "18px", margin: 0 } }, text("Pictures")),
    stats ? loading(stats, () => div(
      { style: { display: "flex", gap: "14px", flex: "1 1 auto" } },
      chip("pictures", stats.pictures),
      chip("queued", stats.queued, colours.queued),
      chip("running", stats.running, colours.running),
      chip("done", stats.done, colours.done),
      chip("failed", stats.failed, colours.failed),
    ), { width: 300, height: 18 }) : span({ style: { flex: "1 1 auto" } }),
    span({ style: { fontSize: "13px", color: state === "open" ? "#2f9e44" : "#c92a2a" } },
      text("● " + ({ open: "connected", connecting: "connecting…", waiting: "reconnecting…", reload: "reloading…", closed: "closed" }[state]))),
    user ? span({ style: { fontWeight: 600 } }, text(session.userName || "")) : null,
    user ? button(text("Sign out"), () => signOut()) : null,
  );
}

class SignIn extends Component {
  initialState() {
    return { failed: false };
  }

  build() {
    const attempt = (name) => signIn(name, "pictures").then((ok) => { this.failed = !ok; });
    return div(
      { style: { padding: "48px", display: "flex", flexDirection: "column", alignItems: "center", gap: "14px" } },
      div({ style: { fontSize: "16px" } }, text("Sign in as one of the example users. Use another in another tab.")),
      div({ style: { display: "flex", gap: "10px" } }, ...["ann", "ben", "cy"].map((name) => button({ key: name }, text(name), () => attempt(name)))),
      this.failed ? div({ style: { color: "#c92a2a" } }, text("That did not work.")) : null,
    );
  }
}

/**
 * The last verification: its counts as the verifier writes them, and a button to stop it while
 * it runs. The verifier is a worker client: a process of its own, which the server is not.
 */
function verificationBadge(verification) {
  return loading(verification, () => {
    const job = verification.job;
    const running = job && isLoaded(job) && (job.state === "queued" || job.state === "running");
    return span(
      { style: { display: "inline-flex", alignItems: "center", gap: "8px", fontSize: "12px", color: "#555" } },
      job ? jobBadge(job) : null,
      text(verification.checked + " / " + verification.total + " checked"),
      verification.problems > 0 ? span({ style: { color: colours.failed } }, text(verification.problems + " problem" + (verification.problems === 1 ? "" : "s"))) : null,
      verification.fixed > 0 ? span({ style: { color: colours.done } }, text(verification.fixed + " put right")) : null,
      running ? button(text("Stop"), () => store.session.cancel(verification)) : null,
    );
  }, { width: 160, height: 14 });
}

function toolbar(library) {
  const selected = selectedNodes();
  const count = selected.length;
  const importJob = library.importJob;
  return div(
    { style: { display: "flex", alignItems: "center", gap: "10px", padding: "8px 20px", background: "#f8f9fa", borderBottom: "1px solid #dde1e6", flexWrap: "wrap" } },
    input({
      type: "search", placeholder: "Search by name", value: ui.searchText,
      oninput: (event) => typeSearch(event.target.value),
      style: { font: "inherit", padding: "3px 8px", width: "160px", border: "1px solid #ced4da", borderRadius: "4px" },
    }),
    span({ style: { width: "1px", height: "22px", background: "#dde1e6" } }),
    button(text("Import originals"), () => store.session.importOriginals()),
    importJob ? jobBadge(importJob) : null,
    button(text("Verify originals"), () => store.session.verify()),
    library.verification ? verificationBadge(library.verification) : null,
    span({ style: { width: "1px", height: "22px", background: "#dde1e6" } }),
    span({ style: { fontSize: "13px", minWidth: "80px" } }, text(count === 0 ? "Nothing selected" : count + " selected")),
    // One original selected: Convert opens it in the Convert tab, as the root of its tree.
    button({ disabled: count !== 1, title: count === 1 ? "Open it in the Convert tab" : "Select one original to convert it" }, text("Convert"), () => {
      if (count !== 1) return;
      clearSelection();
      openConvert(selected[0]);
    }),
    button(text("Preview"), () => withSelected("preview")),
    button(text("Remove"), () => {
      if (ui.root !== null && selected.includes(ui.root)) openConvert(null);
      withSelected("remove");
    }),
    button(text("Cancel jobs"), () => withSelected("cancel")),
    count > 0 ? button(text("Clear"), () => clearSelection()) : null,
  );
}

/** One picture in the grid: click to select, the name to open it in the Convert tab. */
class PictureTile extends Component {
  setProperties({ picture }) {
    this.picture = picture;
  }

  build() {
    const picture = this.picture;
    return loading(picture, () => {
      const selected = !!ui.selected[idOf(picture)];
      const conversions = picture.conversions.length;
      return div(
        {
          title: picture.name,
          onclick: () => toggleSelected(picture),
          style: {
            width: "150px", padding: "8px", boxSizing: "border-box", background: "#ffffff", borderRadius: "6px", cursor: "pointer", display: "flex", gap: "8px",
            boxShadow: selected ? "0 0 0 2px #1971c2" : "0 1px 2px rgba(0,0,0,0.15)", outline: ui.root === picture ? "2px solid #fab005" : "none",
          },
        },
        pictureBox(picture, 48),
        div(
          { style: { display: "flex", flexDirection: "column", gap: "2px", minWidth: 0, fontSize: "12px" } },
          span({
            title: "Open in the Convert tab",
            onclick: (event) => { event.stopPropagation(); openConvert(picture); },
            style: { fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", textDecoration: "underline", textDecorationColor: "#ced4da" },
          }, text(picture.name)),
          span({ style: { color: "#868e96" } }, text(picture.format + (picture.width ? " " + picture.width + "×" + picture.height : ""))),
          conversions > 0 ? span({ style: { color: "#868e96" } }, text(conversions + " conversion" + (conversions === 1 ? "" : "s"))) : null,
          picture.job ? jobBadge(picture.job) : null,
          picture.problem ? span({ title: "Found by the last verification", style: { color: colours.failed, fontWeight: 600 } }, text("original " + picture.problem)) : null,
        ),
      );
    }, { width: 150, height: 64 });
  }
}

/**
 * A page of pictures: of the library, in the order they were imported, or of those whose names
 * begin with what was typed, in order of their names. They are a live query's items, which the
 * client holds, with their thumbnails, and nothing more: a picture renamed, imported or removed
 * meanwhile comes and goes as it happens, in every tab.
 */
function picturesShown(query, library) {
  return loading(query, () => {
    const turns = pageTurns(query);
    const items = [...query.items];
    const searching = ui.searchText.trim() !== "";
    const stats = isLoaded(library.stats) ? library.stats : null;
    const running = items.filter((picture) => picture.job && isLoaded(picture.job) && picture.job.state === "running").length;
    if (!searching && items.length === 0 && !turns.previous) return div({ style: { color: "#868e96", padding: "20px 0" } }, text("No pictures yet: import the originals."));
    return div(
      { style: { display: "flex", flexDirection: "column", gap: "8px" } },
      div(
        { style: { display: "flex", alignItems: "center", gap: "10px", fontSize: "13px" } },
        span({ style: { fontWeight: 600 } }, text(searching ? "Named “" + ui.searchText.trim() + "…”" : "All pictures")),
        span({ style: { color: "#868e96" } }, text(
          items.length === 0 ? "nothing"
            : turns.next || turns.previous ? "page " + ui.page + (!searching && stats ? " of " + Math.max(1, Math.ceil(stats.pictures / PAGE_SIZE)) : "") + ", " + items.length + " pictures"
              : items.length + " picture" + (items.length === 1 ? "" : "s"))),
        turns.previous ? button(text("‹ Previous"), () => turnPage(false)) : null,
        turns.next ? button(text("Next ›"), () => turnPage(true)) : null,
        items.length > 0 ? button(text("Select all"), () => { for (const picture of items) if (!ui.selected[idOf(picture)]) toggleSelected(picture); }) : null,
        running > 0 ? span({ style: { color: colours.running, display: "inline-flex", gap: "4px", alignItems: "center" } }, spinner(10), text(running + " running")) : null,
        query.error ? span({ style: { color: colours.failed } }, text(query.error)) : null,
      ),
      div({ style: { display: "flex", flexWrap: "wrap", gap: "8px" } },
        ...items.map((picture) => new PictureTile({ key: "picture-" + idOf(picture), picture }))),
    );
  }, { height: 64 });
}

/** The Explore tab: the toolbar, and a page of the originals. */
function explore(library) {
  return div(
    { key: "explore", style: { display: "flex", flexDirection: "column", flex: "1 1 auto", minHeight: 0 } },
    toolbar(library),
    div(
      { style: { flex: "1 1 auto", overflowY: "auto", padding: "12px 20px" } },
      ui.query !== null ? picturesShown(ui.query, library) : placeholder({ width: 300 }),
    ),
  );
}

/** The Batch convert tab: not made yet. */
function batch() {
  return div(
    { key: "batch", style: { padding: "32px 20px", color: "#868e96", fontSize: "14px" } },
    text("Batch conversion is not made yet: it will convert every original that a filter shows, and list the batches that were run."),
  );
}

const nodeTitle = (node) => (node instanceof Picture ? node.name : node.format + " · " + node.operation);
const nodeFacts = (node) => [node.format, node.width ? node.width + "×" + node.height : null, node.bytes ? Math.round(node.bytes / 1024) + " KB" : null].filter(Boolean).join(" · ");

/** A node in the conversion tree: a row to pick, and below it, indented, what was converted from it. */
class TreeNode extends Component {
  setProperties({ node, depth = 0 }) {
    this.node = node;
    this.depth = depth;
  }

  build() {
    const node = this.node;
    return loading(node, () => {
      const picked = ui.node === node;
      return div(
        div(
          {
            onclick: () => { ui.node = node; },
            style: {
              display: "flex", gap: "8px", alignItems: "center", padding: "4px 8px", paddingLeft: 8 + this.depth * 22 + "px", cursor: "pointer", borderRadius: "4px",
              background: picked ? "#e7f5ff" : "transparent", boxShadow: picked ? "inset 0 0 0 1px #74c0fc" : "none",
            },
          },
          span({ style: { color: "#adb5bd", width: "10px", flex: "none" } }, text(this.depth === 0 ? "" : "└")),
          pictureBox(node, 32),
          div(
            { style: { display: "flex", flexDirection: "column", minWidth: 0, fontSize: "12px" } },
            span({ style: { fontWeight: 600, fontSize: "13px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, text(nodeTitle(node))),
            span({ style: { color: "#868e96" } }, text(nodeFacts(node))),
          ),
          node.job ? jobBadge(node.job) : null,
        ),
        ...[...node.conversions].map((child) => new TreeNode({ key: "node-" + idOf(child), node: child, depth: this.depth + 1 })),
      );
    }, { height: 40 });
  }
}

/** What the Convert tab shows of the node picked, and what can be done with it. */
function nodePanel(node) {
  const choice = (values, current, set) => select(
    { onchange: (event) => set(event.target.value), style: { font: "inherit" } },
    ...values.map((value) => option({ key: value, value, selected: value === current }, text(value))),
  );
  return loading(node, () => {
    const isPicture = node instanceof Picture;
    const ready = isPicture || node.file !== null; // a conversion is converted further once its own result is there
    return div(
      { style: { display: "flex", flexDirection: "column", gap: "12px" } },
      div(
        { style: { display: "flex", gap: "12px", alignItems: "center" } },
        pictureBox(node, 96),
        div(
          { style: { display: "flex", flexDirection: "column", gap: "3px", fontSize: "12px", minWidth: 0 } },
          span({ style: { fontWeight: 600, fontSize: "14px" } }, text(nodeTitle(node))),
          span({ style: { color: "#868e96" } }, text(isPicture ? "the original, " + node.original : "converted from " + nodeTitle(node.source))),
          span({ style: { color: "#868e96" } }, text(nodeFacts(node))),
          node.job ? jobBadge(node.job) : null,
          node.job && isLoaded(node.job) && node.job.state === "failed" ? span({ style: { color: colours.failed } }, text(node.job.error)) : null,
          isPicture && node.problem ? span({ style: { color: colours.failed, fontWeight: 600 } }, text("original " + node.problem)) : null,
        ),
      ),
      div(
        { style: { display: "flex", flexDirection: "column", gap: "8px", padding: "12px", background: "#f8f9fa", borderRadius: "6px", fontSize: "13px" } },
        span({ style: { fontWeight: 600 } }, text("Convert it")),
        div({ style: { display: "flex", gap: "8px", alignItems: "center" } }, text("to"), choice(FORMATS, ui.format, (value) => { ui.format = value; })),
        div({ style: { display: "flex", gap: "8px", alignItems: "center" } }, text("with"), choice(OPERATIONS, ui.operation, (value) => { ui.operation = value; })),
        div(button({ disabled: !ready, title: ready ? "Adds a conversion below it" : "Once it has been converted itself" }, text("Convert"), () => { if (ready) store.session.convert(ui.format, ui.operation, node); })),
      ),
      div(
        { style: { display: "flex", gap: "6px", flexWrap: "wrap" } },
        isPicture && !node.thumbnail ? button(text("Preview"), () => store.session.preview(node)) : null,
        isPicture && node.thumbnail ? button(text("Drop preview"), () => store.session.dropPreview(node)) : null,
        button(text("Cancel job"), () => store.session.cancel(node)),
        // An original is removed in the explorer; here, what was converted from it.
        isPicture ? null : button(text("Remove"), () => {
          ui.node = node.source;
          store.session.remove(node);
        }),
      ),
    );
  }, { height: 120 });
}

/**
 * The Convert tab: on the left the tree of everything converted from one original, which is its
 * root; on the right the node picked in it, and the button that converts it, which adds a node
 * below it.
 */
function convert() {
  const root = ui.root;
  if (root === null) {
    return div(
      { key: "convert-empty", style: { padding: "32px 20px", color: "#868e96", fontSize: "14px" } },
      text("Select an original in Explore and press Convert: it is shown here, with everything converted from it."),
    );
  }
  // A node removed meanwhile, here or in another tab, is no longer picked.
  const node = ui.node !== null && inTree(ui.node) ? ui.node : root;
  return div(
    { key: "convert", style: { display: "flex", flex: "1 1 auto", minHeight: 0 } },
    div(
      { style: { flex: "1 1 auto", overflowY: "auto", padding: "12px 12px" } },
      new TreeNode({ key: "tree-" + idOf(root), node: root }),
    ),
    div(
      { style: { width: "340px", flex: "none", overflowY: "auto", padding: "12px 16px", background: "#ffffff", borderLeft: "1px solid #dde1e6" } },
      nodePanel(node),
    ),
  );
}

const tabLabels = { explore: "Explore", batch: "Batch convert", convert: "Convert" };

function tabs() {
  return div(
    { style: { padding: "0 20px", background: "#ffffff", borderBottom: "1px solid #dde1e6" } },
    tabBar({ key: "tabs", tabs: TABS.map((key) => ({ key, title: tabLabels[key] })), selected: ui.tab, onSelect: (key) => { ui.tab = key; } }),
  );
}

export class App extends Component {
  build() {
    const session = store.session;
    const user = session ? session.user : null;
    const library = session ? session.home : null;
    let content;
    if (session === null) content = div({ style: { padding: "48px", display: "flex", gap: "10px", alignItems: "center" } }, spinner(), text("Connecting…"));
    else if (user === null) content = new SignIn({ key: "signIn" });
    else if (!library) content = div({ style: { padding: "48px" } }, placeholder({ width: 300 }));
    else {
      content = loading(library, () => div(
        { key: "library", style: { display: "flex", flexDirection: "column", flex: "1 1 auto", minHeight: 0 } },
        tabs(),
        ui.tab === "explore" ? explore(library) : ui.tab === "batch" ? batch() : convert(),
      ), { height: 200 });
    }
    return div({ style: { height: "100%", display: "flex", flexDirection: "column" } }, header(), content);
  }
}
