import assert from "assert";
import { inspectionOf } from "../src/inspection.js";
import { until, startServer, client } from "./support/server.js";

describe("the inspector's window", function () {
  this.timeout(20000);
  let server;
  let signedIn = null;
  let cascade;
  let components;

  before(async function () {
    const { JSDOM } = await import("jsdom");
    const dom = new JSDOM("<!DOCTYPE html><body></body>", { url: "http://127.0.0.1/" });
    global.window = dom.window;
    global.document = dom.window.document;
    cascade = {
      ...(await import("@liquefy/cascade.component")),
      ...(await import("@liquefy/cascade.dom")),
      ...(await import("@liquefy/cascade.ui")),
    };
    components = await import("../src/index.js");
  });

  beforeEach(async function () {
    server = await startServer({ every: 50 });
  });

  afterEach(async function () {
    if (signedIn !== null) {
      signedIn.transport.close();
      signedIn.store.close();
      signedIn = null;
    }
    await server.close();
  });

  function render(show) {
    const { Component, RenderContext, CompoundServiceLocator, DOMElementTarget, DOMServiceLocator, basicTheme } = cascade;
    class Page extends Component {
      build() {
        return show();
      }
    }
    const element = document.createElement("div");
    document.body.appendChild(element);
    const services = new CompoundServiceLocator(new DOMServiceLocator(), basicTheme);
    new Page().establish().renderOnto(DOMElementTarget.forElement(element), new RenderContext({ serviceLocator: services }));
    return element;
  }

  const click = (target) => target.dispatchEvent(new window.Event("click", { bubbles: true }));
  const labelled = (element, label) => element.querySelector("button[aria-label=\"" + label + "\"]");

  async function signIn(name) {
    signedIn = await client(server, name, { world: cascade.world, inspector: true });
    const inspection = inspectionOf(signedIn.store);
    await until(() => inspection.state.start !== null, "the inspection to begin");
    return signedIn.store;
  }

  it("has Liquefy's drop in its bar, the inspector under it, and the application's foot", async function () {
    const store = await signIn("admin");
    const said = [];
    const element = render(() => components.inspectorWindow(store, {
      key: "window", close: () => said.push("close"), full: false, onFull: (full) => said.push(full),
      footer: cascade.span({ key: "foot" }, cascade.text("the application's own")),
    }));
    await until(() => element.textContent.includes("Objects") && element.textContent.includes("Validation"), "the inspector's pages");
    const drop = element.querySelector("[role=dialog] img");
    assert.ok(drop.getAttribute("src").startsWith("data:image/svg+xml,"));
    assert.ok(element.textContent.includes("Liquefy"));
    assert.ok(element.textContent.includes("the application's own"));

    // Its buttons say what is asked for, and whoever places it decides
    click(labelled(element, "Full screen"));
    click(labelled(element, "Close"));
    assert.deepEqual(said, [true, "close"]);
  });

  it("offers no full screen to who gave it no way to have one", async function () {
    const store = await signIn("admin");
    const element = render(() => components.inspectorWindow(store, { key: "window", close: () => {} }));
    await until(() => labelled(element, "Close") !== null, "the window");
    assert.equal(labelled(element, "Full screen"), null);
  });

  it("is shown over the page as a modal, which takes the whole screen and gives it back", async function () {
    const store = await signIn("admin");
    const state = cascade.observable({ showing: true });
    const element = render(() => cascade.overlayFrame(
      { key: "frame", style: { width: "1200px", height: "800px" } },
      // (No layout here: the page has no width, which a modal takes for a narrow screen)
      components.inspectorModal(store, { key: "inspector", showing: state.showing, fullScreenBelow: null, close: () => { state.showing = false; } }),
    ));
    await until(() => labelled(element, "Full screen") !== null, "the window");
    const windowOf = () => element.querySelector("[role=dialog]");
    assert.equal(windowOf().style.borderRadius, "10px");

    click(labelled(element, "Full screen"));
    await until(() => labelled(element, "Leave full screen") !== null, "the whole screen");
    assert.equal(windowOf().style.borderRadius, "");
    assert.equal(windowOf().style.width, "100%");

    click(labelled(element, "Leave full screen"));
    await until(() => labelled(element, "Full screen") !== null, "the window again");
    assert.equal(windowOf().style.borderRadius, "10px");

    // Closed, it is gone from the page, and holds nothing
    click(labelled(element, "Close"));
    await until(() => windowOf() === null, "the window gone");
    assert.equal(state.showing, false);
  });
});
