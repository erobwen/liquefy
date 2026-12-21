/**
 * The system page: what the layers of the server say of themselves, measured again every second
 * while the page is shown, and two tools, for any identity: what keeps its object alive, and its
 * record as it is stored.
 *
 *   systemPage(store)
 *
 * The measures come in the server's status object, which the page asks for (`inspectStatus`)
 * and subscribes to while it is shown; the server measures only while some client holds it. The
 * store must have `registerInspector(store)` before it connects, and the server `mountInspector`.
 */

import { Component } from "@liquefy/cascade.component";
import { div, span, input, text, pre, img } from "@liquefy/cascade.dom";
import { inspectionOf, describeWhy } from "./inspection.js";
import { colours, mono, fieldStyle, note, small } from "./parts.js";
import { water, waterScope, backdrop, logotype } from "./brand.js";
import { INSPECT } from "./names.js";

export function systemPage(store, properties = {}) {
  return new SystemPage({ ...properties, store });
}

export class SystemPage extends Component {
  setProperties({ store }) {
    this.store = store;
    this.inspection = inspectionOf(store);
    queueMicrotask(() => this.hold());
  }

  initialState() {
    return {
      status: null, // the status object, while it is held
      refused: null, // why the server did not give it
      identity: "", // what is typed in the tools' box
      result: null, // what the last tool found: { title, text, error }
    };
  }

  initialUntracked() {
    return { held: null, asking: null, gone: false }; // held: { session, status, subscription }
  }

  onEstablish() {
    super.onEstablish();
    queueMicrotask(() => this.hold());
  }

  onDispose() {
    const untracked = this.untracked;
    untracked.gone = true;
    const held = untracked.held;
    untracked.held = null;
    if (held !== null) queueMicrotask(() => held.subscription.release());
    super.onDispose();
  }

  /** Holds the status object while the page is shown, for the session there is now. */
  async hold() {
    const untracked = this.untracked;
    if (untracked.gone) return;
    const store = this.store;
    const session = store.session;
    const wanted = session !== null && this.inspection.state.inspecting;
    if (wanted && untracked.held !== null && untracked.held.session === session) return;
    if (untracked.held !== null) {
      untracked.held.subscription.release();
      untracked.held = null;
      this.status = null;
    }
    if (!wanted || untracked.asking === session) return;
    untracked.asking = session;
    let status;
    try {
      status = await session.inspectStatus();
    } catch (error) {
      untracked.asking = null;
      if (!untracked.gone) this.refused = error.message;
      return;
    }
    untracked.asking = null;
    if (untracked.gone || session !== store.session) return;
    untracked.held = { session, status, subscription: store.subscribe(status, INSPECT) };
    this.refused = null;
    this.status = status;
  }

  build() {
    const { inspection } = this;
    // A new session, or one that may now inspect, asks again.
    const session = this.store.session;
    if (inspection.state.inspecting && (this.untracked.held === null || this.untracked.held.session !== session)) queueMicrotask(() => this.hold());
    if (!inspection.state.inspecting) return frame(note("Only a session that may inspect sees the system."));
    const status = this.status;
    let body;
    if (this.refused !== null) body = note("The server did not give its status: " + this.refused, colours.error);
    else if (status === null || !inspection.isLoaded(status) || status.at === null) body = note("measuring…");
    else body = measures(status);
    return frame(
      div(
        { style: { display: "flex", gap: "10px", alignItems: "baseline", ...mono } },
        span({ style: { fontWeight: 700, fontSize: "13px" } }, text("The system")),
        status !== null && inspection.isLoaded(status) && status.at !== null
          ? span({ style: { color: colours.muted } }, text("measured " + new Date(status.at).toLocaleTimeString() + ", every " + (status.every / 1000) + " s while shown"))
          : null,
        status !== null && inspection.isLoaded(status) && status.error ? span({ style: { color: colours.error } }, text(status.error)) : null,
      ),
      body,
      tools(this),
    );
  }

  /** Runs a tool on the identity typed. */
  async run(kind) {
    const id = this.identity.trim();
    if (id === "") return;
    const inspection = this.inspection;
    try {
      if (kind === "why") {
        const path = await inspection.whyAlive(id);
        this.result = { title: "What keeps " + id + " alive", text: describeWhy(id, path) + (path === null ? "" : "\n\n" + path.map((step) => step.id + "  " + (step.class || "?") + (step.field !== undefined ? "  ." + step.field + " →" : "")).join("\n")), error: false };
      } else {
        const found = await inspection.record(id);
        if (found === null) this.result = { title: "The record of " + id, text: "There is no record of " + id + ", and no tombstone.", error: false };
        else {
          let shown = found.record === null ? "No record: it was reclaimed." : found.record;
          if (found.tombstone !== null) shown += "\n\nA tombstone waits for its release, with:\n" + found.tombstone;
          this.result = { title: "The record of " + id + (found.class ? ", " + found.class : ""), text: shown, error: false };
        }
      }
    } catch (error) {
      this.result = { title: id, text: error.message, error: true };
    }
  }
}

