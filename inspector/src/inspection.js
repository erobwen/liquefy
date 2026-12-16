/**
 * The inspector's state in the browser, never shared: it lives in observable objects of the
 * store's world, and in subscriptions.
 *
 * - An **inspection** is one for each client store. It follows the store's session: whether it
 *   may inspect, where the inspector's explorer starts, what the server says of its classes. It
 *   holds the reference in the hand, which can be put anywhere in any explorer of the store, and
 *   the message of the last action. It makes the writes the components make.
 * - A **tree** is one for each explorer: which of its nodes are open, the subscription of each,
 *   and the index lists. A node is a place in the tree, named by its path from the start: the
 *   same object can be at several places, each open or closed of its own.
 *
 * A subscription is held by the component that shows the open node, and let go when it goes:
 * when the node is closed, when what is above it is closed, when the field that referred to it
 * is removed, by anyone, or when the explorer leaves the page. Overlapping subscriptions share
 * their objects (Fountain's selections, M2).
 */

import { INSPECT } from "./names.js";
import { defineInspectorClasses } from "./status.js";

const inspections = new WeakMap();
const registered = new WeakSet();

/**
 * Registers the inspector's own classes with a store, before it connects: the status object the
 * system page shows. Only for a store whose server has `mountInspector`: a client with a class
 * the server does not have is refused.
 */
export function registerInspector(store) {
  if (registered.has(store)) return store;
  registered.add(store);
  store.registerClasses(defineInspectorClasses(store));
  return store;
}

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

/** Whether a node's key is that of a node under another's, or the other's own. */
function isUnder(key, steps) {
  if (steps.length === 0) return true;
  const own = keyOf(steps);
  return key === own || key.startsWith(own.slice(0, -1) + ",");
}

export class Inspection {
  constructor(store) {
    this.store = store;
    const world = store.world;
    this.user = undefined;
    this.classes = new Map(); // class name → what the server says of it (inspectClasses)
    this.state = world.observable({
      session: null, // the session the start was asked of: a new one asks again
      start: null, // where the inspector's explorer starts: the root, for who may inspect; otherwise the session
      inspecting: false, // whether the session may inspect
      editing: false, // whether it may change what it inspects (mayEdit)
      validating: false, // whether it may validate the server (mayValidate)
      managing: false, // whether the session may manage users (mayCreateUsers)
      classesKnown: 0, // counts up when `classes` changes, for views to observe it
      held: null, // a reference in the hand, to put somewhere else
      message: null, // what the last action found, such as what keeps a removed object alive
    });
    // A repeater of its own, which no component's build owns: the inspection may be made first
    // where a component is built, and outlives it.
    this.stop = world.ensure(() => {
      const session = store.session;
      const user = session ? session.user : null;
      queueMicrotask(() => this.follow(session, user));
    }, { independent: true });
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
    let managing = false;
    let editing = false;
    let validating = false;
    const asked = (method, otherwise) => (typeof(session[method]) === "function" ? session[method]() : otherwise);
    try {
      [inspecting, managing, editing, validating] = await Promise.all([
        asked("mayInspect", false), asked("mayManageUsers", false), asked("mayEdit", false), asked("mayValidate", false),
      ]);
    } catch (error) {
      inspecting = false; // a session class that is not inspectable
      managing = false;
    }
    if (session !== this.store.session) return;
    this.state.managing = managing === true;
    if (inspecting) {
      const [root, classes] = await Promise.all([session.inspectRoot(), session.inspectClasses()]);
      if (session !== this.store.session) return;
      this.classes = new Map(classes.map((each) => [each.name, each]));
      this.store.world.transaction(() => {
        this.state.inspecting = true;
        this.state.editing = editing === true;
        this.state.validating = validating === true;
        this.state.classesKnown++;
        this.state.start = root;
      });
    } else {
      // Who may not inspect explores from their own session, as the application gives it.
      this.state.start = session;
    }
  }

