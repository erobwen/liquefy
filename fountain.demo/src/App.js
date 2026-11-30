/**
 * The board: a header with the connection and who is signed in, and the cards, each edited in
 * place, with the others' cursors on the cards they are on.
 */

import { Component, meta } from "@liquefy/cascade.component";
import { div, span, h1, textarea, text } from "@liquefy/cascade.dom";
import { button } from "@liquefy/cascade.ui";
import { store, transport, cursor, signIn, signOut, Card } from "./state.js";

const COLORS = ["#fff6a8", "#c8f0d8", "#d6e4ff", "#ffd6e0", "#e8dcff"];
const USERS = ["ann", "ben", "cy"];

/** A user's color, the same in every tab. */
function colorOf(name) {
  let hash = 0;
  for (const character of String(name)) hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  return ["#e8590c", "#1971c2", "#2f9e44", "#ae3ec9", "#c2255c"][hash % 5];
}

const nameOf = (user) => (user && typeof(user.name) === "string" ? user.name : "someone");

function badge(label, color) {
  return span({ style: { background: color, color: "#ffffff", borderRadius: "10px", padding: "1px 8px", fontSize: "12px", fontWeight: 600 } }, text(label));
}

function header() {
  const session = store.session;
  const user = session ? session.user : null;
  const state = transport.status.state;
  const connected = { open: "connected", connecting: "connecting…", waiting: "reconnecting…", reload: "reloading…", closed: "closed" }[state];
  return div(
    { style: { display: "flex", alignItems: "center", gap: "12px", padding: "10px 20px", background: "#ffffff", borderBottom: "1px solid #dde1e6" } },
    h1({ style: { fontSize: "18px", margin: 0, flex: "1 1 auto" } }, text(session && session.home && session.home.title ? session.home.title : "Fountain board")),
    span({ style: { fontSize: "13px", color: state === "open" ? "#2f9e44" : "#c92a2a" } }, text("● " + connected)),
    user ? badge(nameOf(user), colorOf(nameOf(user))) : null,
    user ? button(text("Sign out"), () => signOut()) : null,
  );
}

function signInPanel() {
  return div(
    { style: { padding: "40px", display: "flex", flexDirection: "column", alignItems: "center", gap: "14px" } },
    div({ style: { fontSize: "16px" } }, text("Sign in as one of the demo users. Use another in another tab.")),
    div(
      { style: { display: "flex", gap: "10px" } },
      ...USERS.map((name) => button({ key: name }, text(name), () => signIn(name))),
    ),
  );
}

/** One card: its text, edited in place, whether it is saving, and who else is on it. */
function cardView(card, others) {
  const saving = meta(card, "text").saving;
  const error = meta(card, "text").error;
  const typing = others.filter((presence) => presence.typing);
  return div(
    {
      key: "card-" + store.model.localIdOf(card),
      style: {
        background: card.color || COLORS[0], borderRadius: "6px", padding: "10px", width: "220px", boxSizing: "border-box",
        boxShadow: others.length > 0 ? "0 0 0 3px " + colorOf(nameOf(others[0].user)) : "0 1px 3px rgba(0,0,0,0.2)",
        display: "flex", flexDirection: "column", gap: "6px",
      },
    },
    textarea({
      value: card.text || "",
      rows: 4,
      style: { width: "100%", boxSizing: "border-box", border: "none", background: "transparent", resize: "vertical", font: "inherit", outline: "none" },
      onfocus: () => { cursor.at = card; },
      onblur: () => { store.world.transaction(() => { cursor.at = null; cursor.typing = false; }); },
      oninput: (event) => {
        store.world.transaction(() => {
          card.text = event.target.value;
          cursor.typing = true;
        });
      },
      onkeyup: () => setTimeout(() => { if (cursor.typing) cursor.typing = false; }, 800),
    }),
    div(
      { style: { display: "flex", alignItems: "center", gap: "6px", minHeight: "20px", fontSize: "12px", color: "#555" } },
      ...others.map((presence) => badge(nameOf(presence.user) + (typing.includes(presence) ? " ✎" : ""), colorOf(nameOf(presence.user)))),
      span({ style: { flex: "1 1 auto" } }),
      error ? span({ style: { color: "#c92a2a" } }, text("not saved: " + error)) : saving ? text("saving…") : null,
      button(text("✕"), () => removeCard(card)),
    ),
  );
}

function addCard() {
  const board = store.session.home;
  const color = COLORS[board.cards.length % COLORS.length];
  board.cards.push(new Card("", color, store.session.user));
}

function removeCard(card) {
  const cards = store.session.home.cards;
  const at = cards.indexOf(card);
  if (at !== -1) cards.splice(at, 1);
}

export class App extends Component {
  build() {
    const session = store.session;
    const user = session ? session.user : null;
    const board = session ? session.home : null;
    let content;
    if (session === null) content = div({ style: { padding: "40px" } }, text("Connecting…"));
    else if (user === null) content = signInPanel();
    else if (!board || !board.cards) content = div({ style: { padding: "40px" } }, text("Loading the board…"));
    else {
      // The others' cursors, by the card they are on.
      const others = store.presence.filter((presence) => presence !== cursor && presence.at);
      content = div(
        { style: { display: "flex", flexWrap: "wrap", gap: "16px", padding: "20px", alignItems: "flex-start" } },
        ...[...board.cards].map((card) => cardView(card, others.filter((presence) => presence.at === card))),
        button({ key: "add" }, text("+ Add a card"), () => addCard()),
      );
    }
    return div({ style: { height: "100%", display: "flex", flexDirection: "column" } }, header(), content);
  }
}
