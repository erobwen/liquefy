/**
 * The write barrier (documents/persistent-garbage-collection.md §9). It
 * runs at commit, inside the same store transaction as the mutations, on the net edge diff of
 * the transaction:
 *
 *   1. added edges, so that a move (remove A → B, add C → B) can rescue or swap before it
 *      detaches anything;
 *   2. removed edges: a removed tree edge is resolved by a quick swap, or deferred.
 *
 * New objects are placed while added edges are processed. A new object that no placed object
 * references by the end of the commit is never persisted.
 */

import { GcState, STABLE } from "./GcState.js";

/**
 * @param tx       the store transaction
 * @param created  Set of ids created in this transaction
 * @param added    Array of { source, target }: strong edges whose count went from 0 to > 0
 * @param removed  Array of { source, target }: strong edges whose count went to 0
 * @param counts   Array of { source, target, count }: every strong edge whose count changed,
 *                 with its new count, for the edge index
 * @param holds    Map from id to hold lifetime ({ transactions } or { milliseconds }), for
 *                 objects whose cut in this transaction should be held (invariant H1)
 * @param releases Set of ids whose hold should expire now
 * @param options  collector options (GcState.defaultOptions)
 * @param gc       the transaction's GcState, if it has one already: what it has read is kept,
 *                 and what the barrier reads and ticks is its to use afterwards
 */
