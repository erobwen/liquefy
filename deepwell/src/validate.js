/**
 * Validation of a Deepwell store: Aquifer's findings about the store under it, and Deepwell's
 * own about the records, the indexes, the objects in memory, what waits to be released, and
 * what else has added a check (`well.addValidator`, `addWellValidator`), such as each file root
 * (files.js) and blobs (blobs.js). Findings are Aquifer's shape: `{ layer, rule, severity,
 * message, ids }`.
 *
 *   const { findings, counts } = validateWell(well, { quiescent: true });
 *
 * It reads every record, and every index, in one go: for a quiet server, a tool, or a test.
 * It writes nothing but what the store would have done anyway, such as a move of a directory
 * that a crash cut off.
 */

import { validateStore, finding, ROOT, PINS_FIELD } from "@liquefy/aquifer";
import { OBJECT_CLASS, ARRAY_CLASS } from "./values.js";

/** Checks that every well runs, by name: added by modules such as blobs.js, for their classes. */
const wellValidators = new Map();

/**
 * Adds a check that `validateWell` runs for every well: `check(well, { quiescent, records,
 * bytes })` gives findings, where `records` is a Map from class name to the identities of its
 * records. It gives a function that removes it.
 */
export function addWellValidator(name, check) {
  wellValidators.set(name, check);
  return () => {
    if (wellValidators.get(name) === check) wellValidators.delete(name);
  };
}

/**
 * Validates a store. Options:
 *
 *   quiescent  the collector is idle: Aquifer's validation then looks for leaks (false)
 *   trace      trace from the root over strong references (true)
 *   memory     compare the objects in memory with their records (true)
 *   bytes      read the content of every blob, and check its size and hash (false): it reads
 *              every byte
 */
