/**
 * Validation of a Deepwell store: Aquifer's findings about the store under it, and Deepwell's
 * own about the records, the indexes, and what else has added a check (`well.addValidator`), such
 * as each file root (files.js). Findings are Aquifer's shape: `{ layer, rule, severity, message,
 * ids }`.
 *
 *   const { findings, counts } = validateWell(well, { quiescent: true });
 *
 * It reads every record, and every index, in one go: for a quiet server, a tool, or a test.
 * It changes nothing.
 */

import { validateStore, finding } from "@liquefy/aquifer";
import { OBJECT_CLASS, ARRAY_CLASS } from "./values.js";

/**
 * Validates a store. `quiescent` says the collector is idle (Aquifer's validation then looks
 * for leaks); `trace: false` leaves out the trace from the root.
 */
export function validateWell(well, { quiescent = false, trace = true } = {}) {
  const store = well.db.store;
  const { findings, counts } = validateStore(store, { quiescent, trace });
  const model = well.model;

  // The records: by class. Each class is registered, at a version it knows (D6 of the plan).
  const records = new Map(); // class name → identities
  for (const [key, record] of store.range("o/")) {
    const id = key.slice(2);
    const name = record && typeof(record.$class) === "string" ? record.$class : OBJECT_CLASS;
    if (!records.has(name)) records.set(name, []);
    records.get(name).push(id);
    if (name === OBJECT_CLASS || name === ARRAY_CLASS) continue;
    const registered = model.findClass(name);
    if (registered === undefined) {
      findings.push(finding("deepwell", "C4", "The record of " + id + " is of the class \"" + name + "\", which is not registered: it cannot be loaded.", { ids: [id] }));
      continue;
    }
    const version = Number.isInteger(record.$version) ? record.$version : 0;
    if (version > registered.version) {
      findings.push(finding("deepwell", "versions", "The record of " + id + " is of " + name + " version " + version + ", newer than the registered " + registered.version + ".", { ids: [id] }));
    } else if (version < registered.version && !(well.migrationScan !== null && well.migrationScan !== undefined)) {
      findings.push(finding("deepwell", "migrations", "The record of " + id + " is of " + name + " version " + version + ", not migrated to " + registered.version + ", and no migration is under way.", { severity: "warning", ids: [id] }));
    }
  }
  counts.classes = records.size;

  // Every index, against the invariants of indexes.md.
  let indexes = 0;
  well.direct++;
  try {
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
        for (const sentence of new Set(wrong)) {
          const rule = /\(([A-Z]\d+)\)\.?$/.exec(sentence);
          findings.push(finding("deepwell", rule === null ? "index" : "index " + rule[1], "The index " + id + " (" + name + "): " + sentence, { ids: [id] }));
        }
      }
    }
  } finally {
    well.direct--;
  }
  counts.indexes = indexes;

  // What else has added a check: each file root.
  for (const [name, check] of well.validators) {
    try {
      for (const found of check({ quiescent, records }) || []) findings.push(found);
    } catch (error) {
      findings.push(finding("deepwell", name, "The check \"" + name + "\" threw: " + error.message));
    }
  }
  return { findings, counts };
}
