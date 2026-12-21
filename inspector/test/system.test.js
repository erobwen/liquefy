import assert from "assert";
import { model, synchronized } from "@liquefy/deepwell";
import { measuring } from "../src/server.js";
import { inspectionOf } from "../src/inspection.js";
import { until, startServer, client } from "./support/server.js";

describe("the system page's server side", function () {
  this.timeout(20000);
  let server;
  const transports = [];

  beforeEach(async function () {
    server = await startServer({ every: 50 });
  });

  afterEach(async function () {
    for (const transport of transports.splice(0)) transport.close();
    await server.close();
  });

  async function admin() {
    const { store, transport } = await client(server, "admin", { inspector: true });
    transports.push(transport);
    return store;
  }

  it("measures the layers while a client holds the status, and stops when none does", async function () {
    const store = await admin();
    const status = await store.session.inspectStatus();
    assert.equal(store.classNameOf(status), "Inspector.Status");
    assert.equal(measuring(server.fountain), true);
    const subscription = store.subscribe(status, "inspect");
    // Measured after the subscription arrived, so that it counts.
    await until(() => store.world.meta(status).sync.loaded === "loaded" && status.fountain !== null && status.fountain.work !== null && status.fountain.work.turns > 0
      && status.fountain.sessions.listed.some((each) => each.subscriptions === 1), "the measures");
    assert.equal(status.every, 50);
    assert.equal(typeof(status.aquifer.lastCommit), "number");
    assert.equal(typeof(status.aquifer.collector.items), "number");
    assert.equal(typeof(status.aquifer.collector.scrubs), "number", "the scrubs, among the structure tasks");
    assert.ok("sweep" in status.aquifer.collector, "where the sweep of possible references is");
    assert.ok(status.deepwell.objects > 0);
    assert.ok(status.deepwell.process.heapUsed > 0);
    assert.equal(status.fountain.code, "1");
    assert.ok(status.fountain.sessions.listed.some((each) => each.user === "(super user)" && each.subscriptions === 1));
    assert.equal(status.fountain.jobs.started, false);
    assert.equal(Object.isFrozen(status.fountain), true);

    // Measured again while held.
    const at = status.at;
    await until(() => status.at !== at, "a measure after the first");

    // Not held: the server stops measuring, after a few quiet ticks.
    subscription.release();
    await until(() => !measuring(server.fountain), "the measuring to stop");

    // Asked again, it measures again: the same object on the server.
    const again = await store.session.inspectStatus();
    assert.equal(store.model.identityOf(again), store.model.identityOf(status));
    assert.equal(measuring(server.fountain), true);
  });

  it("is only for who may inspect", async function () {
    const { store, transport } = await client(server, "ben", { inspector: true });
    transports.push(transport);
    await assert.rejects(() => store.session.inspectStatus(), /may not inspect/);
    await assert.rejects(() => store.session.inspectRecord("1"), /may not inspect/);
    await assert.rejects(() => store.session.inspectClassGraph(), /may not inspect/);
  });

  it("gives a stored record, without passwords", async function () {
    const store = await admin();
    const boardId = model.identityOf(server.well.root.board);
    const board = await store.session.inspectRecord(boardId);
    assert.equal(board.class, "InspectedBoard");
    assert.equal(JSON.parse(board.record).title, "Ours");
    assert.equal(board.tombstone, null);

    const accountId = model.identityOf(server.fountain.accountNamed("ann"));
    const account = await store.session.inspectRecord(accountId);
    assert.equal(account.class, "Fountain.Account");
    assert.equal(JSON.parse(account.record).password, "(hidden)");
    assert.ok(!account.record.includes("scrypt"));

    assert.equal(await store.session.inspectRecord("no such identity"), null);
  });

  it("describes the classes as a tree, with their members, the fields they set and their source", async function () {
    const store = await admin();
    const graph = await store.session.inspectClassGraph();
    const byId = new Map(graph.map((node) => [node.id, node]));
    const named = (name) => graph.find((node) => node.registered === name);
    const ancestors = (node) => {
      const names = [];
      for (let at = byId.get(node.parent); at !== undefined; at = byId.get(at.parent)) names.push(at.registered || at.name);
      return names;
    };

    const board = named("InspectedBoard");
    assert.equal(board.name, "Board");
    assert.deepEqual(board.fields, ["title", "cards", "settings"]);
    assert.deepEqual(ancestors(board), ["Synchronized"]);
    const index = named("InspectedCardsByText");
    assert.equal(index.index, true);
    assert.deepEqual(ancestors(index), ["Index", "Synchronized"]);
    assert.ok(index.members.some((member) => member.name === "keyOf" && member.kind === "method"));
    assert.ok(byId.get(index.parent).statics.some((member) => member.name === "order" && member.value === 32));
    assert.equal(named("Fountain.Account").serverOnly, true);
    assert.equal(named("Inspector.Status").volatile, true);

    // The session class, and the mixin it is made with, which is not registered.
    const session = named("Fountain.Session.BoardSession");
    const mixin = byId.get(session.parent);
    assert.equal(mixin.registered, null);
    assert.equal(mixin.name, "InspectableSession");
    assert.ok(mixin.members.some((member) => member.name === "inspectClassGraph"));

    // Source, of a class and of a member.
    assert.match(await store.session.inspectSource(board.id), /^class Board extends Synchronized/);
    const card = named("InspectedCard");
    assert.match(await store.session.inspectSource(card.id, "canWrite"), /user\.name === "ann"/);
    assert.equal(await store.session.inspectSource(card.id, "nothing"), null);
    assert.equal(await store.session.inspectSource("c0"), null);
  });

  it("finds the references between classes in the stored records", async function () {
    const store = await admin();
    const { well } = server;
    well.atomic(() => {
      const cards = well.root.board.cards;
      well.root.extra = synchronized({
        part: synchronized({ first: cards[0] }),
        byText: new Map([["two", cards[1]]]),
        done: new Set([cards[2]]),
      });
    });
    try {
      const { edges, read, complete } = await store.session.inspectClassReferences();
      const find = (from, field, to) => edges.find((edge) => edge.from === from && edge.field === field && edge.to === to);
      assert.ok(read > 0);
      assert.equal(complete, true);
      assert.equal(find("(root)", "board", "InspectedBoard").via, "field");
      const cards = find("InspectedBoard", "cards", "InspectedCard");
      assert.equal(cards.via, "list");
      assert.equal(cards.count, 3);
      const entries = find("InspectedCardsByText", "entries", "InspectedCard");
      assert.equal(entries.via, "entries");
      assert.equal(entries.weak, false);
      assert.equal(entries.count, 3);
      assert.equal(find("(root)", "extra.part.first", "InspectedCard").via, "field");
      assert.equal(find("(root)", "extra.byText", "InspectedCard").via, "map");
      assert.equal(find("(root)", "extra.done", "InspectedCard").via, "set");
      // Classless parts and index nodes are not classes of their own here.
      assert.ok(!edges.some((edge) => ["Object", "Array", "Deepwell.IndexNode"].includes(edge.to)));
    } finally {
      well.atomic(() => { delete well.root.extra; });
    }
  });
});

