/**
 * A load whose selector is a table of local rules (design section 3.7, whitepaper section 3.5):
 *
 *   const selectTree = { Node: (node, selection) => selection.add(node.left, node.right) };
 *
 * A rule says, for one object, which of the objects it refers to are selected along with it.
 * The engine here applies the rules transitively, in rounds: it runs the rule of every selected
 * object that is in memory, asks the store for all the objects they added that are not, in one
 * read, and goes on when they have arrived. A rule never waits, and neither does a property
 * read; only the load does.
 *
 * Each application of a rule is a Cascade repeater of its own, so a change to one object runs
 * the rule of that object only. What the selection then contains is found by following, from
 * the starting object, what the rules last gave: reachability over the selected references,
 * without running any rule again.
 *
 * Loads with the same table of rules share its applications: what a rule selects for an object
 * depends on the object, not on the load. A hundred clients subscribed to a library run the rule
 * of each new picture once, not a hundred times. Only a load's filter is its own, applied in a
 * repeater of its own for each object it meets.
 */

import { DataModelError } from "./values.js";

/** Thrown at a rule that reads into an object that is not in memory. The engine catches it. */
export class NotLoaded extends Error {
  constructor(id) {
    super("Object " + id + " is not loaded. A rule may add it to the selection, but not read it before it has arrived.");
    this.id = id;
  }
}

/** A selection: a Set whose add() takes any number of objects, and ignores null and undefined. */
export class Selection extends Set {
  add(...objects) {
    for (const object of objects) {
      if (object !== null && object !== undefined) super.add(object);
    }
    return this;
  }
}

/** Whether an object was stored, and has been reclaimed since: it has lost its identity. */
function isReclaimed(well, object) {
  if (well.model.identityOf(object) !== undefined) return false;
  const info = well.model.infoOf(object);
  return info !== undefined && info !== null && info.formerId !== undefined;
}

/** The application of a table of rules to one object, shared by the loads that use the table. */
class Application {
  constructor(well, rules, object) {
    this.well = well;
    this.rules = rules;
    this.object = object;
    this.loads = new Set();
    this.selects = [];
    this.needs = null;
    this.repeater = null;
    this.started = false;
    this.start();
  }

  start() {
    const well = this.well;
    const object = this.object;
    const rule = this.rules[well.model.classNameOf(object)];
    this.started = false;
    this.repeater = well.world.repeat("select", () => {
      const selection = new Selection();
      let needs = null;
      well.inRule++;
      try {
        // An object the collector has reclaimed gives nothing: it was unreachable, and what it
        // refers to may be gone. A load that grows a slice at a time can come to it afterwards,
        // from a slice before; found by the full-stack simulation, where the rule then read a
        // folder whose items no longer existed.
        if (rule && !isReclaimed(well, object)) rule(object, selection);
      } catch (error) {
        if (!(error instanceof NotLoaded)) throw error;
        needs = error.id;
      } finally {
        well.inRule--;
      }
      const before = { needs: this.needs, selects: this.selects };
      this.needs = needs;
      if (needs === null) {
        // A rule that was stopped keeps what it gave before, until it has run to its end.
        this.selects = [...selection].map((item) => {
          const id = well.stubIds.get(item);
          if (id !== undefined) return id;
          if (!well.model.isSynchronized(item)) throw new DataModelError("A rule selects synchronized objects only.");
          return item;
        });
      }
      // Not without recording: the repeaters of objects that join now must record what their
      // rules read. They are independent, so what they read is theirs, not this rule's.
      if (this.started) this.tell(before, null);
      this.started = true;
    }, { independent: true });
  }

  /** Applies the rule again from nothing: what stopped it has arrived. Tells the loads but one. */
  retry(except) {
    const before = { needs: this.needs, selects: this.selects };
    this.well.world.retractRepeater(this.repeater);
    this.start();
    this.tell(before, except);
  }

  /**
   * Tells the loads that use this application what it gives now, if that differs from before.
   * A rule that ran again and gives what it gave before changes nothing: a field that it read
   * changed, not what it selects. Most changes are of that kind, and walk nothing.
   */
  tell(before, except) {
    const same = before.needs === this.needs && before.selects.length === this.selects.length
      && before.selects.every((item, index) => item === this.selects[index]);
    if (same) return;
    for (const load of [...this.loads]) if (load !== except) load.applicationChanged(this.object, before, this);
  }
}

