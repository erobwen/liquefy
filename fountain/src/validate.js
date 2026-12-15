/**
 * Validation of a Fountain (the inspector's plan, page 4): what the layers under it find, with
 * Deepwell's `validateWell`, and what Fountain keeps that must agree with itself: accounts and
 * users, the indexes of tokens, the queue of jobs, the tables of applied transactions, and each
 * subscription's selection against the one computed from nothing. Findings are
 * `{ layer, rule, severity, message, ids }`.
 *
 *   const report = await fountain.validate();                   // as the server is, while it runs
 *   const report = await fountain.validate({ settle: true });   // the collector brought to idle first
 *   const report = await fountain.validate({ full: true });     // in maintenance: nothing moves
 *
 * It changes nothing but what the collector and the releases would have done anyway. Each
 * layer's checks run in one go, with a turn of the event loop between them. A full validation
 * puts the server in maintenance first (maintenance.md): clients' messages are held, jobs wound
 * down and background work stopped, so that nothing moves while it settles and checks; it
 * leaves maintenance when it is done, fails, or is stopped.
 */

import { model, validateWell } from "@liquefy/deepwell";
import { finding } from "@liquefy/aquifer";

const turn = () => new Promise((resolve) => setImmediate(resolve));

/**
 * Validates a Fountain and the store under it. Options:
 *
 *   settle      first run the collector until it is idle, and the releases until none wait,
 *               in rounds; then the checks that hold only when it is idle (false)
 *   rounds      how many rounds settling may take before that is a finding (20)
 *   trace       trace from the root over strong references (true)
 *   memory      compare the objects in memory with their records (true)
 *   bytes       read every blob's content, and check its size and hash (false)
 *   onProgress  called with the name of each phase as it begins
 *   full        in maintenance, settling first (false); with
 *     by        the name of who started it, which every client is shown (null)
 *     session   the session that started it, whose messages are not held (null)
 *     grace     milliseconds that running jobs are given to finish (10000)
 *   signal      an AbortSignal: when it aborts, the validation stops at its next phase or
 *               round, and the report says `stopped`
 *
 * Returns `{ at, took, full, settled, stopped, ok, findings, counts }`: `ok` when no finding is
 * an error, and it was not stopped.
 */
export async function validateFountain(fountain, { settle = false, rounds = 20, trace = true, memory = true, bytes = false, onProgress = () => {}, full = false, by = null, session = null, grace = 10000, signal = null } = {}) {
  const began = Date.now();
  const well = fountain.well;
  const findings = [];
  let settled = false;
  let counts = {};
  let stopped = false;
  let complete = false;
  const phases = [...(full || settle ? ["settling"] : []), "store", "fountain", "selections"];
  const aborted = () => signal !== null && signal.aborted;
  // Each phase is told, and in maintenance shown to every client with how far it has come.
  const begin = (phase) => {
    onProgress(phase);
    if (full) fountain.updateSystem({ phase, progress: phases.indexOf(phase) / phases.length });
  };

  if (full) {
    onProgress("winding down jobs");
    await fountain.enterMaintenance({ reason: "validating", by, session, grace });
  }
  try {
    run: {
      if (full || settle) {
        begin("settling");
        for (let round = 0; round < rounds && !settled; round++) {
          if (aborted()) break run;
          well.workUntilIdle();
          await well.releaseAll();
          settled = !well.work(1).remaining && !well.hasReleases();
          await turn();
        }
        if (!settled) findings.push(finding("deepwell", "settle", "The collector did not become idle, with nothing left to release, in " + rounds + " rounds."));
      }

      if (aborted()) break run;
      begin("store");
      await turn();
      const below = validateWell(well, { quiescent: settled, trace, memory, bytes });
      counts = below.counts;
      findings.push(...below.findings);

      if (aborted()) break run;
      begin("fountain");
      await turn();
      findings.push(...fountainFindings(fountain, counts));

      if (aborted()) break run;
      begin("selections");
      await turn();
      findings.push(...selectionFindings(fountain, counts));
      complete = true;
    }
    stopped = !complete;
  } finally {
    if (full) fountain.leaveMaintenance();
  }

  return {
    at: began,
    took: Date.now() - began,
    full,
    settled,
    stopped,
    ok: !stopped && !findings.some((each) => each.severity === "error"),
    findings,
    counts,
  };
}

