/**
 * The picture library's page: counts and the connection at the top, and three tabs below.
 * Explore shows the originals (Explore.js). Convert shows one original as the root of a tree of everything converted
 * from it, and converts the node picked in it. Batch convert converts every original of a path (Batch.js).
 *
 * Everything shown is read from shared objects, through `loading` where an object may not have
 * arrived; everything done is a call of a session method, answered at once, whose work shows
 * where it is being done.
 */

import { Component } from "@liquefy/cascade.component";
import { div, span, h1, select, option, text } from "@liquefy/cascade.dom";
import { button, tabBar } from "@liquefy/cascade.ui";
import { objectExplorer, systemPage, classInspector, usersPage, validationPage, maintenanceNotice } from "@liquefy/inspector";
import { store, transport, ui, Picture, signIn, signOut, TABS, inTree, inspection } from "./state.js";
import { loading, isLoaded, spinner, placeholder } from "./loading.js";
import { idOf, colours, chip, jobBadge, pictureBox } from "./parts.js";
import { explore } from "./Explore.js";
import { batch } from "./Batch.js";
import { FORMATS, OPERATIONS } from "../shared/classes.js";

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
      div({ style: { display: "flex", gap: "10px" } }, ...["ann", "ben", "cy", "admin"].map((name) => button({ key: name }, text(name), () => attempt(name)))),
      div({ style: { fontSize: "13px", color: "#868e96" } }, text("admin is the super user, who also has the Inspect tab: the library's raw data.")),
      this.failed ? div({ style: { color: "#c92a2a" } }, text("That did not work.")) : null,
    );
  }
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
        // An original is removed in the explorer; here, what was converted from it: one
        // conversion, or all of an original's. A batch that expected them is then incomplete.
        isPicture ? null : button(text("Remove"), () => {
          ui.node = node.source;
          store.session.remove(node);
        }),
        isPicture && node.conversions.length > 0 ? button({ title: "Removes everything converted from it. The original stays." }, text("Clear conversions"), () => store.session.clear(node)) : null,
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

const tabLabels = { explore: "Explore", batch: "Batch convert", convert: "Convert", inspect: "Inspect" };

/** The tabs: the Inspect tab for who may inspect, the super user. */
function tabs() {
  const keys = inspection.state.inspecting ? [...TABS, "inspect"] : TABS;
  return div(
    { style: { padding: "0 20px", background: "#ffffff", borderBottom: "1px solid #dde1e6" } },
    tabBar({ key: "tabs", tabs: keys.map((key) => ({ key, title: tabLabels[key] })), selected: ui.tab, onSelect: (key) => { ui.tab = key; } }),
  );
}

const inspectLabels = { objects: "Objects", system: "System", classes: "Classes", users: "Users", validation: "Validation" };

/**
 * The Inspect tab, on this page's store: the inspector's explorer, from the persistent root; the
 * system, as the server's layers measure it; the classes, as the server has registered them; and
 * the users, for who may create them; and validation, every layer checked against itself.
 */
function inspect() {
  const page = ui.inspect;
  return div(
    { key: "inspect", style: { display: "flex", flexDirection: "column", flex: "1 1 auto", minHeight: 0, background: "#ffffff", overflow: "auto" } },
    div(
      { style: { padding: "0 12px", borderBottom: "1px solid #e9ecef" } },
      tabBar({ key: "inspect-tabs", tabs: Object.keys(inspectLabels).map((key) => ({ key, title: inspectLabels[key] })), selected: page, onSelect: (key) => { ui.inspect = key; } }),
    ),
    page === "system" ? systemPage(store, { key: "system" })
      : page === "classes" ? classInspector(store, { key: "classes" })
      : page === "users" ? usersPage(store, { key: "users" })
      : page === "validation" ? validationPage(store, { key: "validation" })
      : objectExplorer(store, { key: "explorer" }),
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
        ui.tab === "explore" ? explore(library) : ui.tab === "batch" ? batch(library) : ui.tab === "inspect" && inspection.state.inspecting ? inspect() : convert(),
      ), { height: 200 });
    }
    // While the server is in maintenance, such as a full validation, every page but the one that
    // started it is covered, and says why: what is done meanwhile is taken up after.
    return div({ style: { height: "100%", display: "flex", flexDirection: "column" } }, header(), content, maintenanceNotice(store, { key: "maintenance" }));
  }
}
