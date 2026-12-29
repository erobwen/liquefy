import assert from "assert";
import { WebSocket as NodeSocket } from "ws";
import { createServer } from "node:net";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { networkInterfaces } from "node:os";
import { Synchronized, synchronized, registerClasses, transaction, model } from "@liquefy/deepwell";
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

  it("keeps a socket that is heard, though it has not answered its pings yet", async function () {
    // A page that is sent much answers a ping only after what was sent before it; its own pings come meanwhile.
    const world = await listening({ heartbeat: 50 });
    const socket = new NodeSocket(world.url, { autoPong: false });
    await new Promise((resolve) => socket.once("open", resolve));
    socket.send(JSON.stringify({ type: "hello", protocol: 1, code: "1", classes: clientStore().signature(), client: "slow" }));
    await until(() => world.fountain.connections.size === 1, "the connection");
    let closed = false;
    socket.once("close", () => { closed = true; });
    const pinging = setInterval(() => socket.send(JSON.stringify({ type: "ping" })), 20);
    await new Promise((resolve) => setTimeout(resolve, 400)); // eight heartbeats
    assert.equal(closed, false, "a socket that was heard was closed");
    assert.equal(world.fountain.connections.size, 1);
    // Silent, it is closed
    clearInterval(pinging);
    await until(() => closed, "the silent socket to be closed");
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

  it("connects again however much it holds, each message within the server's limit", async function () {
    const errors = [];
    const world = await listening({ maxMessage: 4000 }, { onError: (error, about) => errors.push([error, about]) });
    transaction(() => { for (let i = 0; i < 1000; i++) world.well.root.board.cards.push(new Card("card " + i)); });
    const alice = await member(world, "alice", "a", { transport: { minDelay: 10 } });
    alice.store.resumePart = 100;
    await until(() => alice.board.cards.length === 1002 && alice.store.subscriptions.get(1).progress.whole, "every card");
    for (const socket of world.sockets.sockets.clients) socket.terminate();
    await until(() => alice.transport.status.state !== "open", "alice to notice");
    await until(() => alice.transport.status.state === "open" && alice.store.resuming.size === 0, "alice to be resumed");
    alice.board.cards[1001].text = "written after";
    await until(() => world.well.root.board.cards[1001].text === "written after", "her write");
    assert.deepEqual(errors, []);
    // One over the limit closes the socket, and is said on the server, and to the client by its code
    alice.board.cards[0].text = "x".repeat(5000);
    await until(() => errors.length > 0, "the server to say so");
    assert.equal(errors[0][0].code, "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH");
    await until(() => alice.transport.status.closeCode === 1009, "the client to know why");
  });

  /** A WebSocket that is no network: it welcomes, and answers pings while `answers`. */
  function standIn() {
    const made = [];
    class Socket {
      constructor() {
        this.readyState = 0;
        this.answers = true;
        made.push(this);
        setTimeout(() => { this.readyState = 1; this.onopen(); }, 0);
      }
      send(text) {
        const { type } = JSON.parse(text);
        if (type === "hello") this.say({ type: "welcome", commit: 1, session: "v1", connection: "v2", methods: [] });
        else if (type === "ping" && this.answers) this.say({ type: "pong", commit: 1 });
      }
      say(message) { setTimeout(() => { if (this.readyState === 1) this.onmessage({ data: JSON.stringify(message) }); }, 0); }
      close() { this.readyState = 3; }
    }
    return { Socket, made };
  }

  it("keeps a connection whose pings are answered, however seldom its timer comes", async function () {
    // A hidden tab's timers come once a minute: the last answer was then always older than the timeout.
    const { Socket, made } = standIn();
    const transport = connectWebSocket(clientStore(), "ws://nowhere", { WebSocket: Socket, heartbeat: 50, timeout: 20 });
    running.push(async () => transport.close());
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(made.length, 1);
    assert.equal(transport.status.state, "open");
    made[0].answers = false;
    await until(() => made.length === 2, "it to connect again");
  });

  it("asks at once when the page is back whether the connection is there, and does not wait to connect again", async function () {
    const { Socket, made } = standIn();
    let woken = null;
    let stopped = false;
    const transport = connectWebSocket(clientStore(), "ws://nowhere", { WebSocket: Socket, checkTimeout: 40, minDelay: 60000, maxDelay: 60000, wake: (action) => { woken = action; return () => { stopped = true; }; } });
    running.push(async () => transport.close());
    await until(() => transport.status.state === "open", "the first connection");
    woken();
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(transport.status.state, "open", "answered: kept");
    made[0].answers = false;
    woken();
    await until(() => transport.status.state === "waiting", "it to find the connection gone", 1000);
    woken();
    await until(() => transport.status.state === "open" && made.length === 2, "it to connect again at once", 1000);
    transport.close();
    assert.ok(stopped, "no longer told once closed");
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

  it("forgets the sessions of closed connections, the local user's and a token's, and keeps the token", async function () {
    const world = await listening({}, { localUser: { name: "local" } });
    const fountain = world.fountain;
    const local = fountain.localUser;
    const store = clientStore();
    const transport = connectWebSocket(store, world.url, { minDelay: 20 });
    running.push(async () => transport.close());
    await until(() => store.session !== null && store.session.user !== null, "the session to be signed in");
    assert.equal(fountain.sessionsOf(local).length, 1);
    const token = await store.session.signIn("alice", "a");
    const aliceUser = fountain.userOfToken(token);
    assert.equal(aliceUser.name, "alice");
    assert.deepEqual(fountain.sessionsOf(local), []);
    assert.equal(fountain.sessionsOf(aliceUser).length, 1);
    transport.close();
    await until(() => fountain.connections.size === 0, "the connection to close");
    assert.equal(fountain.userOfToken(token), aliceUser, "the token is still good");
    assert.deepEqual(fountain.sessionsOf(aliceUser), []);
    // The token signs a new connection in, as one session again.
    const again = clientStore({ token });
    const reconnected = connectWebSocket(again, world.url, { minDelay: 20 });
    running.push(async () => reconnected.close());
    await until(() => again.session !== null && again.session.user !== null, "signed in again by the token");
    assert.equal(fountain.sessionsOf(aliceUser).length, 1);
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
    const plain = await listening({});
    assert.equal(await attempt(plain.url, { Origin: "https://anywhere.example" }), 403, "without them, pages of the server's own origin only");
    assert.equal(await attempt(plain.url, { Origin: "http://127.0.0.1:" + plain.sockets.port }), "open");
    const open = await listening({ allowedOrigins: false });
    assert.equal(await attempt(open.url, { Origin: "https://anywhere.example" }), "open", "with allowedOrigins: false, any page");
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
    assert.equal(await attempt(world.url, { Origin: "http://evil.example" }), 403, "another site's page, as without a local user");
    assert.equal(await attempt(world.url, { Origin: "http://127.0.0.1:" + world.sockets.port }), "open");
  });
});

/** A server whose sockets are attached to an HTTP server of the application's own. */
async function attached(options = {}, fountainOptions = {}) {
  const world = server({ Session: SocketSession, selectors, code: "1", ...fountainOptions });
  const http = createHttpServer((request, response) => response.end("page"));
  const sockets = serveWebSockets(world.fountain, { server: http, ...options });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  running.push(async () => {
    await sockets.close();
    await new Promise((resolve) => http.close(resolve));
    world.fountain.close();
    world.well.close();
  });
  return { ...world, sockets, url: "ws://127.0.0.1:" + http.address().port + "/fountain" };
}

/** Asks for an upgrade with these headers: { status, body }, 101 when it was accepted. */
function knock(url, headers = {}) {
  const { hostname, port, pathname } = new URL(url);
  return new Promise((resolve, reject) => {
    const asking = httpRequest({ hostname, port, path: pathname, headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", ...headers } });
    asking.on("upgrade", (response, socket) => {
      socket.destroy();
      resolve({ status: 101, body: "" });
    });
    asking.on("response", (response) => {
      let body = "";
      response.on("data", (chunk) => { body += chunk; });
      response.on("end", () => resolve({ status: response.statusCode, body }));
    });
    asking.on("error", reject);
    asking.end();
  });
}

describe("the WebSocket upgrade gate (WS6)", function () {
  this.timeout(10000);

  for (const [mode, open] of [["on a port of its own", listening], ["attached to an HTTP server", attached]]) {
    describe(mode, function () {
      it("refuses a page of another site, and opens no connection", async function () {
        const world = await open();
        const port = new URL(world.url).port;
        const answer = await knock(world.url, { Origin: "http://evil.example", Host: "127.0.0.1:" + port });
        assert.equal(answer.status, 403);
        assert.match(answer.body, /another site/);
        assert.equal(world.fountain.connections.size, 0);
      });

      it("admits a page of the same origin, and a client that sends no Origin", async function () {
        const world = await open();
        const port = new URL(world.url).port;
        assert.equal((await knock(world.url, { Origin: "http://127.0.0.1:" + port })).status, 101);
        assert.equal((await knock(world.url)).status, 101);
      });

      it("refuses the same host on another port", async function () {
        const world = await open();
        assert.equal((await knock(world.url, { Origin: "http://127.0.0.1:1" })).status, 403);
      });

      it("refuses an Origin of null", async function () {
        const world = await open();
        assert.equal((await knock(world.url, { Origin: "null" })).status, 403);
      });

      it("takes a Host without a port, from a proxy in front, as naming the host alone", async function () {
        const world = await open();
        assert.equal((await knock(world.url, { Origin: "https://studio.example", Host: "studio.example" })).status, 101);
        assert.equal((await knock(world.url, { Origin: "https://elsewhere.example", Host: "studio.example" })).status, 403);
      });

      it("admits the origins listed, and every origin when allowedOrigins is false", async function () {
        const listed = await open({ allowedOrigins: ["http://allowed.example:8080"] });
        assert.equal((await knock(listed.url, { Origin: "http://allowed.example:8080" })).status, 101);
        assert.equal((await knock(listed.url, { Origin: "http://allowed.example" })).status, 403);
        const any = await open({ allowedOrigins: false });
        assert.equal((await knock(any.url, { Origin: "http://evil.example" })).status, 101);
      });

      it("refuses what accept refuses: false as 403, or with the status and reason it gives", async function () {
        const no = await open({ accept: () => false });
        assert.equal((await knock(no.url)).status, 403);
        const asked = [];
        const signIn = await open({ accept: async (request) => {
          asked.push(request.headers.cookie);
          await new Promise((resolve) => setTimeout(resolve, 10));
          return request.headers.cookie === "session=good" ? true : { status: 401, reason: "Sign in first." };
        } });
        const refused = await knock(signIn.url, { Cookie: "session=bad" });
        assert.deepEqual(refused, { status: 401, body: "Sign in first." });
        assert.equal((await knock(signIn.url, { Cookie: "session=good" })).status, 101);
        assert.deepEqual(asked, ["session=bad", "session=good"]);
      });

      it("asks accept only about pages of the same origin", async function () {
        let asked = 0;
        const world = await open({ accept: () => { asked++; return true; } });
        await knock(world.url, { Origin: "http://evil.example" });
        assert.equal(asked, 0);
      });

      it("refuses with 500, and reports it, when accept fails", async function () {
        const world = await open({ accept: async () => { throw new Error("the login service is down"); } });
        const reported = [];
        world.fountain.onError = (error) => reported.push(error.message);
        assert.equal((await knock(world.url)).status, 500);
        assert.deepEqual(reported, ["the login service is down"]);
      });

      it("carries the protocol on a connection it admitted", async function () {
        const world = await open({ accept: () => true });
        world.well.root.board = new Board();
        world.well.root.board.cards.push(new Card("one"));
        const fountain = world.fountain;
        fountain.call(fountain.sessionFor(fountain.superUser), "createUser", [{ name: "carol", password: "c" }]);
        const carol = await member(world, "carol", "c");
        assert.deepEqual(texts(carol.board), ["one"]);
      });
    });
  }

  describe("an identity that accept gives", function () {
    const people = { "ann-cookie": { id: "a-1", name: "ann" }, "bo-cookie": { id: "b-2", name: "bo" } };
    const intranet = async (request) => {
      const person = people[request.headers.cookie];
      return person ? { identity: { issuer: "intranet", subject: person.id, claims: { name: person.name } } } : { status: 401, reason: "Sign in first." };
    };
    const makeUsers = { externalUser: (issuer, claims) => (issuer === "intranet" ? { name: claims.name } : null) };

    /** A client store connected as whoever the cookie says (Node's WebSocket sends the headers given). */
    async function connected(world, cookie, storeOptions = {}) {
      const store = clientStore(storeOptions);
      const transport = connectWebSocket(store, world.url, { minDelay: 20, WebSocket: class extends NodeSocket {
        constructor(url, protocols) { super(url, protocols, { headers: { Cookie: cookie } }); }
      } });
      running.push(async () => transport.close());
      return { store, transport };
    }

    it("signs the connection's session in as its user, made by externalUser the first time", async function () {
      const world = await attached({ accept: intranet }, makeUsers);
      const ann = await connected(world, "ann-cookie");
      await until(() => ann.store.session?.user, "ann signed in");
      const [connection] = world.fountain.connections;
      assert.equal(connection.view.session.user.name, "ann");
      assert.equal(ann.store.token, null, "no token: the gate verifies each connection");
    });

    it("signs every connection of one identity in as one user, and another identity as another", async function () {
      const world = await attached({ accept: intranet }, makeUsers);
      for (const cookie of ["ann-cookie", "ann-cookie", "bo-cookie"]) await connected(world, cookie);
      await until(() => world.fountain.connections.size === 3 && [...world.fountain.connections].every((each) => each.view?.session.user), "three signed in");
      const users = [...world.fountain.connections].map((each) => each.view.session.user);
      assert.equal(new Set(users).size, 2);
      assert.deepEqual(users.map((user) => user.name).sort(), ["ann", "ann", "bo"]);
    });

    it("forgets a connection's session when it closes: its user's sessions are those of open connections", async function () {
      const world = await attached({ accept: intranet }, makeUsers);
      const fountain = world.fountain;
      const connections = [];
      for (let i = 0; i < 3; i++) {
        const ann = await connected(world, "ann-cookie");
        await until(() => ann.store.session?.user, "ann signed in");
        connections.push(ann);
      }
      const user = [...fountain.connections][0].view.session.user;
      assert.equal(fountain.sessionsOf(user).length, 3);
      connections[0].transport.close();
      connections[1].transport.close();
      await until(() => fountain.connections.size === 1, "two connections closed");
      assert.equal(fountain.sessionsOf(user).length, 1);
      connections[2].transport.close();
      await until(() => fountain.connections.size === 0, "the last connection closed");
      assert.deepEqual(fountain.sessionsOf(user), []);
      assert.equal(fountain.sessions.has(user), false);
    });

    it("refuses the connection when no user is made for the identity", async function () {
      const world = await attached({ accept: intranet }, { externalUser: () => null });
      const ann = await connected(world, "ann-cookie");
      await until(() => ann.transport.status.state === "closed", "the transport to stop", 3000);
      assert.deepEqual({ ...ann.transport.status.closedWith }, { type: "refused", reason: "identity" });
      assert.equal(world.fountain.connections.size, 0);
    });

    it("asks admit, as signInWith does: one it refuses is not made, and is refused", async function () {
      const world = await attached({ accept: intranet }, { ...makeUsers, admit: (user, issuer, claims) => claims.name !== "bo" });
      const bo = await connected(world, "bo-cookie");
      await until(() => bo.transport.status.state === "closed", "the transport to stop", 3000);
      assert.deepEqual({ ...bo.transport.status.closedWith }, { type: "refused", reason: "identity" });
      assert.equal(world.fountain.state.identities.get(["intranet", "b-2"]).length, 0, "no user made");
      const ann = await connected(world, "ann-cookie");
      await until(() => ann.store.session?.user, "ann signed in");
    });

    it("signs in as the identity, not as a token the client kept of another user", async function () {
      const world = await attached({ accept: intranet }, makeUsers);
      const fountain = world.fountain;
      fountain.call(fountain.sessionFor(fountain.superUser), "createUser", [{ name: "eve", password: "e" }]);
      const eveToken = fountain.call(fountain.createSession(), "signIn", ["eve", "e"]);
      const ann = await connected(world, "ann-cookie", { token: eveToken });
      await until(() => ann.store.session?.user, "a user signed in");
      assert.equal([...fountain.connections][0].view.session.user.name, "ann");
    });

    it("is refused with 500, and reported, when it names no issuer or subject", async function () {
      const world = await attached({ accept: () => ({ identity: { issuer: "intranet" } }) });
      const reported = [];
      world.fountain.onError = (error) => reported.push(error.message);
      assert.equal((await knock(world.url)).status, 500);
      assert.match(reported[0], /issuer and subject/);
    });
  });

  it("refuses allowedOrigins that is neither a list, a function nor false", function () {
    const world = server({ Session: SocketSession, selectors, code: "1" });
    running.push(async () => { world.fountain.close(); world.well.close(); });
    assert.throws(() => serveWebSockets(world.fountain, { port: 0, allowedOrigins: "any" }), /allowedOrigins/);
  });
});
