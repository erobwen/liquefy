/**
 * The incremental collector (documents/persistent-garbage-collection.md §10).
 *
 * Each call to step() runs one unit of work in its own store transaction:
 *
 *   0. a due deferred cut: retry quick swap, otherwise start a cohort with it (§9.3)
 *
 * or, for an active cohort picked round-robin, one step of its ladder:
 *
 *   1. expand  a rescued object: rescue the unstable objects it references
 *   2. mark    an unstable object: its tree children become unstable in the same cohort,
 *              except shared children that find a verified replacement parent (§10.2)
 *   3. check   a batch of unchecked members: look for a stable referrer of each
 *   4. reclaim when all lists are empty, the cohort is closed under "is referenced by"
 *
 * Referrers are found with GcState.referrersOf, which with a single region scans every record
 * (O(database) per call). Regions are what make it local.
 */

import { GcState, STABLE, keys, isRegionItem, isSettleItem, regionOfItem } from "./GcState.js";
import { runStructureTask, runRehomeTask, runScrubTask, runSweepStep, SWEEP_KEY } from "./regions.js";

export class Collector {
  /**
   * @param store      the MemoryStore
   * @param onReclaim  optional hook, called inside the reclaim step with the ids being
   *                   deleted, before the step commits. Tests use it to check safety
   *                   against the committed state.
   * @param onReclaimed optional hook, called after a step that reclaimed objects has
   *                   committed, with their ids, before anything else can run. The layer
   *                   above uses it to forget them: what is called here is final. In a batch
   *                   of a store whose batch is atomic, the steps commit with the batch, and
   *                   it is called once the batch has.
   * @param options    collector options (GcState.defaultOptions)
   */
  constructor(store, { onReclaim, onReclaimed, isHeld = null, pinHeld = null, isPinnedIn = () => false, options = {} } = {}) {
    this.store = store;
    this.onReclaim = onReclaim;
    this.onReclaimed = onReclaimed;
    // Lazy pins (design §9.4, invariant H2): what the layer above holds, and how to pin it.
    this.isHeld = isHeld;
    this.pinHeld = pinHeld;
    this.pinRequests = [];
    this.commitCost = 0; // milliseconds the last batch of steps took to commit: kept out of a turn's steps (run)
    this.deferralCohort = null; // { group, cohort }: the cohort that the last step's due cuts started
    this.isPinnedIn = isPinnedIn;
    this.reclaimedInStep = [];
    this.reclaimedInBatch = null; // what the steps of an atomic batch reclaimed, until it commits
    this.options = options;
    this.lastCohort = null;
    /** What the last step did, for tools such as the visualizer: { kind, ... }, or null. */
    this.lastStep = null;
    this.stats = {
      steps: 0,
      expand: 0,
      mark: 0,
      check: 0,
      reclaim: 0,
      reclaimed: 0,
      deferralsResolved: 0,
      deferralsSwapped: 0,
      replacementParents: 0,
      /** Objects made explicitly unstable by marking: what suspension saves. */
      detached: 0,
      suspended: 0,
      suspendedMeta: 0,
      regionsReclaimed: 0,
      structure: {},
      /** The outcomes of the background sweep of possible references (invariant G8). */
      sweep: {},
    };
  }

  gc(tx) {
    return new GcState(tx, this.options);
  }

  /** True when there is no active cohort and no pending deferral. */
  isIdle() {
    return (
      this.store.first("k/") === undefined &&
      ["d/", "h/", "s/", "x/", "z/"].every((prefix) => this.store.first(prefix) === undefined)
    );
  }

  /**
   * Runs up to `maxSteps` steps. Returns the number of steps run.
   * With `flush`, deferrals are resolved even before their deadline.
   */
  run(maxSteps = Infinity, { flush = false, deadline = Infinity } = {}) {
    // Steps run in batches of the store: one commit for the steps of a turn, not one for each
    // (the store's batch()). A step that pins what is held is an application transaction, which
    // can be refused, and runs on its own. With `deadline` (performance.now()), steps stop when
    // it has passed.
    let steps = 0;
    let idle = false;
    // The deadline is for the turn, and a batch's commit is part of it: steps stop when what is
    // left is what the last commit took, at most half of the turn; and no step is begun that
    // would pass that if it took what the steps before it did.
    const timed = deadline !== Infinity;
    const begun = timed ? performance.now() : 0;
    const stepsUntil = timed ? deadline - Math.min(this.commitCost, (deadline - begun) / 2) : Infinity;
    const outOfTime = () => {
      if (!timed) return false;
      const now = performance.now();
      return now >= stepsUntil || (steps > 0 && now + (now - begun) / steps > stepsUntil);
    };
    const atomic = this.store.batchIsAtomic === true;
    const batch = typeof(this.store.batch) !== "function" ? (fn) => fn() : (fn) => {
      // A batch that is atomic commits its steps at its end, or none of them: what they reclaimed
      // is final only then.
      if (!atomic) return this.store.batch(fn);
      this.reclaimedInBatch = [];
      let reclaimed;
      try {
        this.store.batch(fn);
        reclaimed = this.reclaimedInBatch;
      } finally {
        this.reclaimedInBatch = null;
      }
      if (reclaimed.length > 0) this.onReclaimed?.(reclaimed);
    };
    while (steps < maxSteps && !idle) {
      if (this.pinRequests.length > 0) {
        this.step({ flush });
        steps++;
      } else {
        let stepsEnded = 0;
        batch(() => {
          while (steps < maxSteps && this.pinRequests.length === 0) {
            if (!this.step({ flush })) {
              idle = true;
              break;
            }
            steps++;
            if (outOfTime()) break;
          }
          if (timed) stepsEnded = performance.now();
        });
        if (timed) this.commitCost = performance.now() - stepsEnded; // what the batch took after its last step
      }
      if (outOfTime()) break;
    }
    return steps;
  }

