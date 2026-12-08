/**
 * The board: a header with the connection and who is signed in, the board's members and which
 * of them are here, and the cards, each edited in place, dragged to move, with the others'
 * cursors on the cards they are on.
 *
 * Every shared object it shows may not have arrived yet, the board, a card, a user: each view
 * that reads one's fields is built through `loading` (guide, section 2.3). Every write it makes
 * may be refused: the refusal is shown where the write was made (`meta(object, field).error`).
 */

import { Component, meta } from "@liquefy/cascade.component";
import { div, span, h1, textarea, text } from "@liquefy/cascade.dom";
import { button } from "@liquefy/cascade.ui";
import { store, transport, cursor, signIn, signOut, standAt, moveCard, Card } from "./state.js";
import { loading, isLoaded } from "./loading.js";

const COLORS = ["#fff6a8", "#c8f0d8", "#d6e4ff", "#ffd6e0", "#e8dcff"];
const USERS = ["ann", "ben", "cy"];

/** A user's color, the same in every tab. */
function colorOf(name) {
  let hash = 0;
  for (const character of String(name)) hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  return ["#e8590c", "#1971c2", "#2f9e44", "#ae3ec9", "#c2255c"][hash % 5];
}

/** A user's name badge, or a small placeholder while the user has not arrived. */
function userBadge(user, { suffix = "", faded = false, title = null } = {}) {
  return loading(user, () => badge(user.name + suffix, colorOf(user.name), { faded, title }), { width: 40, height: 18 });
}

/** Why the last write to one of these fields of an object was refused, if it was. */
function refusal(object, ...fields) {
  for (const field of fields) {
    const error = meta(object, field).error;
    if (error) return error;
  }
  return null;
}

function badge(label, color, { faded = false, title = null } = {}) {
  return span({ title, style: { background: color, color: "#ffffff", borderRadius: "10px", padding: "1px 8px", fontSize: "12px", fontWeight: 600, opacity: faded ? 0.35 : 1 } }, text(label));
}

function header() {
  const session = store.session;
  const user = session ? session.user : null;
  const board = session ? session.home : null;
  const state = transport.status.state;
  const connected = { open: "connected", connecting: "connecting…", waiting: "reconnecting…", reload: "reloading…", closed: "closed" }[state];
  return div(
    { style: { display: "flex", alignItems: "center", gap: "12px", padding: "10px 20px", background: "#ffffff", borderBottom: "1px solid #dde1e6" } },
    h1({ style: { fontSize: "18px", margin: 0, flex: "1 1 auto" } }, text(isLoaded(board) && board.title ? board.title : "Fountain board")),
    span({ style: { fontSize: "13px", color: state === "open" ? "#2f9e44" : "#c92a2a" } }, text("● " + connected)),
    user ? userBadge(user) : null,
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

/**
 * The board's members: those with a cursor on the board are here now, the rest are faded. And
 * why the last change to the board's cards was refused, if it was: an added, removed or moved
 * card that the server did not take.
 */
function membersBar(board, presence) {
  const here = new Set(presence.map((each) => each.user));
  const error = refusal(board, "cards");
  return div(
    { key: "members", style: { display: "flex", alignItems: "center", gap: "6px", padding: "10px 20px 0", fontSize: "13px", color: "#555" } },
    text("On this board:"),
    ...[...board.members].map((member) => span(
      { key: "member-" + store.model.localIdOf(member) },
      userBadge(member, { faded: !here.has(member), title: here.has(member) ? "here now" : "not here" }),
    )),
    error ? span({ key: "error", style: { color: "#c92a2a", marginLeft: "12px" } }, text("not saved: " + error)) : null,
  );
}

/** The card being dragged, in this tab. */
let dragged = null;

/**
 * One card: its text, edited in place, whether it is saving, its color, and who else is on it.
 * A component of its own, so that it is built again only when what it shows changes.
 */
class CardView extends Component {
  setProperties({ card }) {
    this.card = card;
  }

  build() {
    const card = this.card;
    const others = store.presence.filter((each) => each !== cursor && each.at === card);
    return loading(card, () => cardContent(card, others), { width: 220, height: 150 });
  }
}

function cardContent(card, others) {
  const saving = meta(card, "text").saving || meta(card, "color").saving;
  const error = refusal(card, "text", "color");
  const ring = others.find((presence) => isLoaded(presence.user));
  return div(
    {
      draggable: true,
      ondragstart: (event) => {
        dragged = card;
        if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
      },
      ondragover: (event) => { if (dragged !== null) event.preventDefault(); },
      ondrop: (event) => {
        event.preventDefault();
        if (dragged !== null) moveCard(dragged, card);
        dragged = null;
      },
      ondragend: () => { dragged = null; },
      style: {
        background: card.color || COLORS[0], borderRadius: "6px", padding: "10px", width: "220px", boxSizing: "border-box", cursor: "grab",
        boxShadow: ring ? "0 0 0 3px " + colorOf(ring.user.name) : "0 1px 3px rgba(0,0,0,0.2)",
        display: "flex", flexDirection: "column", gap: "6px",
      },
    },
    textarea({
      value: card.text || "",
      rows: 4,
      style: { width: "100%", boxSizing: "border-box", border: "none", background: "transparent", resize: "vertical", font: "inherit", outline: "none" },
      onfocus: () => standAt(card),
      onblur: () => standAt(null),
      oninput: (event) => {
        store.world.transaction(() => {
          card.text = event.target.value;
          cursor.typing = true;
        });
      },
      onkeyup: () => setTimeout(() => { if (cursor.typing) cursor.typing = false; }, 800),
    }),
    div(
      { style: { display: "flex", alignItems: "center", gap: "4px" } },
      ...COLORS.map((color) => span({
        key: "color-" + color,
        title: "Color",
        onclick: () => { card.color = color; },
        style: { width: "14px", height: "14px", borderRadius: "50%", background: color, cursor: "pointer", boxSizing: "border-box", border: (card.color || COLORS[0]) === color ? "2px solid #333" : "1px solid rgba(0,0,0,0.25)" },
      })),
      span({ style: { flex: "1 1 auto" } }),
      button(text("✕"), () => removeCard(card)),
    ),
    div(
      { style: { display: "flex", alignItems: "center", gap: "6px", minHeight: "20px", fontSize: "12px", color: "#555" } },
      ...others.map((presence) => span(
        { key: "at-" + store.model.localIdOf(presence) },
        userBadge(presence.user, { suffix: presence.typing ? " ✎" : "" }),
      )),
      span({ style: { flex: "1 1 auto" } }),
      error ? span({ style: { color: "#c92a2a" } }, text("not saved: " + error)) : saving ? text("saving…") : null,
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
    else content = loading(board, () => {
      const presence = store.presence.filter((each) => each.at);
      return div(
        { key: "board" },
        membersBar(board, presence),
        div(
          {
            style: { display: "flex", flexWrap: "wrap", gap: "16px", padding: "20px", alignItems: "flex-start" },
            // Dropped beside the cards: to the end.
            ondragover: (event) => { if (dragged !== null) event.preventDefault(); },
            ondrop: (event) => {
              if (dragged === null || event.defaultPrevented) return;
              moveCard(dragged, null);
              dragged = null;
            },
          },
          ...[...board.cards].map((card) => new CardView({ key: "card-" + store.model.localIdOf(card), card })),
          button({ key: "add" }, text("+ Add a card"), () => addCard()),
        ),
      );
    }, { width: "auto", height: 40 });
    return div({ style: { height: "100%", display: "flex", flexDirection: "column" } }, header(), content);
  }
}
