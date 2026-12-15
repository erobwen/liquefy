/**
 * The validation page: starts a validation of the server (`fountain.validate()`), shows its phase
 * while it runs, and its findings, by layer, when it is done. An identity in a finding can be
 * looked up: its stored record, and what keeps it alive.
 *
 *   validationPage(store)
 *
 * The report is a volatile object of the server's, which the page subscribes to while it is
 * shown: the last one is shown again when the page comes back. Validation without freezing: it
 * runs on the server as it is. "Settle first" brings the collector to idle before the checks,
 * which adds the check for leaks, and holds up the server while it works: for a quiet server.
 * The store must have `registerInspector(store)`.
 */

import { Component } from "@liquefy/cascade.component";
import { div, span, text, pre } from "@liquefy/cascade.dom";
import { inspectionOf, describeWhy } from "./inspection.js";
import { colours, mono, note, small, tag } from "./parts.js";
import { INSPECT } from "./names.js";

const SEVERITY = { error: colours.error, warning: colours.saving };
const LAYERS = ["aquifer", "deepwell", "fountain"];

export function validationPage(store, properties = {}) {
  return new ValidationPage({ ...properties, store });
}

export class ValidationPage extends Component {
  setProperties({ store }) {
    this.store = store;
    this.inspection = inspectionOf(store);
  }

  initialState() {
    return {
      report: null, // the report shown: the server's object
      error: null,
      looked: null, // { id, text }: an identity looked up from a finding
      warnings: true, // whether warnings are shown with the errors
    };
  }

  initialUntracked() {
    return { held: null, session: null, gone: false }; // held: { report, subscription }
  }

  onDispose() {
    const untracked = this.untracked;
    untracked.gone = true;
    const held = untracked.held;
    untracked.held = null;
    if (held !== null) queueMicrotask(() => held.subscription.release());
    super.onDispose();
  }

  /** Shows a report: subscribes to it, and lets the one before go. */
  show(report) {
    const untracked = this.untracked;
    if (untracked.gone) return;
    if (untracked.held !== null && untracked.held.report === report) return;
    if (untracked.held !== null) untracked.held.subscription.release();
    untracked.held = report === null ? null : { report, subscription: this.store.subscribe(report, INSPECT) };
    this.report = report;
  }

  /** The last validation's report, for a session that comes to the page. */
  async last(session) {
    try {
      const report = await session.inspectLastValidation();
      if (session === this.store.session && this.report === null) this.show(report);
    } catch (error) {
      if (!this.untracked.gone) this.error = error.message;
    }
  }

  async start(settle) {
    this.error = null;
    try {
      this.show(await this.store.session.inspectValidate(Object.freeze({ settle })));
    } catch (error) {
      if (!this.untracked.gone) this.error = error.message;
    }
  }

  async look(id) {
    const inspection = this.inspection;
    this.looked = { id, text: "asking…" };
    let text;
    try {
      const [record, path] = await Promise.all([inspection.record(id), inspection.whyAlive(id)]);
      text = describeWhy(id, path) + "\n\n" + (record === null ? "No record, and no tombstone." : (record.record === null ? "No record: it was reclaimed." : record.record) + (record.tombstone !== null ? "\n\nA tombstone waits for its release, with:\n" + record.tombstone : ""));
    } catch (error) {
      text = error.message;
    }
    if (!this.untracked.gone && this.looked !== null && this.looked.id === id) this.looked = { id, text };
  }

