/**
 * Indexes: a B-tree of persistent objects, kept in order by a key computed from each member.
 * Specified in documents/indexes.md; designed in documents/design.md, sections 6 and 7.
 *
 *   class ProductsByPrice extends Index {
 *     keyOf(product) { return product.price; }
 *   }
 *   well.root.byPrice = new ProductsByPrice();
 *   well.root.byPrice.add(product);
 *   product.price = 12;                              // the entry moves, in the same transaction
 *   well.root.byPrice.members({ from: 10, to: 20 }); // in key order
 *
 * What is here: the tree and its nodes; the key of a member evaluated as a pure function of
 * stored state; the record each member keeps of the indexes it is in and the key it is filed
 * under in each, which is what triggers a key to be evaluated again when the member is written;
 * the record each object keeps of the indexes whose keys read it, and the index's tree of
 * which members those are, which is what triggers them when the object is written; the
 * maintenance that runs at the end of the transaction; and the background work, with the
 * index stale meanwhile, when one object is read by many keys.
 */

import { DataModelError, deepFreeze, frozenArrayOfData } from "./values.js";

/*------------------------------------------------------------------
 *  Keys (indexes.md section 3)
 *-----------------------------------------------------------------*/

const RANK = { null: 0, boolean: 1, number: 2, date: 3, string: 4, array: 5 };

function rankOf(key) {
  if (key === null) return RANK.null;
  if (typeof(key) === "boolean") return RANK.boolean;
  if (typeof(key) === "number") return RANK.number;
  if (typeof(key) === "string") return RANK.string;
  if (key instanceof Date) return RANK.date;
  if (Array.isArray(key)) return RANK.array;
  return -1;
}

/** The order of keys: by kind first, then by value; arrays element by element. */
export function compareKeys(a, b) {
  const rank = rankOf(a);
  const difference = rank - rankOf(b);
  if (difference !== 0) return difference;
  switch (rank) {
    case RANK.null: return 0;
    case RANK.boolean: return Number(a) - Number(b);
    case RANK.number: return a < b ? -1 : (a > b ? 1 : 0);
    case RANK.date: return a.getTime() - b.getTime();
    case RANK.string: return a < b ? -1 : (a > b ? 1 : 0);
    default: {
      const shared = Math.min(a.length, b.length);
      for (let i = 0; i < shared; i++) {
        const item = compareKeys(a[i], b[i]);
        if (item !== 0) return item;
      }
      return a.length - b.length;
    }
  }
}

/** A key as it is stored: checked, and frozen, so that nothing can change it where it is filed. */
function normalizeKey(key, index) {
  const refuse = (what) => {
    throw new DataModelError("The key of " + index.constructor.name + " cannot be " + what + ". A key is null, a boolean, a number, a string, a date, or an array of keys (indexes.md section 3).");
  };
  const visit = (value) => {
    if (value === undefined) refuse("undefined");
    if (typeof(value) === "number") {
      if (Number.isNaN(value)) refuse("NaN");
      return value === 0 ? 0 : value; // -0 is filed as 0
    }
    if (value instanceof Date) {
      if (Number.isNaN(value.getTime())) refuse("an invalid date");
      return new Date(value.getTime());
    }
    if (Array.isArray(value)) return value.map(visit);
    if (rankOf(value) === -1) refuse(typeof(value) === "object" ? "an object" : "a " + typeof(value));
    return value;
  };
  return deepFreeze(visit(key));
}

/** An entry `[key, sequence, slot]` against a key and a sequence number. */
function compareEntry(entry, key, sequence) {
  return compareKeys(entry[0], key) || (entry[1] - sequence);
}

