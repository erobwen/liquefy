import assert from "assert";
import { WebSocket as NodeSocket } from "ws";
import { createServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { networkInterfaces } from "node:os";
import { Synchronized, synchronized, registerClasses, model } from "@liquefy/deepwell";
import { Session } from "../index.js";
import { createClientStore } from "../client/store.js";
import { connectWebSocket } from "../client/websocket.js";
import { serveWebSockets } from "../websocket.js";
import { server } from "./harness.js";

class Board extends Synchronized {
  constructor() {
    super();
    this.cards = synchronized([]);
  }
}
class Card extends Synchronized {
  constructor(text) {
    super();
    this.text = text;
  }
}
registerClasses({ SocketBoard: Board, SocketCard: Card });

class SocketSession extends Session {
  signedIn() { this.home = this.fountain.well.root.board || null; }
}
const selectors = { cards: { SocketBoard: (board, selection) => selection.add(...board.cards) } };

function clientStore(options = {}) {
  const store = createClientStore({ code: "1", ...options });
  class ClientBoard extends store.Synchronized {}
  class ClientCard extends store.Synchronized {
    constructor(text) {
      super();
      this.text = text;
    }
  }
  store.registerClasses({ SocketBoard: ClientBoard, SocketCard: ClientCard });
  store.Card = ClientCard;
  return store;
}

/** Waits until `condition()` is true, or fails after a while. */
async function until(condition, what = "the condition", ms = 4000) {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error("Timed out waiting for " + what + ".");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const running = [];
afterEach(async function () {
  while (running.length) await running.pop()();
});

/** A server listening on a port of its own, with a board of two cards. */
async function listening(options = {}, fountainOptions = {}) {
  const world = server({ Session: SocketSession, selectors, code: "1", ...fountainOptions });
  const { fountain, well } = world;
  const admin = fountain.sessionFor(fountain.superUser);
  fountain.call(admin, "createUser", [{ name: "alice", password: "a" }]);
  fountain.call(admin, "createUser", [{ name: "bob", password: "b" }]);
  well.root.board = new Board();
  well.root.board.cards.push(new Card("one"), new Card("two"));
  const sockets = serveWebSockets(fountain, { port: 0, ...options });
  await new Promise((resolve) => sockets.sockets.once("listening", resolve));
  running.push(async () => {
    await sockets.close();
    fountain.close();
    well.close();
  });
  return { ...world, sockets, url: "ws://127.0.0.1:" + sockets.port + "/fountain" };
}

/** A store, connected over a WebSocket, signed in, and subscribed to the board. */
async function member(world, name, password, options = {}) {
  const store = clientStore(options.store);
  const transport = connectWebSocket(store, world.url, { minDelay: 20, ...options.transport });
  running.push(async () => transport.close());
  await until(() => store.session !== null, "the session");
  store.token = await store.session.signIn(name, password);
  await until(() => store.session.home !== null && store.session.home !== undefined, "the home board");
  let arrived = false;
  store.subscribe(store.session.home, "cards", () => { arrived = true; });
  await until(() => arrived, "the selection");
  return { store, transport, board: store.session.home };
}

const texts = (board) => [...board.cards].map((card) => card.text);

describe("the WebSocket transport", function () {
  this.timeout(10000);

  it("carries reading and writing between client stores and the server", async function () {
    const world = await listening();
    const alice = await member(world, "alice", "a");
    const bob = await member(world, "bob", "b");
    assert.equal(alice.transport.status.state, "open");
    assert.deepEqual(texts(alice.board), ["one", "two"]);

    alice.board.cards[0].text = "changed";
    alice.board.cards.push(new alice.store.Card("three"));
    await until(() => texts(bob.board).join() === "changed,two,three", "bob to see alice's writes");
    await until(() => alice.store.pending.length === 0, "alice's writes to be confirmed");
    assert.deepEqual([...world.well.root.board.cards].map((card) => card.text), ["changed", "two", "three"]);
  });

  it("connects again when the connection is lost, and sends what was written meanwhile", async function () {
    const world = await listening();
    const alice = await member(world, "alice", "a");
    const bob = await member(world, "bob", "b");
    const states = [];
    alice.store.world.repeat(() => states.push(alice.transport.status.state));

    for (const socket of world.sockets.sockets.clients) socket.terminate(); // the network fails
    await until(() => alice.transport.status.state !== "open", "alice to notice");
    alice.board.cards[1].text = "while away";
    await until(() => alice.transport.status.state === "open" && bob.transport.status.state === "open", "both to connect again");
    await until(() => texts(bob.board).join() === "one,while away", "bob to see the write made while away");
    await until(() => alice.store.pending.length === 0, "it to be confirmed");
    assert.ok(states.includes("waiting") || states.includes("connecting"), states.join());
    assert.equal(alice.store.session.user !== null, true, "signed in again, by the token");
  });

  it("stops, and leaves the reload to the application, when new code is deployed", async function () {
    const world = await listening();
    const reloads = [];
    const alice = await member(world, "alice", "a", { store: { onReload: (store) => reloads.push(store.saveState()) } });
    world.fountain.setCode("2");
    await until(() => alice.transport.status.state === "reload", "the reload");
    assert.equal(reloads.length, 1);
    assert.equal(reloads[0].subscriptions.length, 1);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(world.fountain.connections.size, 0, "it does not connect again with the old code");
  });

  it("answers a message that is not JSON with protocolError, and closes the socket", async function () {
    const world = await listening();
    const socket = new NodeSocket(world.url);
    const received = [];
    socket.on("message", (data) => received.push(JSON.parse(data.toString())));
    await new Promise((resolve) => socket.once("open", resolve));
    socket.send("not json");
    await new Promise((resolve) => socket.once("close", resolve));
    assert.equal(received[0].type, "protocolError");
    assert.equal(world.fountain.connections.size, 0);
  });

  it("drops a socket that has more than maxBuffered bytes sent and not yet taken", async function () {
    const world = await listening({ maxBuffered: 10000 });
    const socket = new NodeSocket(world.url);
    await new Promise((resolve) => socket.once("open", resolve));
    socket.send(JSON.stringify({ type: "hello", protocol: 1, code: "1", classes: clientStore().signature(), client: "slow" }));
    await until(() => world.fountain.connections.size === 1, "the connection");
    socket._socket.pause(); // the client reads nothing more, and asks on: the answers pile up
    const ping = JSON.stringify({ type: "ping" });
    for (let round = 0; round < 200 && world.fountain.connections.size > 0; round++) {
      for (let i = 0; i < 1000; i++) socket.send(ping);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await until(() => world.fountain.connections.size === 0, "the server to drop the socket");
    socket.terminate();
  });

  it("closes a socket that does not answer its pings (T3)", async function () {
    const world = await listening({ heartbeat: 50 });
    const socket = new NodeSocket(world.url, { autoPong: false });
    await new Promise((resolve) => socket.once("open", resolve));
    socket.send(JSON.stringify({ type: "hello", protocol: 1, code: "1", classes: clientStore().signature(), client: "silent" }));
    await until(() => world.fountain.connections.size === 1, "the connection");
    await new Promise((resolve) => socket.once("close", resolve));
    await until(() => world.fountain.connections.size === 0, "the server to close its connection");
  });

  it("gives up an attempt to connect that neither opens nor closes, and tries again", async function () {
    // A server that takes the connection and never answers the handshake.
    const silent = createServer(() => {});
    const held = [];
    silent.on("connection", (socket) => held.push(socket));
    await new Promise((resolve) => silent.listen(0, "127.0.0.1", resolve));
    running.push(async () => {
      for (const socket of held) socket.destroy();
      await new Promise((resolve) => silent.close(resolve));
    });
    const store = clientStore();
    const transport = connectWebSocket(store, "ws://127.0.0.1:" + silent.address().port + "/fountain", { minDelay: 10, maxDelay: 20, connectTimeout: 50 });
    running.push(async () => transport.close());
    await until(() => held.length >= 3, "three attempts", 3000);
    assert.notEqual(transport.status.state, "open");
  });

  it("takes a connection as lost when it hears nothing, on the client", async function () {
    const world = await listening({ heartbeat: 60000 });
    const alice = await member(world, "alice", "a", { transport: { heartbeat: 30, timeout: 80 } });
    // The server stops answering, as a network that silently drops everything would.
    const [socket] = world.sockets.sockets.clients;
    socket.removeAllListeners("message");
    await until(() => alice.transport.status.state !== "open", "the client to give up on it", 2000);
  });
});

/** Opens a raw socket with the headers given: "open", or the HTTP status it was refused with. */
function attempt(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const socket = new NodeSocket(url, { headers });
    socket.once("open", () => {
      socket.terminate();
      resolve("open");
    });
    socket.once("unexpected-response", (request, response) => {
      request.destroy();
      resolve(response.statusCode);
    });
    socket.once("error", reject);
  });
}

/** An address of this machine that is not loopback, or null. */
function outsideAddress() {
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries || []) if (entry.family === "IPv4" && !entry.internal) return entry.address;
  }
  return null;
}

