/**
 * What the visualizer shows at one frame, computed from the store contents alone.
 *
 * Everything here reads the store's keys (aquifer/src/gc/GcState.js documents them), never the
 * collector, so the same function works for a recorded timeline and, later, for a live
 * database that sends its store changes.
 */

const ROOT = "root";

/** References inside a field value, with the path they were found at. */
function references(fields) {
  const found = [];
  const visit = (value, path) => {
    if (value === null || typeof value !== "object") return;
    if (typeof value.$ref === "string") found.push({ target: value.$ref, kind: "strong", path });
    else if (typeof value.$weak === "string") found.push({ target: value.$weak, kind: "weak", path });
    else if (Array.isArray(value)) value.forEach((item, i) => visit(item, `${path}[${i}]`));
    else for (const [key, item] of Object.entries(value)) visit(item, path ? `${path}.${key}` : key);
  };
  visit(fields, "");
  return found;
}

/** A short text for an object: its first plain string or number field. */
function caption(fields) {
  for (const key of ["title", "text", "name", "value"]) {
    if (typeof fields[key] === "string" || typeof fields[key] === "number") return String(fields[key]);
  }
  return "";
}

const after = (key, prefix) => key.slice(prefix.length);

function entries(state, prefix) {
  const result = [];
  for (const [key, value] of state) if (key.startsWith(prefix)) result.push([after(key, prefix), value]);
  return result;
}

/** The cohort records, and a function from any cohort id to its root (merged-into) cohort. */
function cohortsOf(state) {
  const cohorts = new Map(entries(state, "c/").map(([id, cohort]) => [id, cohort]));
  const rootOf = (id) => {
    let cohort = cohorts.get(id);
    if (!cohort) return id;
    while (cohort.mergedInto && cohorts.has(cohort.mergedInto)) cohort = cohorts.get(cohort.mergedInto);
    return cohort.id;
  };
  return { cohorts, rootOf };
}

/** Suspended clusters (regions or meta-regions): id → { cohort (root), marked }. */
function suspensionsOf(state, rootOf) {
  const suspended = new Map();
  for (const [id, record] of entries(state, "r/")) {
    if (record.suspended) suspended.set(id, { cohort: rootOf(record.suspended.cohort), marked: record.suspended.marked });
  }
  return suspended;
}

/**
 * The suspended cluster covering a region: the region itself or a meta-region above it, or
 * null (design §7.1: an object is implicitly unstable if any cluster in its chain is suspended).
 */
function coveringOf(state, suspended) {
  return (region) => {
    for (let id = region; id; id = state.get(`r/${id}`)?.container ?? null) if (suspended.has(id)) return id;
    return null;
  };
}

/** "region" for a level-0 cluster, "meta-region" above. */
function kindOf(state, id) {
  return (state.get(`r/${id}`)?.level ?? 0) > 0 ? "meta-region" : "region";
}

/**
 * The objects of a store state, with their GC metadata and a display state:
 *   root, stable, deferred, held;
 *   unstable  explicitly unstable, not yet marked: it still has tree children;
 *   marked    explicitly unstable, marked: no tree children;
 *   suspended implicitly unstable: its region, or a meta-region above it, is suspended in a
 *             cohort (design §8.1).
 */
function objectsOf(state) {
  const { rootOf } = cohortsOf(state);
  const suspended = suspensionsOf(state, rootOf);
  const covering = coveringOf(state, suspended);
  const parents = new Set();
  for (const key of state.keys()) if (key.startsWith("t/")) parents.add(key.split("/")[1]);
  const objects = new Map();
  for (const [id, fields] of entries(state, "o/")) {
    const meta = state.get(`g/${id}`) ?? {};
    const cover = meta.cohort ? null : covering(meta.region);
    const implicit = cover !== null;
    const cohort = meta.cohort ? rootOf(meta.cohort) : implicit ? suspended.get(cover).cohort : null;
    let display = "stable";
    if (id === ROOT) display = "root";
    else if (implicit) display = "suspended";
    else if (cohort !== null) display = parents.has(id) ? "unstable" : "marked";
    else if (meta.deferred) display = meta.deferred.kind === "ms" ? "held" : "deferred";
    objects.set(id, {
      id,
      fields,
      caption: caption(fields),
      region: meta.region ?? null,
      treeParent: meta.treeParent ?? null,
      cohort,
      shared: !!meta.shared,
      deferred: meta.deferred ?? null,
      implicit,
      display,
    });
  }
  return objects;
}

