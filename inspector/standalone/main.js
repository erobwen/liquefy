/**
 * The standalone inspector's page: a client store on the inspector's own server, signed in with
 * a name and a password, and the inspector on it. It has none of the application's classes: an
 * object of one arrives as a plain object, which the inspector shows and edits all the same.
 */

import { world, Component, RenderContext, CompoundServiceLocator } from "@liquefy/cascade.component";
import { DOMElementTarget, DOMServiceLocator, div, span, input, img, text } from "@liquefy/cascade.dom";
import { basicTheme, button } from "@liquefy/cascade.ui";
import { createClientStore } from "@liquefy/fountain/client";
import { connectWebSocket } from "@liquefy/fountain/client/websocket";
import { inspector, registerInspector, inspectionOf, water, waterLine, waterScope, ground, wordmark, logotype } from "../src/index.js";
import { CODE } from "./code.js";

const TOKEN = "liquefy-inspector-token";

// The tab's icon: Liquefy's drop, drawn by the package
const icon = document.createElement("link");
icon.rel = "icon";
icon.href = logotype();
document.head.appendChild(icon);

function stored(key) {
  try {
    return sessionStorage.getItem(key);
  } catch (error) {
    return null;
  }
}

function keep(key, value) {
  try {
    if (value === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, value);
  } catch (error) {
    // storage is not available: a reload signs in again
  }
}

const store = createClientStore({ code: CODE, world, token: stored(TOKEN), onReload: () => location.reload() });
registerInspector(store);
const transport = connectWebSocket(store, (location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/fountain");
const inspection = inspectionOf(store);

async function signOut() {
  await store.session.signOut();
  store.token = null;
  keep(TOKEN, null);
}

const field = { padding: "6px 8px", border: "1px solid " + water.cardBorder, borderRadius: "4px", fontSize: "14px", width: "240px", color: water.text, background: water.abyss };

class SignIn extends Component {
  initialState() {
    return { name: "admin", password: "", failed: null, trying: false };
  }

  async attempt() {
    if (this.trying) return;
    this.trying = true;
    let token = null;
    let failed = null;
    try {
      token = await store.session.signIn(this.name.trim(), this.password);
      if (token === null) failed = "That name and password did not work.";
    } catch (error) {
      failed = error.message;
    }
    world.transaction(() => {
      this.trying = false;
      this.failed = failed;
      if (token !== null) {
        this.password = "";
        keep(TOKEN, token);
        store.token = token;
      }
    });
  }

  build() {
    const enter = (event) => { if (event.key === "Enter") this.attempt(); };
    return div(
      { style: { padding: "48px", display: "flex", flexDirection: "column", alignItems: "center", gap: "12px", flex: "1 1 auto", background: ground } },
      img({ src: wordmark(water.navy), alt: "Liquefy", style: { width: "min(320px, 80%)", marginBottom: "12px" } }),
      div({ style: { fontSize: "15px" } }, text("Sign in as the database's super user.")),
      input({ placeholder: "name", value: this.name, oninput: (event) => { this.name = event.target.value; }, onkeydown: enter, style: field }),
      input({ placeholder: "password", type: "password", value: this.password, oninput: (event) => { this.password = event.target.value; }, onkeydown: enter, style: field }),
      button(text(this.trying ? "Signing in…" : "Sign in"), () => this.attempt()),
      this.failed === null ? null : div({ style: { color: water.coral } }, text(this.failed)),
    );
  }
}

class Page extends Component {
  build() {
    const session = store.session;
    const user = session ? session.user : null;
    const state = transport.status.state;
    let content;
    if (session === null) content = div({ style: { padding: "48px", flex: "1 1 auto", background: ground } }, text("Connecting…"));
    else if (user === null) content = new SignIn({ key: "signIn" });
    else {
      content = div(
        { key: "inspector", style: { display: "flex", flexDirection: "column", flex: "1 1 auto", minHeight: 0 } },
        inspection.state.start !== null && !inspection.state.inspecting
          ? div({ style: { padding: "8px 16px", color: "#ffc078", fontSize: "13px" } }, text("This user may not inspect: what is shown is what the user may see, from the session."))
          : null,
        inspector(store, { key: "pages" }),
      );
    }
    return div(
      { style: { height: "100%", display: "flex", flexDirection: "column", background: water.deep, ...waterScope } },
      div(
        { style: { display: "flex", alignItems: "center", gap: "14px", padding: "10px 20px", background: water.deep, flex: "none" } },
        img({ src: wordmark(water.deep), alt: "Liquefy", style: { height: "26px", width: "auto", flex: "none" } }),
        span({ style: { fontSize: "16px", fontWeight: 700 } }, text("Inspector")),
        span({ style: { flex: "1 1 auto" } }),
        span({ style: { fontSize: "13px", color: state === "open" ? water.deepwell : water.coral } },
          text("● " + ({ open: "connected", connecting: "connecting…", waiting: "reconnecting…", reload: "reloading…", closed: "closed" }[state] || state))),
        user ? button(text("Sign out"), () => signOut()) : null,
      ),
      div({ style: { height: "2px", flex: "none", background: waterLine } }),
      content,
    );
  }
}

const services = new CompoundServiceLocator(new DOMServiceLocator(), basicTheme);
new Page().establish().renderOnto(DOMElementTarget.forElement(document.getElementById("application")), new RenderContext({ serviceLocator: services }));
