import assert from "assert";
import { createServer } from "node:http";
import { MemoryStore } from "@liquefy/aquifer";
import { open, registerClasses, Synchronized, synchronized, Index } from "@liquefy/deepwell";
import { createFountain, Session } from "@liquefy/fountain";
import { serveWebSockets } from "@liquefy/fountain/websocket";
import { createClientStore } from "@liquefy/fountain/client";
import { connectWebSocket } from "@liquefy/fountain/client/websocket";
import { inspectable, mountInspector } from "../src/server.js";
import { inspectionOf, ExplorerTree, fieldStep, elementStep, keyOf } from "../src/inspection.js";
import { literal, parseEdit } from "../src/values.js";

const CODE = "1";
const PASSWORD = "secret";

/** The model, the same on both sides, as an application's is. */
function defineClasses({ Synchronized, synchronized }) {
  class Board extends Synchronized {
    constructor(title) {
      super();
      this.title = title;
      this.cards = synchronized([]);
      this.settings = synchronized({ colour: "yellow" });
    }
  }
  /** A card that only ann may write. */
  class Card extends Synchronized {
    constructor(text) {
      super();
      this.text = text;
      this.done = false;
    }
    canWrite(user) { return user !== null && user.name === "ann"; }
  }
  return { InspectedBoard: Board, InspectedCard: Card };
}

// The server's: an index, which no client has the class of.
class CardsByText extends Index {
  keyOf(card) { return card.text; }
}

const serverClasses = defineClasses({ Synchronized, synchronized });
registerClasses(serverClasses);
registerClasses({ InspectedCardsByText: CardsByText });

class BoardSession extends inspectable(Session) {
  signedIn() {
    this.home = this.fountain.well.root.board;
  }
}

