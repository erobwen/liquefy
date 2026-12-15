import assert from "assert";
import { inspectionOf, isLoaded } from "../src/inspection.js";
import { INSPECT } from "../src/names.js";
import { until, startServer, client } from "./support/server.js";

/** Takes the tokens out of the index by expiry, and not out of the one by hash: rule A4. */
function forgetTokens(server) {
  const state = server.fountain.state;
  server.well.atomic(() => {
    for (const token of state.tokens.members()) state.tokensByExpiry.delete(token);
  });
}

describe("validation's server side", function () {
  this.timeout(20000);
  let server;
  const transports = [];

  beforeEach(async function () {
    server = await startServer();
  });

  afterEach(async function () {
    for (const transport of transports.splice(0)) transport.close();
    await server.close();
  });

  async function signIn(name) {
    const { store, transport } = await client(server, name);
    transports.push(transport);
    return store;
  }

  it("runs a validation in the background, into a report that clients hold", async function () {
    const store = await signIn("admin");
    assert.equal(await store.session.mayValidate(), true);
    assert.equal(await store.session.inspectLastValidation(), null);

    const report = await store.session.inspectValidate(Object.freeze({ settle: false }));
    const subscription = store.subscribe(report, INSPECT);
    await until(() => isLoaded(store, report) && report.state === "done", "the validation to finish");
    assert.equal(report.ok, true, JSON.stringify(report.findings));
    assert.equal(report.settle, false);
    assert.equal(report.by, "the super user");
    assert.ok(report.counts.objects > 0);
    assert.ok(report.counts.accounts >= 3);
    assert.ok(report.counts.subscriptions >= 1);
    assert.equal(await store.session.inspectLastValidation(), report);

    // Settling first: the collector brought to idle, and the check for leaks with it.
    const settled = await store.session.inspectValidate(Object.freeze({ settle: true }));
    assert.notEqual(settled, report);
    const second = store.subscribe(settled, INSPECT);
    await until(() => isLoaded(store, settled) && settled.state === "done", "the settled validation to finish");
    assert.equal(settled.settled, true);
    assert.equal(settled.ok, true, JSON.stringify(settled.findings));
    assert.equal(settled.counts.leaked, 0);
    subscription.release();
    second.release();
  });

  it("gives the running validation to whoever asks while it runs", async function () {
    const store = await signIn("admin");
    const [first, again] = await Promise.all([
      store.session.inspectValidate(Object.freeze({})),
      store.session.inspectValidate(Object.freeze({})),
    ]);
    assert.equal(first, again);
  });

  it("finds what is wrong, and is only for whoever may inspect", async function () {
    const store = await signIn("admin");
    forgetTokens(server); // tokens the expiry no longer knows of: A4
    const report = await store.session.inspectValidate(Object.freeze({}));
    const subscription = store.subscribe(report, INSPECT);
    await until(() => isLoaded(store, report) && report.state === "done", "the validation to finish");
    assert.equal(report.ok, false);
    assert.ok(report.findings.some((each) => each.layer === "fountain" && each.rule === "A4" && each.severity === "error"));
    subscription.release();

    const ben = await signIn("ben");
    assert.equal(await ben.session.mayValidate(), false);
    await assert.rejects(() => ben.session.inspectValidate(Object.freeze({})), /may not validate/);
    await assert.rejects(() => ben.session.inspectLastValidation(), /may not validate/);
  });
});

describe("the validation page", function () {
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
    server = await startServer();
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
  const buttonOf = (element, label) => [...element.querySelectorAll("button")].find((each) => each.textContent === label);

  it("validates, shows the findings by layer, and looks up an identity in one", async function () {
    signedIn = await client(server, "admin", { world: cascade.world });
    const store = signedIn.store;
    await until(() => inspectionOf(store).state.start !== null, "the inspection to begin");
    const element = render(() => components.validationPage(store, { key: "validation" }));
    await until(() => element.textContent.includes("No validation since the server started"), "the page");

    click(buttonOf(element, "validate"));
    await until(() => element.textContent.includes("no errors") && element.textContent.includes("Looked at"), "the report");

    // A fault: tokens the expiry no longer knows of. Validated again, the page shows it.
    forgetTokens(server);
    click(buttonOf(element, "validate"));
    await until(() => /\d+ errors?/.test(element.textContent) && element.textContent.includes("Fountain"), "the finding");
    assert.ok(element.textContent.includes("A4"));

    // An identity in the finding, looked up: its record, and what keeps it alive.
    const link = element.querySelector("span[title='Its record, and what keeps it alive']");
    assert.notEqual(link, null);
    click(link);
    await until(() => element.querySelector("pre") !== null && !element.querySelector("pre").textContent.includes("asking"), "the lookup");
    assert.ok(element.querySelector("pre").textContent.includes("Fountain.Token") || element.querySelector("pre").textContent.includes("$class"), element.querySelector("pre").textContent);
  });
});
