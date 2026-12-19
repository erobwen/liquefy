/**
 * The whole inspector on a client store: its pages under a tab bar, and the notice that covers
 * them while the server is in maintenance for another session.
 *
 *   inspector(store)                                   // the page shown is its own state
 *   inspector(store, { page, onPage: (page) => … })    // the page shown is the application's
 *
 * The pages: "objects", the explorer from the persistent root; "system", what the layers measure
 * and any record by its identity; "classes", the class inspector; "users"; and "validation". For
 * a session that may not inspect, only the explorer, which starts from the session.
 *
 * Its colours are its own, light on dark water (brand.js), whatever the application's are: it is
 * told apart from the application it is shown in. For a window around it, with Liquefy's drop and
 * a full screen, see Window.js.
 */

import { Component } from "@liquefy/cascade.component";
import { div } from "@liquefy/cascade.dom";
import { tabBar } from "@liquefy/cascade.ui";
import { inspectionOf } from "./inspection.js";
import { objectExplorer } from "./Explorer.js";
import { systemPage } from "./System.js";
import { classInspector } from "./ClassInspector.js";
import { usersPage } from "./Users.js";
import { validationPage } from "./Validation.js";
import { maintenanceNotice } from "./MaintenanceNotice.js";
import { ground, waterScope } from "./brand.js";

export const PAGES = { objects: "Objects", system: "System", classes: "Classes", users: "Users", validation: "Validation" };

export function inspector(store, properties = {}) {
  return new Inspector({ ...properties, store });
}

export class Inspector extends Component {
  setProperties({ store, page = null, onPage = null, notice = true }) {
    this.store = store;
    this.inspection = inspectionOf(store);
    this.givenPage = page;
    this.onPage = onPage;
    this.notice = notice; // whether it shows the maintenance notice: false where the application shows its own
  }

  initialState() {
    return { page: "objects" };
  }

  build() {
    const { store } = this;
    const inspecting = this.inspection.state.inspecting;
    const page = inspecting ? (this.givenPage !== null ? this.givenPage : this.page) : "objects";
    const choose = (key) => {
      if (this.onPage !== null) this.onPage(key);
      else this.page = key;
    };
    return div(
      { style: { display: "flex", flexDirection: "column", flex: "1 1 auto", minHeight: 0, background: ground, ...waterScope, overflow: "auto" } },
      inspecting ? div(
        { style: { padding: "0 12px", flex: "none" } },
        tabBar({ key: "inspector-tabs", tabs: Object.keys(PAGES).map((key) => ({ key, title: PAGES[key] })), selected: page, onSelect: choose }),
      ) : null,
      page === "system" ? systemPage(store, { key: "system" })
        : page === "classes" ? classInspector(store, { key: "classes" })
        : page === "users" ? usersPage(store, { key: "users" })
        : page === "validation" ? validationPage(store, { key: "validation" })
        : objectExplorer(store, { key: "explorer" }),
      this.notice ? maintenanceNotice(store, { key: "maintenance" }) : null,
    );
  }
}