describe("the system page and the class inspector", function () {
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
    const { Component, RenderContext, CompoundServiceLocator, observable, DOMElementTarget, DOMServiceLocator, basicTheme } = cascade;
    const page = observable({ shown: true });
    class Page extends Component {
      build() {
        return page.shown ? show() : null;
      }
    }
    const element = document.createElement("div");
    document.body.appendChild(element);
    const services = new CompoundServiceLocator(new DOMServiceLocator(), basicTheme);
    new Page().establish().renderOnto(DOMElementTarget.forElement(element), new RenderContext({ serviceLocator: services }));
    return { element, page };
  }

  const click = (target) => target.dispatchEvent(new window.Event("click", { bubbles: true }));
  const elementWithText = (element, tagName, content) => [...element.querySelectorAll(tagName)].find((each) => each.textContent === content);

  async function signIn(name) {
    signedIn = await client(server, name, { world: cascade.world, inspector: true });
    const inspection = inspectionOf(signedIn.store);
    await until(() => inspection.state.start !== null, "the inspection to begin");
    return signedIn.store;
  }

  it("shows the measures while shown, and looks up any identity", async function () {
    const store = await signIn("admin");
    const { element, page } = render(() => components.systemPage(store, { key: "system" }));
    await until(() => element.textContent.includes("objects in memory") && element.textContent.includes("turns of work"), "the measures");
    assert.equal(store.subscriptions.size, 1);

    // The stored record of the board, by its identity.
    const boardId = model.identityOf(server.well.root.board);
    const box = element.querySelector("input[placeholder=identity]");
    box.value = boardId;
    box.dispatchEvent(new window.Event("input", { bubbles: true }));
    click(elementWithText(element, "button", "stored record"));
    await until(() => element.querySelector("pre") !== null && element.querySelector("pre").textContent.includes("\"Ours\""), "the record");

    // What keeps it alive: the root's field.
    click(elementWithText(element, "button", "why alive?"));
    await until(() => element.querySelector("pre") !== null && element.querySelector("pre").textContent.includes(".board"), "the path");

    page.shown = false;
    await until(() => store.subscriptions.size === 0, "the status to be let go");
    await until(() => !measuring(server.fountain), "the measuring to stop");
  });

  it("draws the classes, and shows a class's members and a member's source", async function () {
    const store = await signIn("admin");
    const { element } = render(() => components.classInspector(store, { key: "classes" }));
    await until(() => elementWithText(element, "div", "InspectedBoard") !== undefined, "the drawing");
    assert.ok(elementWithText(element, "div", "Synchronized") !== undefined);
    assert.ok(elementWithText(element, "div", "Fountain.Account") !== undefined);

    click(elementWithText(element, "div", "InspectedCard"));
    await until(() => element.textContent.includes("fields its constructor sets"), "the card's details");
    assert.ok(element.textContent.includes("text, done"));
    click(elementWithText(element, "span", "canWrite()"));
    await until(() => element.querySelector("pre") !== null && element.querySelector("pre").textContent.includes("\"ann\""), "the source of canWrite");

    // Without the stack's own classes, those the application's extend are still drawn.
    const stack = element.querySelector("input[type=checkbox]");
    stack.checked = false;
    stack.dispatchEvent(new window.Event("change", { bubbles: true }));
    await until(() => elementWithText(element, "div", "Fountain.Account") === undefined, "the stack's classes to go");
    assert.ok(elementWithText(element, "div", "Synchronized") !== undefined);
    assert.ok(elementWithText(element, "div", "InspectableSession") !== undefined); // extended by the application's session class
  });

  it("draws the references between classes, with inheritance or without", async function () {
    const store = await signIn("admin");
    const { element } = render(() => components.classInspector(store, { key: "classes" }));
    await until(() => elementWithText(element, "div", "InspectedBoard") !== undefined, "the drawing");
    const box = (words) => [...element.querySelectorAll("label")].find((each) => each.textContent === words).querySelector("input");
    const toggle = (words, checked) => {
      const input = box(words);
      input.checked = checked;
      input.dispatchEvent(new window.Event("change", { bubbles: true }));
    };
    const drawn = () => {
      const image = element.querySelector("img");
      return image === null ? "" : decodeURIComponent(image.getAttribute("src"));
    };

    // References only: an entity diagram, of the classes the references join.
    toggle("the stack's own classes", false);
    toggle("inheritance", false);
    toggle("references", true);
    await until(() => element.textContent.includes("records read"), "the references");
    assert.ok(elementWithText(element, "div", "(root)") !== undefined);
    assert.ok(elementWithText(element, "div", "InspectedCard") !== undefined);
    assert.ok(elementWithText(element, "div", "InspectedCardsByText") !== undefined);
    assert.equal(elementWithText(element, "div", "Synchronized"), undefined); // only extended: no references
    assert.ok(drawn().includes(">cards[]<"));
    assert.ok(drawn().includes(">entries[…]<"));
    assert.ok(drawn().includes(">board<"));
    assert.ok(!drawn().includes("url(#extends)"));

    // A class shows what it refers to, and what refers to it.
    click(elementWithText(element, "div", "InspectedCard"));
    await until(() => element.textContent.includes("referred to by"), "the card's references");
    assert.ok(element.textContent.includes("InspectedBoardcards[]×3"));

    // Both: what extends what, dashed, among the references.
    toggle("inheritance", true);
    await until(() => drawn().includes("url(#extends)"), "the inheritance edges");
    assert.ok(elementWithText(element, "div", "Synchronized") !== undefined);
    assert.ok(drawn().includes(">cards[]<"));

    // Inheritance only: the tree, as before.
    toggle("references", false);
    await until(() => !drawn().includes("cards[]"), "the references to go");
    assert.ok(elementWithText(element, "div", "InspectedBoard") !== undefined);
  });
});