/** The application of a table of rules to an object, made if there is none, for a load. */
function applicationFor(well, rules, object, load) {
  let table = well.ruleTables.get(rules);
  if (table === undefined) well.ruleTables.set(rules, table = new Map());
  let application = table.get(object);
  if (application === undefined) table.set(object, application = new Application(well, rules, object));
  application.loads.add(load);
  return application;
}

/** A load no longer uses an application: when none does, it ends. */
function leaveApplication(well, application, load) {
  application.loads.delete(load);
  if (application.loads.size > 0) return;
  well.world.retractRepeater(application.repeater);
  const table = well.ruleTables.get(application.rules);
  if (table === undefined) return;
  table.delete(application.object);
  if (table.size === 0) well.ruleTables.delete(application.rules);
}

export class RuleLoad {
  constructor(well, start, rules, action, options = {}) {
    this.well = well;
    this.world = well.world;
    this.start = start;
    this.rules = rules;
    this.action = action;
    this.filter = options.filter || null;
    this.fixedFilter = options.fixedFilter || null; // the filter's answers that cannot change: true, false, or undefined
    this.onChange = options.onChange || null; // (joined, left), each an array, when the selection changes
    // Growing gradually (design section 3.7): `gradual.batch` objects walked a turn, and
    // `onProgress(handle)` after each turn but the first, and when the walk is complete.
    this.gradual = options.gradual && options.gradual.batch > 0 && well.wait === null ? options.gradual : null;
    this.onProgress = options.onProgress || null;
    this.growth = null;

    this.entries = new Map(); // object → { application, filter (a repeater), excluded, needs, started }
    this.held = new Set();
    this.arrivals = []; // keeps what a read made in memory until the selection holds it
    this.settling = false;
    this.fetching = false;
    this.dirty = false;
    this.acted = false;
    // How the selection is to be brought up to date: walked whole from the start (`full`), or
    // from what rules gave and took away since (`changes`: { source, added, lost }), or, while
    // it grows, from what they added (`additions`: { source, item }).
    this.full = true;
    this.because = null; // (diagnosis) why it is to be walked whole again: { why, object, needs }, told to well.onWholeWalk
    this.changes = [];
    this.additions = [];
    this.filterChanges = new Set(); // objects whose filter answers otherwise than when they were last walked
    // The selection as a graph, so that what leaves it is found without walking all of it: the
    // member each member was reached through (a spanning tree, null for the start), the members
    // whose parent each is, and, for each object, the members that select it.
    this.parents = new Map();
    this.children = new Map();
    this.referrers = new Map();

    this.handle = {
      selection: new Selection(),
      loaded: false, // false while objects the selection reaches are on their way
      selected: false, // whether the selection has been walked whole once: false while it grows
      released: false,
      release: () => this.release(),
    };
    if (this.gradual !== null) {
      this.full = false;
      this.growth = { queue: [start], next: 0, visited: new Set(), retryFilters: [], retryRules: [], parentOf: new Map([[start, null]]) };
      this.growStep(); // the first slice at once
      if (this.growth !== null) {
        well.growing.add(this);
        well.scheduleGrowth();
      }
    } else {
      this.settle();
    }
  }

