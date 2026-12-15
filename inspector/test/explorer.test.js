import assert from "assert";
import { createServer } from "node:http";
import { MemoryStore } from "@liquefy/aquifer";
import { open, registerClasses, Synchronized, synchronized, Index } from "@liquefy/deepwell";
import { createFountain, Session } from "@liquefy/fountain";
import { serveWebSockets } from "@liquefy/fountain/websocket";
import { createClientStore } from "@liquefy/fountain/client";
import { connectWebSocket } from "@liquefy/fountain/client/websocket";
import { inspectable, mountInspector } from "../src/server.js";
import { inspectionOf, fieldStep, elementStep, memberStep } from "../src/inspection.js";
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

describe("the explorer", function () {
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

  it("starts from the root for the super user, and opens a node by subscribing to it", async function () {
    const { store, transport } = await client(server, "admin");
    transports.push(transport);
    const inspection = inspectionOf(store);
    await until(() => inspection.state.start !== null && inspection.isLoaded(inspection.state.start), "the root");
    const root = inspection.state.start;
    assert.equal(inspection.state.inspecting, true);
    assert.equal(store.classNameOf(root), "Object");
    assert.ok(inspection.isOpen([]));

    // The board is a stub until its node is opened.
    const board = root.board;
    assert.equal(store.classNameOf(board), "InspectedBoard");
    assert.equal(inspection.isLoaded(board), false);
    const boardSteps = [fieldStep("board")];
    inspection.open(boardSteps, board);
    await until(() => inspection.isLoaded(board), "the board");
    assert.equal(board.title, "Ours");
    // Its parts came with it; the cards are stubs.
    assert.equal(board.settings.colour, "yellow");
    assert.equal(board.cards.length, 3);
    assert.equal(inspection.isLoaded(board.cards[0]), false);

    // Fountain's own part of the database is server only: a stub that cannot be opened.
    assert.equal(store.classNameOf(root.fountain), "Fountain.State");
    assert.equal(inspection.canOpen(root.fountain), false);

    // Closing the board lets go of it, and of a card opened under it.
    const cardSteps = boardSteps.concat([fieldStep("cards"), elementStep(store, board.cards, 0)]);
    inspection.open(boardSteps.concat([fieldStep("cards")]), board.cards);
    inspection.open(cardSteps, board.cards[0]);
    const card = board.cards[0];
    await until(() => inspection.isLoaded(card), "the card");
    inspection.close(boardSteps);
    assert.equal(inspection.isOpen(cardSteps), false);
    await until(() => !inspection.isLoaded(board) && !inspection.isLoaded(card), "the board and the card to be let go");
  });

  it("edits, adds and removes, and says what keeps what is removed", async function () {
    const { store, transport } = await client(server, "admin");
    transports.push(transport);
    const inspection = inspectionOf(store);
    await until(() => inspection.state.start !== null && inspection.isLoaded(inspection.state.start), "the root");
    const board = inspection.state.start.board;
    inspection.open([fieldStep("board")], board);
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
    const card = board.cards[0];
    inspection.hold(card);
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
  });

  it("lists an index's members, which the client has no class for", async function () {
    const { store, transport } = await client(server, "admin");
    transports.push(transport);
    const inspection = inspectionOf(store);
    await until(() => inspection.state.start !== null && inspection.isLoaded(inspection.state.start) && inspection.classes.size > 0, "the root and the classes");
    const index = inspection.state.start.cardsByText;
    assert.equal(store.classNameOf(index), "InspectedCardsByText");
    assert.equal(inspection.classOf(index).index, true);
    const steps = [fieldStep("cardsByText")];
    inspection.open(steps, index);
    await until(() => inspection.isLoaded(index), "the index");
    assert.equal(store.classNameOf(index), "InspectedCardsByText"); // also once its record is here
    await inspection.list(steps, index, 2);
    const query = inspection.state.listed[JSON.stringify(steps)];
    await until(() => query.items && query.items.length === 2 && query.items.every((card) => inspection.isLoaded(card)), "the first page");
    assert.deepEqual([...query.keys], ["one", "three"]);
    inspection.turn(query, true);
    await until(() => query.items.length === 1 && inspection.isLoaded(query.items[0]) && query.items[0].text === "two", "the second page");
    const member = query.items[0];
    inspection.open(steps.concat([memberStep(store, member)]), member);
    inspection.unlist(steps);
    assert.equal(inspection.state.listed[JSON.stringify(steps)], undefined);
    assert.equal(inspection.subscriptions.size, 2); // the root, the index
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
    const board = store.session.home;
    inspection.open([fieldStep("home")], board);
    await until(() => inspection.isLoaded(board), "the board");
    const cards = [fieldStep("home"), fieldStep("cards")];
    inspection.open(cards, board.cards);
    const card = board.cards[1];
    inspection.open(cards.concat([elementStep(store, board.cards, 1)]), card);
    await until(() => inspection.isLoaded(card), "the card");
    inspection.write(card, "text", "ben's");
    await until(() => store.pending.length === 0, "the answer");
    assert.ok(store.world.meta(card, "text").error);
    assert.equal(card.text, "two");
    assert.equal(server.well.root.board.cards[1].text, "two");
  });
});

describe("the explorer's page", function () {
  this.timeout(20000);
  let server;
  let transport;

  before(async function () {
    server = await startServer();
    const { JSDOM } = await import("jsdom");
    const dom = new JSDOM("<!DOCTYPE html><body><div id=\"inspector\"></div></body>", { url: "http://127.0.0.1:" + server.port + "/" });
    global.window = dom.window;
    global.document = dom.window.document;
  });

  after(async function () {
    if (transport) transport.close();
    await server.close();
  });

  it("shows the root, opens a node, and edits a field", async function () {
    const { world, RenderContext, CompoundServiceLocator } = await import("@liquefy/cascade.component");
    const { DOMElementTarget, DOMServiceLocator } = await import("@liquefy/cascade.dom");
    const { basicTheme } = await import("@liquefy/cascade.ui");
    const { objectExplorer } = await import("../src/index.js");
    const signedIn = await client(server, "admin", { world });
    transport = signedIn.transport;
    const store = signedIn.store;
    const element = document.getElementById("inspector");
    const services = new CompoundServiceLocator(new DOMServiceLocator(), basicTheme);
    objectExplorer(store).establish().renderOnto(DOMElementTarget.forElement(element), new RenderContext({ serviceLocator: services }));

    const rowOf = (label) => [...element.querySelectorAll("div")].find((row) => row.children.length > 1 && row.children[1].textContent === label);
    await until(() => rowOf("board") !== undefined, "the board's row");
    assert.ok(element.textContent.includes("InspectedBoard"));
    rowOf("board").children[0].dispatchEvent(new window.Event("click", { bubbles: true }));
    await until(() => rowOf("title") !== undefined, "the board's fields");
    const field = rowOf("title").querySelector("input");
    assert.equal(field.value, "Ours");
    field.value = "Edited in the page";
    field.dispatchEvent(new window.Event("change", { bubbles: true }));
    await until(() => server.well.root.board.title === "Edited in the page", "the edit to reach the server");
  });
});
