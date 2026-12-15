/**
 * What an explorer is looking at, for one client store: where it starts, which nodes are open,
 * the subscription of each, the lists of indexes, and the reference held in the hand. It is the
 * view's state, never shared: it lives in observable objects of the store's world, and in
 * subscriptions.
 *
 * A node is a place in the tree, named by its path from the start: the same object can be at
 * several places, each open or closed of its own. Each open node of an object of a class holds
 * one subscription, with the selector "inspect", which selects the object and its parts; closing
 * it releases that. Overlapping subscriptions share their objects (Fountain's selections, M2).
 */

import { INSPECT } from "./names.js";

const inspections = new WeakMap();

/** The inspection of a store: one for each store, made the first time it is asked for. */
export function inspectionOf(store) {
  let inspection = inspections.get(store);
  if (inspection === undefined) {
    inspection = new Inspection(store);
    inspections.set(store, inspection);
  }
  return inspection;
}

/** A step of a path: a field's name, an element's place, or the identity of an element or a listed member. */
export function fieldStep(name) {
  return "." + name;
}
export function elementStep(store, array, index) {
  const element = array[index];
  const id = store.model.isSynchronized(element) ? store.model.identityOf(element) : undefined;
  return id !== undefined ? "#" + id : "[" + index;
}
export function memberStep(store, member) {
  return "@" + store.model.identityOf(member);
}
export function keyOf(steps) {
  return JSON.stringify(steps);
}

export class Inspection {
  constructor(store) {
    this.store = store;
    const world = store.world;
    this.subscriptions = new Map(); // node key → its subscription
    this.lists = new Map(); // node key → { query, subscription }: an index's members, listed
    this.classes = new Map(); // class name → what the server says of it (inspectClasses)
    this.state = world.observable({
      session: null, // the session the start was asked of: a new one asks again
      start: null, // the object the tree starts from: the root, for who may inspect; otherwise the session
      inspecting: false, // whether the session may inspect
      classesKnown: 0, // counts up when `classes` changes, for views to observe it
      open: world.observable({}), // node key → true, for each open node
      listed: world.observable({}), // node key → the query of an index's members
      held: null, // a reference in the hand, to put somewhere else
      message: null, // what the last action found, such as what keeps a removed object alive
    });
    this.stop = world.ensure(() => {
      const session = store.session;
      const user = session ? session.user : null;
      // Asked once for each session and user: after a reconnect, or another sign-in, again.
      queueMicrotask(() => this.follow(session, user));
    });
  }

  /** Starts again for a session that changed, or was signed in as another user. */
  follow(session, user) {
    if (this.state.session === session && this.user === user) return;
    this.user = user;
    this.reset();
    this.state.session = session;
    if (session === null || user === null) return;
    this.begin(session);
  }

  async begin(session) {
    let inspecting = false;
    try {
      inspecting = typeof(session.mayInspect) === "function" && await session.mayInspect();
    } catch (error) {
      inspecting = false; // a session class that is not inspectable
    }
    if (session !== this.store.session) return;
    if (inspecting) {
      const [root, classes] = await Promise.all([session.inspectRoot(), session.inspectClasses()]);
      if (session !== this.store.session) return;
      this.classes = new Map(classes.map((each) => [each.name, each]));
      this.store.world.transaction(() => {
        this.state.inspecting = true;
        this.state.classesKnown++;
        this.state.start = root;
      });
    } else {
      // Who may not inspect explores from their own session, as the application gives it.
      this.state.start = session;
    }
    this.open([], this.state.start);
  }

  /** Releases every subscription and list, and closes every node. */
  reset() {
    for (const subscription of this.subscriptions.values()) subscription.release();
    this.subscriptions.clear();
    for (const { subscription } of this.lists.values()) subscription.release();
    this.lists.clear();
    this.store.world.transaction(() => {
      for (const key of Object.keys(this.state.open)) delete this.state.open[key];
      for (const key of Object.keys(this.state.listed)) delete this.state.listed[key];
      this.state.start = null;
      this.state.inspecting = false;
      this.state.held = null;
      this.state.message = null;
    });
  }

  /** The class name of an object, as the server has it. */
  classNameOf(object) {
    return this.store.classNameOf(object);
  }

  /** What the server says of an object's class, or null if it was not asked or does not say. */
  classOf(object) {
    return this.classes.get(this.classNameOf(object)) || null;
  }

  isPart(object) {
    const name = this.classNameOf(object);
    return name === "Object" || name === "Array";
  }

  isLoaded(object) {
    const sync = this.store.world.meta(object).sync;
    return sync === undefined || sync.loaded === "loaded";
  }

  /** Whether a node of this object can be opened: not one of a class no client reads. */
  canOpen(object) {
    const described = this.classOf(object);
    return described === null || !described.serverOnly;
  }

  isOpen(steps) {
    return this.state.open[keyOf(steps)] === true;
  }

  /**
   * Opens a node. An object of a class, and a part that has not arrived, is subscribed to; a
   * part that has arrived came with what it is a part of. The session itself is held already.
   */
  open(steps, object) {
    const key = keyOf(steps);
    this.state.open[key] = true;
    if (this.subscriptions.has(key) || this.store.model.identityOf(object) === undefined) return;
    if (object === this.store.session) return;
    if (this.isPart(object) && this.isLoaded(object)) return;
    this.subscriptions.set(key, this.store.subscribe(object, INSPECT));
  }