  /**
   * One slice of a selection that grows gradually: up to `gradual.batch` objects more, walked
   * breadth first from where the last slice stopped, held as they are reached, and told to
   * `onChange` as joined. Growing only adds: what rules add meanwhile is walked in a later slice,
   * and what they take away waits for a whole walk once the selection is complete. Objects not in
   * memory are read at the end of a slice, together; the store answers at once, or a load does
   * not grow gradually.
   */
  growStep() {
    const growth = this.growth;
    if (growth === null || this.handle.released) return;
    const well = this.well;
    const walk = new Set(); // identities to walk once they have arrived
    const needed = new Set(); // identities that a rule or the filter needs, to be read only
    const want = (id, into) => {
      const object = well.inMemory(id);
      if (object !== undefined) return object;
      if (!well.gone.has(id)) into.add(id);
      return undefined;
    };
    const resolve = (item) => (typeof(item) === "string" ? want(item, walk) : item);
    const reach = (object, from) => {
      if (!growth.parentOf.has(object)) growth.parentOf.set(object, from);
      growth.queue.push(object);
    };
    const pending = new Map(); // identity being read → the member that selected it
    const follow = (from, item) => {
      if (typeof(item) === "string" && !pending.has(item)) pending.set(item, from);
      const selected = resolve(item);
      if (selected === undefined) return;
      this.link(from, selected);
      if (!this.held.has(selected)) reach(selected, from);
    };
    for (const { source, item } of this.additions) follow(source, item);
    this.additions = [];
    const joined = [];
    let walked = 0;
    while (growth.next < growth.queue.length && walked < this.gradual.batch) {
      const object = growth.queue[growth.next++];
      if (this.held.has(object) || growth.visited.has(object)) continue;
      walked++;
      if (isReclaimed(well, object)) {
        growth.visited.add(object); // gone: its record was reclaimed while the walk was under way
        continue;
      }
      const entry = this.entryFor(object);
      if (entry.excluded) {
        if (entry.needs !== null) {
          want(entry.needs, needed);
          growth.retryFilters.push(object); // decided again when what its filter reads has arrived
        } else {
          growth.visited.add(object);
        }
        continue;
      }
      growth.visited.add(object);
      const application = this.applicationOf(entry, object);
      if (application.needs !== null) {
        want(application.needs, needed);
        growth.retryRules.push(application);
      }
      this.held.add(object);
      this.setParent(object, growth.parentOf.get(object) ?? null);
      well.hold(object);
      joined.push(object);
      for (const item of application.selects) follow(object, item);
    }
    this.handle.selection = this.held;
    if (this.onChange !== null && joined.length > 0) this.onChange(joined, []);

    // What was not in memory is read together, and what a filter or a rule stopped at has arrived
    // then: it is applied again. A rule can stop again, at the next object it reads that is not in
    // memory, and what it gives can be missing too: read in turn, until nothing is. Only the rules
    // of this slice are applied again, so that it stays a slice (found by Webarch Studio, whose rule
    // reads several objects of each of thousands of items: the selection was walked whole, at once,
    // for each object that a rule stopped at after its first).
    const arrived = (id) => well.inMemory(id) !== undefined || well.gone.has(id);
    while (walk.size > 0 || needed.size > 0 || growth.retryFilters.length > 0 || growth.retryRules.length > 0) {
      const walking = [...walk];
      const ids = [...new Set([...walking, ...needed])];
      walk.clear();
      needed.clear();
      if (ids.length > 0) well.readMany(ids, (made) => { this.arrivals.push(...made); }); // at once: the store does not wait
      for (const id of walking) {
        const object = well.inMemory(id);
        if (object === undefined) continue;
        const from = pending.get(id) ?? null;
        if (from !== null) this.link(from, object);
        reach(object, from);
      }
      for (const object of growth.retryFilters.splice(0)) {
        const entry = this.entries.get(object);
        if (entry === undefined || entry.needs === null || !arrived(entry.needs)) continue;
        this.drop(object);
        growth.queue.push(object);
      }
      for (const application of growth.retryRules.splice(0)) {
        if (application.needs === null || !arrived(application.needs)) continue;
        application.retry(this);
        if (application.needs !== null) {
          want(application.needs, needed);
          if (needed.has(application.needs)) growth.retryRules.push(application);
          else this.whole("a rule stopped at what is gone, while the selection grew", application.object, application.needs); // a whole walk decides, once grown
        }
        for (const item of application.selects) follow(application.object, item);
      }
    }

    if (growth.next >= growth.queue.length && growth.retryFilters.length === 0 && growth.retryRules.length === 0 && this.additions.length === 0) {
      // Walked whole: what changed meanwhile is settled as any change is, and the action runs.
      this.growth = null;
      well.growing.delete(this);
      this.arrivals = [];
      this.handle.selected = true;
      this.settle();
    }
    if (this.onProgress !== null && (this.growth === null || growth.started)) this.onProgress(this.handle);
    growth.started = true;
  }