describe("who may connect over WebSockets", function () {
  this.timeout(10000);

  it("signs every connection without a token in as the local user, with no token stored", async function () {
    const world = await listening({}, { localUser: { name: "local" } });
    const local = world.fountain.localUser;
    assert.equal(local.name, "local");
    const stores = [];
    for (let i = 0; i < 2; i++) {
      const store = clientStore();
      const transport = connectWebSocket(store, world.url, { minDelay: 20 });
      running.push(async () => transport.close());
      await until(() => store.session !== null && store.session.user !== null, "the session to be signed in");
      stores.push(store);
    }
    assert.equal(world.fountain.sessionsOf(local).length, 2);
    assert.equal(local.account.tokens.length, 0);
    // A client signs in as someone else as usual, and signing out leaves it anonymous.
    stores[0].token = await stores[0].session.signIn("alice", "a");
    assert.equal(world.fountain.sessionsOf(local).length, 1);
    await stores[0].session.signOut();
    assert.equal(stores[0].session.user, null);
  });

  it("keeps the local user the same user, whatever name it is given later", function () {
    const first = server({ localUser: { name: "local" } });
    const user = first.fountain.localUser;
    first.fountain.close();
    first.well.close();
    const again = server({ store: first.store, localUser: { name: "renamed" } });
    running.push(async () => { again.fountain.close(); again.well.close(); });
    assert.equal(model.identityOf(again.fountain.localUser), model.identityOf(user));
    assert.equal(again.fountain.localUser.name, "local");
  });

  it("with a local user, refuses pages of other origins, and Host names that are not loopback", async function () {
    const world = await listening({}, { localUser: { name: "local" } });
    assert.equal(world.sockets.sockets.address().address, "127.0.0.1", "it listens on loopback only");
    assert.equal(await attempt(world.url), "open", "a client that is not a browser sends no Origin");
    assert.equal(await attempt(world.url, { Origin: "http://localhost:5191" }), "open");
    assert.equal(await attempt(world.url, { Origin: "http://127.0.0.1:5191" }), "open");
    assert.equal(await attempt(world.url, { Origin: "http://evil.example" }), 403);
    assert.equal(await attempt(world.url, { Origin: "null" }), 403);
    // DNS rebinding: a name of the attacker's that resolves to 127.0.0.1.
    assert.equal(await attempt(world.url, { Host: "evil.example:" + world.sockets.port }), 403);
    assert.equal(world.fountain.connections.size, 0);
  });

  it("checks allowedOrigins and allowedHosts without a local user", async function () {
    const world = await listening({ allowedOrigins: ["https://app.example"], allowedHosts: ["127.0.0.1"] });
    assert.equal(await attempt(world.url, { Origin: "https://app.example" }), "open");
    assert.equal(await attempt(world.url, { Origin: "https://app.example:443" }), "open", "origins compare as the browser writes them");
    assert.equal(await attempt(world.url, { Origin: "https://other.example" }), 403);
    assert.equal(await attempt(world.url, { Host: "localhost:" + world.sockets.port }), 403);
    const open = await listening({});
    assert.equal(await attempt(open.url, { Origin: "https://anywhere.example" }), "open", "without them, anyone may connect, as before");
  });

  it("with a local user, refuses connections from beyond loopback on a server that listens everywhere, and says so", async function () {
    const address = outsideAddress();
    if (address === null) this.skip();
    const reported = [];
    const world = server({ Session: SocketSession, selectors, code: "1", localUser: { name: "local" }, onError: (error) => reported.push(error.message) });
    const http = createHttpServer();
    const sockets = serveWebSockets(world.fountain, { server: http });
    await new Promise((resolve) => http.listen(0, "0.0.0.0", resolve));
    running.push(async () => {
      await sockets.close();
      await new Promise((resolve) => http.close(resolve));
      world.fountain.close();
      world.well.close();
    });
    const port = http.address().port;
    assert.equal(reported.length, 1);
    assert.match(reported[0], /beyond loopback/);
    assert.equal(await attempt("ws://127.0.0.1:" + port + "/fountain"), "open");
    assert.equal(await attempt("ws://" + address + ":" + port + "/fountain", { Host: "localhost:" + port }), 403);
  });

  it("takes loopbackOnly: false as the application's own decision", async function () {
    const world = await listening({ loopbackOnly: false }, { localUser: { name: "local" } });
    assert.notEqual(world.sockets.sockets.address().address, "127.0.0.1");
    assert.equal(await attempt(world.url, { Origin: "http://evil.example" }), "open");
  });
});
