/**
 * The demo's server: a Fountain with a board and three users, serving the protocol over
 * WebSockets at /fountain and, in development, the page through Vite, on one port.
 *
 *   npm start -w @liquefy/fountain.demo      → http://localhost:5190, in two tabs
 *
 * The database is on LMDB, in ./data: the board, the users and their sign-ins are there after a
 * restart, and the tabs that were open carry on where they were. Remove the directory to start
 * over.
 */

import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { MemoryStore } from "@liquefy/aquifer";
import { LmdbStore } from "@liquefy/aquifer/src/store/LmdbStore.js";
import { open, registerClasses, Synchronized, synchronized } from "@liquefy/deepwell";
import { createFountain, Session, Presence } from "@liquefy/fountain";
import { serveWebSockets } from "@liquefy/fountain/websocket";
import { defineClasses, CODE } from "./shared/classes.js";

const classes = defineClasses({ Synchronized, synchronized, Presence });
registerClasses(classes);
const { DemoBoard: Board, DemoCard: Card } = classes;

export const USERS = ["ann", "ben", "cy"];
export const PASSWORD = "demo";

/** A session finds the board, and puts its user among the board's members. */
class DemoSession extends Session {
  signedIn() {
    const board = this.fountain.well.root.board;
    this.home = board;
    if (!board.members.includes(this.user)) board.members.push(this.user);
  }
}

/**
 * Starts the server. `data` is the directory of its database, or null for one in memory;
 * `vite: false` serves the protocol only. Tests use both.
 */
export async function startServer({ port = 5190, vite = true, heartbeat, data = null } = {}) {
  const store = data === null ? new MemoryStore() : new LmdbStore(data);
  const well = open({ store });
  const fountain = createFountain({ well, Session: DemoSession, superUser: { name: "admin", password: PASSWORD }, code: CODE });
  // The board selector: its cards, and its members, so that clients have the users' names.
  fountain.registerSelector("board", { DemoBoard: (board, selection) => selection.add(...board.cards, ...board.members) });
  // A new database is given its users and its board.
  if (well.root.board === undefined) {
    const admin = fountain.sessionFor(fountain.superUser);
    for (const name of USERS) fountain.call(admin, "createUser", [{ name, password: PASSWORD }]);
    well.atomic(() => {
      const board = well.root.board = new Board("Our board");
      board.cards.push(new Card("Open this page in another tab, and sign in as someone else."), new Card("Edit a card: the other tab follows as you type.", "#c8f0d8"), new Card("Drag a card to move it. Each tab shows where the others are.", "#d6e4ff"));
    });
  }

  let viteServer = null;
  const http = createServer((request, response) => {
    if (viteServer !== null) return viteServer.middlewares(request, response);
    response.writeHead(404);
    response.end();
  });
  if (vite) {
    const { createServer: createViteServer } = await import("vite");
    viteServer = await createViteServer({ root: dirname(fileURLToPath(import.meta.url)), server: { middlewareMode: true, hmr: { server: http } }, appType: "spa" });
  }
  const sockets = serveWebSockets(fountain, { server: http, path: "/fountain", heartbeat });
  await new Promise((resolve) => http.listen(port, resolve));
  return {
    well, fountain, http,
    port: http.address().port,
    async close() {
      await sockets.close();
      if (viteServer !== null) await viteServer.close();
      await new Promise((resolve) => http.close(resolve));
      fountain.close();
      well.close();
      if (data !== null) await store.close();
    },
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const port = Number(process.env.PORT) || 5190;
  const data = process.env.DATA || join(dirname(fileURLToPath(import.meta.url)), "data");
  const server = await startServer({ port, data });
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => server.close().then(() => process.exit(0)));
  console.log("Fountain demo on http://localhost:" + server.port + " - open it in two tabs, and sign in as " + USERS.join(", ") + ".");
}