const idOf = (object) => (object === null || object === undefined ? undefined : model.identityOf(object));

/** Accounts and users, tokens, and jobs (the user model, section 2 and A4; jobs.md). */
function fountainFindings(fountain, counts) {
  const findings = [];
  const add = (rule, message, ids = [], severity = "error") => findings.push(finding("fountain", rule, message, { severity, ids: ids.filter((id) => id !== undefined) }));
  const state = fountain.state;

  // U5: a user has one account, which names them; a name to sign in by is one account's.
  const names = new Map();
  let accounts = 0;
  for (const entry of state.accounts.entries()) {
    accounts++;
    const account = entry.member;
    const user = account.user;
    if (!user || user.account !== account) add("U5", "The account " + idOf(account) + " (" + JSON.stringify(account.name) + ") names a user whose account is another.", [idOf(account), idOf(user)]);
    if (account.name !== null && account.name !== undefined) {
      if (names.has(account.name)) add("U5", "Two accounts sign in as " + JSON.stringify(account.name) + ".", [names.get(account.name), idOf(account)]);
      else names.set(account.name, idOf(account));
    }
    if (entry.key !== account.name) add("U5", "The account " + idOf(account) + " is filed under " + JSON.stringify(entry.key) + ", and is named " + JSON.stringify(account.name) + ".", [idOf(account)]);
  }
  counts.accounts = accounts;

  // A4: the tokens by hash and by expiry are the same tokens, each in its account's list.
  const byHash = new Set(state.tokens.members());
  const byExpiry = new Set(state.tokensByExpiry.members());
  for (const token of byHash) {
    if (!byExpiry.has(token)) add("A4", "The token " + idOf(token) + " is filed by its hash and not by when it expires: it is never swept.", [idOf(token)]);
    if (!token.account || !token.account.tokens.includes(token)) add("A4", "The token " + idOf(token) + " is not in its account's list.", [idOf(token), idOf(token.account)]);
  }
  for (const token of byExpiry) if (!byHash.has(token)) add("A4", "The token " + idOf(token) + " is filed by when it expires and not by its hash.", [idOf(token)]);
  counts.tokens = byHash.size;

  // Jobs: what is queued is queued or running; a queued or running job is in the queue.
  const queued = new Set(state.jobs.members());
  for (const job of queued) {
    if (job.state !== "queued" && job.state !== "running") add("jobs", "The job " + idOf(job) + " (" + job.kind + ") is in the queue, and " + job.state + ".", [idOf(job)]);
  }
  const well = fountain.well;
  let jobs = 0;
  well.direct++;
  try {
    for (const [key] of well.db.store.range("o/")) {
      const id = key.slice(2);
      const record = well.db.get(id);
      if (!record || record.$class !== "Fountain.Job") continue;
      jobs++;
      if (record.state !== "queued" && record.state !== "running") continue;
      const job = well.objectFor(id);
      if (job !== null && !queued.has(job)) add("jobs", "The job " + id + " (" + job.kind + ") is " + job.state + ", and not in the queue: it will never run.", [id]);
    }
  } finally {
    well.direct--;
  }
  counts.jobs = jobs;

  // The tables of applied transactions (protocol section 10): the three indexes of the records
  // hold the same records, each of its client's, with the temporary identities it named; the
  // two of what is remembered of clients hold the same, one for each client.
  const byTx = new Set(state.applied.members());
  const byClient = new Set(state.appliedByClient.members());
  const byTime = new Set(state.appliedByTime.members());
  const temps = new Set();
  for (const entry of state.temps.members()) temps.add(entry.client + "\u0000" + entry.temp);
  for (const applied of byTx) {
    const id = idOf(applied);
    if (!byClient.has(applied)) add("O1", "The applied transaction " + applied.tx + " is not in the table by client.", [id]);
    if (!byTime.has(applied)) add("O1", "The applied transaction " + applied.tx + " is not in the table by time: it is never forgotten.", [id]);
    if (typeof(applied.tx) !== "string" || !applied.tx.startsWith(applied.client + ".")) add("O1", "The applied transaction " + applied.tx + " is not of its client " + applied.client + ".", [id]);
    const named = Array.isArray(applied.temps) ? applied.temps : Object.keys(applied.created || {});
    for (const temp of named) {
      if (!temps.has(applied.client + "\u0000" + temp)) add("O1", "The applied transaction " + applied.tx + " named " + temp + ", which the table of temporary identities does not hold: it would be answered differently again.", [id]);
    }
  }
  for (const applied of byClient) if (!byTx.has(applied)) add("O1", "The table by client holds " + applied.tx + ", which the table of applied transactions does not.", [idOf(applied)]);
  for (const applied of byTime) if (!byTx.has(applied)) add("O1", "The table by time holds " + applied.tx + ", which the table of applied transactions does not.", [idOf(applied)]);
  const clientsById = new Set(state.appliedClients.members());
  const clientsByTime = new Set(state.appliedClientsByTime.members());
  const seenClients = new Set();
  for (const entry of clientsById) {
    if (!clientsByTime.has(entry)) add("O3", "What is remembered of the client " + entry.client + " is not in the table by time: it is never forgotten.", [idOf(entry)]);
    if (seenClients.has(entry.client)) add("O3", "The client " + entry.client + " is remembered twice.", [idOf(entry)]);
    seenClients.add(entry.client);
  }
  for (const entry of clientsByTime) if (!clientsById.has(entry)) add("O3", "The table of clients by time holds " + entry.client + ", which the table by client does not.", [idOf(entry)]);
  counts.applied = byTx.size;
  return findings;
}

