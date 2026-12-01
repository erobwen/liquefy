/**
 * The page's store and what follows from it: the client store, on cascade.component's world so
 * that components observe its objects; the subscriptions, which follow what the page shows; and
 * the page's own state, which is not shared.
 *
 * The token, and across a reload for new code the store's state, are kept in sessionStorage,
 * per tab.
 */

import { world, ensure, observable } from "@liquefy/cascade.component";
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

const saved = stored("pictures-state");
keep("pictures-state", null);

export const store = createClientStore({
  code: CODE,
  world,
  token: stored("pictures-token"),
  recover: saved === null ? null : JSON.parse(saved),
  onReload: (store) => {
    keep("pictures-state", JSON.stringify(store.saveState()));
    location.reload();
  },
});
export const classes = defineClasses(store);
store.registerClasses(classes);
export const { PicturesPicture: Picture, PicturesConversion: Conversion } = classes;

export const transport = connectWebSocket(store, (location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/fountain");

/**
 * What only this page knows: which pages are open, which nodes are selected, which one is shown
 * in detail, and the format and operation chosen for converting. Never shared, never stored.
 */
export const ui = observable({
  open: observable({}), // a page's local id → true
  selected: observable({}), // a node's local id → the node
  detail: null,
  format: "ppm",
  operation: "gray",
});

const idOf = (object) => store.model.localIdOf(object);

export async function signIn(name, password) {
  const token = await store.session.signIn(name, password);
  if (token === null) return false;
  store.token = token;
  keep("pictures-token", token);
  return true;
}

export async function signOut() {
  await store.session.signOut();
  store.token = null;
  keep("pictures-token", null);
}

// A page's thumbnails are subscribed to while it is open, and let go when it is closed.
const pageSubscriptions = new Map(); // page → subscription

export function togglePage(page) {
  const id = idOf(page);
  if (ui.open[id]) {
    delete ui.open[id];
    const subscription = pageSubscriptions.get(page);
    pageSubscriptions.delete(page);
    if (subscription) subscription.release();
  } else {
    ui.open[id] = true;
    pageSubscriptions.set(page, store.subscribe(page, "thumbnails"));
  }
}

// The node shown in detail is subscribed to with everything converted from it.
let detailSubscription = null;

export function showDetail(node) {
  if (detailSubscription !== null) detailSubscription.release();
  detailSubscription = node === null ? null : store.subscribe(node, "node");
  ui.detail = node;
}

export function toggleSelected(node) {
  const id = idOf(node);
  if (ui.selected[id]) delete ui.selected[id];
  else ui.selected[id] = node;
}

export function selectedNodes() {
  return Object.values(ui.selected);
}

export function clearSelection() {
  for (const id of Object.keys(ui.selected)) delete ui.selected[id];
}

/** Calls a session method with the selected nodes, and clears the selection. */
export function withSelected(method, ...first) {
  const nodes = selectedNodes();
  clearSelection();
  if (nodes.length === 0) return Promise.resolve(0);
  return store.session[method](...first, ...nodes);
}

// Once signed in: subscribe to the library, once. Done after the repeater, since it writes.
let subscribed = null;
ensure(() => {
  const session = store.session;
  const user = session ? session.user : null;
  const home = session ? session.home : null;
  queueMicrotask(() => {
    if (user && home && subscribed === null) subscribed = store.subscribe(home, "library");
    if (!user && subscribed !== null) {
      subscribed = null; // signing out ends the subscriptions
      pageSubscriptions.clear();
      for (const id of Object.keys(ui.open)) delete ui.open[id];
      clearSelection();
      detailSubscription = null;
      ui.detail = null;
    }
  });
});