  /**
   * Brings the selection up to date with what the rules give. Returns when it is complete, or
   * when it waits for a read; the read's arrival continues it.
   */
  settle() {
    if (this.handle.released) return;
    // While it grows, what rules add is walked by the next slice; the rest waits for the end.
    if (this.growth !== null) return;
    if (this.settling || this.fetching) {
      this.dirty = true;
      return;
    }
    let complete = false;
    this.settling = true;
    try {
      for (;;) {
        this.dirty = false;
        const missing = this.full ? this.closeTold() : this.extend();
        if (missing.size > 0) {
          this.whole("objects selected were not in memory, and could not be read at once", null, missing.values().next().value); // what arrives is taken up by a whole walk
          this.handle.loaded = false;
          if (!this.fetch([...missing])) return; // waits
        } else if (!this.dirty) {
          complete = true;
          break;
        }
      }
    } finally {
      this.settling = false;
    }
    this.arrivals = [];
    this.handle.loaded = complete;
    if (complete) this.handle.selected = true;
    if (complete && !this.acted) {
      this.acted = true;
      // What the action reads is no rule's: it is not recorded by a rule that is running.
      if (this.action) this.world.withoutRecording(() => this.action(this.handle.selection));
    }
  }

  /** Marks the selection to be walked whole, and notes why, for whoever watches (well.onWholeWalk). */
  whole(why, object = null, needs = null) {
    if (!this.full || this.because === null) this.because = { why, object, needs };
    this.full = true;
  }

  /**
   * A whole walk, told to `well.onWholeWalk` if it is not the load's first: `{ why, object, needs,
   * rules, start, size, ms }` - why the selection was walked whole and not extended, the object
   * whose rule or filter it was and the identity it was stopped at, if any, the load's rules and
   * starting object, how many objects it held, and how long the walk took. A selection of tens
   * of thousands that is walked whole for each transaction holds the thread; this says which.
   */
  closeTold() {
    const because = this.because;
    this.because = null;
    const tell = because !== null && typeof(this.well.onWholeWalk) === "function";
    const began = tell ? performance.now() : 0;
    const size = this.held.size;
    const missing = this.close();
    if (tell) {
      try {
        this.well.onWholeWalk({ ...because, rules: this.rules, start: this.start, size, ms: performance.now() - began });
      } catch (error) {
        // What watches must not break the load.
      }
    }
    return missing;
  }

  /** Asks for the selection to be settled at the end of the transaction under way. */
  settleLater() {
    if (this.handle.released || this.growth !== null) return;
    if (this.settling || this.fetching) {
      this.dirty = true;
      return;
    }
    this.well.pendingSettles.add(this);
  }