  /**
   * Runs until idle, resolving deferrals regardless of their deadline. Throws if that takes
   * more than `limit` steps.
   */
  runUntilIdle(limit = 1_000_000) {
    const steps = this.run(limit, { flush: true });
    if (!this.isIdle()) throw new Error(`Collector not idle after ${limit} steps`);
    return steps;
  }

  /**
   * Runs one unit of work. Returns false if there was nothing to do.
   *
   * The order finishes what can be finished first, so that cohorts live as short as possible
   * (fewer merges, fewer rescues of objects in long-waiting cohorts, space freed sooner):
   *
   *   1. a ready cohort - nothing left to expand or mark - is checked, and reclaimed in the
   *      same step if the check rescued nothing
   *   2. a due deferral
   *   3. structure tasks and the other cohorts' ladders, alternately (cohorts round-robin)
   *   4. when there is nothing else, a step of the background sweep of possible references (G8)
   *
   * Ready cohorts only come from work done in 2 and 3, so they cannot starve the rest; and
   * alternating keeps structure tasks (pure housekeeping) from delaying marking, and the
   * reverse.
   */
  step({ flush = false } = {}) {
    // Held objects that a cohort was about to reclaim are pinned first, in an application
    // transaction of their own: its barrier rescues them, or materializes their clusters (H2).
    if (this.pinRequests.length > 0) {
      const ids = this.pinRequests;
      this.pinRequests = [];
      this.stats.steps++;
      this.pinHeld(ids);
      this.lastStep = { kind: "pin", ids };
      return true;
    }
    this.reclaimedInStep = [];
    let worked;
    try {
      worked = this.stepInTransaction({ flush });
    } catch (error) {
      this.reclaimedInStep = [];
      throw error;
    }
    const reclaimed = this.reclaimedInStep;
    this.reclaimedInStep = [];
    if (reclaimed.length === 0) return worked;
    if (this.reclaimedInBatch !== null) this.reclaimedInBatch.push(...reclaimed);
    else this.onReclaimed?.(reclaimed);
    return worked;
  }

  stepInTransaction({ flush }) {
    const previous = this.lastStep?.kind ?? null;
    this.lastStep = null;
    return this.store.transaction((tx) => {
      const gc = this.gc(tx);
      try {
        return this.stepWith(gc, previous, flush);
      } finally {
        gc.flush(); // what the step held back: its cluster records, written once
      }
    });
  }

  stepWith(gc, previous, flush) {
    {
      // What to do is chosen from keys alone (K1): no cohort record is read but the one chosen.
      // Cuts due together that a step has begun on are finished first, before ready cohorts:
      // otherwise the cohort they started is checked and reclaimed before the rest can join it.
      const group = this.deferralCohort === null ? null : this.deferralCohort.group;
      const continuing = group !== null && gc.tx.first(group + "/") !== undefined;
      const ready = continuing ? null : gc.readyCohort();
      if (ready) {
        this.stats.steps++;
        this.finish(gc, ready);
        return true;
      }

      // The deferrals due together, the cuts of one transaction, are resolved together: one
      // search for their referrers, and those not swapped start one cohort together, so that
      // what was removed together is marked, suspended and reclaimed together (§8.1). A step
      // takes deferralBudget of them, and the next ones join the cohort it started.
      const deferred = gc.dueDeferrals(flush, gc.options.deferralBudget);
      if (deferred.length > 0) {
        this.stats.steps++;
        const outcomes = this.resolveDeferrals(gc, deferred, deferred.group);
        this.lastStep = { kind: "deferral", id: deferred[0], ids: deferred, outcome: outcomes.cohort === null ? "swapped" : "cohort", cohort: outcomes.cohort, swapped: outcomes.swapped };
        return true;
      }

      // Re-home tasks, and then possible reference scrubs, wait until no other structure task is pending:
      // they are the lazy ones.
      const structure = gc.tx.first("s/") ?? gc.tx.first("x/") ?? gc.tx.first("z/");
      const active = gc.hasActiveCohorts();
      if (structure !== undefined && (!active || previous !== "structure")) {
        this.stats.steps++;
        const run = { s: runStructureTask, x: runRehomeTask, z: runScrubTask }[structure[0]];
        const outcome = run(gc, structure.slice(2));
        this.stats.structure[outcome] = (this.stats.structure[outcome] ?? 0) + 1;
        this.lastStep = { kind: "structure", region: structure.slice(2), outcome };
        return true;
      }

      // Nothing else to do: a step of the background sweep of possible references, if a round is under
      // way or due (G8). It is the lowest priority work there is.
      if (!active) return this.sweepStep(gc);
      // Round robin over the active cohorts, one key read a step (K1).
      const next = gc.nextActiveCohort(this.lastCohort);
      this.lastCohort = next;
      this.stats.steps++;
      this.ladder(gc, next);
      return true;
    }
  }

