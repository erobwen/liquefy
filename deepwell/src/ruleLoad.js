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
        if (rule) rule(object, selection);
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
    // How the selection is to be brought up to date: walked whole from the start (`full`), or,
    // when rules have only selected more since, extended from what they added (`additions`).
    this.full = true;
    this.additions = [];

    this.handle = {
      selection: new Selection(),
      loaded: false, // false while objects the selection reaches are on their way
      selected: false, // whether the selection has been walked whole once: false while it grows
      released: false,
      release: () => this.release(),
    };
    if (this.gradual !== null) {
      this.full = false;
      this.growth = { queue: [start], next: 0, visited: new Set(), retryFilters: [], retryRules: [] };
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
    for (const item of this.additions) {
      const object = resolve(item);
      if (object !== undefined) growth.queue.push(object);
    }
    this.additions = [];
    const joined = [];
    let walked = 0;
    while (growth.next < growth.queue.length && walked < this.gradual.batch) {
      const object = growth.queue[growth.next++];
      if (this.held.has(object) || growth.visited.has(object)) continue;
      walked++;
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
      well.hold(object);
      joined.push(object);
      for (const item of application.selects) {
        const selected = resolve(item);
        if (selected !== undefined && !this.held.has(selected)) growth.queue.push(selected);
      }
    }
    this.handle.selection = this.held;
    if (this.onChange !== null && joined.length > 0) this.onChange(joined, []);

    if (walk.size > 0 || needed.size > 0) {
      let made = [];
      well.readMany([...walk, ...needed], (arrived) => { made = arrived; }); // at once: the store does not wait
      this.arrivals.push(...made);
      for (const id of walk) {
        const object = well.inMemory(id);
        if (object !== undefined) growth.queue.push(object);
      }
    }
    // What stopped a filter or a rule may have arrived: it is applied again.
    const arrived = (id) => well.inMemory(id) !== undefined || well.gone.has(id);
    for (const object of growth.retryFilters.splice(0)) {
      const entry = this.entries.get(object);
      if (entry === undefined || entry.needs === null || !arrived(entry.needs)) continue;
      this.drop(object);
      growth.queue.push(object);
    }
    for (const application of growth.retryRules.splice(0)) {
      if (application.needs === null || !arrived(application.needs)) continue;
      application.retry(this);
      for (const item of application.selects) {
        const selected = resolve(item);
        if (selected !== undefined && !this.held.has(selected)) growth.queue.push(selected);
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
        const missing = this.full ? this.close() : this.extend();
        if (missing.size > 0) {
          this.full = true; // what arrives is taken up by a whole walk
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
   * returns the identities of the objects selected that are not in memory.
   */
  close() {
    this.full = false;
    this.additions = [];
    const well = this.well;
    const reached = new Selection();
    const visited = new Set();
    const missing = new Set();
    const want = (id) => {
      const object = well.inMemory(id);
      if (object !== undefined) return object;
      if (!well.gone.has(id)) missing.add(id);
      return undefined;
    };
    const arrived = (id) => id !== null && (well.inMemory(id) !== undefined || well.gone.has(id));
    // Breadth first, so that what is reached is in the order of its distance from the start: the
    // outline of a structure before its details, which is the order a large selection is
    // delivered in (Fountain, whitepaper 8.18).
    const queue = [this.start];
    for (let next = 0; next < queue.length; next++) {
      const object = queue[next];
      if (visited.has(object)) continue;
      visited.add(object);
      let entry = this.entryFor(object);
      if (arrived(entry.needs)) {
        // What stopped the filter has arrived: apply it again.
        this.drop(object);
        entry = this.entryFor(object);
      }
      if (entry.excluded) {
        if (entry.needs !== null) want(entry.needs);
        continue;
      }
      const application = this.applicationOf(entry, object);
      // What stopped the rule has arrived: apply it again.
      if (arrived(application.needs)) application.retry(this);
      reached.add(object);
      if (application.needs !== null) want(application.needs);
      for (const item of application.selects) {
        const selected = typeof(item) === "string" ? want(item) : item;
        if (selected !== undefined) queue.push(selected);
      }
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
   * Extends the selection from what rules that ran again have added, when they removed nothing:
   * then nothing can leave, and only what is new needs to be walked, not the whole selection
   * again. A transaction that adds a page to a library of thousands of pictures walks the page.
   * Removals, and rules stopped or excluded, take the whole walk of close(), which alone can tell
   * what is no longer reached. Returns the identities selected that are not in memory.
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
    const queue = [];
    for (const item of this.additions) {
      const object = typeof(item) === "string" ? want(item) : item;
      if (object !== undefined) queue.push(object);
    }
    this.additions = [];
    const joined = [];
    const visited = new Set();
    for (let next = 0; next < queue.length; next++) {
      const object = queue[next];
      if (this.held.has(object) || visited.has(object)) continue;
      visited.add(object);
      const entry = this.entryFor(object);
      if (entry.excluded) {
        if (entry.needs !== null) want(entry.needs);
        continue;
      }
      const application = this.applicationOf(entry, object);
      if (application.needs !== null) want(application.needs);
      this.held.add(object);
      well.hold(object);
      joined.push(object);
      for (const item of application.selects) {
        const selected = typeof(item) === "string" ? want(item) : item;
        if (selected !== undefined && !this.held.has(selected)) queue.push(selected);
      }
    }
    this.handle.selection = this.held;
    if (this.onChange !== null && joined.length > 0) this.onChange(joined, []);
    return missing;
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
      entry.excluded = excluded;
      entry.needs = needs;
      if (entry.started && changed) {
        this.full = true;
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
    const kept = new Set(application.selects);
    const added = this.held.has(object) && before.needs === application.needs && before.selects.every((item) => kept.has(item));
    if (added) {
      const had = new Set(before.selects);
      for (const item of application.selects) if (!had.has(item)) this.additions.push(item);
    } else {
      this.full = true;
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
    if (this.onChange !== null && left.length > 0) this.onChange([], left);
    this.arrivals = [];
    this.handle.selection = new Selection();
    this.handle.loaded = false;
    this.well.writePins();
  }
}