  /**
   * Follows the selected references from the starting object, applying the rule to each object
   * met that has no application yet. Holds what is reached, lets go of what no longer is, and
   * returns the identities of the objects selected that are not in memory. From a store that does
   * not wait those are read as the walk comes to its end, together, and it goes on from the objects
   * that lacked them: walking all of it again for each read made a selection of tens of thousands,
   * whose rules stop several times, hold the thread for as many walks (found by Webarch Studio).
   */
  close() {
    this.full = false;
    this.changes = [];
    this.additions = [];
    this.filterChanges = new Set();
    this.parents = new Map();
    this.children = new Map();
    this.referrers = new Map();
    const well = this.well;
    const reached = new Selection();
    const visited = new Set();
    const missing = new Set();
    const want = (id) => {
      const object = well.inMemory(id);
      if (object !== undefined) return object;
      if (!well.gone.has(id)) {
        missing.add(id);
        lacks = true;
      }
      return undefined;
    };
    let lacks = false; // whether the object being walked lacks something not in memory
    const lacking = []; // the objects that do: walked again once it is read
    const arrived = (id) => id !== null && (well.inMemory(id) !== undefined || well.gone.has(id));
    // Breadth first, so that what is reached is in the order of its distance from the start: the
    // outline of a structure before its details, which is the order a large selection is
    // delivered in (Fountain, whitepaper 8.18).
    const queue = [this.start];
    const parentOf = new Map([[this.start, null]]);
    const walkOne = (object) => {
      if (visited.has(object)) return;
      visited.add(object);
      if (isReclaimed(well, object)) return; // gone, though something in memory still refers to it
      let entry = this.entryFor(object);
      if (arrived(entry.needs)) {
        // What stopped the filter has arrived: apply it again.
        this.drop(object);
        entry = this.entryFor(object);
      }
      if (entry.excluded) {
        if (entry.needs !== null) want(entry.needs);
        return;
      }
      const application = this.applicationOf(entry, object);
      // What stopped the rule has arrived: apply it again.
      if (arrived(application.needs)) application.retry(this);
      reached.add(object);
      this.setParent(object, parentOf.get(object) ?? null);
      if (application.needs !== null) want(application.needs);
      for (const item of application.selects) {
        const selected = typeof(item) === "string" ? want(item) : item;
        if (selected === undefined) continue;
        this.link(object, selected);
        if (!parentOf.has(selected)) parentOf.set(selected, object);
        queue.push(selected);
      }
    };
    for (let next = 0; ; next++) {
      if (next === queue.length) {
        // Walked as far as memory goes: what is missing read, and walked on from what lacked it.
        if (missing.size === 0 || well.wait !== null) break;
        const ids = [...missing];
        missing.clear();
        well.readMany(ids, (made) => { this.arrivals.push(...made); });
        for (const object of lacking.splice(0)) {
          visited.delete(object);
          queue.push(object);
        }
      }
      lacks = false;
      walkOne(queue[next]);
      if (lacks) lacking.push(queue[next]);
    }

    const joined = [];
    const left = [];
    for (const object of reached) {
      if (this.held.has(object)) continue;
      well.hold(object);
      joined.push(object);
    }
    for (const object of this.held) {
      if (reached.has(object)) continue;
      well.release(object);
      left.push(object);
    }
    for (const object of [...this.entries.keys()]) if (!visited.has(object)) this.drop(object);
    this.held = reached;
    this.handle.selection = reached;
    if (this.onChange !== null && (joined.length > 0 || left.length > 0)) this.onChange(joined, left);
    return missing;
  }