  /** A step of the background sweep of possible references (invariant G8). False if there is none to take. */
  sweepStep(gc) {
    if (!gc.options.sweep) return false;
    const outcome = runSweepStep(gc);
    if (outcome === null) return false;
    this.stats.steps++;
    this.stats.sweep[outcome] = (this.stats.sweep[outcome] ?? 0) + 1;
    this.lastStep = { kind: "sweep", outcome };
    return true;
  }

  /**
   * A ready cohort: check what is left to check, and if that rescued nothing (no expand items,
   * nothing to mark), the cohort is closed under "is referenced by": reclaim it, in the same
   * step if the check left room in the step's budget, otherwise in the next. Nothing can come to
   * refer to its members in between: nothing outside refers to them, and what is held is looked
   * at again before the reclaim (H2).
   */
  finish(gc, cohort) {
    if (cohort.pending.check > 0) {
      const batch = this.takeChecks(gc, cohort.id);
      const cost = batch.reduce((sum, item) => sum + this.checkCost(gc, item), 0); // before the check, which may take a cluster apart
      this.stats.check++;
      this.lastStep = { ...checkStep(cohort.id, batch), reclaimed: false };
      this.check(gc, batch, cohort.id);
      const { pending } = gc.cohort(gc.findCohort(cohort.id));
      if (pending.expand > 0 || pending.mark > 0 || pending.check > 0) return;
      // What the check took counts against the reclaim: a step does the work of one budget.
      const room = gc.options.reclaimBudget - cost;
      if (room <= 0) return; // reclaimed by the next step
      if (this.holdsBack(gc, cohort.id)) return;
      this.lastStep.reclaimed = true;
      this.stats.reclaim++;
      this.reclaim(gc, cohort.id, room);
      return;
    } else {
      if (cohort.state !== "reclaiming" && this.holdsBack(gc, cohort.id)) return;
      this.lastStep = { kind: "reclaim", cohort: cohort.id, ids: [] };
    }
    this.stats.reclaim++;
    this.reclaim(gc, cohort.id);
  }

  /**
   * Before a cohort is reclaimed (invariant H2): the objects in it that the layer above holds are
   * not reclaimed, but pinned, in the next step; the pins rescue them, and the cohort is decided
   * again. Its members are read from keys: its explicit members, and those of the regions inside
   * its suspended clusters. Returns whether pins were asked for.
   */
  holdsBack(gc, root) {
    if (this.isHeld === null) return false;
    const held = [];
    for (const familyId of gc.cohortFamily(root)) {
      for (const key of gc.tx.keys(keys.memberPrefix(familyId))) {
        const id = key.slice(keys.memberPrefix(familyId).length);
        if (this.isHeld(id)) held.push(id);
      }
      for (const cluster of gc.suspendedRegions(familyId)) {
        for (const region of gc.levelZeroRegions(cluster)) {
          for (const id of gc.regionMembers(region)) if (this.isHeld(id)) held.push(id);
        }
      }
    }
    if (held.length === 0) return false;
    // A pin rescues what it pins: a held object that is in a cohort though its pin is stored means
    // the pin did not work, and the cohort would never be decided. That is said, rather than
    // waited for for ever. The stored pin is read, not remembered: an object pinned, let go,
    // unpinned (by the release, or by the application), cut and held again is asked for again.
    const stuck = held.filter((id) => this.isPinnedIn(gc.tx, id));
    if (stuck.length > 0) throw new Error(`Held objects ${stuck.join(", ")} stay in cohort ${root} though they are pinned (invariant H2)`);
    this.pinRequests.push(...held);
    this.lastStep = { kind: "hold", cohort: root, ids: held };
    return true;
  }

  /** A deferred cut is due: retry quick swap, otherwise it becomes the start of a new cohort. */
  resolveDeferral(gc, id) {
    return this.resolveDeferrals(gc, [id]).cohort === null;
  }

