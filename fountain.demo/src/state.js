/**
 * The page's store, on cascade.component's world so that components observe its objects, and
 * what follows the session: the subscription to the board, and this tab's cursor.
 *
 * The token and, across a reload for new code, the store's state are kept in sessionStorage:
 * per tab, so that two tabs can be two users.
 */

import { world, ensure } from "@liquefy/cascade.component";
import { createClientStore } from "@liquefy/fountain/client";
import { connectWebSocket } from "@liquefy/fountain/client/websocket";
import { defineClasses, CODE } from "../shared/classes.js";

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

const saved = stored("fountain-demo-state");
keep("fountain-demo-state", null);

export const store = createClientStore({
  code: CODE,
  world,
  token: stored("fountain-demo-token"),
  recover: saved === null ? null : JSON.parse(saved),
  onReload: (store) => {
    keep("fountain-demo-state", JSON.stringify(store.saveState()));
    location.reload();
  },
});
const classes = defineClasses(store);
store.registerClasses(classes);
export const { DemoCard: Card, DemoCursor: Cursor } = classes;

export const transport = connectWebSocket(store, (location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/fountain");

/**
 * This tab's cursor: made once, put in the connection's list whenever it is signed in. It is at
 * the card being edited, or else at the board, so that everyone on the board sees who is there.
 */
export const cursor = new Cursor();

/** Puts this tab's cursor on a card, or, with null, back on the board. */
export function standAt(card) {
  const home = store.session ? store.session.home : null;
  store.world.transaction(() => {
    cursor.at = card || home || null;
    cursor.typing = false;
  });
}

/** Moves a card to the place of another, as one transaction: the server sees one move. */
export function moveCard(card, before) {
  const cards = store.session.home.cards;
  if (card === before || !cards.includes(card)) return;
  store.world.transaction(() => {
    cards.splice(cards.indexOf(card), 1);
    const at = before ? cards.indexOf(before) : -1;
    cards.splice(at === -1 ? cards.length : at, 0, card);
  });
}

export async function signIn(name) {
  const token = await store.session.signIn(name, "demo");
  store.token = token;
  keep("fountain-demo-token", token);
}

export async function signOut() {
  await store.session.signOut();
  store.token = null;
  keep("fountain-demo-token", null);
}

// Once signed in: subscribe to the board, once, and show where this tab is. What is done here
// writes, so it is done after the repeater, not in it.
let subscribed = null;
ensure(() => {
  const session = store.session;
  const connection = store.connection;
  const user = session ? session.user : null;
  const home = session ? session.home : null;
  queueMicrotask(() => {
    if (user && home && subscribed === null) subscribed = store.subscribe(home, "board");
    if (user && home && connection && !connection.presence.includes(cursor)) {
      if (!cursor.at) cursor.at = home;
      connection.presence.push(cursor);
    }
    if (!user && subscribed !== null) subscribed = null; // signing out ends the subscriptions
  });
});