  /**
   * Brings the selection up to date from what rules that ran again gave and took away, without
   * walking all of it: what they added is walked, and what they took away is pruned (prune()). A
   * transaction that adds a page to a library of thousands of pictures walks the page, and one
   * that removes a page's pictures looks at those pictures and what hangs from them. Rules
   * stopped, filters that changed, and objects that are not in memory take the whole walk of
   * close(). Returns the identities selected that are not in memory.
   */
  extend() {
    const well = this.well;
    const missing = new Set();
    const want = (id) => {
      const object = well.inMemory(id);
      if (object !== undefined) return object;
      if (!well.gone.has(id)) missing.add(id);
      return undefined;
    };
    // What a member selects that is not in memory is read, by a store that does not wait, and
    // walked from that member, without the whole walk that a read otherwise leads to: a
    // transaction whose rules add a thousand objects, one settling at a time, would walk the
    // selection a thousand times.
    let unread = []; // { source, id }
    const selectedBy = (source, item) => {
      if (typeof(item) !== "string") return item;
      const object = well.inMemory(item);
      if (object !== undefined) return object;
      if (!well.gone.has(item)) unread.push({ source, id: item });
      return undefined;
    };
    const queue = [];
    const parentOf = new Map();
    const lostFromParent = new Set();
    const reach = (source, object) => {
      this.link(source, object);
      if (this.held.has(object)) return;
      if (!parentOf.has(object)) parentOf.set(object, source);
      queue.push(object);
    };
    // In the order they were made: a change may give back what an earlier one took away.
    for (const { source, added, lost } of this.changes) {
      if (!this.held.has(source)) continue;
      for (const item of added) {
        const object = selectedBy(source, item);
        if (object !== undefined) reach(source, object);
      }
      for (const item of lost) {
        const object = typeof(item) === "string" ? well.inMemory(item) : item;
        if (object === undefined) continue;
        this.unlink(source, object);
        if (this.parents.get(object) === source) lostFromParent.add(object);
        this.forgetUnselected(object);
      }
    }
    this.changes = [];
    for (const { source, item } of this.additions) {
      const object = selectedBy(source, item);
      if (object !== undefined) reach(source, object);
    }
    this.additions = [];
    // Filters that answer otherwise now: a member that is excluded leaves, with what only it
    // selects; an object that is let through joins, if a member selects it.
    const excludedNow = new Set();
    for (const object of this.filterChanges) {
      const entry = this.entries.get(object);
      if (entry === undefined) continue;
      if (entry.excluded) {
        if (this.held.has(object)) excludedNow.add(object);
      } else if (!this.held.has(object)) {
        if (object === this.start) {
          parentOf.set(object, null);
          queue.push(object);
          continue;
        }
        for (const referrer of this.referrers.get(object) || []) {
          if (!this.held.has(referrer)) continue;
          if (!parentOf.has(object)) parentOf.set(object, referrer);
          queue.push(object);
          break;
        }
      }
    }
    this.filterChanges = new Set();
    const joined = [];
    const visited = new Set();
    let next = 0;
    for (;;) {
      for (; next < queue.length; next++) {
        const object = queue[next];
        if (this.held.has(object) || visited.has(object)) continue;
        visited.add(object);
        if (isReclaimed(well, object)) continue; // gone, though something in memory still refers to it
        const entry = this.entryFor(object);
        if (entry.excluded) {
          if (entry.needs !== null) want(entry.needs);
          continue;
        }
        const application = this.applicationOf(entry, object);
        if (application.needs !== null) want(application.needs);
        this.held.add(object);
        this.setParent(object, parentOf.get(object) ?? null);
        well.hold(object);
        joined.push(object);
        for (const item of application.selects) {
          const selected = selectedBy(object, item);
          if (selected !== undefined) reach(object, selected);
        }
      }
      if (unread.length === 0) break;
      const batch = unread;
      unread = [];
      // A store that waits, and what a rule or a filter was stopped at, take the whole walk.
      let made = null;
      if (well.wait === null && missing.size === 0) well.readMany([...new Set(batch.map(({ id }) => id))], (arrived) => { made = arrived; });
      if (made === null) {
        for (const { id } of batch) missing.add(id);
        break;
      }
      this.arrivals.push(...made);
      for (const { source, id } of batch) {
        const object = well.inMemory(id);
        // A member that selected it may have left the queue's reach only by leaving, below.
        if (object !== undefined) reach(source, object);
      }
    }
    const left = this.prune(lostFromParent, excludedNow);
    this.handle.selection = this.held;
    // What joined and left again in the same settling is told as neither.
    const gone = new Set(left);
    const came = new Set(joined);
    const told = { joined: joined.filter((object) => !gone.has(object)), left: left.filter((object) => !came.has(object)) };
    if (this.onChange !== null && (told.joined.length > 0 || told.left.length > 0)) this.onChange(told.joined, told.left);
    return missing;
  }

  /**
   * What leaves when members are no longer selected by their parents in the spanning tree: of the
   * subtrees below them, everything that a member outside the subtrees still selects stays, with
   * what that selects in turn; the rest leaves. The cost is that of the subtrees, not of the
   * selection, and a cycle that nothing outside selects leaves whole. Returns what left.
   */
  prune(roots, excluded = new Set()) {
    const subtree = new Set();
    const stack = [];
    // A member that its filter excludes now leaves, whoever selects it, and so does not anchor
    // what is below it; what selects it keeps its entry, whose filter may let it through again.
    const isExcluded = (object) => this.entries.get(object)?.excluded === true;
    for (const object of excluded) {
      if (!this.held.has(object) || !isExcluded(object) || subtree.has(object)) continue;
      subtree.add(object);
      stack.push(object);
    }
    for (const root of roots) {
      if (!this.held.has(root)) continue;
      const parent = this.parents.get(root);
      // Selected again by its parent in a later change: nothing to do.
      if (parent !== null && parent !== undefined && this.held.has(parent) && this.referrers.get(root)?.has(parent)) continue;
      if (!subtree.has(root)) {
        subtree.add(root);
        stack.push(root);
      }
    }
    while (stack.length > 0) {
      const object = stack.pop();
      for (const child of this.children.get(object) || []) {
        if (this.held.has(child) && !subtree.has(child)) {
          subtree.add(child);
          stack.push(child);
        }
      }
    }
    if (subtree.size === 0) return [];
    // Anchored from outside, and what the anchored select within the subtrees.
    const kept = new Set();
    const queue = [];
    for (const object of subtree) {
      if (isExcluded(object)) continue;
      for (const referrer of this.referrers.get(object) || []) {
        if (!this.held.has(referrer) || subtree.has(referrer)) continue;
        this.setParent(object, referrer);
        kept.add(object);
        queue.push(object);
        break;
      }
    }
    for (let next = 0; next < queue.length; next++) {
      const object = queue[next];
      const application = this.entries.get(object)?.application;
      if (!application) continue;
      for (const item of application.selects) {
        const selected = typeof(item) === "string" ? this.well.inMemory(item) : item;
        if (selected === undefined || !subtree.has(selected) || kept.has(selected) || isExcluded(selected)) continue;
        this.setParent(selected, object);
        kept.add(selected);
        queue.push(selected);
      }
    }
    const left = [];
    for (const object of subtree) {
      if (kept.has(object)) continue;
      this.leave(object);
      left.push(object);
    }
    return left;
  }