async function until(condition, what, ms = 5000) {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error("Timed out waiting for " + what + ".");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function startServer() {
  const well = open({ store: new MemoryStore() });
  const fountain = createFountain({ well, Session: BoardSession, superUser: { name: "admin", password: PASSWORD }, code: CODE, scrypt: { N: 1 << 10, r: 8, p: 1 } });
  mountInspector(fountain);
  fountain.registerSelector("board", { InspectedBoard: (board, selection) => selection.add(...board.cards) });
  const admin = fountain.sessionFor(fountain.superUser);
  for (const name of ["ann", "ben"]) fountain.call(admin, "createUser", [{ name, password: PASSWORD }]);
  well.atomic(() => {
    const board = well.root.board = new serverClasses.InspectedBoard("Ours");
    const byText = well.root.cardsByText = new CardsByText();
    for (const text of ["one", "two", "three"]) {
      const card = new serverClasses.InspectedCard(text);
      board.cards.push(card);
      byText.add(card);
    }
  });
  const work = fountain.startWork();
  const http = createServer((request, response) => { response.writeHead(404); response.end(); });
  const sockets = serveWebSockets(fountain, { server: http, path: "/fountain" });
  await new Promise((resolve) => http.listen(0, resolve));
  return {
    well, fountain, port: http.address().port,
    async close() {
      work.stop();
      await sockets.close();
      await new Promise((resolve) => http.close(resolve));
      fountain.close();
      well.close();
    },
  };
}

/** A client store signed in as a user, with the application's classes and not the server's index. */
async function client(server, name, options = {}) {
  const store = createClientStore({ code: CODE, ...options });
  store.registerClasses(defineClasses(store));
  const transport = connectWebSocket(store, "ws://127.0.0.1:" + server.port + "/fountain", { minDelay: 20 });
  await until(() => store.session !== null, "the session");
  store.token = await store.session.signIn(name, PASSWORD);
  return { store, transport };
}

describe("the inspection", function () {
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

  it("starts from the root for the super user; a node is held while something attaches to it", async function () {
    const { store, transport } = await client(server, "admin");
    transports.push(transport);
    const inspection = inspectionOf(store);
    await until(() => inspection.state.start !== null, "the root");
    const root = inspection.state.start;
    assert.equal(inspection.state.inspecting, true);
    assert.equal(store.classNameOf(root), "Object");
    const tree = new ExplorerTree(inspection, root);
    assert.ok(tree.isOpen([]));
    tree.attach(keyOf([]), root);
    await until(() => inspection.isLoaded(root), "the root's fields");

    // The board is a stub until its node is held.
    const board = root.board;
    assert.equal(store.classNameOf(board), "InspectedBoard");
    assert.equal(inspection.isLoaded(board), false);
    const boardKey = keyOf([fieldStep("board")]);
    tree.attach(boardKey, board);
    tree.attach(boardKey, board); // a second component showing the same node
    await until(() => inspection.isLoaded(board), "the board");
    assert.equal(board.title, "Ours");
    assert.equal(board.settings.colour, "yellow"); // its parts came with it
    assert.equal(inspection.isLoaded(board.cards[0]), false); // the cards are stubs
    assert.equal(tree.subscriptions, 2);

    // Fountain's own part of the database is server only: a stub that cannot be opened.
    assert.equal(store.classNameOf(root.fountain), "Fountain.State");
    assert.equal(inspection.canOpen(root.fountain), false);

    // Held until both have let go.
    tree.detach(boardKey);
    assert.equal(tree.subscriptions, 2);
    tree.detach(boardKey);
    assert.equal(tree.subscriptions, 1);
    await until(() => !inspection.isLoaded(board), "the board to be let go");
    tree.dispose();
    assert.equal(tree.subscriptions, 0);
  });

  it("edits, adds and removes, and says what keeps what is removed", async function () {
    const { store, transport } = await client(server, "admin");
    transports.push(transport);
    const inspection = inspectionOf(store);
    await until(() => inspection.state.start !== null, "the root");
    const tree = new ExplorerTree(inspection, inspection.state.start);
    tree.attach(keyOf([]), inspection.state.start);
    await until(() => inspection.isLoaded(inspection.state.start), "the root's fields");
    const board = inspection.state.start.board;
    tree.attach(keyOf([fieldStep("board")]), board);
    await until(() => inspection.isLoaded(board), "the board");

    // A field edited, and one added, of a literal and of a part.
    inspection.write(board, "title", parseEdit("Renamed", board.title));
    inspection.add(board, "limit", literal("12"));
    inspection.add(board.settings, "tags", literal("[\"a\", \"b\"]"));
    inspection.add(board, "notes", store.synchronized([]));
    await until(() => store.pending.length === 0, "the writes to be confirmed");
    const stored = server.well.root.board;
    assert.equal(stored.title, "Renamed");
    assert.equal(stored.limit, 12);
    assert.deepEqual([...stored.settings.tags], ["a", "b"]);
    assert.ok(Array.isArray(stored.notes));

    // A reference held and put in another field: the card is in two places.
    inspection.hold(board.cards[0]);
    inspection.add(board, "pinned", inspection.state.held);
    await until(() => store.pending.length === 0, "the reference to be stored");
    assert.equal(stored.pinned, stored.cards[0]);

    // Taken out of the cards, it is still kept by the field, and by the index.
    inspection.remove(board.cards, 0);
    await until(() => inspection.state.message !== null, "what keeps the card");
    assert.match(inspection.state.message, /still kept/);
    assert.equal(stored.cards.length, 2);

    // Out of the field and the index too, nothing keeps it.
    server.well.atomic(() => server.well.root.cardsByText.delete(stored.pinned));
    inspection.dismiss();
    inspection.remove(board, "pinned");
    await until(() => inspection.state.message !== null, "what keeps the card now");
    assert.match(inspection.state.message, /no longer kept|kept only by a subscription/);
    tree.dispose();
  });

  it("lists an index's members, which the client has no class for", async function () {
    const { store, transport } = await client(server, "admin");
    transports.push(transport);
    const inspection = inspectionOf(store);
    await until(() => inspection.state.start !== null && inspection.classes.size > 0, "the root and the classes");
    const root = inspection.state.start;
    const tree = new ExplorerTree(inspection, root);
    tree.attach(keyOf([]), root);
    await until(() => inspection.isLoaded(root), "the root's fields");
    const index = root.cardsByText;
    assert.equal(store.classNameOf(index), "InspectedCardsByText");
    assert.equal(inspection.classOf(index).index, true);
    const steps = [fieldStep("cardsByText")];
    tree.attach(keyOf(steps), index);
    await until(() => inspection.isLoaded(index), "the index");
    assert.equal(store.classNameOf(index), "InspectedCardsByText"); // also once its record is here
    await tree.list(steps, index, 2);
    const query = tree.state.listed[keyOf(steps)];
    await until(() => query.items && query.items.length === 2 && query.items.every((card) => inspection.isLoaded(card)), "the first page");
    assert.deepEqual([...query.keys], ["one", "three"]);
    assert.equal(tree.subscriptions, 3); // the root, the index, the list
    tree.turn(query, true);
    await until(() => query.items.length === 1 && inspection.isLoaded(query.items[0]) && query.items[0].text === "two", "the second page");
    tree.unlist(steps);
    assert.equal(tree.state.listed[keyOf(steps)], undefined);
    assert.equal(tree.subscriptions, 2);
    tree.dispose();
  });

  it("is what its user may do, for who may not inspect", async function () {
    const { store, transport } = await client(server, "ben");
    transports.push(transport);
    const inspection = inspectionOf(store);
    await until(() => inspection.state.start !== null, "the start");
    assert.equal(inspection.state.inspecting, false);
    assert.equal(inspection.state.start, store.session);
    await assert.rejects(() => store.session.inspectRoot(), /may not inspect/);

    // From the session, the board; a card that ben may not write is refused, and says so.
    const tree = new ExplorerTree(inspection, store.session);
    const board = store.session.home;
    tree.attach(keyOf([fieldStep("home")]), board);
    await until(() => inspection.isLoaded(board), "the board");
    const card = board.cards[1];
    tree.attach(keyOf([fieldStep("home"), fieldStep("cards"), elementStep(store, board.cards, 1)]), card);
    await until(() => inspection.isLoaded(card), "the card");
    inspection.write(card, "text", "ben's");
    await until(() => store.pending.length === 0, "the answer");
    assert.ok(store.world.meta(card, "text").error);
    assert.equal(card.text, "two");
    assert.equal(server.well.root.board.cards[1].text, "two");
    tree.dispose();
  });
});

describe("the inspector's components", function () {
  this.timeout(20000);
  let server;
  let signedIn = null;
  let cascade;
  let dom;
  let components;

  before(async function () {
    const { JSDOM } = await import("jsdom");
    dom = new JSDOM("<!DOCTYPE html><body></body>", { url: "http://127.0.0.1/" });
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

  /**
   * Renders what `show()` builds into a new element, under a component that builds it again when
   * what it read changes: `{ element, page }`, where `page.shown` can be set to show something else.
   */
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

  /** The row whose label is `label`: a node's or a field's. */
  const rowOf = (element, label) => [...element.querySelectorAll("div")].find((row) => [...row.children].some((child, at) => at <= 1 && child.tagName === "SPAN" && child.textContent === label && child.style.fontWeight === "600"));
  const click = (target) => target.dispatchEvent(new window.Event("click", { bubbles: true }));
  const toggleOf = (row) => row.children[0];

  async function signIn(name) {
    signedIn = await client(server, name, { world: cascade.world });
    return signedIn.store;
  }

  it("explores from the root, opens a node, and edits a field", async function () {
    const store = await signIn("admin");
    const { element } = render(() => components.objectExplorer(store, { key: "explorer" }));
    await until(() => rowOf(element, "board") !== undefined, "the board's row");
    assert.ok(element.textContent.includes("InspectedBoard"));
    click(toggleOf(rowOf(element, "board")));
    await until(() => rowOf(element, "title") !== undefined, "the board's fields");
    const field = rowOf(element, "title").querySelector("input");
    assert.equal(field.value, "Ours");
    field.value = "Edited in the page";
    field.dispatchEvent(new window.Event("change", { bubbles: true }));
    await until(() => server.well.root.board.title === "Edited in the page", "the edit to reach the server");
  });

  it("lets go of a node when the reference to it is removed by someone else, or what is above it closed", async function () {
    const store = await signIn("admin");
    const { element } = render(() => components.objectExplorer(store, { key: "explorer" }));
    await until(() => rowOf(element, "board") !== undefined, "the board's row");
    click(toggleOf(rowOf(element, "board")));
    await until(() => rowOf(element, "cards") !== undefined, "the cards' row");
    click(toggleOf(rowOf(element, "cards")));
    await until(() => rowOf(element, "0") !== undefined, "the first card's row");
    const before = store.subscriptions.size; // the root, the board
    click(toggleOf(rowOf(element, "0")));
    await until(() => store.subscriptions.size === before + 1 && rowOf(element, "text") !== undefined, "the first card, open");

    // The server takes the card out: its node goes, and its subscription with it.
    server.well.atomic(() => server.well.root.board.cards.splice(0, 1));
    await until(() => store.subscriptions.size === before, "the card's subscription to be let go");
    assert.equal(rowOf(element, "text"), undefined);

    // Another card opened, and the board closed: everything under it is let go.
    click(toggleOf(rowOf(element, "0")));
    await until(() => store.subscriptions.size === before + 1, "the next card, open");
    click(toggleOf(rowOf(element, "board")));
    await until(() => store.subscriptions.size === before - 1, "the board and the card to be let go");
  });

  it("edits one object as a form, holds it while shown, and shows what is refused", async function () {
    const store = await signIn("ben");
    await until(() => store.session.home !== undefined && store.session.home !== null, "the board, as a stub");
    const board = store.session.home;
    const opened = [];
    const { element, page } = render(() => components.objectEditor(store, board, { key: "editor", onOpen: (object) => opened.push(object) }));
    // The editor subscribes itself: the board arrives, with its parts.
    await until(() => rowOf(element, "title") !== undefined, "the board's fields");
    assert.equal(store.subscriptions.size, 1);
    assert.equal(rowOf(element, "title").querySelector("input").value, "Ours");
    assert.equal(rowOf(element, "colour").querySelector("input").value, "yellow"); // in its settings, a part

    // A field of the board, which anyone may write.
    const colour = rowOf(element, "colour").querySelector("input");
    colour.value = "blue";
    colour.dispatchEvent(new window.Event("change", { bubbles: true }));
    await until(() => server.well.root.board.settings.colour === "blue", "the colour to reach the server");

    // The cards are links; opening one is the application's.
    const links = [...element.querySelectorAll("span")].filter((span) => span.textContent.startsWith("→ InspectedCard"));
    assert.equal(links.length, 3);
    click(links[1]);
    assert.equal(opened[0], board.cards[1]);

    // An editor of a card ben may not write, opened while the board is held, which is how ben
    // knows of the card: the refusal of a write shows on the field.
    const card = board.cards[1];
    const second = render(() => components.objectEditor(store, card, { key: "card", fields: ["text"] }));
    await until(() => rowOf(second.element, "text") !== undefined, "the card's text");
    page.shown = false;
    await until(() => store.subscriptions.size === 1, "the board's editor to let go");
    assert.equal(rowOf(second.element, "done"), undefined); // only the fields asked for
    const text = rowOf(second.element, "text").querySelector("input");
    text.value = "ben's";
    text.dispatchEvent(new window.Event("change", { bubbles: true }));
    await until(() => rowOf(second.element, "text").textContent.includes("refused"), "the refusal");
    assert.equal(server.well.root.board.cards[1].text, "two");
    second.page.shown = false;
    await until(() => store.subscriptions.size === 0, "the card's editor to let go");

    // Ben knows of no card now: an editor of one says that the server refused it.
    const third = render(() => components.objectEditor(store, card, { key: "gone" }));
    await until(() => third.element.textContent.includes("refused"), "the refusal of the subscription");
    third.page.shown = false;
  });

  it("explores from any object the user knows of", async function () {
    const store = await signIn("ben");
    await until(() => store.session.home !== undefined && store.session.home !== null, "the board, as a stub");
    const { element, page } = render(() => components.objectExplorer(store, { key: "explorer", start: store.session.home, label: "board" }));
    await until(() => rowOf(element, "title") !== undefined, "the board, open");
    assert.ok(!element.textContent.includes("persistent root"));
    page.shown = false;
    await until(() => store.subscriptions.size === 0, "the explorer to let go");
  });
});