/** The first position whose entry is not before (key, sequence), from `start`. */
function lowerBound(entries, key, sequence, start = 0) {
  let low = start;
  let high = entries.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (compareEntry(entries[middle], key, sequence) < 0) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** The child of an inner node that (key, sequence) belongs under. The first child has no lower bound. */
function childPosition(entries, key, sequence) {
  return lowerBound(entries, key, sequence + 0.5, 1) - 1;
}

const NO_ENTRIES = deepFreeze([]);

/**
 * The entries of a node, frozen. An entry is [key, sequence, slot]: a key that normalizeKey made,
 * which is data and frozen all the way down, and two numbers. So nothing of it needs a check.
 */
function freezeEntries(entries) {
  for (const entry of entries) if (!Object.isFrozen(entry)) frozenArrayOfData(entry);
  return frozenArrayOfData(entries);
}

/*------------------------------------------------------------------
 *  The index classes of one data model
 *-----------------------------------------------------------------*/

export function createIndexes(model) {
  const world = model.world;
  const { Synchronized, infoOf, isSynchronized, WeakReference } = model;

  const state = {
    maintaining: 0, // the index's own code is writing: its nodes may be written (I8)
    computing: 0, // a key is being computed: nothing may be written (K2)
    settling: false,
    dirty: new Set(), // members written since their keys were last compared (T1)
    dirtySources: new Set(), // objects that keys read, written since those keys were computed (D1)
    journal: [], // how to undo what a transaction did to what objects know of their indexes
    unnamed: new Map(), // index that is not stored → the objects whose records could not name it (M5)
    stale: new Set(), // the indexes in memory that have background work left (D3)
    weakAdded: [], // [index, member]: added to a weak index before the member was stored (W4)
    wells: 0, // how many stores are open
  };

  /**
   * Runs the index's own code: its nodes may be written, and what it does is one transaction,
   * so that the tree, the index and what the member knows of it are stored together.
   */
  function maintain(action) {
    let result;
    state.maintaining++;
    try {
      world.transaction(() => { result = action(); });
    } finally {
      state.maintaining--;
    }
    return result;
  }

  /*------------------------------------------------------------------
   *  Nodes (indexes.md section 4)
   *
   *  A node is one record: `entries`, a frozen array of [key, sequence, slot] in order, and
   *  one field "r<slot>" for each entry, holding the member (in a leaf) or the child (in an
   *  inner node). A reference field of its own for each entry is what lets a node be read
   *  without loading what it refers to: Deepwell resolves such a field when it is read.
   *
   *  In an inner node, the key and sequence of an entry are the least that its child may
   *  hold; those of the first entry are not used.
   *-----------------------------------------------------------------*/

  class IndexNode extends Synchronized {
    constructor(leaf) {
      super();
      this.leaf = leaf;
      this.entries = NO_ENTRIES;
      this.slots = 0;
    }
  }
  model.registerClass(IndexNode, { name: "Deepwell.IndexNode" });

  /** What an entry refers to: a child, or a member. A weak index's leaves hold weak references (W1). */
  function referred(node, entry) {
    const value = node["r" + entry[2]];
    return value instanceof WeakReference ? value.deref() : value;
  }

  function place(node, position, key, sequence, object) {
    const slot = node.slots;
    node.slots = slot + 1;
    node["r" + slot] = object;
    const entries = node.entries.slice();
    entries.splice(position, 0, [key, sequence, slot]);
    node.entries = freezeEntries(entries);
  }

  function take(node, position) {
    const entry = node.entries[position];
    delete node["r" + entry[2]];
    const entries = node.entries.slice();
    entries.splice(position, 1);
    node.entries = freezeEntries(entries);
  }

  function setLeast(node, position, key, sequence) {
    const entries = node.entries.slice();
    entries[position] = [key, sequence, entries[position][2]];
    node.entries = freezeEntries(entries);
  }

  /** Moves `count` entries, from `start` in one node, to `at` in another. */
  function move(from, start, count, to, at) {
    const moving = from.entries.slice(start, start + count);
    let slot = to.slots;
    const added = [];
    for (const entry of moving) {
      const object = from["r" + entry[2]];
      delete from["r" + entry[2]];
      to["r" + slot] = object;
      added.push([entry[0], entry[1], slot++]);
    }
    to.slots = slot;
    const remaining = from.entries.slice();
    remaining.splice(start, count);
    from.entries = freezeEntries(remaining);
    const entries = to.entries.slice();
    entries.splice(at, 0, ...added);
    to.entries = freezeEntries(entries);
  }

  /** Inserts into the subtree. Returns the node split off to the right, with its least entry, or null. */
  function insert(node, key, sequence, member, order) {
    if (node.leaf) {
      place(node, lowerBound(node.entries, key, sequence), key, sequence, member);
    } else {
      const position = childPosition(node.entries, key, sequence);
      const split = insert(referred(node, node.entries[position]), key, sequence, member, order);
      if (split === null) return null;
      place(node, position + 1, split.key, split.sequence, split.node);
    }
    if (node.entries.length <= order) return null;
    const right = new IndexNode(node.leaf);
    const keep = Math.ceil(node.entries.length / 2);
    const least = node.entries[keep];
    move(node, keep, node.entries.length - keep, right, 0);
    return { key: least[0], sequence: least[1], node: right };
  }

  /**
   * Removes from the subtree the entries of `list`, which is [key, sequence] pairs in order,
   * from `start` on, as far as they are in one leaf: that leaf is written once for them all.
   * Returns how many it removed, which is 0 if the first was not there.
   */
  function removeRun(node, list, start, order) {
    const entries = node.entries;
    if (node.leaf) {
      let position = lowerBound(entries, list[start][0], list[start][1]);
      if (position >= entries.length || compareEntry(entries[position], list[start][0], list[start][1]) !== 0) return 0;
      let count = 1;
      if (start + 1 === list.length) {
        take(node, position);
        return count;
      }
      const kept = entries.slice(0, position);
      delete node["r" + entries[position][2]];
      for (position++; position < entries.length; position++) {
        const next = start + count < list.length ? list[start + count] : null;
        if (next !== null && compareEntry(entries[position], next[0], next[1]) === 0) {
          delete node["r" + entries[position][2]];
          count++;
        } else {
          kept.push(entries[position]);
        }
      }
      node.entries = freezeEntries(kept);
      return count;
    }
    const position = childPosition(entries, list[start][0], list[start][1]);
    const child = referred(node, entries[position]);
    const count = removeRun(child, list, start, order);
    if (count > 0 && child.entries.length < Math.floor(order / 2)) rebalance(node, position, child, order);
    return count;
  }

  /**
   * A child has too few entries, perhaps none: it is evened out with a sibling that has enough
   * for them both, or is joined with one. Its siblings have what they should.
   */
  function rebalance(parent, position, child, order) {
    const least = Math.floor(order / 2);
    const entries = parent.entries;
    const has = child.entries.length;
    const left = position > 0 ? referred(parent, entries[position - 1]) : null;
    if (left !== null && left.entries.length + has >= 2 * least) {
      const count = (left.entries.length - has) >> 1;
      if (!child.leaf) setLeast(child, 0, entries[position][0], entries[position][1]);
      move(left, left.entries.length - count, count, child, 0);
      setLeast(parent, position, child.entries[0][0], child.entries[0][1]);
      return;
    }
    const right = position < entries.length - 1 ? referred(parent, entries[position + 1]) : null;
    if (right !== null && right.entries.length + has >= 2 * least) {
      const count = (right.entries.length - has) >> 1;
      if (!child.leaf) setLeast(right, 0, entries[position + 1][0], entries[position + 1][1]);
      move(right, 0, count, child, has);
      setLeast(parent, position + 1, right.entries[0][0], right.entries[0][1]);
      return;
    }
    // Joined: the one that has fewer entries, which is none when a whole leaf was taken out,
    // moves into the other, and the parent lets it go.
    const first = left !== null ? left : child;
    const second = left !== null ? child : right;
    const secondPosition = left !== null ? position : position + 1;
    if (!second.leaf) setLeast(second, 0, entries[secondPosition][0], entries[secondPosition][1]);
    if (first.entries.length >= second.entries.length) {
      move(second, 0, second.entries.length, first, first.entries.length);
    } else {
      move(first, 0, first.entries.length, second, 0);
      parent["r" + entries[secondPosition - 1][2]] = second; // where the first was, with its least key
    }
    take(parent, secondPosition);
  }

  /**
   * Collects the entries between two bounds, in order, as [node, entry] pairs. A bound is
   * { key, sequence }, where a sequence of -Infinity or Infinity puts it before or after every
   * entry of that key. Returns true when `limit` is reached. With `alive`, a function of a
   * leaf's node and entry, the entries it says no of are passed over, and not counted (W3).
   */
  function collect(node, low, high, limit, reverse, found, alive = null) {
    const entries = node.entries;
    if (node.leaf) {
      if (!reverse) {
        for (let i = low ? lowerBound(entries, low.key, low.sequence) : 0; i < entries.length; i++) {
          if (high && compareEntry(entries[i], high.key, high.sequence) > 0) return true;
          if (alive !== null && !alive(node, entries[i])) continue;
          found.push([node, entries[i]]);
          if (found.length >= limit) return true;
        }
      } else {
        for (let i = (high ? lowerBound(entries, high.key, high.sequence + 0.5) : entries.length) - 1; i >= 0; i--) {
          if (low && compareEntry(entries[i], low.key, low.sequence) < 0) return true;
          if (alive !== null && !alive(node, entries[i])) continue;
          found.push([node, entries[i]]);
          if (found.length >= limit) return true;
        }
      }
      return false;
    }
    if (!reverse) {
      for (let i = low ? childPosition(entries, low.key, low.sequence) : 0; i < entries.length; i++) {
        if (high && i > 0 && compareEntry(entries[i], high.key, high.sequence) > 0) return true;
        if (collect(referred(node, entries[i]), low, high, limit, reverse, found, alive)) return true;
      }
    } else {
      for (let i = high ? childPosition(entries, high.key, high.sequence) : entries.length - 1; i >= 0; i--) {
        if (collect(referred(node, entries[i]), low, high, limit, reverse, found, alive)) return true;
        if (low && i > 0 && compareEntry(entries[i], low.key, low.sequence) <= 0) return true;
      }
    }
    return false;
  }

  /*------------------------------------------------------------------
   *  What a member knows of its indexes (indexes.md section 5), and what an object knows of
   *  the indexes whose keys read it (section 7)
   *
   *  For each index a member is in: the key it is filed under there, its sequence number, and
   *  the objects its key read, other than itself, each named by the number the index gave it.
   *  In memory, a Map from the index to { key, sequence, sources }, in the member's metadata;
   *  stored in the member's own record, under `$indexes`, with a weak reference to the index.
   *
   *  For each index that has keys that read an object: the number the index gave the object.
   *  In memory, a Map from the index to the number; stored in the object's own record, under
   *  `$dependents`. Which members those keys belong to is in the index (its `dependencies`).
   *-----------------------------------------------------------------*/

  const NO_SOURCES = Object.freeze([]);

  /** Reads what a record said, the first time it is asked for. `decode(index, rest)` gives the value. */
  function resolveRecords(info, rawName, mapName, decode) {
    if (info[rawName] !== undefined) {
      const records = info[rawName];
      info[rawName] = undefined;
      const map = new Map();
      for (const [reference, ...rest] of records) {
        const index = info.well ? info.well.indexFor(reference.$weak) : null;
        if (index) map.set(index, decode(index, rest));
      }
      info[mapName] = map;
    }
    return info[mapName];
  }

  /** The member's map of its indexes, or undefined if it is in none. */
  function membershipsOf(member) {
    const info = infoOf(member);
    if (info === undefined) return undefined;
    return resolveRecords(info, "indexRecords", "indexes", (index, [key, sequence, sources]) => (
      { key: normalizeKey(model.decodeValue(key), index), sequence, sources: sources ? Object.freeze(sources.slice()) : NO_SOURCES }
    ));
  }

  function membershipOf(member, index) {
    const map = membershipsOf(member);
    return map === undefined ? undefined : map.get(index);
  }

  /** The object's map of the indexes whose keys read it, or undefined. */
  function dependentsOf(object) {
    const info = infoOf(object);
    if (info === undefined) return undefined;
    return resolveRecords(info, "dependentRecords", "dependents", (index, [number]) => number);
  }

  function setIn(object, index, mapName, mapOf, value) {
    const info = infoOf(object);
    let map = mapOf(object);
    if (map === undefined) map = info[mapName] = new Map();
    const before = map.get(index);
    if (value === undefined) map.delete(index);
    else map.set(index, value);
    if (info.well || infoOf(index).well) {
      state.journal.push(() => {
        if (before === undefined) map.delete(index);
        else map.set(index, before);
      });
    }
    if (info.well) info.well.noteChanged(object); // its record holds the entry
  }

  function setMembership(member, index, entry) {
    setIn(member, index, "indexes", membershipsOf, entry);
  }

  function setDependent(object, index, number) {
    setIn(object, index, "dependents", dependentsOf, number);
  }

  /**
   * Adds `$indexes` and `$dependents` to an object's record. `identityOf` may answer
   * undefined, for an index that is not stored: such an index is not named, and the object is
   * remembered, to be written again when the index is stored (M5).
   */
  function encodeRecords(object, record, identityOf) {
    const info = infoOf(object);
    const encode = (rawName, mapName, key, rest) => {
      if (info[rawName] !== undefined) { // never looked at: as stored
        record[key] = info[rawName];
        return;
      }
      const map = info[mapName];
      if (map === undefined || map.size === 0) return;
      const records = [];
      for (const [index, value] of map) {
        const id = identityOf(index);
        if (id !== undefined) {
          records.push([{ $weak: id }, ...rest(value)]);
        } else {
          if (!state.unnamed.has(index)) state.unnamed.set(index, new Set());
          state.unnamed.get(index).add(object);
        }
      }
      if (records.length > 0) record[key] = records;
    };
    encode("indexRecords", "indexes", "$indexes", (entry) => (
      entry.sources.length > 0 ? [model.encodeValue(entry.key), entry.sequence, entry.sources] : [model.encodeValue(entry.key), entry.sequence]
    ));
    encode("dependentRecords", "dependents", "$dependents", (number) => [number]);
  }

  /** Sets what an object's record says, when the object is made from it. */
  function loadRecords(object, record) {
    const info = infoOf(object);
    if (record.$indexes !== undefined) info.indexRecords = record.$indexes;
    if (record.$dependents !== undefined) info.dependentRecords = record.$dependents;
  }

  function has(info, rawName, mapName) {
    return info[rawName] !== undefined || (info[mapName] !== undefined && info[mapName].size > 0);
  }

  /*------------------------------------------------------------------
   *  Keys evaluated (indexes.md section 3), and re-evaluated (sections 6 and 7)
   *-----------------------------------------------------------------*/

  /**
   * The key of a member: `index.keyOf(member)`, as a pure function of stored state. While it
   * runs, nothing can be written (K2), and what it reads is recorded: the synchronized objects
   * it read a field of, other than the member, are its sources (K3). Returns { key, sources }.
   */
  const probe = world.observable({ read: true });

  // A key does not follow a weak reference (K3): its target may be reclaimed, which is no write,
  // so nothing would compute the key again, and it would stay filed under what it read before.
  model.onDeref = () => {
    if (state.computing > 0) throw new DataModelError("A key cannot follow a weak reference: its target may be reclaimed, and nothing would compute the key again (indexes.md K3).");
  };

  function evaluate(index, member) {
    const keyOf = index.keyOf;
    let key;
    let read;
    state.computing++;
    let invalidator = null;
    try {
      invalidator = world.invalidateOnChange("index key", () => { probe.read; key = keyOf.call(index, member); }, () => {});
      read = world.sourcesOf(invalidator);
    } finally {
      state.computing--;
      if (invalidator !== null) invalidator.dispose();
    }
    // What the key read is all the index has to go by: it must not be computed where reads
    // are not recorded.
    if (!read.some((source) => source.object === probe)) {
      throw new DataModelError("A key of " + index.constructor.name + " was computed inside withoutRecording(), where what it reads cannot be seen.");
    }
    const sources = new Set();
    for (const source of read) {
      if (source.object === probe) continue;
      // A method or a getter of a class is no state: what it reads is recorded by itself.
      if (source.object === member || source.kind === "prototype") continue;
      const info = infoOf(source.object);
      if (info === undefined) {
        throw new DataModelError(index.constructor.name + ".keyOf() read an object that is not synchronized. A key is computed from stored state only (indexes.md K3).");
      }
      if (info.volatile === true) {
        throw new DataModelError(index.constructor.name + ".keyOf() read a volatile object. A key is computed from stored state only (indexes.md K3).");
      }
      sources.add(source.object);
    }
    return { key: normalizeKey(key, index), sources };
  }

  /** The numbers an index has given the sources of a key, giving one to each that has none. */
  function numbersOf(index, sources) {
    const numbers = [];
    for (const source of sources) {
      const map = dependentsOf(source);
      let number = map === undefined ? undefined : map.get(index);
      if (number === undefined) {
        number = index.sources;
        index.sources = number + 1;
        setDependent(source, index, number);
      }
      numbers.push(number);
    }
    return Object.freeze(numbers.sort((a, b) => a - b));
  }

  /**
   * Computes a member's key again, and makes the index agree: moves the entry if the key is
   * another (T1), and changes the dependencies if the key read other objects than last time
   * (D2).
   */
  function refresh(index, member) {
    const entry = membershipOf(member, index);
    if (entry === undefined) return;
    const { key, sources } = evaluate(index, member);
    const numbers = numbersOf(index, sources);
    const sameSources = numbers.length === entry.sources.length && numbers.every((number, i) => number === entry.sources[i]);
    if (!sameSources) {
      for (const number of entry.sources) if (!numbers.includes(number)) index.unfileIn("dependencies", number, entry.sequence);
      for (const number of numbers) if (!entry.sources.includes(number)) index.fileIn("dependencies", member, number, entry.sequence);
      setMembership(member, index, { key: entry.key, sequence: entry.sequence, sources: numbers });
    }
    if (compareKeys(key, entry.key) !== 0) index.keyChanged(member, entry.key, key);
  }

  /**
   * An object that keys of an index read has been written (D1). If few members' keys read it,
   * they are computed again now; if many do, the index notes the work, and is stale for them
   * until it is done (D3).
   */
  function sourceWritten(index, source, number) {
    const pending = index.work.findIndex((item) => item[0] === number);
    if (pending !== -1) {
      if (index.work[pending][1] !== -1) index.setWork(index.work.map((item, i) => (i === pending ? [number, -1] : item)));
      return;
    }
    const immediate = index.constructor.immediate;
    const found = index.dependentsOf(number, -1, immediate + 1);
    if (found.length === 0) {
      setDependent(source, index, undefined); // nothing reads it any more
    } else if (found.length <= immediate) {
      for (const member of found) refresh(index, member);
    } else {
      index.setWork([...index.work, [number, -1]]);
    }
  }

  /**
   * Makes every index agree with what was written since the last time: the keys of the
   * members that were written (T1), and the keys that read the objects that were written
   * (D1). Called at the end of every transaction, before anything is stored.
   */
  function settle() {
    if (state.settling || (state.dirty.size === 0 && state.dirtySources.size === 0)) return;
    state.settling = true;
    try {
      maintain(() => {
        while (state.dirty.size > 0 || state.dirtySources.size > 0) {
          const members = [...state.dirty];
          const sources = [...state.dirtySources];
          state.dirty.clear();
          state.dirtySources.clear();
          for (const member of members) {
            const map = membershipsOf(member);
            if (map !== undefined) for (const index of [...map.keys()]) refresh(index, member);
          }
          for (const source of sources) {
            const map = dependentsOf(source);
            if (map !== undefined) for (const [index, number] of [...map]) sourceWritten(index, source, number);
          }
        }
      });
    } catch (error) {
      state.dirty.clear();
      state.dirtySources.clear();
      throw error;
    } finally {
      state.settling = false;
    }
  }

  // Every write to a synchronized object is seen here, before it is made: a member that is
  // written is noted (T1), and so is an object that keys read (D1); a node is written by its
  // index only (I8); and nothing is written while a key is computed (K2).
  model.addWriteCheck((object) => {
    if (state.computing > 0) {
      throw new DataModelError("An index's keyOf() cannot write: a key is a pure function of stored state (indexes.md K2).");
    }
    if (object instanceof IndexNode && state.maintaining === 0) {
      throw new DataModelError("The nodes of an index are written by the index only (indexes.md I8).");
    }
    const info = infoOf(object);
    if (info === undefined) return;
    if (has(info, "indexRecords", "indexes")) state.dirty.add(object);
    // What an index writes to itself, its size and the like, is not what its keys may read.
    if (has(info, "dependentRecords", "dependents") && !(state.maintaining > 0 && object instanceof Index)) state.dirtySources.add(object);
  });

  // With no store open, nothing else would call settle(). A store calls it itself, where a
  // failure can be undone with the transaction (see Well.flush()).
  world.onTransactionEnd(() => {
    if (state.wells === 0) settle();
  });

  /*------------------------------------------------------------------
   *  Index (indexes.md section 2)
   *-----------------------------------------------------------------*/

  /**
   * An entry as a bound: `{ key, sequence }`, as `entries()` gives them. Not a key, since a key is
   * never an object other than an array or a date (K1).
   */
  function isEntryBound(value) {
    return value !== null && typeof(value) === "object" && !Array.isArray(value) && !(value instanceof Date)
      && Object.prototype.hasOwnProperty.call(value, "key") && Number.isInteger(value.sequence);
  }

  function boundsOf(options, index) {
    const has = (name) => options[name] !== undefined;
    if (has("from") && has("after")) throw new DataModelError("A range has `from` or `after`, not both.");
    if (has("to") && has("before")) throw new DataModelError("A range has `to` or `before`, not both.");
    // `after` and `before` take a key, which excludes every entry of that key, or an entry,
    // which excludes that entry and those before (or after) it only.
    const exclusive = (value, side) => (isEntryBound(value)
      ? { key: normalizeKey(value.key, index), sequence: value.sequence + side * 0.5 }
      : { key: normalizeKey(value, index), sequence: side * Infinity });
    const low = has("from") ? { key: normalizeKey(options.from, index), sequence: -Infinity }
      : (has("after") ? exclusive(options.after, 1) : null);
    const high = has("to") ? { key: normalizeKey(options.to, index), sequence: Infinity }
      : (has("before") ? exclusive(options.before, -1) : null);
    return { low, high };
  }

  class Index extends Synchronized {
    /** The most entries a node may hold; at least 4. A subclass may say otherwise. */
    static order = 32;

    /**
     * How many keys may read one object and still be computed again in the transaction that
     * writes the object. With more, the work is done in the background (D3).
     */
    static immediate = 16;

    /**
     * Whether the index holds its members weakly (W1): a secondary index, over objects that
     * something else keeps. A member that nothing else keeps is reclaimed, and leaves the index.
     * An index that holds its members strongly, the default, is a primary index: what is in it
     * is kept because it is in it.
     */
    static weak = false;

    constructor() {
      super();
      const order = this.constructor.order;
      if (!Number.isInteger(order) || order < 4) throw new DataModelError("An index's order is an integer of at least 4.");
      maintain(() => {
        this.root = new IndexNode(true);
        this.size = 0;
        this.sequence = 0;
        // Keys that read other objects (indexes.md section 7): which members' keys read which
        // object, as a tree of its own; the next number to give such an object; and the
        // objects that were written whose readers have not all been computed again.
        this.dependencies = new IndexNode(true);
        this.sources = 0;
        this.work = NO_ENTRIES;
      });
    }

    /** The key of a member: a pure function of stored state. A subclass defines it. */
    keyOf(member) {
      throw new DataModelError(this.constructor.name + " has no keyOf(member).");
    }

    /**
     * Called when a member's key is found to have changed, at the end of the transaction that
     * wrote the member, or what its key read. Moves the member to where its new key belongs. A
     * subclass that keeps more than the tree may extend it.
     */
    keyChanged(member, oldKey, newKey) {
      const entry = membershipOf(member, this);
      maintain(() => {
        this.unfileIn("root", oldKey, entry.sequence);
        this.fileIn("root", member, newKey, entry.sequence);
        setMembership(member, this, { key: newKey, sequence: entry.sequence, sources: entry.sources });
      });
    }

    /** Adds a member. Returns false if it is one already. */
    add(member) {
      if (!isSynchronized(member) || Array.isArray(member)) throw new DataModelError("An index's members are synchronized objects, not arrays or other values.");
      if (member instanceof IndexNode || member === this) throw new DataModelError("An index cannot hold itself, or a node of an index.");
      const info = infoOf(member);
      if (info.volatile === true) throw new DataModelError("An index cannot hold a volatile object.");
      if (membershipOf(member, this) !== undefined) return false;
      const { key, sources } = evaluate(this, member);
      maintain(() => {
        const sequence = this.sequence;
        this.sequence = sequence + 1;
        this.fileIn("root", member, key, sequence);
        this.size = this.size + 1;
        const numbers = numbersOf(this, sources);
        for (const number of numbers) this.fileIn("dependencies", member, number, sequence);
        setMembership(member, this, { key, sequence, sources: numbers });
      });
      if (this.constructor.weak === true && model.identityOf(member) === undefined) state.weakAdded.push([this, member]);
      return true;
    }

    /** Removes a member. Returns false if it is none. */
    delete(member) {
      const entry = isSynchronized(member) ? membershipOf(member, this) : undefined;
      if (entry === undefined) return false;
      maintain(() => {
        this.unfileIn("root", entry.key, entry.sequence);
        for (const number of entry.sources) this.unfileIn("dependencies", number, entry.sequence);
        this.size = this.size - 1;
        setMembership(member, this, undefined);
      });
      return true;
    }

    /**
     * Removes many members at once, and returns how many of them were members. It leaves the
     * index as deleting each would, and writes less: a leaf that holds several of them is
     * written once, where each delete writes it again.
     */
    deleteAll(members) {
      const leaving = new Map(); // member → what it knows of this index
      for (const member of members) {
        const entry = isSynchronized(member) ? membershipOf(member, this) : undefined;
        if (entry !== undefined) leaving.set(member, entry);
      }
      if (leaving.size === 0) return 0;
      const inOrder = (a, b) => compareEntry(a, b[0], b[1]);
      const filed = [];
      const read = [];
      for (const entry of leaving.values()) {
        filed.push([entry.key, entry.sequence]);
        for (const number of entry.sources) read.push([number, entry.sequence]);
      }
      maintain(() => {
        this.unfileAll("root", filed.sort(inOrder));
        if (read.length > 0) this.unfileAll("dependencies", read.sort(inOrder));
        this.size = this.size - leaving.size;
        for (const member of leaving.keys()) setMembership(member, this, undefined);
      });
      return leaving.size;
    }

    has(member) {
      return isSynchronized(member) && membershipOf(member, this) !== undefined;
    }

    /** The key a member is filed under, or undefined if it is no member. */
    filedKeyOf(member) {
      const entry = isSynchronized(member) ? membershipOf(member, this) : undefined;
      return entry === undefined ? undefined : entry.key;
    }

    /** Files an entry in one of the index's two trees: "root", or "dependencies". */
    fileIn(tree, member, key, sequence) {
      const held = this.constructor.weak === true ? model.weak(member) : member;
      const split = insert(this[tree], key, sequence, held, this.constructor.order);
      if (split === null) return;
      const root = new IndexNode(false);
      place(root, 0, null, 0, this[tree]);
      place(root, 1, split.key, split.sequence, split.node);
      this[tree] = root;
    }

    unfileIn(tree, key, sequence) {
      this.unfileAll(tree, [[key, sequence]]);
    }

    /** Takes entries out of one of the two trees: [key, sequence] pairs, in order. */
    unfileAll(tree, list) {
      for (let start = 0; start < list.length;) {
        const count = removeRun(this[tree], list, start, this.constructor.order);
        if (count === 0) {
          throw new DataModelError("An entry of " + this.constructor.name + " was not where its member says it is filed. The index is damaged; rebuild() makes it again.");
        }
        start += count;
        // A root left with one child goes, before more is taken out: a node has siblings, or is the root.
        let root = this[tree];
        while (!root.leaf && root.entries.length === 1) root = referred(root, root.entries[0]);
        if (root !== this[tree]) this[tree] = root;
      }
    }

    found(options = {}) {
      const { low, high } = boundsOf(options, this);
      const limit = options.limit === undefined ? Infinity : options.limit;
      const found = [];
      if (limit > 0) collect(this.root, low, high, limit, options.reverse === true, found, this.aliveCheck());
      return found;
    }

    /**
     * For a weak index, a function of a leaf's node and entry that says whether its member is
     * still there: a member that is being reclaimed is passed over until it is taken out (W3).
     * It looks the member up by its identity, without loading it. Null for a strong index.
     */
    aliveCheck() {
      if (this.constructor.weak !== true) return null;
      const well = infoOf(this).well;
      return (node, entry) => {
        const value = node["r" + entry[2]];
        if (!(value instanceof WeakReference)) return value !== undefined;
        const id = value.id;
        // Stored, and not being reclaimed: Aquifer answers that from the record's key.
        if (well && id !== undefined) return well.db.lastChanged(id) !== undefined;
        return value.deref() !== undefined;
      };
    }

    /**
     * Takes out the entries of members that were reclaimed (W2): `entries` is
     * [{ key, sequence, sources }], as the members' records said, which are gone. An entry that
     * is not there, or that refers to a member that is still there, is left: after a crash, the
     * same entries are taken out again. Returns how many members were taken out.
     */
    dropReclaimed(entries) {
      const alive = this.aliveCheck() || (() => true);
      const filed = [];
      const read = [];
      for (const { key: stored, sequence, sources } of entries) {
        const key = normalizeKey(stored, this);
        const exact = { key, sequence };
        const found = [];
        collect(this.root, exact, exact, 1, false, found);
        if (found.length === 0 || alive(found[0][0], found[0][1])) continue;
        filed.push([key, sequence]);
        for (const number of sources) {
          const dependency = { key: number, sequence };
          const there = [];
          collect(this.dependencies, dependency, dependency, 1, false, there);
          if (there.length > 0) read.push([number, sequence]);
        }
      }
      if (filed.length === 0) return 0;
      const inOrder = (a, b) => compareEntry(a, b[0], b[1]);
      maintain(() => {
        this.unfileAll("root", filed.sort(inOrder));
        if (read.length > 0) this.unfileAll("dependencies", read.sort(inOrder));
        this.size = this.size - filed.length;
      });
      return filed.length;
    }

    /**
     * The members in a range of keys, in key order; members of the same key in the order they
     * were added. Options: `from` and `to` are bounds that are included, `after` and `before`
     * bounds that are not, `limit` the most to return, and `reverse: true` gives the range from
     * its end. Without bounds, every member.
     */
    members(options) {
      return this.found(options).map(([node, entry]) => referred(node, entry));
    }

    /**
     * The entries in a range, in order: `{ member, key, sequence }` for each. An entry's
     * `{ key, sequence }` is a bound for `after` and `before`, which then exclude that entry
     * and what is on its side only, also among members of the same key: a page that ends there
     * is followed by `{ after: entry }`.
     */
    entries(options) {
      return this.found(options).map(([node, entry]) => ({ member: referred(node, entry), key: entry[0], sequence: entry[1] }));
    }

    /** The keys in a range, one for each member, in order. Loads no member. */
    keys(options) {
      return this.found(options).map(([, entry]) => entry[0]);
    }

    /** The members filed under exactly this key. */
    get(key) {
      return this.members({ from: key, to: key });
    }

    first() {
      return this.members({ limit: 1 })[0];
    }

    last() {
      return this.members({ limit: 1, reverse: true })[0];
    }

    [Symbol.iterator]() {
      return this.members()[Symbol.iterator]();
    }

    /*----------------------------------------------------------------
     *  Keys that read other objects (indexes.md section 7)
     *---------------------------------------------------------------*/

    /** Up to `limit` members whose keys read the object numbered `number`, after the member of sequence `after`. */
    dependentsOf(number, after, limit) {
      const found = [];
      collect(this.dependencies, { key: number, sequence: after + 0.5 }, { key: number, sequence: Infinity }, limit, false, found, this.aliveCheck());
      return found.map(([node, entry]) => referred(node, entry));
    }

    setWork(work) {
      maintain(() => { this.work = deepFreeze(work.map((item) => [item[0], item[1]])); });
      // Undone with the write of `work`, if the transaction is not stored: an index whose work
      // is taken back is stale as it was before, or not.
      const wasStale = state.stale.has(this);
      state.journal.push(() => {
        if (wasStale) state.stale.add(this);
        else state.stale.delete(this);
      });
      if (work.length > 0) state.stale.add(this);
      else state.stale.delete(this);
    }

    /**
     * Whether the index has work left: an object that many keys read was written, and not all
     * of them have been computed again. The members concerned may be filed under keys that are
     * no longer theirs.
     */
    get stale() {
      return this.work.length > 0;
    }

    /** Whether a member may be filed under a key that is no longer its key. */
    isStale(member) {
      const entry = isSynchronized(member) ? membershipOf(member, this) : undefined;
      if (entry === undefined) return false;
      return this.work.some(([number, done]) => done < entry.sequence && entry.sources.includes(number));
    }

    /**
     * One step of the index's background work: computes again up to `batch` of the keys that
     * read an object that was written. Returns whether work is left. A store's work() calls it.
     */
    workStep(batch = 50) {
      if (this.work.length === 0) return false;
      maintain(() => {
        const [number, done] = this.work[0];
        const members = this.dependentsOf(number, done, batch);
        let last = done;
        for (const member of members) {
          last = membershipOf(member, this).sequence;
          refresh(this, member);
        }
        // The object may have been written again meanwhile, which starts its work over.
        const position = this.work.findIndex((item) => item[0] === number && item[1] === done);
        if (position !== -1) {
          this.setWork(members.length < batch
            ? this.work.filter((item, i) => i !== position)
            : this.work.map((item, i) => (i === position ? [number, last] : item)));
        }
      });
      return this.work.length > 0;
    }

    /**
     * Makes both trees again from nothing: the same members, each under the key it has now
     * (R1). It reads every member, and leaves no work.
     */
    rebuild() {
      maintain(() => {
        const members = this.members();
        this.root = new IndexNode(true);
        this.dependencies = new IndexNode(true);
        this.setWork([]);
        let sequence = 0;
        for (const member of members) {
          const { key, sources } = evaluate(this, member);
          const numbers = numbersOf(this, sources);
          this.fileIn("root", member, key, sequence);
          for (const number of numbers) this.fileIn("dependencies", member, number, sequence);
          setMembership(member, this, { key, sequence, sources: numbers });
          sequence++;
        }
        this.sequence = sequence;
        this.size = members.length;
      });
    }

    /**
     * Checks the invariants of indexes.md against what is there, reading every node and every
     * member. Returns what is wrong, as a list of sentences: empty if nothing is.
     */
    check() {
      const wrong = [];
      const order = this.constructor.order;
      const least = Math.floor(order / 2);

      /** Checks the shape of one tree, and calls `leafEntry(node, entry)` for each entry, in order. */
      const checkTree = (root, leafEntry) => {
        let leafDepth = null;
        let previous = null;
        const visit = (node, depth, low, high, isRoot) => {
          const entries = node.entries;
          if (entries.length > order) wrong.push("A node holds " + entries.length + " entries, more than " + order + " (I3).");
          if (!isRoot && entries.length < least) wrong.push("A node holds " + entries.length + " entries, fewer than " + least + " (I3).");
          if (!node.leaf && entries.length < 2) wrong.push("An inner node has fewer than two children (I3).");
          const fields = Object.keys(node).filter((name) => name.startsWith("r")).sort();
          const slots = entries.map((entry) => "r" + entry[2]).sort();
          if (fields.join() !== slots.join()) wrong.push("A node's reference fields are not those of its entries (I2).");
          if (node.leaf) {
            if (leafDepth === null) leafDepth = depth;
            else if (leafDepth !== depth) wrong.push("Leaves are at different depths (I4).");
            for (const entry of entries) {
              if (previous !== null && compareEntry(previous, entry[0], entry[1]) >= 0) wrong.push("Entries are out of order (I1).");
              if (low !== null && compareEntry(entry, low[0], low[1]) < 0) wrong.push("An entry is before the least its node may hold (I5).");
              if (high !== null && compareEntry(entry, high[0], high[1]) >= 0) wrong.push("An entry is not before the least of the next node (I5).");
              previous = entry;
              if (entry[1] >= this.sequence) wrong.push("An entry has a sequence number that the index has not given yet (I7).");
              leafEntry(node, entry);
            }
            return;
          }
          for (let i = 0; i < entries.length; i++) {
            const childLow = i === 0 ? low : [entries[i][0], entries[i][1]];
            const childHigh = i === entries.length - 1 ? high : [entries[i + 1][0], entries[i + 1][1]];
            const child = referred(node, entries[i]);
            if (!(child instanceof IndexNode)) {
              wrong.push("An inner node refers to something that is not a node (I2).");
              continue;
            }
            visit(child, depth + 1, childLow, childHigh, false);
          }
        };
        visit(root, 0, null, null, true);
      };

      let count = 0;
      const expected = new Set(); // "number/sequence" of every dependency the members know of
      const alive = this.aliveCheck();
      const reclaimed = new Set(); // sequence numbers of members reclaimed and not yet taken out (W3)
      checkTree(this.root, (node, entry) => {
        count++;
        if (alive !== null && !alive(node, entry)) {
          reclaimed.add(entry[1]);
          return;
        }
        const member = referred(node, entry);
        const filed = isSynchronized(member) ? membershipOf(member, this) : undefined;
        if (filed === undefined) {
          wrong.push("A member does not know that it is in the index (M1).");
          return;
        }
        if (compareKeys(filed.key, entry[0]) !== 0 || filed.sequence !== entry[1]) wrong.push("A member is filed under another entry than it knows of (M1).");
        for (const number of filed.sources) expected.add(number + "/" + filed.sequence);
        if (this.isStale(member)) return; // its key, and what it reads, are to be computed again (D3)
        const { key, sources } = evaluate(this, member);
        if (compareKeys(key, entry[0]) !== 0) wrong.push("A member is filed under a key that is not its key now (T2).");
        const numbers = [...sources].map((source) => { const map = dependentsOf(source); return map === undefined ? undefined : map.get(this); });
        if (numbers.includes(undefined)) wrong.push("An object that a key reads does not know of the index (D1).");
        else if (numbers.sort((a, b) => a - b).join() !== filed.sources.join()) wrong.push("A member's record of what its key reads is not what its key reads now (D2).");
      });
      if (count !== this.size) wrong.push("The index says it has " + this.size + " members, and holds " + count + " (I6).");

      let dependencies = 0;
      checkTree(this.dependencies, (node, entry) => {
        if (reclaimed.has(entry[1])) return;
        dependencies++;
        if (entry[0] >= this.sources) wrong.push("A dependency names an object by a number that the index has not given yet (D2).");
        if (!expected.has(entry[0] + "/" + entry[1])) {
          wrong.push("The index holds a dependency that no member knows of (D2).");
          return;
        }
        const member = referred(node, entry);
        const filed = isSynchronized(member) ? membershipOf(member, this) : undefined;
        if (filed === undefined || filed.sequence !== entry[1]) wrong.push("A dependency refers to another member than the one that knows of it (D2).");
      });
      if (dependencies !== expected.size) wrong.push("The index holds " + dependencies + " dependencies, and its members know of " + expected.size + " (D2).");
      return [...new Set(wrong)];
    }
  }

  /*------------------------------------------------------------------
   *  For the store (well.js)
   *-----------------------------------------------------------------*/

  /** The journal so far, taken: the store undoes it if the transaction cannot be written. */
  function takeJournal() {
    const journal = state.journal;
    state.journal = [];
    return journal;
  }

  function undo(journal) {
    for (let i = journal.length - 1; i >= 0; i--) journal[i]();
  }

  /**
   * An index has just been given an identity. The records of its members, and of the objects
   * its keys read, name it from now on (M5): those of them that were stored already, and
   * written without naming it, are written again.
   */
  function objectsToWriteFor(index) {
    const unnamed = state.unnamed.get(index);
    state.unnamed.delete(index);
    return unnamed === undefined ? [] : [...unnamed];
  }

  /** An index has been made from its record: if it has work left, it is taken up again. */
  function indexLoaded(index) {
    if (index.work !== undefined && index.work.length > 0) state.stale.add(index);
  }

  /** One step of background work for a stale index of the given store. Returns whether any was done. */
  function workStep(well) {
    for (const index of state.stale) {
      if (infoOf(index).well !== well) continue;
      if (index.work.length === 0) {
        state.stale.delete(index); // its work is done, or was taken back with what made it
        continue;
      }
      index.workStep();
      return true;
    }
    return false;
  }

  function hasWork(well) {
    for (const index of state.stale) if (infoOf(index).well === well && index.work.length > 0) return true;
    return false;
  }

  /**
   * An object whose record was reclaimed is in no index any more (W2): if it is stored again, it
   * is stored as a new object, which no index holds.
   */
  function forgetRecords(object) {
    const info = infoOf(object);
    if (info === undefined) return;
    info.indexRecords = undefined;
    info.indexes = undefined;
    info.dependentRecords = undefined;
    info.dependents = undefined;
    state.dirty.delete(object);
    state.dirtySources.delete(object);
  }

  /** What a reclaimed member's record said of its indexes: [indexId, { key, sequence, sources }]. */
  function decodeMemberships(records) {
    return records.map(([reference, key, sequence, sources]) => [reference.$weak, { key: model.decodeValue(key), sequence, sources: sources || NO_SOURCES }]);
  }

  return {
    Index, IndexNode, state, maintain, settle, takeJournal, undo,
    encodeRecords, loadRecords, objectsToWriteFor, indexLoaded, workStep, hasWork, compareKeys,
    forgetRecords, decodeMemberships,
    takeWeakAdded: () => state.weakAdded.splice(0),
  };
}
