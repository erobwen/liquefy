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

export class RuleLoad {
  constructor(well, start, rules, action, options = {}) {
    this.well = well;
    this.world = well.world;
    this.start = start;
    this.rules = rules;
    this.action = action;
    this.filter = options.filter || null;
    this.onChange = options.onChange || null; // (joined, left), each an array, when the selection changes

    this.entries = new Map(); // object → { repeater, selects, needs, excluded, started }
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
      released: false,
      release: () => this.release(),
    };
    this.settle();
  }

  /**
   * Brings the selection up to date with what the rules give. Returns when it is complete, or
   * when it waits for a read; the read's arrival continues it.
   */
  settle() {
    if (this.handle.released) return;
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
    if (complete && !this.acted) {
      this.acted = true;
      // What the action reads is no rule's: it is not recorded by a rule that is running.
      if (this.action) this.world.withoutRecording(() => this.action(this.handle.selection));
    }
  }

  /** Asks for the selection to be settled at the end of the transaction under way. */
  settleLater() {
    if (this.handle.released) return;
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
    const queue = [this.start];
    while (queue.length > 0) {
      const object = queue.pop();
      if (visited.has(object)) continue;
      visited.add(object);
      let entry = this.entryFor(object);
      if (entry.needs !== null && (well.inMemory(entry.needs) !== undefined || well.gone.has(entry.needs))) {
        // What stopped the rule has arrived: apply it again.
        this.drop(object);
        entry = this.entryFor(object);
      }
      if (entry.excluded) continue;
      reached.add(object);
      if (entry.needs !== null) want(entry.needs);
      for (const item of entry.selects) {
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
    while (queue.length > 0) {
      const object = queue.pop();
      if (this.held.has(object) || visited.has(object)) continue;
      visited.add(object);
      const entry = this.entryFor(object);
      if (entry.excluded) continue;
      if (entry.needs !== null) want(entry.needs);
      this.held.add(object);
      well.hold(object);
      joined.push(object);
      for (const item of entry.selects) {
        const selected = typeof(item) === "string" ? want(item) : item;
        if (selected !== undefined && !this.held.has(selected)) queue.push(selected);
      }
    }
    this.handle.selection = this.held;
    if (this.onChange !== null && joined.length > 0) this.onChange(joined, []);
    return missing;
  }

  /** The application of the rule to one object: a repeater, made when the object is first met. */
  entryFor(object) {
    let entry = this.entries.get(object);
    if (entry !== undefined) return entry;
    const well = this.well;
    entry = { repeater: null, selects: [], needs: null, excluded: false, started: false };
    this.entries.set(object, entry);
    const rule = this.rules[well.model.classNameOf(object)];
    entry.repeater = this.world.repeat("select", () => {
      const selection = new Selection();
      let excluded = false;
      let needs = null;
      well.inRule++;
      try {
        if (this.filter && !this.filter(object)) excluded = true;
        else if (rule) rule(object, selection);
      } catch (error) {
        if (!(error instanceof NotLoaded)) throw error;
        needs = error.id;
      } finally {
        well.inRule--;
      }
      const before = { excluded: entry.excluded, needs: entry.needs, selects: entry.selects };
      entry.excluded = excluded;
      entry.needs = needs;
      if (needs === null) {
        // A rule that was stopped keeps what it gave before, until it has run to its end.
        entry.selects = [...selection].map((item) => {
          const id = well.stubIds.get(item);
          if (id !== undefined) return id;
          if (!well.model.isSynchronized(item)) throw new DataModelError("A rule selects synchronized objects only.");
          return item;
        });
      }
      // A rule that ran again and gives what it gave before changes nothing: a field that it read
      // changed, not what it selects. Most changes are of that kind, and walk nothing.
      const same = before.excluded === entry.excluded && before.needs === entry.needs
        && before.selects.length === entry.selects.length && before.selects.every((item, index) => item === entry.selects[index]);
      // Not without recording: the repeaters of objects that join now must record what their
      // rules read. They are independent, so what they read is theirs, not this rule's.
      // The selection is settled once, at the end of the transaction, however many rules ran
      // again in it: a transaction that changes a hundred objects walks the selection once,
      // not a hundred times (Well.flush).
      if (entry.started && !same) {
        // Only more selected: the selection is extended from what was added. Anything else, a
        // walk of all of it.
        const kept = new Set(entry.selects);
        const added = before.excluded === entry.excluded && before.needs === entry.needs && before.selects.every((item) => kept.has(item));
        if (added) {
          const had = new Set(before.selects);
          for (const item of entry.selects) if (!had.has(item)) this.additions.push(item);
        } else {
          this.full = true;
        }
        this.settleLater();
      }
      entry.started = true;
    }, { independent: true });
    return entry;
  }

  drop(object) {
    const entry = this.entries.get(object);
    if (entry === undefined) return;
    this.entries.delete(object);
    if (entry.repeater) this.world.retractRepeater(entry.repeater);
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