  build() {
    const { inspection } = this;
    if (!inspection.state.inspecting) return frame(note("Only a session that may inspect validates the server."));
    const session = this.store.session;
    if (this.untracked.session !== session) {
      this.untracked.session = session;
      queueMicrotask(() => this.last(session));
    }
    const report = this.report;
    const loaded = report !== null && inspection.isLoaded(report);
    const running = loaded && report.state === "running";
    return frame(
      div(
        { style: { display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap", ...mono } },
        span({ style: { fontWeight: 700, fontSize: "13px" } }, text("Validation")),
        running ? null : small("validate", () => this.start(false), "Check every layer as the server is now"),
        running ? null : small("settle first, then validate", () => this.start(true), "Bring the collector to idle first, which adds the check for leaks. It holds up the server while it works: for a quiet server."),
        loaded && report.state === "done" ? span(
          { style: { display: "flex", gap: "4px", alignItems: "center", color: colours.muted } },
          text("warnings"),
          small(this.warnings ? "hide" : "show", () => { this.warnings = !this.warnings; }),
        ) : null,
      ),
      note("Each layer checks what it keeps against itself: the collector's metadata and a trace from the root (Aquifer), the records' classes and values, every index from both sides, the objects in memory, tombstones, blobs and each file root (Deepwell), accounts, tokens, jobs, applied transactions and every subscription (Fountain). Nothing is changed but what the collector would have done anyway."),
      this.error === null ? null : note(this.error, colours.error),
      report === null ? note("No validation since the server started.")
        : !loaded ? note("asking…")
        : summary(report),
      loaded && report.state === "done" ? findings(this, report) : null,
      this.looked === null ? null : div(
        { style: { display: "flex", flexDirection: "column", gap: "2px" } },
        div({ style: { display: "flex", gap: "8px", alignItems: "center", ...mono } },
          span({ style: { fontWeight: 600 } }, text(this.looked.id)),
          small("✕", () => { this.looked = null; })),
        pre({ style: { ...mono, margin: 0, padding: "6px 8px", background: "#f8f9fa", borderRadius: "4px", maxHeight: "360px", overflow: "auto", whiteSpace: "pre-wrap" } }, text(this.looked.text)),
      ),
    );
  }
}

function frame(...children) {
  return div({ style: { display: "flex", flexDirection: "column", gap: "8px", padding: "10px 12px", color: colours.text } }, ...children);
}

function summary(report) {
  const when = "started " + new Date(report.at).toLocaleTimeString() + (report.by ? " by " + report.by : "") + (report.settle ? ", settling the collector first" : "");
  if (report.state === "running") return note("Running: " + (report.phase || "starting") + "… (" + when + ")", colours.saving);
  if (report.state === "failed") return note("It failed: " + report.error + " (" + when + ")", colours.error);
  const all = report.findings || [];
  const errors = all.filter((each) => each.severity === "error").length;
  const warnings = all.length - errors;
  const counts = report.counts || {};
  const names = {
    objects: "objects", inMemory: "in memory", indexes: "indexes", tombstones: "tombstones", accounts: "accounts",
    tokens: "tokens", jobs: "jobs", applied: "applied transactions", subscriptions: "subscriptions",
  };
  const looked = Object.keys(names)
    .filter((name) => counts[name] !== undefined)
    .map((name) => counts[name] + " " + names[name]);
  if (report.settled) looked.push((counts.leaked || 0) + " leaked");
  return div(
    { style: { display: "flex", flexDirection: "column", gap: "2px", ...mono } },
    div(
      { style: { display: "flex", gap: "8px", alignItems: "center" } },
      report.ok ? tag("no errors", colours.accent) : tag(errors + (errors === 1 ? " error" : " errors"), colours.error),
      warnings > 0 ? tag(warnings + (warnings === 1 ? " warning" : " warnings"), colours.saving) : null,
      span({ style: { color: colours.muted } }, text(when + ", took " + report.took + " ms" + (report.settle ? (report.settled ? ", the collector idle" : ", the collector did not become idle") : ""))),
    ),
    div({ style: { color: colours.muted } }, text("Looked at " + looked.join(", ") + ".")),
  );
}

function findings(page, report) {
  const all = (report.findings || []).filter((each) => page.warnings || each.severity === "error");
  if (all.length === 0) return report.more > 0 ? note("… and " + report.more + " more") : null;
  const groups = [];
  for (const layer of LAYERS) {
    const ofLayer = all.filter((each) => each.layer === layer);
    if (ofLayer.length === 0) continue;
    groups.push(div(
      { style: { display: "flex", flexDirection: "column", gap: "2px", border: "1px solid " + colours.line, borderRadius: "6px", padding: "6px 10px", background: "#ffffff" } },
      div({ style: { ...mono, fontWeight: 700 } }, text(layer[0].toUpperCase() + layer.slice(1))),
      ...ofLayer.map((each) => div(
        { style: { display: "flex", gap: "8px", alignItems: "baseline", flexWrap: "wrap", ...mono } },
        tag(each.rule, SEVERITY[each.severity] || colours.muted, each.severity),
        span(text(each.message)),
        ...each.ids.slice(0, 6).map((id) => span({
          title: "Its record, and what keeps it alive",
          onclick: () => page.look(id),
          style: { color: colours.accent, cursor: "pointer", textDecoration: "underline" },
        }, text(id))),
      )),
    ));
  }
  return div(
    { style: { display: "flex", flexDirection: "column", gap: "8px" } },
    ...groups,
    report.more > 0 ? note("… and " + report.more + " more findings") : null,
  );
}