  /**
   * Resolves deferred cuts that came due together: each is quick-swapped if it can be, its
   * referrers found in one search with the others'; the rest start one cohort. A step resolves
   * `deferralBudget` of them: those of the same `group` (one deadline, one transaction's cuts)
   * that a later step resolves join the cohort the earlier one started, while it still takes
   * members, so that what was cut together is still collected together. Returns
   * `{ cohort, swapped }`: the cohort, or null if every one was swapped, and how many were.
   */
  resolveDeferrals(gc, ids, group = null) {
    const shared = ids.filter((id) => gc.meta(id)?.shared);
    const candidates = shared.length > 1 ? gc.referrersOf(shared) : new Map();
    let cohort = null;
    const earlier = this.deferralCohort;
    if (group !== null && earlier && earlier.group === group && gc.cohort(earlier.cohort)) {
      const root = gc.findCohort(earlier.cohort);
      if (gc.cohort(root).state === "active") cohort = root;
    }
    let swapped = 0;
    for (const id of ids) {
      this.stats.deferralsResolved++;
      if (gc.quickSwap(id, candidates.get(id))) {
        this.stats.deferralsSwapped++;
        swapped++;
        continue;
      }
      cohort ??= gc.newCohort();
      gc.makeUnstable(id, cohort);
    }
    if (group !== null && cohort !== null) this.deferralCohort = { group, cohort };
    return { cohort, swapped };
  }

  ladder(gc, cohortId) {
    const cohort = gc.cohort(cohortId);
    if (cohort.pending.expand > 0) {
      const [id] = gc.take(cohortId, "expand");
      this.stats.expand++;
      this.lastStep = isRegionItem(id)
        ? { kind: "expand", cohort: cohortId, ids: [], region: regionOfItem(id) }
        : { kind: "expand", cohort: cohortId, ids: [id] };
      this.expand(gc, id, cohortId);
    } else if (cohort.pending.mark > 0) {
      const [id] = gc.take(cohortId, "mark");
      this.stats.mark++;
      if (isSettleItem(id)) {
        // The next region of a materialized cluster (GcState.settle).
        this.lastStep = { kind: "mark", cohort: cohortId, ids: [], settle: id.slice(1) };
        if (gc.regionExists(id.slice(1))) gc.settle(id.slice(1));
        return;
      }
      this.lastStep = isRegionItem(id)
        ? { kind: "mark", cohort: cohortId, ids: [], region: regionOfItem(id) }
        : { kind: "mark", cohort: cohortId, ids: [id] };
      this.mark(gc, id, cohortId);
    } else if (cohort.pending.check > 0) {
      const batch = this.takeChecks(gc, cohortId);
      this.stats.check++;
      this.lastStep = checkStep(cohortId, batch);
      this.check(gc, batch, cohortId);
    } else {
      // A ready cohort that round robin reached, as when a group of due cuts is half resolved
      // and ready cohorts wait: reclaimed as finish() reclaims, after what is held (H2).
      this.finish(gc, cohort);
    }
  }

  /**
   * A newly stable object rescues the unstable objects it references.
   *
   * The expand item is an obligation of this cohort: members of it may have been checked while
   * this object was still a member, counting it as a referrer inside the cohort. If the object
   * has meanwhile become unstable in another cohort, its eventual rescue will queue its
   * expansion there, out of this cohort's sight. So the two cohorts' fates are now linked, and
   * they merge.
   */
  expand(gc, id, cohortId) {
    if (isRegionItem(id)) {
      // A resumed cluster (§8.2): every object in it that is still stable expands, one
      // level-0 region a step, in the order of their ids. Structure tasks leave an expanding
      // cluster alone, so the regions in it stay the same meanwhile.
      const cluster = regionOfItem(id);
      if (!gc.regionExists(cluster)) return;
      const done = gc.cluster(cluster).expanded ?? null;
      const regions = gc.levelZeroRegions(cluster).sort();
      const next = regions.find((region) => done === null || region > done);
      if (next !== undefined) for (const member of gc.regionMembers(next)) this.expand(gc, member, cohortId);
      if (next !== undefined && regions[regions.length - 1] !== next) {
        gc.patchCluster(cluster, { expanded: next });
        gc.push(gc.findCohort(cohortId), "expand", id);
        if (this.lastStep) this.lastStep.more = true;
        return;
      }
      gc.patchCluster(cluster, { expanding: false, expanded: null });
      gc.scheduleInside(cluster);
      return;
    }
    if (!gc.meta(id)) return; // reclaimed since; its own cohort's checks covered its referrers
    const state = gc.state(id);
    if (state !== STABLE) {
      if (!gc.isReclaiming(state)) gc.merge(cohortId, state); // being reclaimed: as good as gone
      return;
    }
    for (const target of gc.outgoing(id)) {
      // An unmarked target is left to its pending check (GcState.canRescue).
      if (gc.state(target) !== STABLE && gc.canRescue(target)) gc.rescue(target, id);
    }
  }

