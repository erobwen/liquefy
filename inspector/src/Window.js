/**
 * The inspector in a window of its own, for an application that shows it over its page: a bar
 * with Liquefy's drop, a button that takes the whole screen and one that closes, the inspector
 * under it, and a foot for what the application adds.
 *
 *   inspectorModal(store, { showing, close })            // the window over the page, modal: all of it
 *   inspectorModal(store, { showing, close, footer })    // with the application's own row at its foot
 *   inspectorWindow(store, { close, full, onFull })      // the window alone, placed by the application
 *
 * The modal is shown in the application's overlay frame (cascade.ui's overlay()), and keeps
 * whether it has the whole screen itself. On a narrow screen it has it anyway, as cascade.ui's
 * modals do, and then offers no button for it.
 */

import { Component } from "@liquefy/cascade.component";
import { div, span, img, text, button } from "@liquefy/cascade.dom";
import { overlay, modalAssembly } from "@liquefy/cascade.ui";
import { inspector } from "./Inspector.js";
import { water, waterLine, waterScope, logotype, symbol } from "./brand.js";

export function inspectorWindow(store, properties = {}) {
  return new InspectorWindow({ ...properties, store });
}

export function inspectorModal(store, properties = {}) {
  return new InspectorModal({ ...properties, store });
}

// What a button of the bar looks like under the pointer and with the focus, which no inline style says: a small
// stylesheet, added to the document the first time a window is built.
const styleSheet = `
.liquefy-bar-button {
  display: inline-flex; align-items: center; justify-content: center; flex: none; width: 30px; height: 30px; padding: 0; margin: 0;
  border: none; border-radius: 6px; background: transparent; cursor: pointer; transition: background-color 0.15s;
}
.liquefy-bar-button:hover { background: rgba(149, 216, 248, 0.16); }
.liquefy-bar-button:active { background: rgba(149, 216, 248, 0.3); }
.liquefy-bar-button:focus-visible { outline: 2px solid ${water.coral}; outline-offset: 1px; }
`;

const documentsStyled = new WeakSet();

function ensureStyleSheet() {
  if (typeof(document) === "undefined" || !document.head || documentsStyled.has(document)) return;
  documentsStyled.add(document);
  const element = document.createElement("style");
  element.setAttribute("data-liquefy-inspector", "window");
  element.textContent = styleSheet;
  document.head.appendChild(element);
}

function barButton(key, name, label, action) {
  return button(
    { key, class: "liquefy-bar-button", type: "button", title: label, "aria-label": label, onclick: action },
    img({ src: symbol(name), alt: "", style: { width: "18px", height: "18px" } }),
  );
}

export class InspectorWindow extends Component {
  setProperties({ store, title = "Inspector", close = null, full = false, onFull = null, footer = null, page = null, onPage = null, notice = true, style = null }) {
    this.store = store;
    this.title = title;
    this.close = close;
    this.full = full; // whether it has the whole screen, as whoever places it says
    this.onFull = onFull; // called to change that: null, and it has no button for it
    this.footer = footer; // what the application shows at its foot: a component, several, or none
    this.givenPage = page;
    this.onPage = onPage;
    this.notice = notice;
    this.style = style;
  }

  build() {
    ensureStyleSheet();
    // The whole screen: as told, or as the modal it is in has it (cascade.ui's Modal.js, on a narrow screen)
    const filling = this.full || this.inherit("modalPresentation") === "fullScreen";
    const frame = filling ? { width: "100%", height: "100%" } : { borderRadius: "10px", border: "1px solid " + water.cardBorder, boxShadow: "0 12px 36px rgba(4, 10, 16, 0.55)" };
    const footer = this.footer === null || Array.isArray(this.footer) && this.footer.length === 0 ? null : this.footer;
    return div(
      { key: "window", role: "dialog", "aria-label": "Liquefy " + this.title, style: { display: "flex", flexDirection: "column", flex: "1 1 auto", minHeight: 0, boxSizing: "border-box", overflow: "hidden", pointerEvents: "auto", background: water.deep, fontFamily: "system-ui, -apple-system, \"Segoe UI\", Roboto, sans-serif", ...waterScope, ...frame, ...this.style } },
      div(
        { key: "bar", style: { display: "flex", alignItems: "center", gap: "8px", padding: "6px 8px 6px 14px", flex: "none", background: water.deep } },
        img({ key: "drop", src: logotype("liquefy", water.deep), alt: "", style: { width: "24px", height: "24px", flex: "none" } }),
        span({ key: "liquefy", style: { fontSize: "12px", fontWeight: 700, letterSpacing: "0.16em", textTransform: "uppercase", color: water.cascade } }, text("Liquefy")),
        span({ key: "title", style: { flex: "1 1 auto", minWidth: 0, fontWeight: 700, fontSize: "15px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, text(this.title)),
        this.onFull === null || filling && !this.full ? null : barButton("full", this.full ? "minimize" : "maximize", this.full ? "Leave full screen" : "Full screen", () => this.onFull(!this.full)),
        this.close === null ? null : barButton("close", "close", "Close", () => this.close()),
      ),
      div({ key: "line", style: { height: "2px", flex: "none", background: waterLine } }),
      inspector(this.store, { key: "inspector", page: this.givenPage, onPage: this.onPage, notice: this.notice }),
      footer === null ? null : div(
        { key: "footer", style: { display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap", flex: "none", padding: "8px 14px", background: water.deep, borderTop: "1px solid " + water.cardBorder, color: water.soft, fontSize: "13px" } },
        footer,
      ),
    );
  }
}

export class InspectorModal extends Component {
  setProperties({ store, showing = false, close = null, width = "min(1400px, 96%)", height = "92%", fullScreenBelow = 800, title = "Inspector", footer = null, page = null, onPage = null, notice = true }) {
    this.store = store;
    this.showing = showing;
    this.close = close;
    this.width = width;
    this.height = height;
    this.fullScreenBelow = fullScreenBelow; // the width of the page under which it has the whole screen anyway
    this.title = title;
    this.footer = footer;
    this.givenPage = page;
    this.onPage = onPage;
    this.notice = notice;
  }

  initialState() {
    return { full: false };
  }

  build() {
    const close = () => { if (this.close !== null) this.close(); };
    // Built only while it is shown: an inspector that is not looked at holds nothing
    const shown = this.showing
      ? inspectorWindow(this.store, { key: "window", title: this.title, close, full: this.full, onFull: (full) => { this.full = full; }, footer: this.footer, page: this.givenPage, onPage: this.onPage, notice: this.notice })
      : div({ key: "closed" });
    return overlay(
      { key: "overlay", showing: this.showing },
      modalAssembly({ key: "modal", close, fullScreen: this.full ? true : undefined, fullScreenBelow: this.fullScreenBelow, width: this.width, height: this.height }, shown),
    );
  }
}