function frame(...children) {
  return div({ style: { display: "flex", flexDirection: "column", gap: "10px", padding: "10px 12px", ...waterScope } }, ...children);
}

/*------------------------------------------------------------------
 *  The measures
 *-----------------------------------------------------------------*/

function measures(status) {
  const aquifer = status.aquifer || {};
  const deepwell = status.deepwell || {};
  const fountain = status.fountain || {};
  const collector = aquifer.collector || {};
  const memory = deepwell.process;
  const work = fountain.work;
  const jobs = fountain.jobs || {};
  const connections = fountain.connections || {};
  const sessions = fountain.sessions || { count: 0, listed: [] };
  return div(
    { style: { display: "flex", gap: "12px", flexWrap: "wrap", alignItems: "flex-start" } },
    panel("Aquifer: storage and the collector", [
      ["last commit", aquifer.lastCommit],
      ["tombstones", aquifer.tombstones, "Records reclaimed whose external resources wait to be released"],
      ["cohorts traced", collector.cohorts, "Groups of candidates the collector is tracing"],
      ["items waiting", collector.items, "To expand, mark or check, in those cohorts"],
      ["structure tasks", collector.structureTasks],
      ...(collector.scrubs === undefined ? [] : [["of those, scrubs", collector.scrubs, "Regions whose unverified possible references are to be checked: possible references copied in a move, or under a reference that went"]]),
      ["deferred cuts", collector.deferrals, "Cuts waiting a few transactions, in case what was cut is attached again"],
      ...(collector.sweep === undefined ? [] : [["sweep of possible references", sweepText(collector.sweep), "The background sweep of every possible reference, done when the collector has nothing else to do: it removes the stale ones nothing else found"]]),
    ], "aquifer"),
    panel("Deepwell: objects", [
      ["objects in memory", deepwell.objects, "The identity map: objects in memory, and some that have just gone"],
      ["stubs", deepwell.stubs, "References to objects that have not arrived"],
      ["releases pending", deepwell.pendingReleases],
      ["releasing now", deepwell.releasing],
      ["releases failing", deepwell.releaseFailures, "Tried again after a while; given up after ten attempts"],
      ["indexing", deepwell.indexing ? "yes" : "no", "Keys to compute again, or reclaimed members to take out"],
      ["migrating", deepwell.migrating ? "yes" : "no"],
      ["migration failures", deepwell.migrationFailures],
      ...(memory ? [
        ["memory (rss)", bytes(memory.rss)],
        ["heap used", bytes(memory.heapUsed) + " of " + bytes(memory.heapTotal)],
        ["up", duration(memory.uptime)],
      ] : []),
    ], "deepwell"),
    panel("Fountain: clients and work", [
      ["code version", fountain.code === null ? "none" : fountain.code],
      ["connections", (connections.open || 0) + " open" + (connections.hello ? ", " + connections.hello + " saying hello" : "")],
      ["views", fountain.views],
      ["signed-in sessions", sessions.count],
      ["jobs", jobs.started ? jobs.running + " running, " + jobs.queued + " queued" : jobs.queued + " queued, not started"],
      ["applied transactions kept", fountain.applied],
      ...(work ? [
        ["turns of work", work.turns + " (" + work.steps + " steps)"],
        ["last turn", milliseconds(work.lastTurn) + ", " + work.lastSteps + " steps"],
        ["longest turn", milliseconds(work.longestTurn)],
        ["work left", work.remaining ? "yes" : "no"],
        ["released", work.released + (work.releaseFailures ? ", " + work.releaseFailures + " failed" : "") + (work.releasing ? ", " + work.releasing + " under way" : "")],
      ] : [["background work", "not started"]]),
    ], "fountain"),
    sessionsPanel(sessions),
    schedulerPanel(fountain.scheduler),
  );
}

/** A panel of measures; `layer` names the layer they are of, whose logotype it then has: by its title, and faintly behind. */
/** Where the collector's background sweep of possible references is. */
function sweepText(sweep) {
  if (sweep === null) return "no round yet";
  return sweep.underWay ? "a round under way" : "last round ended at commit " + sweep.lastEnded;
}