  /**
   * An unstable object's tree children become unstable in the same cohort.
   *
   * A shared child first looks for a replacement parent: another referrer that passes the
   * verified walk (§10.2, invariant W1). If it finds one, it is re-parented there and marking
   * does not descend into it. This keeps a cut from marking a structure that is still reachable
   * some other way, such as the rest of a queue after a dequeue.
   */
  mark(gc, id, cohortId) {
    if (isRegionItem(id)) {
      this.markRegion(gc, regionOfItem(id), cohortId);
      return;
    }
    if (!gc.meta(id)) return; // reclaimed by another cohort since it was queued
    if (gc.state(id) !== gc.findCohort(cohortId)) return; // rescued since it was queued (only possible once marked)
    // In a suspended cluster since it was queued: the cluster's item marks it.
    if (gc.suspensionOf(gc.regionOf(id)) !== null) return;

    // Suspension (§8.1): if everything in a cluster containing this object is condemned to this
    // cohort, the whole cluster is marked at once instead of object by object. The highest
    // such cluster is taken: a whole branch of meta-regions is suspended at the top level where
    // it is complete.
    if (gc.options.suspension) {
      const root = gc.findCohort(cohortId);
      const chain = gc.chain(gc.regionOf(id));
      for (let level = chain.length - 1; level >= 0; level--) {
        if (!gc.suspendable(chain[level], root)) continue;
        // Suspend it and begin to cut its exits, a budget of them a step (markRegion).
        gc.suspend(chain[level], root);
        this.markRegion(gc, chain[level], cohortId);
        this.stats.suspended++;
        if (level > 0) this.stats.suspendedMeta++;
        if (this.lastStep) this.lastStep.suspended = chain[level];
        return;
      }
    }

    // At most a step's budget of children at a time: an object with more comes back. No more
    // of them are read than that, and one to know that there are more.
    const budget = gc.options.stepBudget;
    const children = gc.treeChildren(id, budget + 1);
    this.detach(gc, children.slice(0, budget).map((child) => [id, child]), cohortId);
    if (children.length > budget) gc.push(gc.findCohort(cohortId), "mark", id);
  }

  /**
   * Cuts tree edges [parent, child] whose parents are unstable in the cohort: each child
   * becomes unstable too. A shared child first looks for a replacement parent: another
   * referrer that passes the verified walk (§10.2, invariant W1). If it finds one, it is
   * re-parented there and marking does not descend into it. This keeps a cut from marking a
   * structure that is still reachable some other way, such as the rest of a queue after a
   * dequeue.
   */
  detach(gc, edges, cohortId) {
    const shared = edges.map(([, child]) => child).filter((child) => gc.meta(child).shared);
    const referrers = shared.length > 0 ? gc.referrersOf(shared) : new Map();
    for (const [parent, child] of edges) {
      if (referrers.has(child)) {
        const candidates = referrers.get(child).filter((source) => source !== parent);
        const replacement = gc.findVerifiedReferrer(child, candidates);
        if (replacement !== null) {
          gc.reparent(child, replacement);
          this.stats.replacementParents++;
          continue;
        }
      }
      gc.makeUnstable(child, cohortId);
      this.stats.detached++;
    }
  }

  /**
   * Marks a suspended cluster (§8.1): the tree edges that leave it are cut, as marking its
   * objects one by one would have done; the edges inside it stay. Then the cluster is queued
   * for its check.
   *
   * The exits are found from the T/ counts: from a meta-region, only the members with tree
   * edges leaving it are descended into, down to the level-0 regions where those edges start,
   * whose objects' tree children are read. The cost follows the boundary, not the size.
   *
   * A step cuts a budget of exits (B1, U3): the search stops when it has found that many, and
   * the cluster's item goes back on the mark list. No place is kept: a cut exit is no longer a
   * tree edge, so the next step finds the ones that are left. Until the last is cut the
   * suspension is not `marked`, and the cluster is not checked.
   */
  markRegion(gc, cluster, cohortId) {
    const suspended = gc.regionExists(cluster) ? gc.suspension(cluster) : null;
    if (suspended === null || gc.findCohort(suspended.cohort) !== gc.findCohort(cohortId)) return; // materialized since
    const budget = gc.options.stepBudget;
    const exits = [];
    const visit = (id) => {
      if (gc.cluster(id).level === 0) {
        const members = new Set(gc.regionMembers(id));
        for (const member of members) {
          for (const child of gc.treeChildren(member)) {
            if (exits.length >= budget) return;
            if (!members.has(child) && !gc.isInside(gc.regionOf(child), cluster)) exits.push([member, child]);
          }
        }
        return;
      }
      for (const member of gc.regionMembers(id)) {
        if (exits.length >= budget) return;
        if (gc.treeExits(member).some(([to]) => !gc.isInside(to, cluster))) visit(member);
      }
    };
    visit(cluster);
    this.detach(gc, exits, cohortId);
    if (exits.length >= budget) {
      // There may be more: the next step looks.
      gc.push(gc.findCohort(cohortId), "mark", "@" + cluster);
      if (this.lastStep) this.lastStep.more = true;
      return;
    }
    gc.setSuspension(cluster, { ...suspended, marked: true });
    gc.push(gc.findCohort(cohortId), "check", "@" + cluster);
  }