  reset() {
    this.classes = new Map();
    this.store.world.transaction(() => {
      this.state.start = null;
      this.state.inspecting = false;
      this.state.managing = false;
      this.state.classesKnown++;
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
    return isLoaded(this.store, object);
  }

  /** Whether a node of this object can be opened: not one of a class no client reads. */
  canOpen(object) {
    const described = this.classOf(object);
    return described === null || !described.serverOnly;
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

  /**
   * The classes an object may be made of here: those this client has registered, but the
   * stack's own, and those the server says are indexes, server only or volatile, which are made
   * by the server. By name, sorted.
   */
  creatableClasses() {
    const model = this.store.model;
    this.state.classesKnown; // observed: what the server says of the classes
    const names = model.classesSignature().split(",").filter((entry) => entry !== "").map((entry) => entry.slice(0, entry.lastIndexOf(":")));
    return names.filter((name) => {
      if (/^(Fountain|Deepwell|Inspector)\./.test(name)) return false;
      const known = this.classes.get(name);
      if (known !== undefined && (known.index || known.serverOnly || known.volatile)) return false;
      const { Class } = model.findClass(name);
      return Class.presence !== true && Class.volatile !== true && Class.serverOnly !== true;
    }).sort();
  }

  /**
   * Makes an object of a class, by its constructor with no arguments, and adds it to a field
   * or an array: stored with the write, if the server lets the session create it (`canCreate`);
   * if not, the write is refused and the field says why. A constructor that throws without its
   * arguments makes nothing, and the message says so.
   */
  create(holder, field, name) {
    let object;
    try {
      const { Class } = this.store.model.findClass(name);
      this.store.world.transaction(() => { object = new Class(); });
    } catch (error) {
      this.state.message = "Could not make " + name + " without arguments: " + error.message;
      return null;
    }
    this.state.message = null;
    this.add(holder, field, object);
    return object;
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
  remove(holder, field) {
    const removed = holder[field];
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

  /*------------------------------------------------------------------
   *  The system page and the class inspector: asked of the server
   *-----------------------------------------------------------------*/

  /** The server's classes as a tree (inspectClassGraph): asked once for each session. */
  classGraph() {
    const session = this.store.session;
    if (this.graphAsked === undefined || this.graphAsked.session !== session) {
      this.graphAsked = { session, graph: session.inspectClassGraph() };
      this.graphAsked.graph.catch(() => { this.graphAsked = undefined; });
    }
    return this.graphAsked.graph;
  }

  /** The references between classes, in a sample of the stored records (inspectClassReferences): asked each time. */
  classReferences() {
    return this.store.session.inspectClassReferences();
  }

  /** The source of a class of the graph, or of one of its members: asked each time. */
  source(id, member = null, isStatic = false) {
    return this.store.session.inspectSource(id, member, isStatic);
  }

  /** A record as it is stored (inspectRecord). */
  record(id) {
    return this.store.session.inspectRecord(id);
  }

  /** What keeps the object of an identity alive (inspectWhyAlive): a path, or null. */
  whyAlive(id) {
    return this.store.session.inspectWhyAlive(id);
  }

  /** Puts a reference in the hand, to put elsewhere; with null, empties the hand. */
  hold(object) {
    this.state.held = object;
  }

  dismiss() {
    this.state.message = null;
  }
}

/** Whether a shared object's fields are here. One made on this side, and not shared yet, is. */
export function isLoaded(store, object) {
  if (object === null || object === undefined) return false;
  const sync = store.world.meta(object).sync;
  return sync === undefined || sync.loaded === "loaded";
}

/**
 * Which nodes of one explorer are open, and what they hold. Opening and closing is the view's;
 * holding is the components': each component that shows an open node attaches to it, and
 * detaches when it goes, and the node's subscription lasts while one is attached.
 */
export class ExplorerTree {
  constructor(inspection, start, readOnly = false) {
    this.inspection = inspection;
    this.readOnly = readOnly; // whether its nodes offer no change
    this.store = inspection.store;
    this.start = start;
    this.holds = new Map(); // node key → { object, subscription, count }
    this.lists = new Map(); // node key → { query, subscription }: an index's members, listed
    const world = this.store.world;
    this.state = world.observable({
      open: world.observable({ [keyOf([])]: true }), // node key → true, for each open node: the start is open
      listed: world.observable({}), // node key → the query of an index's members
    });
  }

  isOpen(steps) {
    return this.state.open[keyOf(steps)] === true;
  }

  open(steps) {
    this.state.open[keyOf(steps)] = true;
  }

  /** Closes a node, and the nodes under it: they are shown closed when it is opened again. */
  close(steps) {
    this.store.world.transaction(() => {
      for (const key of Object.keys(this.state.open)) if (isUnder(key, steps)) delete this.state.open[key];
    });
  }

  toggle(steps) {
    if (this.isOpen(steps)) this.close(steps);
    else this.open(steps);
  }

  /**
   * Whether an open node of this object needs a subscription of its own. An object of a class
   * does; a part that has arrived came with what it is a part of; the session is held already;
   * what has no identity is not the server's yet.
   */
  needsSubscription(object) {
    const store = this.store;
    if (store.model.identityOf(object) === undefined || object === store.session) return false;
    return !(this.inspection.isPart(object) && this.inspection.isLoaded(object));
  }

  /** A component shows the open node at `key`, of `object`: it is held while one does. */
  attach(key, object) {
    const held = this.holds.get(key);
    if (held !== undefined && held.object === object) {
      held.count++;
      return;
    }
    if (held !== undefined) this.letGo(key);
    const subscription = this.needsSubscription(object) ? this.store.subscribe(object, INSPECT) : null;
    this.holds.set(key, { object, subscription, count: 1 });
  }

  detach(key) {
    const held = this.holds.get(key);
    if (held === undefined) return;
    if (--held.count === 0) this.letGo(key);
  }

  letGo(key) {
    const held = this.holds.get(key);
    if (held.subscription !== null) held.subscription.release();
    this.holds.delete(key);
  }

  /** How many subscriptions the tree holds: for tests and tools. */
  get subscriptions() {
    let count = 0;
    for (const held of this.holds.values()) if (held.subscription !== null) count++;
    for (const listed of this.lists.values()) if (listed.subscription !== null) count++;
    return count;
  }

  /** Lists the members of an index, a page at a time: a live query of the server's. */
  async list(steps, index, limit = 50) {
    const key = keyOf(steps);
    if (this.lists.has(key)) return;
    this.lists.set(key, { query: null, subscription: null });
    let query;
    try {
      query = await this.store.session.inspectIndex(index, limit);
    } catch (error) {
      this.lists.delete(key);
      this.inspection.state.message = "Could not list the index: " + error.message;
      return;
    }
    if (!this.lists.has(key)) return; // let go of meanwhile
    this.lists.set(key, { query, subscription: this.store.subscribe(query, "query") });
    this.state.listed[key] = query;
  }

  unlist(steps) {
    const key = keyOf(steps);
    const listed = this.lists.get(key);
    if (listed === undefined) return;
    if (listed.subscription !== null) listed.subscription.release();
    this.lists.delete(key);
    if (this.state.listed[key] !== undefined) delete this.state.listed[key];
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
    const backwards = query.pageBefore !== null && query.pageBefore !== undefined;
    return {
      next: backwards ? true : query.more === true,
      previous: backwards ? query.more === true : query.pageAfter !== null && query.pageAfter !== undefined,
    };
  }

  /** Lets go of everything: the explorer has gone. */
  dispose() {
    for (const key of [...this.holds.keys()]) this.letGo(key);
    for (const key of [...this.lists.keys()]) this.unlist(JSON.parse(key));
  }
}

/** A sentence of what keeps an object alive, from a path that `inspectWhyAlive` gave. */
export function describeWhy(name, path) {
  if (path === null) return name + " is no longer kept by anything: the collector will reclaim it.";
  if (path.length > 0 && path[0].field === "$pins") return name + " is kept only by a subscription that holds it, perhaps this explorer's: it goes when that is let go.";
  const via = path.slice(0, -1).map((step, at) => "." + step.field + " (" + (path[at + 1].class || "Object") + " " + path[at + 1].id + ")").join("");
  return name + " is still kept: root" + via + ".";
}
