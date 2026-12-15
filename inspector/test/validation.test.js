import assert from "assert";
import { inspectionOf, isLoaded } from "../src/inspection.js";
import { INSPECT } from "../src/names.js";
import { Job } from "@liquefy/fountain";
import { until, startServer, client } from "./support/server.js";

/** Jobs that run until they are told to stop: a full validation waits for them, then queues them again. */
function holdingJobs(server) {
  const runs = { hold: 0 };
  server.fountain.startJobs({ handlers: { hold: (job, { signal }) => { runs.hold++; return new Promise((resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })); } } });
  const job = server.well.atomic(() => server.fountain.enqueue(new Job("hold")));
  return { job, runs };
}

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

  it("validates in maintenance: other clients see it and wait, and are taken up after", async function () {
    const { job, runs } = holdingJobs(server);
    await until(() => job.state === "running", "the job to run");
    const admin = await signIn("admin");
    const ann = await signIn("ann");
    const board = ann.session.home;
    const subscription = ann.subscribe(board, "board");
    await until(() => isLoaded(ann, board) && board.cards.every((card) => isLoaded(ann, card)), "ann's board");
    const card = server.well.root.board.cards[0];

    const report = await admin.session.inspectValidate(Object.freeze({ full: true, grace: 400 }));
    const held = admin.subscribe(report, INSPECT);
    await until(() => ann.maintenance !== null, "ann to see the maintenance");
    assert.equal(ann.maintenance.reason, "validating");
    assert.equal(ann.maintenance.by, "the super user");
    assert.equal(ann.maintenance.mine, false);
    assert.equal(admin.maintenance.mine, true);
    ann.world.transaction(() => { board.cards[0].text = "written while it validated"; });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(card.text, "one", "held");
    assert.equal(await admin.session.mayValidate(), true, "the admin is heard");

    await until(() => isLoaded(admin, report) && report.state === "done", "the validation to finish");
    assert.equal(report.full, true);
    assert.equal(report.settled, true);
    assert.equal(report.stopped, false);
    assert.equal(report.ok, true, JSON.stringify(report.findings));
    await until(() => card.text === "written while it validated", "ann's write to be taken up");
    await until(() => ann.maintenance === null, "the maintenance to end for ann");
    await until(() => runs.hold === 2, "the job, queued again, to run again");
    server.fountain.cancelJob(job);
    held.release();
    subscription.release();
  });

  it("is stopped by whoever started it, and leaves maintenance", async function () {
    const { job } = holdingJobs(server);
    await until(() => job.state === "running", "the job to run");
    const admin = await signIn("admin");
    const report = await admin.session.inspectValidate(Object.freeze({ full: true, grace: 300 }));
    const held = admin.subscribe(report, INSPECT);
    await until(() => server.fountain.maintenance !== null, "maintenance");
    await admin.session.inspectStopValidation();
    await until(() => isLoaded(admin, report) && report.state === "done", "it to stop");
    assert.equal(report.stopped, true);
    assert.equal(report.ok, false);
    assert.equal(server.fountain.maintenance, null);
    server.fountain.cancelJob(job);
    held.release();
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
    await assert.rejects(() => ben.session.inspectStopValidation(), /may not validate/);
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

describe("the full validation on the page, and the notice on every other", function () {
  this.timeout(20000);
  let server;
  const signedIn = [];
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
    for (const { transport, store } of signedIn.splice(0)) {
      transport.close();
      store.close();
    }
    server.fountain.leaveMaintenance();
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

  it("covers every other client's page while it lasts, with what it is doing", async function () {
    const ann = await client(server, "ann", { world: cascade.world });
    const admin = await client(server, "admin", { world: cascade.world });
    signedIn.push(ann, admin);
    const element = render(() => components.maintenanceNotice(ann.store, { key: "notice" }));
    const own = render(() => components.maintenanceNotice(admin.store, { key: "notice" }));
    assert.equal(element.textContent, "");

    // Started by the admin's session, as the validation page starts it.
    const session = server.well.objects.get(admin.store.model.identityOf(admin.store.session)).deref();
    await server.fountain.enterMaintenance({ reason: "validating", by: "the super user", session });
    server.fountain.updateSystem({ phase: "store", progress: 0.5 });
    await until(() => element.textContent.includes("The server is checking itself") && element.textContent.includes("store…"), "the notice");
    assert.ok(element.textContent.includes("Started by the super user"));
    assert.equal(element.querySelector("[role=alertdialog]").style.position, "fixed");
    await until(() => admin.store.maintenance !== null, "the admin to see it");
    assert.equal(admin.store.maintenance.mine, true);
    assert.equal(own.textContent, "", "the page that started it is not covered");

    server.fountain.leaveMaintenance();
    await until(() => element.textContent === "", "the notice to go");
  });

  it("asks before a full validation, and runs it", async function () {
    const admin = await client(server, "admin", { world: cascade.world });
    signedIn.push(admin);
    await until(() => inspectionOf(admin.store).state.start !== null, "the inspection to begin");
    const element = render(() => [components.validationPage(admin.store, { key: "validation" }), components.maintenanceNotice(admin.store, { key: "notice" })]);
    await until(() => buttonOf(element, "full validation…") !== undefined, "the page");

    click(buttonOf(element, "full validation…"));
    await until(() => buttonOf(element, "validate in maintenance") !== undefined, "the question");
    assert.ok(element.textContent.includes("Every other client waits"));
    click(buttonOf(element, "validate in maintenance"));
    await until(() => element.textContent.includes("no errors") && element.textContent.includes("in maintenance"), "the report");
    assert.equal(server.fountain.maintenance, null);
  });
});
