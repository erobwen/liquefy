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
import { inspectionOf, registerInspector } from "@liquefy/inspector";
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
// The inspector's classes, which the server has since it mounts the inspector: before connecting.
registerInspector(store);

export const transport = connectWebSocket(store, (location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/fountain");

/**
 * The inspector's view of this store: it asks the session whether it may inspect, and for the
 * super user starts from the persistent root. `inspection.state.inspecting` gives the Inspect tab.
 */
export const inspection = inspectionOf(store);

/**
 * What only this page knows: which tab is shown, which pictures are selected in the explorer,
 * which original the Convert tab shows and which node of its tree is picked, the format and
 * operation chosen for converting, and what is searched for. Never shared, never stored.
 */
export const TABS = ["explore", "batch", "convert"];
export const ui = observable({
  tab: "explore",
  inspect: "objects", // the page of the Inspect tab: "objects", "system", "classes", "users" or "validation"

  selected: observable({}), // a picture's local id → the picture
  root: null, // the original whose conversions the Convert tab shows
  node: null, // the node picked in its tree: the original, or something converted from it
  format: "ppm",
  operation: "gray",
  path: [], // the explorer's path: the tags that every picture shown has
  searchText: "", // what is typed in the search box: how the names of those shown begin
  tagText: "", // what is typed in the path bar, to find a tag to add
  thumbnails: false, // whether the originals are shown with their thumbnails, and so held with them
  tags: null, // the tags there are, each with its count: a live query
  batches: null, // the batch conversions, the last first: a live query
  batch: null, // the batch picked in the Batch convert tab
  query: null, // the pictures shown: a live query, of the path and the search (Fountain's queries.md)
  page: 1, // which page of it, as counted here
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

// The original the Convert tab shows is subscribed to with everything converted from it.
let rootSubscription = null;

/** Opens the Convert tab with an original as the root of its tree; with null, empties it. */
export function openConvert(picture) {
  if (picture !== ui.root) {
    if (rootSubscription !== null) rootSubscription.release();
    rootSubscription = picture === null ? null : store.subscribe(picture, "node");
    ui.root = picture;
    ui.node = picture;
  }
  if (picture !== null) ui.tab = "convert";
}

/** Whether a node is still in the tree of the original shown: it is not once it is removed. */
export function inTree(node) {
  if (node === ui.root) return true;
  const source = node.source;
  return !!source && store.world.meta(source).sync.loaded === "loaded" && source.conversions.includes(node) && inTree(source);
}

export function toggleSelected(node) {
  const id = idOf(node);
  if (ui.selected[id]) delete ui.selected[id];
  else ui.selected[id] = node;
}

/** Selects one picture, and no other. */
export function selectOnly(node) {
  clearSelection();
  ui.selected[idOf(node)] = node;
}

export function selectedNodes() {
  return Object.values(ui.selected);
}

export function clearSelection() {
  for (const id of Object.keys(ui.selected)) delete ui.selected[id];
}

/** Shows another path: the pictures that have every tag of it. */
export function setPath(path) {
  ui.path = [...new Set(path)];
  ui.tagText = "";
  clearSelection();
  show(ui.searchText);
}

/** Calls a session method with the selected nodes, and clears the selection. */
export function withSelected(method, ...first) {
  const nodes = selectedNodes();
  clearSelection();
  if (nodes.length === 0) return Promise.resolve(0);
  return store.session[method](...first, ...nodes);
}

// The pictures shown: a live query on the server, of the pictures that have every tag of the
// path, and are named what is typed, a hundred at a time, subscribed to while it is shown.
// The client holds the page it shows, and nothing more. Each change of the text asks for a new
// query, and lets the last go; a page is a write of its cursors, which the server answers by
// computing it again.
let shownSubscription = null;
let shownSession = null; // the session the query belongs to: a new one, after reconnecting, needs a new query
let shownCount = 0;
let searchTimer = null;

/** Searches for what is typed, a moment after the typing stops. */
export function typeSearch(text) {
  ui.searchText = text;
  if (searchTimer !== null) clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    searchTimer = null;
    show(text);
  }, 150);
}

/** Shows the first page of the path's pictures named `text`, or of all of them if it is empty. */
export async function show(text) {
  const count = ++shownCount;
  if (shownSubscription !== null) shownSubscription.release(); // the server stops the query
  shownSubscription = null;
  const session = store.session;
  shownSession = session;
  if (session === null || session.user === null) {
    ui.query = null;
    return;
  }
  const query = await session.explore(Object.freeze([...ui.path]), text);
  const subscription = store.subscribe(query, ui.thumbnails ? "pictures" : "list");
  if (count !== shownCount) {
    subscription.release(); // a later search came first
    return;
  }
  shownSubscription = subscription;
  ui.query = query;
  ui.page = 1;
}

/**
 * Shows the originals with their thumbnails, or as a list without. With them, the page shown is
 * subscribed to with its thumbnails, and the thumbnailer, a worker client on the server, is asked
 * to make those that are missing: they arrive as it makes them. Without, the page is held
 * without its thumbnails again.
 */
export function viewThumbnails(on) {
  if (ui.thumbnails === on) return;
  ui.thumbnails = on;
  if (ui.query !== null && shownSubscription !== null) {
    const previous = shownSubscription;
    shownSubscription = store.subscribe(ui.query, on ? "pictures" : "list"); // first, so that the page is held throughout
    previous.release();
  }
  if (on && store.session !== null && store.session.user !== null) store.session.makeThumbnails();
}

/** Whether there is a page after the one shown, and one before. */
export function pageTurns(query) {
  return {
    next: query.pageBefore !== null ? true : query.more,
    previous: query.pageBefore !== null ? query.more : query.pageAfter !== null,
  };
}

/** Shows the next page, or the one before: the server computes it again. */
export function turnPage(forward) {
  const query = ui.query;
  if (query === null) return;
  ui.page = Math.max(1, ui.page + (forward ? 1 : -1));
  store.world.transaction(() => {
    if (forward) {
      query.pageAfter = query.end;
      query.pageBefore = null;
    } else {
      query.pageBefore = query.start;
      query.pageAfter = null;
    }
  });
}

// Once signed in: subscribe to the library, once, and show its first page. Done after the
// repeater, since it writes.
let subscribed = null;
let tagsSubscription = null;
let batchesSubscription = null;

/** Asks for the tags and the batches, and subscribes to them: again after reconnecting, as for the pictures. */
async function showTags(session) {
  const [tags, batches] = await Promise.all([session.tags(), session.batches()]);
  if (session !== store.session || session.user === null) return;
  if (tagsSubscription !== null) tagsSubscription.release();
  if (batchesSubscription !== null) batchesSubscription.release();
  tagsSubscription = store.subscribe(tags, "tags");
  batchesSubscription = store.subscribe(batches, "batches");
  ui.tags = tags;
  ui.batches = batches;
}

ensure(() => {
  const session = store.session;
  const user = session ? session.user : null;
  const home = session ? session.home : null;
  queueMicrotask(() => {
    if (user && home && subscribed === null) subscribed = store.subscribe(home, "library");
    // A query does not outlive its connection (queries.md Q8): after reconnecting, ask again.
    if (user && home && session !== shownSession) {
      show(ui.searchText);
      showTags(session);
    }
    if (!user && subscribed !== null) {
      subscribed = null; // signing out ends the subscriptions
      clearSelection();
      rootSubscription = null;
      ui.root = null;
      ui.node = null;
      ui.tab = "explore";
      shownSubscription = null;
      shownSession = null;
      ui.query = null;
      ui.searchText = "";
      tagsSubscription = null;
      ui.tags = null;
      batchesSubscription = null;
      ui.batches = null;
      ui.batch = null;
      ui.path = [];
      ui.tagText = "";
      ui.thumbnails = false;
    }
  });
});
