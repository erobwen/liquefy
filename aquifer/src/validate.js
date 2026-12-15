/**
 * Validation of a store: what Aquifer can say of itself, as findings that a tool shows and a
 * test asserts on (documents/invariants.md). The checks the tests make, taken out of the tests:
 * the collector's metadata against the records (`checkIntegrity`), and a conventional trace
 * from the root against what is stored.
 *
 * A finding is `{ layer, rule, severity, message, ids }`: the layer that owns the rule, the
 * rule's name in that layer's documents, "error" for a broken invariant and "warning" for what
 * is suspicious but may be right, a sentence, and the identities involved.
 *
 * It reads every record and every key of the collector, in one go: for a quiet server, a
 * tool, or a test.
 */

import { ROOT, keys } from "./gc/GcState.js";
import { strongReferences } from "./model.js";
import { checkIntegrity } from "./oracle.js";

/** A finding of a layer. */
export function finding(layer, rule, message, { severity = "error", ids = [] } = {}) {
  return { layer, rule, severity, message, ids };
}

/**
 * Validates a store. Options:
 *
 *   quiescent  the collector is idle: no cohort, no suspended cluster, and what is stored
 *              and not reached from the root is a leak (false)
 *   trace      trace from the root over strong references, for lost objects, and leaks
 *              when quiescent (true)
 *
 * Returns `{ findings, counts }`, where `counts` says how much was looked at.
 */
export function validateStore(store, { quiescent = false, trace = true } = {}) {
  const findings = [];
  const counts = { objects: store.keys("o/").length };

  // The collector's metadata, against the records (invariants.md, by the rule each names).
  for (const problem of checkIntegrity(store, { quiescent })) {
    const named = /^([A-Z]\d+):\s*/.exec(problem);
    findings.push(finding("aquifer", named === null ? "metadata" : named[1], named === null ? problem : problem.slice(named[0].length), { ids: idsIn(problem) }));
  }

  if (trace) {
    // A conventional mark: from the root, over strong references, pins included.
    const reached = new Set([ROOT]);
    const queue = [ROOT];
    const lost = new Map(); // a reference to a record that is not there → who refers to it
    while (queue.length > 0) {
      const id = queue.pop();
      const record = store.get(keys.objectKey(id));
      if (record === undefined) continue;
      for (const target of strongReferences(record).keys()) {
        if (reached.has(target)) continue;
        reached.add(target);
        if (!store.has(keys.objectKey(target))) {
          lost.set(target, id);
          continue;
        }
        queue.push(target);
      }
    }
    counts.reached = reached.size - lost.size;
    for (const [target, from] of lost) {
      findings.push(finding("aquifer", "lost", "An object refers to " + target + ", which is not stored: a dangling reference.", { ids: [from, target] }));
    }
    if (quiescent) {
      const leaked = store.keys("o/").map((key) => key.slice(2)).filter((id) => !reached.has(id));
      counts.leaked = leaked.length;
      if (leaked.length > 0) {
        findings.push(finding("aquifer", "leak", leaked.length + " objects are stored and not reachable from the root, with the collector idle: " + leaked.slice(0, 10).join(", ") + (leaked.length > 10 ? ", …" : "") + ".", { ids: leaked.slice(0, 100) }));
      }
    }
  }
  return { findings, counts };
}

/** The identities a problem's sentence names, as far as they look like identities. */
function idsIn(problem) {
  // An identity has a letter and a digit (n1h, r0); a count has only digits.
  return [...new Set((problem.match(/\b[0-9a-z]{2,12}\b/g) || []).filter((word) => /\d/.test(word) && /[a-z]/.test(word)))].slice(0, 10);
}