  /** Closes a node, and every node under it, and lets go of what they held. */
  close(steps) {
    const key = keyOf(steps);
    const prefix = key.slice(0, -1); // the steps' JSON without its closing bracket
    const under = (other) => other === key || other.startsWith(prefix + ",") || (steps.length === 0);
    for (const [other, subscription] of [...this.subscriptions]) {
      if (!under(other)) continue;
      subscription.release();
      this.subscriptions.delete(other);
    }
    for (const [other, { subscription }] of [...this.lists]) {
      if (!under(other)) continue;
      subscription.release();
      this.lists.delete(other);
      delete this.state.listed[other];
    }
    this.store.world.transaction(() => {
      for (const other of Object.keys(this.state.open)) if (under(other)) delete this.state.open[other];
    });
  }

  toggle(steps, object) {
    if (this.isOpen(steps)) this.close(steps);
    else this.open(steps, object);
  }

  /** Lists the members of an index, a page at a time: a live query of the server's. */
  async list(steps, index, limit = 50) {
    const key = keyOf(steps);
    if (this.lists.has(key)) return;
    const query = await this.store.session.inspectIndex(index, limit);
    if (this.lists.has(key) || !this.isOpen(steps)) return;
    const subscription = this.store.subscribe(query, "query");
    this.lists.set(key, { query, subscription });
    this.state.listed[key] = query;
  }

  unlist(steps) {
    const key = keyOf(steps);
    const listed = this.lists.get(key);
    if (listed === undefined) return;
    listed.subscription.release();
    this.lists.delete(key);
    delete this.state.listed[key];
    // The members' nodes, and what is open under them.
    const members = (steps.length === 0 ? "[" : key.slice(0, -1) + ",") + "\"@";
    for (const other of Object.keys(this.state.open)) {
      if (other.startsWith(members) && this.state.open[other]) this.close(JSON.parse(other));
    }
  }

  /** Turns a listed index's page forward or back: the server computes it again. */
  turn(query, forward) {
    this.store.world.transaction(() => {
      if (forward) {
        query.pageAfter = query.end;
        query.pageBefore = null;
      } else {
        query.pageBefore = query.start;
        query.pageAfter = null;
      }
    });
  }

  /** Whether a listed index has a page after the one shown, and one before. */
  pages(query) {
    return {
      next: query.pageBefore !== null && query.pageBefore !== undefined ? true : query.more === true,
      previous: query.pageBefore !== null && query.pageBefore !== undefined ? query.more === true : query.pageAfter !== null && query.pageAfter !== undefined,
    };
  }

  /*------------------------------------------------------------------
   *  Changing things: plain writes, which the server checks as any client's
   *-----------------------------------------------------------------*/

  /** Sets a field of an object, or an element of an array. */
  write(holder, field, value) {
    this.store.world.transaction(() => {
      if (Array.isArray(holder)) holder.splice(Number(field), 1, value);
      else holder[field] = value;
    });
  }

  /** Adds a field to an object, or an element at the end of an array. */
  add(holder, field, value) {
    this.store.world.transaction(() => {
      if (Array.isArray(holder)) holder.push(value);
      else holder[field] = value;
    });
  }

  /**
   * Removes a field of an object, or an element of an array: one write that takes a reference
   * out. Nothing is deleted. What was referred to goes, with what only it referred to, once the
   * collector finds that nothing else keeps it; the message says what does.
   */
  remove(holder, field, steps = null) {
    const removed = holder[field];
    if (steps !== null) this.close(steps);
    this.store.world.transaction(() => {
      if (Array.isArray(holder)) holder.splice(Number(field), 1);
      else delete holder[field];
    });
    if (this.store.model.isSynchronized(removed) && this.store.model.identityOf(removed) !== undefined && !this.isPart(removed)) {
      this.explain(removed);
    }
  }

  /** Says what keeps an object alive, in the message: asked of the server after what was written before. */
  async explain(object) {
    if (!this.state.inspecting) return null;
    const id = this.store.model.identityOf(object);
    const name = this.classNameOf(object) + " " + id;
    let path;
    try {
      path = await this.store.session.inspectWhyAlive(id);
    } catch (error) {
      this.state.message = "Could not ask what keeps " + name + ": " + error.message;
      return null;
    }
    this.state.message = describeWhy(name, path);
    return path;
  }

  /** Puts a reference in the hand, to put elsewhere; with null, empties the hand. */
  hold(object) {
    this.state.held = object;
  }

  dismiss() {
    this.state.message = null;
  }
}

/** A sentence of what keeps an object alive, from a path that `inspectWhyAlive` gave. */
export function describeWhy(name, path) {
  if (path === null) return name + " is no longer kept by anything: the collector will reclaim it.";
  if (path.length > 0 && path[0].field === "$pins") return name + " is kept only by a subscription that holds it, perhaps this explorer's: it goes when that is let go.";
  const via = path.slice(0, -1).map((step, at) => "." + step.field + " (" + (path[at + 1].class || "Object") + " " + path[at + 1].id + ")").join("");
  return name + " is still kept: root" + via + ".";
}