  /** A member leaves the selection: let go of, and taken out of the graph. */
  leave(object) {
    this.held.delete(object);
    this.well.release(object);
    const entry = this.entries.get(object);
    const application = entry?.application;
    if (application) {
      for (const item of application.selects) {
        const selected = typeof(item) === "string" ? this.well.inMemory(item) : item;
        if (selected === undefined) continue;
        this.unlink(object, selected);
        this.forgetUnselected(selected);
      }
    }
    const parent = this.parents.get(object);
    if (parent !== null && parent !== undefined) this.children.get(parent)?.delete(object);
    this.parents.delete(object);
    this.children.delete(object);
    if (entry !== undefined && entry.excluded && (object === this.start || this.referrers.has(object))) {
      // Excluded by its filter, and selected still: the filter is watched, the rule is not.
      if (application) leaveApplication(this.well, application, this);
      entry.application = null;
    } else {
      this.drop(object);
    }
  }

  /** An object that is not a member, and that no member selects any longer: its filter is no longer watched. */
  forgetUnselected(object) {
    if (this.held.has(object) || this.referrers.has(object) || object === this.start) return;
    this.drop(object);
  }

  setParent(object, parent) {
    const before = this.parents.get(object);
    if (before === parent) return;
    if (before !== null && before !== undefined) this.children.get(before)?.delete(object);
    this.parents.set(object, parent);
    if (parent === null) return;
    let children = this.children.get(parent);
    if (children === undefined) this.children.set(parent, children = new Set());
    children.add(object);
  }

  /** A member selects an object (it is a referrer of it, in the selection's graph). */
  link(source, object) {
    let referrers = this.referrers.get(object);
    if (referrers === undefined) this.referrers.set(object, referrers = new Set());
    referrers.add(source);
  }

  unlink(source, object) {
    const referrers = this.referrers.get(object);
    if (referrers === undefined) return;
    referrers.delete(source);
    if (referrers.size === 0) this.referrers.delete(object);
  }

  /**
   * What this load has of one object, made when the object is first met: whether its filter
   * excludes the object, applied in a repeater of its own, and the application of the rules,
   * shared with other loads, once the object is not excluded.
   */
  entryFor(object) {
    let entry = this.entries.get(object);
    if (entry !== undefined) return entry;
    const well = this.well;
    entry = { application: null, filter: null, excluded: false, needs: null, started: false };
    this.entries.set(object, entry);
    if (this.filter === null) return entry;
    if (this.fixedFilter !== null) {
      // An answer that cannot change while the load lasts needs no repeater: most objects, in
      // most applications, are decided by their class, or by who the user is.
      let fixed;
      well.inRule++;
      try {
        fixed = this.world.withoutRecording(() => this.fixedFilter(object));
      } catch (error) {
        if (!(error instanceof NotLoaded)) throw error;
        fixed = undefined;
      } finally {
        well.inRule--;
      }
      if (fixed === true || fixed === false) {
        entry.excluded = !fixed;
        entry.started = true;
        return entry;
      }
    }
    entry.filter = this.world.repeat("filter", () => {
      let excluded;
      let needs = null;
      well.inRule++;
      try {
        excluded = !this.filter(object);
      } catch (error) {
        if (!(error instanceof NotLoaded)) throw error;
        // Until what the filter reads has arrived, the object is not selected.
        excluded = true;
        needs = error.id;
      } finally {
        well.inRule--;
      }
      const changed = excluded !== entry.excluded || needs !== entry.needs;
      const stopped = needs !== null || entry.needs !== null;
      entry.excluded = excluded;
      entry.needs = needs;
      if (entry.started && changed) {
        // An answer that changed is taken up from that object, as what a rule gives and takes
        // away is (extend()). A filter that was stopped, or is now, and one that changes while
        // the selection grows, take a whole walk.
        if (stopped || this.growth !== null) this.whole(stopped ? "a filter was stopped at what is not in memory, or ran to its end" : "a filter changed while the selection grew", object, needs ?? null);
        else this.filterChanges.add(object);
        this.settleLater();
      }
      entry.started = true;
    }, { independent: true });
    return entry;
  }