export function applyBarrier(tx, { created, added, removed, counts = [], holds = new Map(), releases = new Set() }, options = {}, gc = new GcState(tx, options)) {
  gc.tick();

  const addedBySource = new Map();
  for (const edge of added) {
    if (!addedBySource.has(edge.source)) addedBySource.set(edge.source, []);
    addedBySource.get(edge.source).push(edge.target);
  }

  const placed = new Set();

  // The new objects are placed depth first, so that each one's subtree of new objects is placed
  // right after it (GcState.placementRegion). Their subtrees are found first, in the same order,
  // with their weights: objects and their references.
  const subtreeWeight = new Map();
  {
    const order = [];
    const childrenOf = new Map();
    const seen = new Set();
    const walk = (start) => {
      const stack = [[start, 0]];
      while (stack.length > 0) {
        const frame = stack[stack.length - 1];
        const targets = addedBySource.get(frame[0]) ?? [];
        if (frame[1] >= targets.length) {
          stack.pop();
          continue;
        }
        const target = targets[frame[1]++];
        if (!created.has(target) || seen.has(target)) continue;
        seen.add(target);
        order.push(target);
        if (!childrenOf.has(frame[0])) childrenOf.set(frame[0], []);
        childrenOf.get(frame[0]).push(target);
        stack.push([target, 0]);
      }
    };
    for (const source of addedBySource.keys()) if (!created.has(source)) walk(source);
    for (let i = order.length - 1; i >= 0; i--) {
      const id = order[i];
      let weight = 1 + (addedBySource.get(id)?.length ?? 0);
      for (const child of childrenOf.get(id) ?? []) weight += subtreeWeight.get(child);
      subtreeWeight.set(id, weight);
    }
  }
  const placementStack = [];

  const handleAdd = (source, target) => {
    const sourceState = gc.state(source);
    if (sourceState !== STABLE && gc.isReclaiming(sourceState)) {
      throw new Error(`Object ${source} is being reclaimed and cannot be modified`);
    }

    if (created.has(target) && !placed.has(target)) {
      const edges = addedBySource.get(target)?.length ?? 0;
      if (sourceState === STABLE) gc.attachNew(target, source, edges, subtreeWeight.get(target) ?? 1 + edges);
      else gc.joinCohort(target, sourceState, source);
      placed.add(target);
      placementStack.push(target);
      return;
    }

    // The target already had a referrer (invariant W2).
    gc.markShared(target);

    const targetState = gc.state(target);
    if (targetState !== STABLE && gc.isReclaiming(targetState)) {
      throw new Error(`Object ${target} is being reclaimed and cannot be referenced`);
    }
    if (sourceState === STABLE && targetState !== STABLE) {
      // Not yet marked: its pending check will find this edge (GcState.canRescue).
      if (gc.canRescue(target)) gc.rescue(target, source);
    } else if (sourceState !== STABLE && targetState !== STABLE && sourceState !== targetState) {
      gc.merge(sourceState, targetState);
    } else if (sourceState === STABLE && gc.isDeferred(target) && gc.verifiedWalk(source, target)) {
      // A relink of a deferred cut cancels it (§9.3); nothing was marked.
      gc.reparent(target, source);
    }
  };

  // Added edges, depth first: a new object placed by an edge has its own edges handled at once,
  // before the next edge of the object that placed it.
  const handleFrom = (start) => {
    const stack = [[start, 0]];
    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      const targets = addedBySource.get(frame[0]) ?? [];
      if (frame[1] >= targets.length) {
        stack.pop();
        continue;
      }
      handleAdd(frame[0], targets[frame[1]++]);
      while (placementStack.length > 0) stack.push([placementStack.pop(), 0]);
    }
  };
  for (const source of addedBySource.keys()) if (!created.has(source)) handleFrom(source);

  // New objects nothing references are never written.
  for (const id of created) {
    if (!placed.has(id)) tx.delete(`o/${id}`);
  }

  // Cover every added cross-region edge with a possible reference (invariant G2), before removals:
  // quick swap must be able to find a referrer added in this same transaction. Every edge
  // added or removed changes the weight of its source's region (invariant A3).
  for (const { source, target } of added) {
    if (!gc.meta(source)) continue; // a dropped new object
    gc.coverEdge(source, target);
    gc.addWeight(gc.regionOf(source), 1);
  }
  for (const { source } of removed) {
    if (gc.meta(source)) gc.addWeight(gc.regionOf(source), -1);
  }
  // The edge index follows the records (invariant Y1). A dropped new object has no region.
  for (const { source, target, count } of counts) {
    if (gc.meta(source)) gc.indexEdge(source, target, count);
  }
  // A removed edge across regions may have been the last that its regions' possible reference
  // stood for: it is marked for a scrub to verify (invariant G9). The target's metadata is read
  // below anyway.
  for (const { source, target } of removed) {
    const sourceMeta = gc.meta(source);
    const targetMeta = gc.meta(target);
    if (sourceMeta && targetMeta && sourceMeta.region !== targetMeta.region) gc.suspectPossibleReference(targetMeta.region, sourceMeta.region);
  }

  // Removed edges: a removed tree edge is a cut. Try a quick swap; otherwise defer it, for the
  // default delay or for the lifetime of a hold. With deferCuts off, holds are ignored and the
  // cut starts a cohort at once.
  // A hold on an object whose tree edge is not cut here has no effect: the object is still
  // attached, and which of its references is the tree edge is not the application's concern.
  // The referrers of every shared object whose tree edge is cut are found in one search: each
  // region that may hold one is read once for all of them, not once for each (invariant Y2).
  // They are candidates only; each quick swap verifies the one it takes, against the state the
  // swaps before it have left.
  const cut = removed.filter(({ source, target }) => {
    const meta = gc.meta(target);
    return meta && meta.treeParent === source && meta.shared && !gc.isImplicit(target);
  }).map(({ target }) => target);
  const candidates = cut.length > 1 ? gc.referrersOf(cut) : new Map();
  for (const { source, target } of removed) {
    const meta = gc.meta(target);
    if (!meta || meta.treeParent !== source) continue;
    // A tree edge inside a suspended cluster: the cluster's tree changes, so it is materialized
    // first, and the cut is then handled like any other (§8.2).
    if (gc.isImplicit(target)) gc.materialize(gc.suspensionOf(meta.region).cluster);
    if (gc.quickSwap(target, candidates.get(target))) continue;
    if (gc.options.deferCuts) gc.defer(target, gc.deferralFor(holds.get(target)));
    else gc.makeUnstable(target, gc.newCohort());
  }

  for (const id of releases) gc.expireNow(id);

  gc.flush();
  return { dropped: [...created].filter((id) => !placed.has(id)) };
}