function edgesOf(objects) {
  const edges = [];
  for (const object of objects.values()) {
    const byTarget = new Map();
    for (const { target, kind, path } of references(object.fields)) {
      if (!objects.has(target)) continue; // a dangling weak reference
      const key = `${kind}:${target}`;
      if (!byTarget.has(key)) byTarget.set(key, { target, kind, paths: [] });
      byTarget.get(key).paths.push(path);
    }
    for (const { target, kind, paths } of byTarget.values()) {
      const tree = kind === "strong" && objects.get(target).treeParent === object.id;
      edges.push({
        id: `${object.id}>${kind}>${target}`,
        source: object.id,
        target,
        kind: tree ? "tree" : kind,
        label: paths.join(", "),
      });
    }
  }
  return edges;
}

const STRUCTURE_OUTCOMES = {
  split: "split: a group of subtrees (or of member clusters) moved to a new cluster in the same container",
  merged: "light, so it merged into the cluster it hangs from",
  "level added": "the top level has more clusters than the cluster cap, so a meta-region one level up now holds them all",
  "level removed": "the top level is a single meta-region, so it was dissolved and its members are the top level",
  "re-homed": "re-homed: the part of it that hangs from another cluster moved there, so that each cluster stays one branch of the spanning tree",
  "at home": "checked where it hangs from: all of it hangs from one place (or what does not cannot move now)",
  "re-home skipped": "re-home skipped: it is inside a suspended or expanding cluster",
  pinned: "it has more possible references than the possible reference cap, so the object that drew most of them moved, with its subtree, to a region of its own; its former neighbours no longer share its referrers",
  "possible reference verified": "scrub: one unverified possible reference (copied in a move, or an edge under it went) checked against its source region; the source does reference into the region, so the possible reference stays",
  "possible reference removed": "scrub: one unverified possible reference (copied in a move, or an edge under it went) checked against its source region; nothing there references into the region, so the possible reference is removed",
  "possible references verified": "scrub: no unverified possible references left to verify",
  settling: "skipped: it is inside a materialized cluster that is still settling",
  suspended: "skipped: it is inside a suspended cluster",
  expanding: "skipped: it is inside a resumed cluster whose expansion is pending",
  deleted: "empty, so it was deleted",
  kept: "within bounds, kept as it is",
  unsplittable: "over the cap, but no group of subtrees has between a third and two thirds of its weight",
  gone: "already gone",
};

/** The outcomes of a step of the background sweep of possible references (Aquifer's invariant G8). */
const SWEEP_OUTCOMES = {
  "possible reference verified": "the next possible reference checked against its source region; the source does reference into the region, so the possible reference stays",
  "possible reference removed": "the next possible reference checked against its source region; nothing there references into the region (or a region is gone), so the possible reference is removed",
  "possible reference passed over": "the next possible reference names a meta-region as its source, too big to scan in a step, so it is passed over",
  "round ended": "past the last possible reference: the round has ended, and the next begins after enough transactions",
};