/**
 * Each subscription that has its whole selection, against the selection computed from nothing
 * with the rights as they are now (selections.md R1); and what the view keeps of who holds what
 * (user model S5) against the selections.
 */
function selectionFindings(fountain, counts) {
  const findings = [];
  const add = (rule, message, ids = []) => findings.push(finding("fountain", rule, message, { ids }));
  let subscriptions = 0;
  for (const view of fountain.views) {
    if (view.closed) continue;
    for (const subscription of view.subscriptions) {
      subscriptions++;
      if (!subscription.selected || subscription.handle === null) continue;
      const kept = subscription.selection;
      let computed;
      try {
        computed = fountain.recomputeSelection(view, subscription);
      } catch (error) {
        add("R1", "The selection of subscription " + subscription.sub + " could not be computed again: " + error.message);
        continue;
      }
      const extra = [...kept].filter((object) => !computed.has(object));
      const missing = [...computed].filter((object) => !kept.has(object));
      if (extra.length > 0 || missing.length > 0) {
        const root = idOf(subscription.root);
        add("R1", "The selection of subscription " + subscription.sub + " from " + root + " (" + subscription.selector + ") has " + extra.length + " objects it should not, and lacks " + missing.length + ".", [root, ...[...extra, ...missing].map(idOf)].filter(Boolean).slice(0, 20));
      }
      for (const object of kept) {
        const holders = view.holders.get(object);
        if (holders === undefined || !holders.has(subscription)) add("S5", "An object of subscription " + subscription.sub + " is not counted as held by it.", [idOf(object)].filter(Boolean));
      }
    }
    for (const [object, holders] of view.holders) {
      for (const subscription of holders) {
        if (!view.subscriptions.has(subscription) || !subscription.selection.has(object)) add("S5", "An object is counted as held by subscription " + subscription.sub + ", whose selection does not have it.", [idOf(object)].filter(Boolean));
      }
    }
  }
  counts.subscriptions = subscriptions;
  return findings;
}