  /**
   * Checks a suspended cluster (§10.2, region item): looks for referrers of its implicit
   * objects from outside it. Edges inside it come from the same cohort and are never read.
   *
   * Edges from outside are covered by the possible references on the cluster at its own level (invariant G2).
   * A possible source at level k can be as big as the cluster, or much bigger (the top-level
   * cluster that holds the parent of a deleted branch), so it is not scanned whole. Instead the
   * sources are narrowed one level down for each member of the cluster: the member's possible references that
   * name clusters inside a source (or one that holds it). A member with none is passed over, and
   * the others are gone into, down to level 0, where the source regions are scanned for edges
   * into the target region. By G2, a pair (target, source) with no narrower pair below it has no
   * edge at all, and its possible reference is stale and is deleted, as is a level-0 possible reference whose scan found
   * nothing. A source inside a cluster suspended in this cohort is skipped wholesale: everything
   * in it is in the cohort.
   *
   * Referrers inside the cohort leave the cluster suspended; one in another cohort merges the
   * two; a stable one means the cluster is not entirely garbage, and it is materialized, so that
   * marking proceeds object by object and the referrer becomes a replacement parent.
   *
   * A source region is not read whole: the edge index ordered by target gives the edges into
   * the target region's objects (GcState.referrersIn), one range for each pair of regions.
   *
   * A step does a budget of this (B1): a member whose possible references are read counts for one, and so
   * does a source region whose edges into a target are read. When the budget is spent, the
   * check stops after the member it is in, down to one level-0 region; the
   * cluster record keeps how far it came (`checked`: the member finished last, as the path of
   * ids down to it), and the cluster's item goes back on the check list, which keeps the cohort
   * open. The members are taken in the order of their ids, and stay the same meanwhile:
   * structure tasks leave a suspended cluster alone. What changes between two steps is treated
   * as what changes after a whole check is: an edge added from a stable object materializes the
   * cluster in the barrier, and so does a referrer that is rescued, when it expands (U4); a
   * source that was passed over as suspended and is materialized queues the check again, from
   * the start (GcState.settle). A possible reference above level 0 is deleted as stale only by a step that
   * went through all of its target: one that began or ended inside it does not know what the
   * other steps found.
   *
   * Returns whether the check is to go on in a later step.
   */
  checkRegion(gc, cluster, cohortId) {
    const suspended = gc.regionExists(cluster) ? gc.suspension(cluster) : null;
    if (suspended === null || gc.findCohort(suspended.cohort) !== gc.findCohort(cohortId)) return false;
    const STOP = 1; // a stable referrer: the cluster is materialized
    const MORE = 2; // the step's budget is spent
    const budget = gc.options.stepBudget;
    const cursor = gc.cluster(cluster).checked ?? null;
    let cost = 0;
    let done = cursor; // the path to the member finished last
    // What the check reads of a cluster, read once in a step.
    const once = (read) => {
      const known = new Map();
      return (region) => {
        let value = known.get(region);
        if (value === undefined) known.set(region, (value = read(region)));
        return value;
      };
    };
    const membersOf = once((region) => gc.regionMembers(region).sort());
    const chainOf = once((region) => gc.chain(region));
    const edgesOf = once((region) => gc.edgesOfRegion(region)); // without the edge index
    // Needs no look: inside the cluster, or inside a cluster suspended in this cohort.
    const covered = once((source) => {
      if (gc.isInside(source, cluster)) return 1;
      const suspension = gc.suspensionOf(source);
      return suspension && gc.findCohort(suspension.cohort) === gc.findCohort(cohortId) ? 1 : 0;
    });

    /**
     * The sources to look at for a target: of the clusters with possible references into it, those inside one of
     * `outer`, the sources of its container, and those of `outer` inside one of them (a possible reference
     * may name a container of what the level above names). At the top every possible reference counts. Each
     * comes with the outer sources it stands for, and those that need no look are found at once.
     */
    const sourcesOf = (target, outer, found) => {
      cost++;
      let holders = null; // a cluster → the outer sources inside it
      const sources = new Map();
      for (const possibleSource of gc.possibleSources(target)) {
        if (!gc.regionExists(possibleSource)) {
          gc.deletePossibleReference(target, possibleSource);
          continue;
        }
        const stands = [];
        if (outer === null) stands.push([possibleSource, possibleSource]);
        else {
          for (const above of chainOf(possibleSource)) if (outer.has(above)) stands.push([possibleSource, above]);
          if (stands.length === 0) {
            if (holders === null) {
              holders = new Map();
              for (const source of outer) {
                for (const above of chainOf(source)) {
                  if (holders.has(above)) holders.get(above).push(source);
                  else holders.set(above, [source]);
                }
              }
            }
            for (const source of holders.get(possibleSource) ?? []) stands.push([source, source]);
          }
        }
        for (const [source, above] of stands) {
          if (covered(source) === 1) found.add(above);
          else if (sources.has(source)) sources.get(source).push(above);
          else sources.set(source, [above]);
        }
      }
      return sources;
    };

    /** Scans a source for edges into a level-0 target. Returns whether there are any, or STOP. */
    const scan = (target, source) => {
      let found = false;
      const objects = membersOf(target);
      for (const region of gc.levelZeroRegions(source)) {
        cost++;
        const edges = gc.options.edgeIndex
          ? gc.referrersIn(region, objects)
          : edgesOf(region).map((edge) => [edge.target, edge.source]);
        for (const [to, from] of edges) {
          const meta = gc.meta(to);
          if (!meta || meta.region !== target) continue;
          found = true;
          if (meta.cohort !== null) continue; // explicit objects have checks of their own
          const current = gc.findCohort(cohortId);
          const sourceState = gc.state(from);
          if (sourceState === STABLE) {
            gc.materialize(cluster);
            return STOP;
          }
          if (sourceState !== current && !gc.isReclaiming(sourceState)) gc.merge(current, sourceState); // a referrer being reclaimed is dead
        }
      }
      return found;
    };

    /**
     * Checks a target against its sources (a Map as sourcesOf returns), from where `path` says
     * the steps before came to: the ids of the members they finished last, from `depth` down;
     * null where they have not been. `trail` is the path to the target. Adds to `found` the
     * outer sources that turned out to have edges into the target, if this step went through
     * all of it. Returns STOP, MORE or undefined.
     */
    const visit = (target, sources, found, path, depth, trail) => {
      const mine = new Set(); // the sources with edges into the target
      if (gc.cluster(target).level === 0) {
        for (const source of sources.keys()) {
          const result = scan(target, source);
          if (result === STOP) return STOP;
          if (result) mine.add(source);
        }
      } else {
        const at = path !== null && depth < path.length ? path[depth] : null;
        const outer = new Set(sources.keys());
        for (const member of membersOf(target)) {
          if (at !== null && (member < at || (member === at && depth === path.length - 1))) continue;
          if (cost >= budget && done !== cursor) return MORE; // a step finishes one member at least
          const narrower = sourcesOf(member, outer, mine);
          if (narrower.size > 0) {
            const result = visit(member, narrower, mine, member === at ? path : null, depth + 1, [...trail, member]);
            if (result !== undefined) return result;
          }
          done = [...trail, member];
        }
        if (path !== null) return undefined; // begun by another step: what is stale is not known
      }
      for (const [source, above] of sources) {
        if (mine.has(source)) for (const outer of above) found.add(outer);
        else gc.deletePossibleReference(target, source);
      }
      return undefined;
    };

    const result = visit(cluster, sourcesOf(cluster, null, new Set()), new Set(), cursor, 0, []);
    if (result === STOP) return false;
    if (result === MORE) {
      gc.patchCluster(cluster, { checked: done });
      gc.push(gc.findCohort(cohortId), "check", "@" + cluster);
      return true;
    }
    if (cursor !== null) gc.patchCluster(cluster, { checked: null });
    return false;
  }