/** One sentence for what a frame did. */
function summarize(frame, state, previous) {
  const deleted = frame.writes.filter(([key, value]) => key.startsWith("o/") && value === null).length;
  switch (frame.kind) {
    case "start":
    case "transaction":
      return frame.label;
    case "deferral": {
      const ids = frame.ids ?? [frame.id];
      if (ids.length > 1) {
        const started = frame.cohort ? ` The ${ids.length - (frame.swapped ?? 0)} with no verified referrer start cohort ${frame.cohort} together.` : "";
        return `The deferrals of ${ids.length} cuts made together are due: ${ids.join(", ")}.${frame.swapped ? ` Quick swap re-parented ${frame.swapped}.` : ""}${started}`;
      }
      if (frame.outcome === "swapped") return `The deferral of ${frame.id} is due. Quick swap found another verified referrer: it is re-parented.`;
      const cohort = state.get(`g/${frame.id}`)?.cohort;
      return `The deferral of ${frame.id} is due. No verified referrer, so it starts cohort ${cohort ?? "?"}.`;
    }
    case "structure":
      return `Structure task of ${kindOf(state.has(`r/${frame.region}`) ? state : previous, frame.region)} ${frame.region}: ${STRUCTURE_OUTCOMES[frame.outcome] ?? frame.outcome}.`;
    case "expand":
      if (frame.region) return `Expand ${kindOf(state, frame.region)} ${frame.region} (${frame.cohort}): it was resumed, so every object in it follows its references and rescues the unstable objects it finds${frame.more ? ", one region a step: more are left" : ""}.`;
      return `Expand ${frame.ids[0]} (${frame.cohort}): it is stable again, so the unstable objects it references are rescued.`;
    case "mark":
      if (frame.settle) return `Settle ${kindOf(state, frame.settle)} ${frame.settle} (${frame.cohort}): it was materialized, and its regions are gone through one a step. The next region's anchors go back on the mark list, and what its other objects reference is queued for a check.`;
      if (frame.region) {
        const meta = kindOf(state, frame.region) === "meta-region";
        return `Mark ${kindOf(state, frame.region)} ${frame.region} (${frame.cohort}): the tree edges that leave it are cut, as marking its objects one by one would have done. The edges inside it stay.${meta ? " They are found from its tree-edge counts, descending only into members with edges that leave it." : ""}`;
      }
      if (frame.suspended) {
        if (kindOf(state, frame.suspended) === "meta-region") return `Mark ${frame.ids[0]} (${frame.cohort}): everything in the meta-region ${frame.suspended} around it is condemned to this cohort (its counters say so: no tree edge enters it, nothing in it is deferred or in another cohort), so the whole meta-region is suspended at once, with every region in it, and the tree edges that leave it are cut.`;
        return `Mark ${frame.ids[0]} (${frame.cohort}): everything in its region ${frame.suspended} is condemned to this cohort, so the whole region is suspended at once instead of marked object by object, and the tree edges that leave it are cut.`;
      }
      return `Mark ${frame.ids[0]} (${frame.cohort}): its tree children become unstable, unless a shared child finds a replacement parent.`;
    case "check": {
      const items = [];
      if (frame.ids.length) items.push(`${frame.ids.length} object${frame.ids.length === 1 ? "" : "s"}`);
      if (frame.regions?.length) items.push(`suspended cluster${frame.regions.length === 1 ? "" : "s"} ${frame.regions.join(", ")}`);
      const what = `Check ${items.join(" and ")} of ${frame.cohort}: look for a stable referrer of each, in its region and the regions with possible references into it (for a suspended cluster: only from outside it, through the possible references at its own level).`;
      if (!frame.reclaimed) return what;
      return `${what} None found and nothing left to do, so the cohort is closed under "is referenced by": ${reclaimedText(deleted, frame)} in the same step.`;
    }
    case "reclaim":
      return `Reclaim ${frame.cohort}: closed under "is referenced by", so ${reclaimedText(deleted, frame)}.${frame.more ? " More of it is left for the next step: a step deletes at most its budget." : ""}`;
    case "sweep": {
      // The possible reference the step took is where the sweep now is (meta/sweep).
      const at = state.get("meta/sweep")?.after;
      const named = at && frame.outcome !== "round ended" ? ` (${possibleReferenceText(at)})` : "";
      return `Sweep, when nothing else is to be done: ${SWEEP_OUTCOMES[frame.outcome] ?? frame.outcome}${named}.`;
    }
    default:
      return frame.label ?? frame.kind;
  }
}

function reclaimedText(deleted, frame) {
  const objects = `${frame.more ? "" : "its "}${deleted} object${deleted === 1 ? " is" : "s are"} reclaimed`;
  const regions = frame.regions?.length ? `, with cluster${frame.regions.length === 1 ? "" : "s"} ${frame.regions.join(", ")} deleted whole` : "";
  return objects + regions;
}