  /** The shared application of the rules to an object, for this load. */
  applicationOf(entry, object) {
    if (entry.application === null) entry.application = applicationFor(this.well, this.rules, object, this);
    return entry.application;
  }

  /**
   * An application this load uses gives something else now. The selection is settled once, at
   * the end of the transaction under way, however many rules ran again in it: a transaction
   * that changes a hundred objects walks the selection once, not a hundred times (Well.flush).
   * If the rule only selects more, for an object the selection holds, the selection is extended
   * from what was added; anything else takes a walk of all of it.
   */
  applicationChanged(object, before, application) {
    // What an object outside the selection selects is not followed: it changes nothing.
    if (!this.held.has(object)) return;
    // An object selected before it was in memory was selected by its identity: compared as the
    // object it is now, so that the same object is neither lost nor added.
    const same = (item) => (typeof(item) === "string" ? this.well.inMemory(item) ?? item : item);
    const beforeItems = before.selects.map(same);
    const afterItems = application.selects.map(same);
    const had = new Set(beforeItems);
    const has = new Set(afterItems);
    const added = afterItems.filter((item) => !had.has(item));
    const lost = beforeItems.filter((item) => !has.has(item));
    if (before.needs !== application.needs) {
      // A rule stopped, or ran to its end: walked whole
      this.whole(application.needs !== null ? "a rule was stopped at what is not in memory" : "a rule that was stopped ran to its end", object, application.needs ?? before.needs);
    } else if (this.growth !== null) {
      // While it grows, what is added is walked by a later slice; what is taken away waits for
      // a whole walk once it is complete.
      for (const item of added) this.additions.push({ source: object, item });
      if (lost.length > 0) this.whole("a rule took something away while the selection grew", object);
    } else {
      this.changes.push({ source: object, added, lost });
    }
    this.settleLater();
  }

  drop(object) {
    const entry = this.entries.get(object);
    if (entry === undefined) return;
    this.entries.delete(object);
    if (entry.filter !== null) this.world.retractRepeater(entry.filter);
    if (entry.application !== null) leaveApplication(this.well, entry.application, this);
  }

  /** Asks for a round of objects. True if they arrived at once. */
  fetch(ids) {
    let arrived = false;
    let returned = false;
    this.fetching = true;
    this.well.readMany(ids, (made) => {
      this.fetching = false;
      this.arrivals.push(...made);
      arrived = true;
      if (returned && !this.handle.released) {
        this.settle();
        this.well.writePins();
      }
    });
    returned = true;
    return arrived;
  }

  release() {
    if (this.handle.released) return;
    this.handle.released = true;
    if (this.growth !== null) {
      this.growth = null;
      this.well.growing.delete(this);
    }
    for (const object of [...this.entries.keys()]) this.drop(object);
    for (const object of this.held) this.well.release(object);
    const left = [...this.held];
    this.held = new Set();
    this.parents = new Map();
    this.children = new Map();
    this.referrers = new Map();
    this.changes = [];
    this.filterChanges = new Set();
    if (this.onChange !== null && left.length > 0) this.onChange([], left);
    this.arrivals = [];
    this.handle.selection = new Selection();
    this.handle.loaded = false;
    this.well.writePins();
  }
}
