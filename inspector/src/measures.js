/**
 * What the layers of a server say of themselves, read for the status object (status.js): plain
 * data, frozen. Each read is cheap enough to make a few times a second: counts the layers keep,
 * and no scan of the store. Server only.
 */

/** The most sessions the status lists one by one. */
const SESSIONS_LISTED = 50;

export function measure(fountain) {
  return {
    aquifer: freeze(aquiferMeasures(fountain.well.db)),
    deepwell: freeze(deepwellMeasures(fountain.well)),
    fountain: freeze(fountainMeasures(fountain)),
  };
}

function aquiferMeasures(db) {
  const backlog = db.collector.backlog();
  return {
    lastCommit: db.lastCommit,
    tombstones: db.tombstoneCount(),
    collector: {
      cohorts: backlog.cohorts, // cohorts of candidates being traced
      items: backlog.items, // items waiting in them: to expand, mark or check
      structureTasks: backlog.structureTasks, // region and structure work waiting
      scrubs: backlog.scrubs, // of those: regions whose unverified possible references are to be checked (an Aquifer before 0.4: undefined)
      deferrals: backlog.deferrals, // cuts deferred, in case what was cut is attached again
      // The background sweep of possible references, done when nothing else is: { underWay, after,
      // lastEnded }, null before its first round (an Aquifer before 0.4: undefined).
      sweep: backlog.sweep,
    },
  };
}

function deepwellMeasures(well) {
  const memory = typeof(process) === "object" && typeof(process.memoryUsage) === "function" ? process.memoryUsage() : null;
  return {
    objects: well.objects.size, // the identity map: objects in memory, and some that have just gone
    stubs: well.stubs.size, // references to objects that have not arrived
    pendingReleases: well.pendingReleases,
    releasing: well.releasing.size,
    releaseFailures: well.releaseFailures.size,
    migrating: well.migrationScan !== null && well.migrationScan !== undefined,
    migrationFailures: well.migrationFailures.size,
    indexing: well.indexes.hasWork(well) || well.hasDrops(),
    process: memory === null ? null : {
      rss: memory.rss, heapUsed: memory.heapUsed, heapTotal: memory.heapTotal, external: memory.external,
      uptime: Math.round(process.uptime()),
    },
  };
}

function fountainMeasures(fountain) {
  const connections = { open: 0, hello: 0, closed: 0 };
  for (const connection of fountain.connections) connections[connection.phase] = (connections[connection.phase] || 0) + 1;
  const sessions = [];
  let sessionCount = 0;
  for (const [user, ofUser] of fountain.sessions) {
    for (const session of ofUser) {
      sessionCount++;
      if (sessions.length >= SESSIONS_LISTED) continue;
      let views = 0, subscriptions = 0, holds = 0;
      for (const view of fountain.views) {
        if (view.session !== session) continue;
        views++;
        subscriptions += view.subscriptions.size;
        holds += view.holders.size;
      }
      sessions.push({ user: nameOf(user, fountain), views, subscriptions, holds });
    }
  }
  const state = fountain.state;
  const runner = fountain.jobRunner;
  return {
    code: fountain.code === undefined ? null : fountain.code,
    connections,
    views: fountain.views.size,
    sessions: { count: sessionCount, listed: sessions },
    jobs: {
      queued: state.jobs.size,
      running: runner === null || runner === undefined ? 0 : runner.running.size,
      started: runner !== null && runner !== undefined,
    },
    applied: state.applied.size, // records of applied transactions, kept for clients that resend
    scheduler: fountain.scheduler === null || fountain.scheduler === undefined ? null : fountain.scheduler.stats(),
    work: fountain.worker === null || fountain.worker === undefined ? null : fountain.worker.stats(),
  };
}

function nameOf(user, fountain) {
  if (user === null || user === undefined) return null;
  if (user === fountain.superUser) return "(super user)";
  return typeof(user.name) === "string" ? user.name : String(user.name);
}

/** A deep copy, frozen: what a field of a shared object may hold as a value. */
export function freeze(value) {
  if (value === null || typeof(value) !== "object") return typeof(value) === "number" && !Number.isFinite(value) ? null : value;
  if (Array.isArray(value)) return Object.freeze(value.map(freeze));
  const copy = {};
  for (const [key, each] of Object.entries(value)) if (each !== undefined) copy[key] = freeze(each);
  return Object.freeze(copy);
}