/** What changed between two states, as short sentences. */
function changesBetween(previousObjects, objects, previous, state) {
  const changes = [];
  const moves = new Map();
  for (const [id, now] of objects) {
    const before = previousObjects.get(id);
    if (!before) {
      changes.push(`${id} created in ${now.region}${now.treeParent ? `, tree parent ${now.treeParent}` : ""}`);
      continue;
    }
    // Implicit members change with their region; that is reported per region below.
    if (before.implicit || now.implicit) {
      if (before.implicit && now.cohort === null && before.treeParent !== now.treeParent) changes.push(`${id} re-parented from ${before.treeParent} to ${now.treeParent}`);
      if (before.implicit && !now.implicit && now.cohort !== null) changes.push(`${id} became unstable in ${now.cohort}`);
      continue;
    }
    if (before.cohort === null && now.cohort !== null) changes.push(`${id} became unstable in ${now.cohort}`);
    if (before.cohort !== null && now.cohort === null) changes.push(`${id} rescued, tree parent ${now.treeParent}`);
    if (before.cohort !== null && now.cohort !== null && before.cohort !== now.cohort) changes.push(`${id} moved to cohort ${now.cohort} (merge)`);
    if (before.cohort !== null && now.cohort !== null && before.display === "unstable" && now.display === "marked") changes.push(`${id} marked`);
    if (!before.deferred && now.deferred) changes.push(`${id} deferred until ${deadline(now.deferred)}`);
    if (before.deferred && !now.deferred && now.treeParent) changes.push(`${id}'s deferral ended, tree parent ${now.treeParent}`);
    if (before.treeParent && now.treeParent && before.treeParent !== now.treeParent) changes.push(`${id} re-parented from ${before.treeParent} to ${now.treeParent}`);
    if (!before.shared && now.shared) changes.push(`${id} is now shared (it has had two referrers)`);
    if (before.region !== now.region) {
      const key = `${before.region} → ${now.region}`;
      moves.set(key, (moves.get(key) ?? 0) + 1);
    }
  }
  for (const [key, count] of moves) changes.push(`${count} object${count === 1 ? "" : "s"} moved region ${key}`);
  for (const [key, record] of state) {
    if (!key.startsWith("r/")) continue;
    const region = after(key, "r/");
    const was = previous.get(key)?.suspended ?? null;
    const is = record.suspended ?? null;
    const kind = kindOf(state, region);
    const members = record.objects ?? [...objects.values()].filter((o) => o.region === region).length;
    if (!was && is) changes.push(`${kind} ${region} suspended in ${is.cohort}: its ${members} objects are unstable as a unit`);
    if (was && !is && !record.suspended) {
      // A resume marks the cluster as expanding (GcState.resume); a materialize sets
      // materializedIn; a cluster suspended around this one takes its suspension over.
      if (record.expanding) changes.push(`${kind} ${region} resumed: its anchor is rescued, and its internal tree is valid again`);
      else if (record.materializedIn && record.materializedIn !== previous.get(key)?.materializedIn) changes.push(`${kind} ${region} materialized: its objects are marked object by object from now on`);
      else changes.push(`${kind} ${region}: its suspension is now part of the cluster suspended around it`);
    }
    const container = record.container ?? null;
    const wasContainer = previous.get(key)?.container ?? null;
    if (previous.has(key) && container !== wasContainer) changes.push(`${kind} ${region} moved ${wasContainer ? `from ${wasContainer} ` : ""}${container ? `into ${container}` : "to the top level"}`);
  }
  for (const id of previousObjects.keys()) if (!objects.has(id)) changes.push(`${id} reclaimed`);
  for (const key of state.keys()) {
    if (key.startsWith("r/") && !previous.has(key)) {
      const record = state.get(key);
      changes.push(record.level > 0 ? `meta-region ${after(key, "r/")} created at level ${record.level}` : `region ${after(key, "r/")} created`);
    }
    if (key.startsWith("e/") && !previous.has(key)) changes.push(`possible reference ${possibleReferenceText(key)} added${state.get(key) === "copy" ? ", copied in a move: unverified" : ""}`);
    else if (key.startsWith("e/") && previous.get(key) === true && state.get(key) === "copy") changes.push(`possible reference ${possibleReferenceText(key)} marked unverified: it may be stale, and is scrubbed`);
    else if (key.startsWith("e/") && previous.get(key) === "copy" && state.get(key) === true) changes.push(`possible reference ${possibleReferenceText(key)} verified`);
  }
  for (const key of previous.keys()) {
    if (key.startsWith("r/") && !state.has(key)) changes.push(`${kindOf(previous, after(key, "r/"))} ${after(key, "r/")} deleted`);
    if (key.startsWith("e/") && !state.has(key)) changes.push(`possible reference ${possibleReferenceText(key)} removed`);
  }
  return changes;
}

function possibleReferenceText(key) {
  const [, target, source] = key.split("/");
  return `${source} → ${target}`;
}

export function deadline(deferred) {
  return deferred.kind === "ms" ? `${(deferred.at / 1000).toFixed(1)} s` : `transaction ${deferred.at}`;
}

/**
 * Describes the store at a frame.
 *
 * @param state     the store after the frame (Map key → value)
 * @param previous  the store before it (Map), for highlights and changes
 * @param frame     the frame, or null
 */