  /**
   * What an item of a check batch counts for, in objects. A suspended cluster counts for
   * several; one of clusters, a meta-region, for a whole step: its check does a step's budget
   * of work, and goes on in the next (checkRegion).
   */
  checkCost(gc, item) {
    if (!isRegionItem(item)) return 1;
    const region = regionOfItem(item);
    if (gc.regionExists(region) && gc.cluster(region).level > 0) return gc.options.stepBudget;
    return gc.options.regionCheckCost;
  }

  /** A step's batch of checks: a step's budget of what they count for, and one at least. */
  takeChecks(gc, cohortId) {
    return gc.take(cohortId, "check", gc.options.stepBudget, (item) => this.checkCost(gc, item));
  }

  check(gc, batch, cohortId) {
    this.checkObjects(gc, batch.filter((item) => !isRegionItem(item)), cohortId);
    for (const item of batch.filter(isRegionItem)) {
      if (this.checkRegion(gc, regionOfItem(item), cohortId) && this.lastStep) this.lastStep.more = true;
    }
  }

  /**
   * Looks for a stable referrer of every member in the batch. A stable referrer rescues; a
   * referrer in another active cohort merges the two cohorts; referrers in this cohort leave the
   * member checked.
   */
  checkObjects(gc, batch, cohortId) {
    // Items may be stale: rescued since, or rescued, cut again and reclaimed by another cohort.
    const members = new Set(batch.filter((id) => gc.meta(id) && gc.state(id) === gc.findCohort(cohortId)));
    if (members.size === 0) return;

    const referrers = gc.referrersOf(members);
    for (const member of members) {
      for (const source of referrers.get(member)) {
        const current = gc.findCohort(cohortId);
        if (gc.state(member) !== current) break; // already rescued in this batch
        const sourceState = gc.state(source);
        if (sourceState === STABLE) {
          // An earlier rescue in this batch may have materialized the member's region, making
          // it unmarked again; materialize queued its check again, which will rescue it.
          if (gc.canRescue(member)) gc.rescue(member, source);
          break;
        }
        if (sourceState !== current && !gc.isReclaiming(sourceState)) gc.merge(current, sourceState); // a referrer being reclaimed is dead
      }
    }
  }