function panel(title, rows, layer = null) {
  return div(
    { style: { border: "1px solid " + colours.line, borderRadius: "6px", padding: "8px 10px", minWidth: "260px", background: layer === null ? colours.card : backdrop(layer, { size: 110, opacity: 0.06, inset: -18 }) + ", " + colours.card } },
    div(
      { style: { display: "flex", gap: "6px", alignItems: "center", ...mono, fontWeight: 700, marginBottom: "4px" } },
      layer === null ? null : img({ src: logotype(layer, water.card), alt: "", style: { width: "16px", height: "16px", flex: "none" } }),
      span(text(title)),
    ),
    ...rows.map(([label, value, title = null]) => div(
      { title, style: { display: "flex", justifyContent: "space-between", gap: "16px", ...mono, padding: "1px 0" } },
      span({ style: { color: colours.muted } }, text(label)),
      span(text(value === undefined || value === null ? "–" : String(value))),
    )),
  );
}

function sessionsPanel(sessions) {
  if (sessions.listed.length === 0) return panel("Sessions", [["signed in", "none"]]);
  return panel("Sessions: views, subscriptions, objects held", sessions.listed.map((each) => [
    each.user === null ? "(no user)" : each.user,
    each.views + " · " + each.subscriptions + " · " + each.holds,
  ]).concat(sessions.count > sessions.listed.length ? [["…", (sessions.count - sessions.listed.length) + " more"]] : []));
}

function schedulerPanel(scheduler) {
  if (scheduler === null || scheduler === undefined) return null;
  const rows = Object.entries(scheduler.classes || {}).map(([name, each]) => [
    name, each.connections + " ready, " + each.messages + " waiting, longest " + milliseconds(each.longestWait),
  ]);
  for (const [name, count] of Object.entries(scheduler.taken || {})) rows.push(["taken: " + name, count]);
  return panel("The scheduler", rows.length === 0 ? [["", "idle"]] : rows);
}

function bytes(n) {
  if (typeof(n) !== "number") return "–";
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " kB";
  if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + " MB";
  return (n / 1024 / 1024 / 1024).toFixed(2) + " GB";
}

function milliseconds(n) {
  return typeof(n) === "number" ? n.toFixed(n < 10 ? 2 : 0) + " ms" : "–";
}

function duration(seconds) {
  if (typeof(seconds) !== "number") return "–";
  if (seconds < 120) return seconds + " s";
  if (seconds < 7200) return Math.round(seconds / 60) + " min";
  return (seconds / 3600).toFixed(1) + " h";
}

/*------------------------------------------------------------------
 *  The tools
 *-----------------------------------------------------------------*/

function tools(page) {
  const { inspection, store } = page;
  const held = inspection.state.held;
  const heldId = held === null ? undefined : store.model.identityOf(held);
  const box = { ...fieldStyle, width: "160px" };
  const result = page.result;
  return div(
    { style: { display: "flex", flexDirection: "column", gap: "6px", border: "1px solid " + colours.line, borderRadius: "6px", padding: "8px 10px", background: colours.card } },
    div({ style: { ...mono, fontWeight: 700 } }, text("Any identity")),
    div(
      { style: { display: "flex", gap: "6px", alignItems: "center", flexWrap: "wrap", ...mono } },
      input({
        placeholder: "identity",
        value: page.identity,
        oninput: (event) => { page.identity = event.target.value; },
        onkeydown: (event) => { if (event.key === "Enter") page.run("record"); },
        style: box,
      }),
      small("why alive?", () => page.run("why"), "The path of references from the root that keeps it, if any"),
      small("stored record", () => page.run("record"), "The record as it is stored, passwords and token hashes left out"),
      heldId === undefined ? null : small("the held reference: " + heldId, () => { page.identity = heldId; }, "Put the identity of the reference in the hand in the box"),
    ),
    result === null ? null : div(
      { style: { display: "flex", flexDirection: "column", gap: "2px" } },
      div({ style: { display: "flex", gap: "8px", alignItems: "center", ...mono } },
        span({ style: { fontWeight: 600, color: result.error ? colours.error : colours.text } }, text(result.title)),
        small("✕", () => { page.result = null; }),
      ),
      pre({ style: { ...mono, margin: 0, padding: "6px 8px", background: colours.code, borderRadius: "4px", maxHeight: "360px", overflow: "auto", whiteSpace: "pre-wrap" } }, text(result.text)),
    ),
  );
}
