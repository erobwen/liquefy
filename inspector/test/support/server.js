/**
 * What the inspector's tests share: a server in the same process with a small model, and client
 * stores signed in to it.
 */

import { createServer } from "node:http";
import { MemoryStore } from "@liquefy/aquifer";
import { open, registerClasses, Synchronized, synchronized, Index } from "@liquefy/deepwell";
import { createFountain, RemoteError, Session } from "@liquefy/fountain";
import { serveWebSockets } from "@liquefy/fountain/websocket";
import { createClientStore } from "@liquefy/fountain/client";
import { connectWebSocket } from "@liquefy/fountain/client/websocket";
import { inspectable, mountInspector } from "../../src/server.js";
import { registerInspector } from "../../src/inspection.js";

export const CODE = "1";
export const PASSWORD = "secret";

/** The model, the same on both sides, as an application's is. */
export function defineClasses({ Synchronized, synchronized }) {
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
export class CardsByText extends Index {
  keyOf(card) { return card.text; }
}

export const serverClasses = defineClasses({ Synchronized, synchronized });
registerClasses(serverClasses);
registerClasses({ InspectedCardsByText: CardsByText });

export class BoardSession extends inspectable(Session) {
  signedIn() {
    this.home = this.fountain.well.root.board;
  }
  // Ann looks, and neither edits nor validates.
  mayInspect() { return super.mayInspect() || this.isAnn(); }
  mayEdit() { return super.mayInspect(); }
  mayValidate() { return super.mayInspect(); }
  isAnn() { return this.user !== null && this.user !== undefined && this.user.name === "ann"; }
  // One method that only reads, which a tool that may change nothing may call (liquefy_ask)
  inspectReadingMethods() { return Object.freeze(["countCards"]); }
  countCards(prefix = "") {
    if (!this.mayInspect()) throw new RemoteError("Only who may inspect counts the cards.");
    return this.fountain.well.root.board.cards.filter((card) => card.text.startsWith(prefix)).length;
  }
}

export async function until(condition, what, ms = 5000) {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error("Timed out waiting for " + what + ".");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export async function startServer({ every = 1000, accept = null } = {}) {
  const well = open({ store: new MemoryStore() });
  const fountain = createFountain({ well, Session: BoardSession, superUser: { name: "admin", password: PASSWORD }, code: CODE, scrypt: { N: 1 << 10, r: 8, p: 1 } });
  mountInspector(fountain, { every });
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
  const sockets = serveWebSockets(fountain, { server: http, path: "/fountain", accept: accept === null ? null : (request) => accept(request, fountain) });
  await new Promise((resolve) => http.listen(0, resolve));
  return {
    well, fountain, work, port: http.address().port,
    async close() {
      work.stop();
      await sockets.close();
      await new Promise((resolve) => http.close(resolve));
      fountain.close();
      well.close();
    },
  };
}

/**
 * A client store signed in as a user, with the application's classes and not the server's index;
 * with `inspector: true`, with the inspector's classes too.
 */
export async function client(server, name, { inspector = false, ...options } = {}) {
  const store = createClientStore({ code: CODE, ...options });
  store.registerClasses(defineClasses(store));
  if (inspector) registerInspector(store);
  const transport = connectWebSocket(store, "ws://127.0.0.1:" + server.port + "/fountain", { minDelay: 20 });
  await until(() => store.session !== null, "the session");
  store.token = await store.session.signIn(name, PASSWORD);
  return { store, transport };
}