  /**
   * Deletes the members of a closed cohort, a step's budget at a time (§10.3). The first call
   * puts the cohort in the state "reclaiming": from then on its members are dead. Nothing
   * reachable references them, the application is told they do not exist, and other cohorts'
   * checks ignore them as referrers. A small cohort is deleted in that same step.
   *
   * Clusters suspended in the cohort go first, one level-0 region at a time, each deleted whole
   * (§8.3): they hold only implicit objects and explicit members of this cohort. Then the
   * explicit members outside them, by their membership keys. Then the cohort records.
   */
  /**
   * How much work is pending, for the layer above to tell when the collector falls behind
   * (backlog, "The interface upward"): the active cohorts and their worklist items, the
   * pending structure tasks, and the deferred cuts. It reads the cohort records and counts
   * keys, so it costs in proportion to the backlog it reports.
   */
  backlog() {
    // A read: no write transaction, which would pay for a commit each time it is asked.
    return this.store.read((tx) => {
      const gc = this.gc(tx);
      const cohorts = gc.activeCohorts();
      let items = 0;
      for (const cohort of cohorts) items += cohort.pending.expand + cohort.pending.mark + cohort.pending.check;
      const count = (prefix) => tx.keys(prefix).length;
      const scrubs = count("z/");
      // The background sweep of possible references (G8) is not work that is waiting: it is done when
      // there is none. Where it is: under way (the possible reference verified last), or between rounds.
      const sweep = tx.get(SWEEP_KEY) ?? null;
      return {
        cohorts: cohorts.length,
        items,
        structureTasks: count("s/") + count("x/") + scrubs,
        scrubs, // of those: regions whose unverified possible references are to be scrubbed (G7, G9)
        deferrals: count("d/") + count("h/"),
        sweep: sweep === null ? null : { underWay: sweep.after !== null, after: sweep.after, lastEnded: sweep.ended },
      };
    });
  }

  reclaim(gc, cohortId, budget = gc.options.reclaimBudget) {
    const root = gc.findCohort(cohortId);
    const cohort = gc.cohort(root);
    if (cohort.state !== "reclaiming") {
      cohort.state = "reclaiming";
      gc.saveCohort(cohort);
    }
    const family = gc.cohortFamily(root);
    const doomed = [];
    const finished = [];
    let more = false;

    clusters: for (const familyId of family) {
      for (const cluster of gc.suspendedRegions(familyId)) {
        for (;;) {
          if (doomed.length >= budget) {
            more = true;
            break clusters;
          }
          // The next level-0 region inside the cluster.
          // (Or an empty meta-region inside it, left by a structure task that was waiting.)
          let region = cluster;
          while (gc.cluster(region).level > 0 && gc.regionMembers(region).length > 0) region = gc.regionMembers(region)[0];
          for (const id of gc.cluster(region).level > 0 ? [] : gc.regionMembers(region)) {
            if (gc.state(id) !== root) throw new Error(`Suspended cluster ${cluster} holds ${id}, not in ${root}`);
            for (const child of gc.treeChildren(id)) {
              if (!gc.isInside(gc.regionOf(child), cluster)) throw new Error(`Reclaiming ${cluster}, which has the tree exit ${id} → ${child}`);
            }
          }
          // Delete it, and every cluster around it that this leaves empty.
          let emptied = region;
          for (;;) {
            const { container } = gc.cluster(emptied);
            doomed.push(...gc.deleteClusterWhole(emptied));
            if (emptied === cluster || gc.regionMembers(container).length > 0) break;
            emptied = container;
          }
          if (emptied === cluster) {
            gc.tx.delete(keys.suspendedKey(familyId, cluster));
            finished.push(cluster);
            break;
          }
        }
      }
    }

    if (!more) {
      members: for (const familyId of family) {
        // Only the keys this step can delete are read, and one more, to know whether there are
        // more (the clusters before may have gone past the budget): reading every member at each
        // step made deleting a cohort quadratic in its size.
        const prefix = keys.memberPrefix(familyId);
        for (const key of gc.tx.keysBetween(prefix, prefix + "￿", Math.max(1, budget - doomed.length + 1))) {
          if (doomed.length >= budget) {
            more = true;
            break members;
          }
          const id = key.slice(keys.memberPrefix(familyId).length);
          if (gc.state(id) !== root) throw new Error(`Member key of ${id} in ${familyId} is stale`);
          gc.deleteObject(id); // throws if it has tree children
          doomed.push(id);
        }
      }
    }

    this.onReclaim?.(doomed);
    this.reclaimedInStep.push(...doomed);
    if (!more) for (const familyId of family) gc.deleteCohort(familyId);
    this.stats.reclaimed += doomed.length;
    this.stats.regionsReclaimed += finished.length;
    if (this.lastStep) {
      this.lastStep.regions = finished;
      if (more) this.lastStep.more = true;
    }
  }
}

/** The description of a check step: its object items and its region items. */
function checkStep(cohortId, batch) {
  return {
    kind: "check",
    cohort: cohortId,
    ids: batch.filter((item) => !isRegionItem(item)),
    regions: batch.filter(isRegionItem).map(regionOfItem),
  };
}