export function describe(state, previous = new Map(), frame = null) {
  const objects = objectsOf(state);
  const previousObjects = objectsOf(previous);
  const { cohorts, rootOf } = cohortsOf(state);

  // Objects deleted in this frame are shown as ghosts, as they were before.
  const reclaimed = [...previousObjects.keys()].filter((id) => !objects.has(id));
  const shown = new Map(objects);
  for (const id of reclaimed) shown.set(id, { ...previousObjects.get(id), display: "reclaimed" });

  const suspended = suspensionsOf(state, rootOf);
  // Clusters at every level: regions (level 0) hold objects, meta-regions hold clusters.
  const regions = new Map();
  for (const [id, record] of entries(state, "r/")) {
    regions.set(id, {
      id,
      level: record.level ?? 0,
      container: record.container ?? null,
      members: 0,
      objects: record.objects ?? 0,
      pending: state.has(`s/${id}`),
      ghost: false,
      suspended: suspended.get(id) ?? null,
      // For the panel of a selected cluster: its record, and where it hangs in the tree.
      record,
      entries: [], // tree edges into it: { cluster, count }, from its P/ keys
      exits: [], // tree edges out of it, from its T/ keys
      possibleFrom: [], // possible references on it: { source, copied }
      possibleInto: [], // clusters it has possible references into
    });
  }
  for (const [key, value] of state) {
    const kind = key.slice(0, 2);
    if (kind !== "P/" && kind !== "T/") continue;
    const [, cluster, other] = key.split("/");
    const region = regions.get(cluster);
    if (region) (kind === "P/" ? region.entries : region.exits).push({ cluster: other, count: value });
  }
  for (const object of shown.values()) {
    if (!object.region) continue;
    if (!regions.has(object.region)) {
      regions.set(object.region, { id: object.region, level: 0, container: null, members: 0, objects: 0, pending: false, ghost: true, suspended: null, record: null, entries: [], exits: [], possibleFrom: [], possibleInto: [] });
    }
    if (object.display !== "reclaimed") regions.get(object.region).members++;
  }
  for (const region of regions.values()) {
    if (region.level > 0) region.members = [...regions.values()].filter((other) => other.container === region.id).length;
  }

  const possibleReferences = entries(state, "e/").map(([key, value]) => {
    const [target, source] = key.split("/");
    return { id: `possible:${source}>${target}`, source, target, copied: value === "copy", level: state.get(`r/${target}`)?.level ?? 0 };
  }).filter((possible) => regions.has(possible.source) && regions.has(possible.target));
  for (const possible of possibleReferences) {
    regions.get(possible.target).possibleFrom.push({ source: possible.source, copied: possible.copied });
    regions.get(possible.source).possibleInto.push(possible.target);
  }

  const activeCohorts = [...cohorts.values()]
    .filter((cohort) => !cohort.mergedInto)
    .map((cohort) => ({
      id: cohort.id,
      state: cohort.state,
      expand: entries(state, `w/${cohort.id}/expand/`).map(([item]) => item),
      mark: entries(state, `w/${cohort.id}/mark/`).map(([item]) => item),
      check: entries(state, `w/${cohort.id}/check/`).map(([item]) => item),
      absorbed: cohort.absorbed,
      members: [...objects.values()].filter((object) => object.cohort === cohort.id).map((object) => object.id),
      regions: [...suspended].filter(([, s]) => s.cohort === cohort.id).map(([id]) => id),
    }));

  const deferrals = [...objects.values()]
    .filter((object) => object.deferred)
    .map((object) => ({ id: object.id, kind: object.deferred.kind, deadline: deadline(object.deferred) }));

  const written = new Set();
  const subject = new Set(frame?.ids ?? (frame?.id ? [frame.id] : []));
  for (const [key] of frame?.writes ?? []) {
    if (key.startsWith("o/") || key.startsWith("g/")) written.add(key.slice(2));
  }

  return {
    objects: [...shown.values()],
    edges: edgesOf(shown),
    regions: [...regions.values()],
    possibleReferences,
    cohorts: activeCohorts,
    deferrals,
    structureTasks: entries(state, "s/").map(([id]) => id),
    rehomeTasks: [...entries(state, "x/"), ...entries(state, "z/")].map(([id]) => id),
    // The background sweep of possible references: the possible reference it verified last, null between rounds.
    sweep: state.get("meta/sweep") ?? null,
    clock: state.get("meta/clock") ?? 0,
    highlight: {
      subject,
      read: new Set(frame?.reads ?? []),
      written,
      region: frame?.region ?? frame?.suspended ?? null,
    },
    summary: frame ? summarize(frame, state, previous) : "",
    caption: frame?.caption ?? null,
    changes: frame ? changesBetween(previousObjects, objects, previous, state) : [],
    rootOf,
  };
}
