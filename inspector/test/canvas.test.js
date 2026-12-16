import assert from "assert";
import { inspectionOf } from "../src/inspection.js";
import { until, startServer, client } from "./support/server.js";

describe("the canvas, and looking without editing", function () {
  this.timeout(20000);
  let server;
  let signedIn = null;
  let cascade;
  let components;
  let views;

  before(async function () {
    const { JSDOM } = await import("jsdom");
    const dom = new JSDOM("<!DOCTYPE html><body></body>", { url: "http://127.0.0.1/" });
    global.window = dom.window;
    global.document = dom.window.document;
    // jsdom has no handlers of pointer events: properties for them, which `send` calls.
    for (const type of ["down", "move", "up", "cancel", "enter", "leave"]) {
      Object.defineProperty(dom.window.HTMLElement.prototype, "onpointer" + type, { value: null, writable: true, configurable: true });
    }
    cascade = {
      ...(await import("@liquefy/cascade.component")),
      ...(await import("@liquefy/cascade.dom")),
      ...(await import("@liquefy/cascade.ui")),
    };
    components = await import("../src/index.js");
    views = await import("../src/Canvas.js");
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
    const { Component, RenderContext, CompoundServiceLocator, observable, DOMElementTarget, DOMServiceLocator, basicTheme } = cascade;
    const page = observable({ shown: true, of: "a" });
    class Page extends Component {
      build() { return page.shown ? show(page) : null; }
    }
    const element = document.createElement("div");
    document.body.appendChild(element);
    const services = new CompoundServiceLocator(new DOMServiceLocator(), basicTheme);
    new Page().establish().renderOnto(DOMElementTarget.forElement(element), new RenderContext({ serviceLocator: services }));
    return { element, page };
  }

  async function signIn(name) {
    signedIn = await client(server, name, { world: cascade.world, inspector: true });
    const inspection = inspectionOf(signedIn.store);
    await until(() => inspection.state.start !== null, "the inspection to begin");
    return signedIn.store;
  }

  // Pointer and wheel events as jsdom has them: mouse events, with what else they say put on.
  const send = (target, type, { pointerId = 1, deltaY, code, ...init } = {}) => {
    const event = new window.MouseEvent(type, { bubbles: !type.endsWith("enter") && !type.endsWith("leave"), cancelable: true, ...init });
    Object.assign(event, { pointerId }, deltaY === undefined ? {} : { deltaY, deltaMode: 0 }, code === undefined ? {} : { code });
    // A pointer's: its handlers called here, from the target out.
    if (type.startsWith("pointer")) {
      const bubbles = !type.endsWith("enter") && !type.endsWith("leave");
      for (let at = target; at; at = bubbles ? at.parentNode : null) {
        if (typeof(at["on" + type]) !== "function") continue;
        Object.defineProperties(event, { currentTarget: { value: at, configurable: true }, target: { value: target, configurable: true } });
        at["on" + type](event);
      }
      return event;
    }
    target.dispatchEvent(event);
    return event;
  };
  const buttons = (element) => [...element.querySelectorAll("button")].map((each) => each.textContent);

  it("shows the whole drawing at first, and zooms about a point", function () {
    const { wholeView, zoomedView } = views;
    // Larger than its place: zoomed out until it fits, in the middle; smaller: at its own size.
    const view = wholeView(2000, 1000, { width: 532, height: 532 });
    assert.equal(view.scale, 0.25);
    assert.deepEqual([view.x, view.y], [16, 125]);
    // A tall one ends above the buttons.
    const tall = wholeView(100, 5000, { width: 532, height: 532 });
    assert.ok(tall.y >= 16 && tall.y + 5000 * tall.scale <= 532 - 32 - 16 + 0.001);
    assert.equal(wholeView(100, 50, { width: 532, height: 532 }).scale, 1);
    // What is under the point stays under it, in and out, and at the limits.
    for (const factor of [2, 0.5, 1000, 0.00001]) {
      const zoomed = zoomedView(view, factor, 300, 200);
      const at = (each) => [(300 - each.x) / each.scale, (200 - each.y) / each.scale].map((value) => Math.round(value * 1e6) / 1e6);
      assert.deepEqual(at(zoomed), at(view));
      assert.ok(zoomed.scale <= 4 && zoomed.scale >= 0.1);
    }
  });

  it("zooms with the wheel, moves by dragging, and starts whole again for another drawing", async function () {
    let clicked = 0;
    let beside = 0;
    const { div, text } = cascade;
    const { element, page } = render((page) => components.canvas(
      { key: "canvas", width: 400, height: 300, of: page.of, onBackground: () => beside++ },
      div({ key: "box", class: "box", onclick: () => clicked++ }, text("a box")),
    ));
    const surface = element.querySelector("[data-canvas]");
    const drawing = () => surface.firstChild.style.transform;
    const start = drawing();

    // The wheel: prevented, so that nothing scrolls.
    assert.equal(send(surface, "wheel", { deltaY: -120, clientX: 50, clientY: 40 }).defaultPrevented, true);
    assert.notEqual(drawing(), start);

    // A press that does not move is a click; one that does moves the drawing.
    const box = element.querySelector(".box");
    const before = drawing();
    send(box, "pointerdown", { clientX: 10, clientY: 10 });
    send(box, "pointermove", { clientX: 11, clientY: 11 });
    send(box, "pointerup", { clientX: 11, clientY: 11 });
    send(box, "click");
    assert.deepEqual([clicked, beside, drawing()], [1, 0, before]);
    send(surface, "pointerdown", { clientX: 10, clientY: 10 });
    send(surface, "pointermove", { clientX: 60, clientY: 30 });
    assert.equal(surface.style.cursor, "grabbing");
    send(surface, "pointerup", { clientX: 60, clientY: 30 });
    send(surface, "click"); // as the browser sends after a drag: not one beside the drawing
    assert.notEqual(drawing(), before);
    assert.equal(beside, 0);
    send(surface, "pointerdown", {});
    send(surface, "pointerup", {});
    send(surface, "click");
    assert.equal(beside, 1);

    // The space bar: a hand while the pointer is here, but for who types.
    const typed = document.body.appendChild(document.createElement("input"));
    send(surface, "pointerenter");
    assert.equal(send(typed, "keydown", { code: "Space" }).defaultPrevented, false);
    assert.equal(send(document.body, "keydown", { code: "Space" }).defaultPrevented, true);
    assert.equal(surface.style.cursor, "grab");
    assert.equal(surface.firstChild.style.pointerEvents, "none");
    send(document.body, "keyup", { code: "Space" });
    assert.equal(surface.style.cursor, "default");
    send(surface, "pointerleave");
    assert.equal(send(document.body, "keydown", { code: "Space" }).defaultPrevented, false);

    // Something else drawn: whole again. And nothing is listened to once it has gone.
    page.of = "b";
    assert.equal(drawing(), start);
    send(surface, "pointerenter");
    page.shown = false;
    await until(() => element.querySelector("[data-canvas]") === null, "the canvas to go");
    assert.equal(send(document.body, "keydown", { code: "Space" }).defaultPrevented, false);
  });

  it("draws the classes on a canvas, and keeps where it is when a class is chosen", async function () {
    const store = await signIn("admin");
    const { element } = render(() => components.classInspector(store, { key: "classes" }));
    await until(() => element.querySelector("[data-canvas]") !== null, "the canvas");
    const surface = element.querySelector("[data-canvas]");
    send(surface, "wheel", { deltaY: 120, clientX: 50, clientY: 40 });
    const placed = surface.firstChild.style.transform;
    const card = [...element.querySelectorAll("div")].find((each) => each.textContent === "InspectedCard");
    send(card, "click");
    await until(() => element.textContent.includes("fields its constructor sets"), "the details");
    assert.equal(element.querySelector("[data-canvas]").firstChild.style.transform, placed);
    // Closed by a click beside the drawing.
    send(element.querySelector("[data-canvas]"), "click");
    await until(() => !element.textContent.includes("fields its constructor sets"), "the details to go");
  });

  it("shows everything and offers no change to who may look and not edit", async function () {
    const store = await signIn("ann");
    const state = inspectionOf(store).state;
    assert.deepEqual([state.inspecting, state.editing, state.validating], [true, false, false]);
    const { element } = render(() => components.inspector(store, { key: "inspector" }));
    await until(() => element.textContent.includes("InspectedBoard"), "the root");
    const board = [...element.querySelectorAll("span")].find((each) => each.textContent === "board");
    send(board.previousSibling, "click");
    await until(() => element.textContent.includes("\"Ours\"") || element.textContent.includes("Ours"), "the board's fields");
    assert.equal(element.querySelector("input"), null);
    for (const label of ["✕", "+ field", "+ element"]) assert.ok(!buttons(element).includes(label), label);
    assert.ok(element.textContent.includes("change nothing"));
    // A part of an application's page, with a start of its own, is as it was: what canWrite says.
    const own = render(() => components.objectExplorer(store, { key: "own", start: store.session.home, label: "board" }));
    await until(() => own.element.querySelector("input") !== null, "the fields to edit");
  });

  it("shows who may not validate the last validation, and refuses another", async function () {
    const admin = await client(server, "admin", { inspector: true });
    const report = await admin.store.session.inspectValidate(Object.freeze({}));
    const held = admin.store.subscribe(report, "inspect");
    await until(() => report.state === "done", "the validation");
    held.release();
    admin.transport.close();
    const store = await signIn("ann");
    const { element } = render(() => components.validationPage(store, { key: "validation" }));
    await until(() => element.textContent.includes("no errors"), "the last report");
    for (const label of ["validate", "settle first, then validate", "full validation…"]) assert.ok(!buttons(element).includes(label), label);
    await assert.rejects(() => store.session.inspectValidate(Object.freeze({})), /may not validate/);
  });
});
