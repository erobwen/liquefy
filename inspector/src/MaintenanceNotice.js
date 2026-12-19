/**
 * The notice over everything while the server is in maintenance (Fountain's maintenance.md):
 * what it is doing, how far it has come, and who started it. It cannot be closed; it goes when
 * the maintenance ends, and the messages the page sent meanwhile are taken up then. The page
 * whose session started it is not covered: its messages are taken up all along.
 *
 *   maintenanceNotice(store)       // anywhere in the application's page: it covers the window
 *
 * It reads `store.maintenance`, which is observable, and shows nothing while there is none.
 */

import { Component } from "@liquefy/cascade.component";
import { div, span, text, img } from "@liquefy/cascade.dom";
import { colours, mono } from "./parts.js";
import { water, logotype } from "./brand.js";

const REASONS = { validating: "The server is checking itself" };

export function maintenanceNotice(store, properties = {}) {
  return new MaintenanceNotice({ ...properties, store });
}

export class MaintenanceNotice extends Component {
  setProperties({ store }) {
    this.store = store;
  }

  build() {
    const maintenance = this.store.maintenance;
    if (maintenance === null || maintenance.mine) return div({ style: { display: "none" } });
    const { reason, phase, progress, by, since } = maintenance;
    const title = REASONS[reason] || "The server is in maintenance" + (reason && reason !== "maintenance" ? ": " + reason : "");
    const started = (by ? "Started by " + by : "Started") + (since ? " at " + new Date(since).toLocaleTimeString() : "") + ".";
    return div(
      {
        role: "alertdialog",
        "aria-live": "polite",
        style: {
          position: "fixed", top: 0, left: 0, right: 0, bottom: 0, zIndex: 2147483000, display: "flex", alignItems: "center", justifyContent: "center",
          background: "rgba(8, 14, 20, 0.6)", pointerEvents: "auto",
        },
      },
      div(
        { style: { display: "flex", flexDirection: "column", gap: "8px", width: "360px", maxWidth: "90vw", padding: "16px 20px", borderRadius: "8px", background: water.card, color: colours.text, border: "1px solid " + colours.line, borderTop: "3px solid " + water.cascade, boxShadow: "0 8px 30px rgba(0, 0, 0, 0.45)", fontFamily: "system-ui, sans-serif", fontSize: "14px" } },
        div(
          { style: { display: "flex", gap: "10px", alignItems: "center" } },
          img({ src: logotype("liquefy", water.card), alt: "Liquefy", style: { width: "26px", height: "26px", flex: "none" } }),
          span({ style: { fontWeight: 700, fontSize: "15px" } }, text(title)),
        ),
        span(text("Everything is kept: what you do now is taken up when it is done.")),
        phase === null ? null : span({ style: { ...mono, color: colours.muted } }, text(phase + "…")),
        progress === null ? null : div(
          { style: { height: "6px", borderRadius: "3px", background: colours.line, overflow: "hidden" } },
          div({ style: { height: "100%", width: Math.round(Math.max(0, Math.min(1, progress)) * 100) + "%", background: colours.accent } }),
        ),
        span({ style: { color: colours.muted, fontSize: "12px" } }, text(started)),
      ),
    );
  }
}