export function validateWell(well, { quiescent = false, trace = true, memory = true, bytes = false } = {}) {
  const store = well.db.store;
  const { findings, counts } = validateStore(store, { quiescent, trace });
  const model = well.model;
  const add = (rule, message, ids = [], severity = "error") => findings.push(finding("deepwell", rule, message, { severity, ids }));
  // References as the identities they name: what a record says, without loading anything.
  const asIdentities = { strong: (id) => id, weak: (id) => id };

  // The records, by class. Each class is registered, at a version it knows, and each value is
  // one the data model allows (data model, section 8).
  const records = new Map(); // class name → identities
  const notes = []; // [member, index, sequence]: what members' records say of their indexes
  let values = 0;
  for (const [key, record] of store.range("o/")) {
    const id = key.slice(2);
    if (record && Array.isArray(record.$indexes)) {
      for (const [reference, , sequence] of record.$indexes) {
        if (reference && typeof(reference.$weak) === "string") notes.push([id, reference.$weak, sequence]);
      }
    }
    if (!record || typeof(record.$class) !== "string") {
      if (!records.has(OBJECT_CLASS)) records.set(OBJECT_CLASS, []);
      records.get(OBJECT_CLASS).push(id);
      continue; // Aquifer's own, such as the root and the pins
    }
    const name = record.$class;
    if (!records.has(name)) records.set(name, []);
    records.get(name).push(id);
    try {
      // The root's record holds Aquifer's pins too, once a load has held what nothing else did: no
      // value of the application's.
      const { [PINS_FIELD]: pins, ...own } = record;
      model.decodeRecord(id === ROOT && pins !== undefined ? own : record, asIdentities);
      values++;
    } catch (error) {
      add("values", "The record of " + id + " (" + name + ") holds what the data model does not allow: " + error.message, [id]);
    }
    if (name === OBJECT_CLASS || name === ARRAY_CLASS) continue;
    const registered = model.findClass(name);
    if (registered === undefined) {
      add("C4", "The record of " + id + " is of the class \"" + name + "\", which is not registered: it cannot be loaded.", [id]);
      continue;
    }
    const version = Number.isInteger(record.$version) ? record.$version : 0;
    if (version > registered.version) {
      add("versions", "The record of " + id + " is of " + name + " version " + version + ", newer than the registered " + registered.version + ".", [id]);
    } else if (version < registered.version && !(well.migrationScan !== null && well.migrationScan !== undefined)) {
      add("migrations", "The record of " + id + " is of " + name + " version " + version + ", not migrated to " + registered.version + ", and no migration is under way.", [id], "warning");
    }
  }
  counts.classes = records.size;
  counts.values = values;
  for (const [id, error] of well.migrationFailures) {
    add("migrations", "The record of " + id + " could not be migrated: " + String(error && error.message !== undefined ? error.message : error), [id]);
  }

  // Every index, against the invariants of indexes.md; and what each member's record says of
  // the indexes it is in, against what they hold (M1, from the member's side).
  let indexes = 0;
  well.direct++;
  try {
    const held = new Map(); // index identity → Map(sequence → member identity)
    for (const [name, ids] of records) {
      const registered = name === OBJECT_CLASS || name === ARRAY_CLASS ? undefined : model.findClass(name);
      if (registered === undefined || !(registered.Class.prototype instanceof model.indexes.Index)) continue;
      for (const id of ids) {
        const index = well.objectFor(id);
        if (index === null || index === undefined) continue;
        indexes++;
        let wrong;
        try {
          wrong = index.check();
        } catch (error) {
          wrong = ["Checking it threw: " + error.message];
        }
        try {
          const bySequence = new Map();
          for (const [node, entry] of index.found()) {
            const value = node["r" + entry[2]];
            bySequence.set(entry[1], value instanceof model.WeakReference ? value.id : model.identityOf(value));
          }
          held.set(id, bySequence);
        } catch (error) {
          // what is wrong with its tree, check() has said
        }
        for (const sentence of new Set(wrong)) {
          const rule = /\(([A-Z]\d+)\)\.?$/.exec(sentence);
          add(rule === null ? "index" : "index " + rule[1], "The index " + id + " (" + name + "): " + sentence, [id]);
        }
      }
    }
    for (const [member, indexId, sequence] of notes) {
      const bySequence = held.get(indexId);
      if (bySequence === undefined) continue; // an index that is gone is forgotten when next looked at (M4)
      const there = bySequence.get(sequence);
      if (there === member) continue;
      add("index M1", "The record of " + member + " says it is in the index " + indexId + " as entry " + sequence + ", which " + (there === undefined ? "the index does not hold" : "is " + there + "'s") + ".", [member, indexId]);
    }
  } finally {
    well.direct--;
  }
  counts.indexes = indexes;

  // The objects in memory, against their records: what is loaded is what is stored.
  if (memory) {
    let compared = 0;
    for (const [id, reference] of well.objects) {
      const object = reference.deref();
      if (object === undefined || well.isVolatile(object) || well.db.isDead(id)) continue;
      const record = well.db.get(id);
      if (record === undefined) continue; // reclaimed while JavaScript still held it
      const name = model.classNameOf(object);
      const registered = name === OBJECT_CLASS || name === ARRAY_CLASS ? undefined : model.findClass(name);
      if (registered !== undefined && (record.$version ?? 0) !== registered.version) continue; // migrating
      let encoded;
      try {
        encoded = well.encode(object, (other) => {
          const otherId = model.identityOf(other);
          if (otherId === undefined) throw new Error("it refers to an object that is not stored");
          return otherId;
        });
      } catch (error) {
        add("memory", "The object " + id + " in memory cannot be written as it is: " + error.message + ".", [id]);
        continue;
      }
      compared++;
      const differ = differences(encoded, record);
      if (differ.length > 0) add("memory", "The object " + id + " (" + name + ") in memory is not what is stored: " + differ.slice(0, 5).join(", ") + (differ.length > 5 ? ", …" : "") + ".", [id]);
    }
    counts.inMemory = compared;
  }

  // What waits to be released (design section 9.5): each tombstone is of a class that releases,
  // or lists weak indexes; and releases that keep failing.
  let tombstones = 0;
  for (const { id, value } of well.db.tombstones()) {
    tombstones++;
    const record = value && value.record;
    const listed = value && Array.isArray(value.indexes);
    if (record === undefined && !listed) {
      add("releases", "The tombstone of " + id + " neither waits for a release nor lists indexes: nothing clears it.", [id], "warning");
      continue;
    }
    if (record === undefined) continue;
    const registered = typeof(record.$class) === "string" ? model.findClass(record.$class) : undefined;
    if (registered === undefined) add("releases", "The tombstone of " + id + " waits for a release by \"" + record.$class + "\", which is not registered: it is never released.", [id]);
    else if (typeof(registered.Class.release) !== "function") add("releases", "The tombstone of " + id + " waits for a release by " + record.$class + ", which has no static release: it is never released.", [id]);
  }
  counts.tombstones = tombstones;
  for (const [id, failure] of well.releaseFailures) {
    add("releases", "The release of " + id + " has failed " + failure.attempts + (failure.attempts === 1 ? " time" : " times") + ": " + String(failure.error && failure.error.message !== undefined ? failure.error.message : failure.error), [id], "warning");
  }

  // What else has added a check: each file root, and blobs.
  const context = { quiescent, records, bytes };
  const run = (name, check) => {
    try {
      for (const found of check(context) || []) findings.push(found);
    } catch (error) {
      add(name, "The check \"" + name + "\" threw: " + error.message);
    }
  };
  for (const [name, check] of well.validators) run(name, check);
  for (const [name, check] of wellValidators) run(name, (given) => check(well, given));
  return { findings, counts };
}

/** The fields in which two records differ, by name; the order of fields is no difference. */
function differences(a, b) {
  const differ = [];
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (canonical(a[key]) !== canonical(b[key])) differ.push(key);
  }
  return differ;
}

function canonical(value) {
  if (value === undefined) return "undefined";
  if (value === null || typeof(value) !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  return "{" + Object.keys(value).sort().filter((key) => value[key] !== undefined).map((key) => JSON.stringify(key) + ":" + canonical(value[key])).join(",") + "}";
}
