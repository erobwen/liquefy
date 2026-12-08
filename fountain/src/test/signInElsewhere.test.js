// Signing in through another system, sliding tokens, and HTTP (user-model.md A3a, A5 to A8).
import assert from "assert";
import { createServer, request as httpRequest } from "node:http";
import { WebSocket as NodeSocket } from "ws";
import { MemoryStore } from "@liquefy/aquifer";
import { Session, AuthenticationError } from "../index.js";
import { serveWebSockets } from "../websocket.js";
import { sessionCookie, authenticate } from "../http.js";
import { createClientStore } from "../client/store.js";
import { connectWebSocket, rememberSignIn, forgetSignIn } from "../client/websocket.js";
import { server } from "./harness.js";

class ElsewhereSession extends Session {
  ping() { return "pong"; }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(condition, what, ms = 4000) {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error("Timed out waiting for " + what + ".");
    await sleep(5);
  }
}

const running = [];
afterEach(async function () {
  while (running.length) await running.pop()();
});

/** The accounts of a service elsewhere, which answers after a while, as one over the network does. */
function webarch({ delay = 0 } = {}) {
  const accounts = new Map([
    ["ann-token", { username: "ann", name: "Ann", superadmin: true }],
    ["ben-token", { username: "ben", name: "Ben", superadmin: false }],
  ]);
  const asked = [];
  const provider = async (accessToken) => {
    asked.push(accessToken);
    await sleep(delay);
    if (accessToken === "broken") throw new AuthenticationError("The login service is not there.");
    const who = accounts.get(accessToken);
    return who ? { subject: who.username, claims: { name: who.name, superadmin: who.superadmin } } : null;
  };
  return { accounts, asked, provider };
}

function world(options = {}) {
  const made = server({ Session: ElsewhereSession, ...options });
  running.push(async () => {
    made.fountain.close();
    made.well.close();
  });
  return made;
}

describe("signing in through a service that answers later (A3a, A5)", function () {
  this.timeout(10000);

  it("signs in once the service has answered, and makes the user the first time", async function () {
    const service = webarch({ delay: 20 });
    const { fountain } = world({ identityProviders: { webarch: service.provider }, externalUser: (issuer, claims) => ({ name: claims.name }) });
    const session = fountain.createSession();
    const token = await fountain.callAsync(session, "signInWith", ["webarch", "ann-token"]);
    assert.equal(typeof(token), "string");
    assert.equal(session.user.name, "Ann");
    const again = fountain.createSession();
    await fountain.callAsync(again, "signInWith", ["webarch", "ann-token"]);
    assert.equal(again.user, session.user, "the same user, found by the service's name for them");
    assert.throws(() => fountain.call(fountain.createSession(), "signInWith", ["webarch", "ann-token"]), /answers later/);
    assert.equal(fountain.verified.size, 0, "nothing prepared is left");
  });

  it("refuses for a service that says no, and one that fails, without making a user", async function () {
    const service = webarch();
    const { fountain, well } = world({ identityProviders: { webarch: service.provider }, externalUser: (issuer, claims) => ({ name: claims.name }) });
    const accounts = () => well.root.fountain.accounts.keys().length;
    const before = accounts();
    assert.equal(await fountain.callAsync(fountain.createSession(), "signInWith", ["webarch", "nobody"]), null);
    await assert.rejects(fountain.callAsync(fountain.createSession(), "signInWith", ["webarch", "broken"]), /not there/);
    await assert.rejects(fountain.callAsync(fountain.createSession(), "signInWith", ["constructor", "x"]), /No login service/);
    assert.equal(accounts(), before);
  });

  it("asks admit at every sign-in: refused, a user who exists is disabled, and their sessions end", async function () {
    const service = webarch();
    const { fountain, well } = world({
      identityProviders: { webarch: service.provider },
      externalUser: (issuer, claims) => ({ name: claims.name }),
      admit: (user, issuer, claims) => claims.superadmin === true,
    });
    assert.equal(await fountain.callAsync(fountain.createSession(), "signInWith", ["webarch", "ben-token"]), null, "not a superadmin: not let in");
    assert.equal(well.root.fountain.identities.keys().length, 0, "and not made");
    const session = fountain.createSession();
    await fountain.callAsync(session, "signInWith", ["webarch", "ann-token"]);
    const ann = session.user;
    // Being a superadmin is taken away at the service.
    service.accounts.get("ann-token").superadmin = false;
    assert.equal(await fountain.callAsync(fountain.createSession(), "signInWith", ["webarch", "ann-token"]), null);
    assert.equal(ann.disabled, true);
    assert.equal(session.user, null, "her session ended");
    assert.equal(ann.account.tokens.length, 0);
  });

  it("answers other clients while a client's service is asked", async function () {
    const service = webarch({ delay: 300 });
    const { fountain } = world({ identityProviders: { webarch: service.provider }, externalUser: (issuer, claims) => ({ name: claims.name }), code: "1" });
    const sockets = serveWebSockets(fountain, { port: 0 });
    await new Promise((resolve) => sockets.sockets.once("listening", resolve));
    running.push(() => sockets.close());
    const url = "ws://127.0.0.1:" + sockets.port + "/fountain";
    const connect = () => {
      const store = createClientStore({ code: "1" });
      const transport = connectWebSocket(store, url, { minDelay: 20 });
      running.push(async () => transport.close());
      return store;
    };
    const ann = connect();
    const other = connect();
    await until(() => ann.session !== null && other.session !== null, "both sessions");
    const signingIn = ann.session.signInWith("webarch", "ann-token");
    const started = Date.now();
    assert.equal(await other.session.ping(), "pong");
    const answered = Date.now() - started;
    assert.ok(answered < 200, "the other client waited " + answered + " ms");
    assert.equal(typeof(await signingIn), "string");
    await until(() => ann.session.user !== null, "ann to be signed in");
  });
});

describe("sliding tokens, swept (A6)", function () {
  it("keeps a token that is used alive past its lifetime, and sweeps one that is not", function () {
    let now = 1_000_000_000;
    const hour = 3600e3;
    const { fountain, well } = world({ tokenLifetime: 12 * hour, slidingTokens: true, now: () => now });
    const admin = fountain.sessionFor(fountain.superUser);
    fountain.call(admin, "createUser", [{ name: "ann", password: "a" }]);
    const used = fountain.call(fountain.createSession(), "signIn", ["ann", "a"]);
    const unused = fountain.call(fountain.createSession(), "signIn", ["ann", "a"]);
    const writes = [];
    well.onCommit(() => writes.push(now));
    // Used every ten minutes for a day.
    for (let minute = 10; minute <= 24 * 60; minute += 10) {
      now += 10 * 60e3;
      assert.notEqual(fountain.userOfToken(used), null, "still good after " + minute + " minutes");
    }
    assert.equal(fountain.call(fountain.createSession(), "resume", [used]), true);
    assert.equal(fountain.userOfToken(unused), null, "the unused one has expired");
    // Two uses within a minute write once.
    const before = writes.length;
    now += 2 * 60e3;
    fountain.userOfToken(used);
    fountain.userOfToken(used);
    assert.equal(writes.length, before + 1);
    assert.equal(fountain.sweepTokens(), 1, "the expired one is swept");
    assert.equal(well.root.fountain.tokens.keys().length, 1);
    assert.equal(fountain.sweepTokens(), 0);
  });

  it("does not slide without slidingTokens", function () {
    let now = 1_000_000_000;
    const { fountain } = world({ tokenLifetime: 3600e3, now: () => now });
    const token = fountain.call(fountain.createSession(), "signIn", ["admin", "secret"]);
    now += 50 * 60e3;
    assert.notEqual(fountain.userOfToken(token), null);
    now += 20 * 60e3;
    assert.equal(fountain.userOfToken(token), null);
  });
});

/** An HTTP server with the session cookie, a WebSocket path, and a route that wants a user. */
async function site(options = {}, cookieOptions = {}) {
  const made = world({ code: "1", ...options });
  const { fountain } = made;
  fountain.call(fountain.sessionFor(fountain.superUser), "createUser", [{ name: "ann", password: "a" }]);
  const cookie = sessionCookie(fountain, { name: "studio_session", secure: false, ...cookieOptions });
  const http = createServer((req, res) => {
    if (cookie.handle(req, res)) return;
    const user = authenticate(fountain, req, { cookie });
    res.statusCode = user === null ? 401 : 200;
    res.end(user === null ? "" : user.name);
  });
  const sockets = serveWebSockets(fountain, { server: http, cookie });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  running.push(async () => {
    await sockets.close();
    await new Promise((resolve) => http.close(resolve));
  });
  const port = http.address().port;
  const base = "http://127.0.0.1:" + port;
  /** A request: { status, headers, body }. */
  const ask = (method, path, { body = null, headers = {} } = {}) => new Promise((resolve, reject) => {
    const req = httpRequest(base + path, { method, headers }, (res) => {
      let text = "";
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: text }));
    });
    req.on("error", reject);
    req.end(body);
  });
  return { ...made, cookie, base, port, ask, url: "ws://127.0.0.1:" + port + "/fountain" };
}

/** A browser's jar of one cookie, and fetch and WebSocket that use it, as the browser does. */
function browser(at) {
  const jar = { value: null };
  const fetch = async (path, { method, body, headers = {} }) => {
    const answer = await at.ask(method, path, { body, headers: { ...headers, Origin: at.base, ...(jar.value ? { Cookie: jar.value } : {}) } });
    const set = answer.headers["set-cookie"];
    if (set) {
      const [pair] = set[0].split(";");
      jar.value = /Max-Age=0/.test(set[0]) ? null : pair;
    }
    return { ok: answer.status >= 200 && answer.status < 300, status: answer.status };
  };
  class CookieSocket extends NodeSocket {
    constructor(url) {
      super(url, { headers: jar.value ? { Cookie: jar.value } : {} });
    }
  }
  const tab = () => {
    const store = createClientStore({ code: "1" });
    const transport = connectWebSocket(store, at.url, { minDelay: 20, WebSocket: CookieSocket });
    running.push(async () => transport.close());
    return store;
  };
  return { jar, fetch, tab };
}

describe("a session cookie, and HTTP requests (A7, A8)", function () {
  this.timeout(10000);

  it("keeps a sign-in in an HttpOnly cookie that opens every tab signed in, and signing out ends all of them", async function () {
    const at = await site();
    const { jar, fetch, tab } = browser(at);
    const first = tab();
    await until(() => first.session !== null, "the first tab");
    const token = await first.session.signIn("ann", "a");
    await rememberSignIn(token, { fetch });
    assert.match(jar.value, /^studio_session=/);
    const second = tab();
    await until(() => second.session !== null && second.session.user !== null, "the second tab, signed in by the cookie");
    assert.equal((await at.ask("GET", "/upload", { headers: { Cookie: jar.value } })).body, "ann", "and plain HTTP by the same sign-in");
    // Signing out in one tab ends the sign-in in the other.
    await first.session.signOut();
    await forgetSignIn({ fetch });
    await until(() => second.session.user === null, "the other tab to be signed out");
    assert.equal(jar.value, null, "the cookie is cleared");
    const third = tab();
    await until(() => third.session !== null, "a new tab");
    assert.equal(third.session.user, null);
  });

  it("sets the cookie HttpOnly, SameSite and Secure as told, for a good token from a page of its own origin only", async function () {
    const at = await site({}, { secure: true });
    const token = at.fountain.call(at.fountain.createSession(), "signIn", ["ann", "a"]);
    const set = await at.ask("POST", "/fountain/session", { body: token, headers: { Origin: at.base } });
    assert.equal(set.status, 204);
    const header = set.headers["set-cookie"][0];
    assert.match(header, /HttpOnly/);
    assert.match(header, /SameSite=Strict/);
    assert.match(header, /Secure/);
    assert.match(header, /Path=\//);
    assert.equal((await at.ask("POST", "/fountain/session", { body: "not-a-token", headers: { Origin: at.base } })).status, 401);
    assert.equal((await at.ask("POST", "/fountain/session", { body: token, headers: { Origin: "https://evil.example" } })).status, 403, "another site's page cannot sign a browser in");
    assert.equal((await at.ask("GET", "/fountain/session")).status, 405);
  });

  it("authenticates by a cookie or a Bearer header, and not by an expired token or a disabled user's", async function () {
    let now = 1_000_000_000;
    const at = await site({ tokenLifetime: 3600e3, now: () => now });
    const { fountain } = at;
    const token = fountain.call(fountain.createSession(), "signIn", ["ann", "a"]);
    assert.equal((await at.ask("GET", "/download")).status, 401);
    assert.equal((await at.ask("GET", "/download", { headers: { Cookie: "studio_session=" + token } })).body, "ann");
    assert.equal((await at.ask("GET", "/download", { headers: { Authorization: "Bearer " + token } })).body, "ann");
    now += 2 * 3600e3;
    assert.equal((await at.ask("GET", "/download", { headers: { Authorization: "Bearer " + token } })).status, 401, "expired");
    now -= 2 * 3600e3;
    fountain.disable(fountain.accountNamed("ann").user);
    assert.equal((await at.ask("GET", "/download", { headers: { Cookie: "studio_session=" + token } })).status, 401, "disabled");
  });

  it("believes X-Forwarded-Proto only behind a proxy it is told to trust", async function () {
    const { fountain } = world();
    assert.throws(() => sessionCookie(fountain, { secure: "auto" }), /trustProxy/);
    const cookie = sessionCookie(fountain, { secure: "auto", trustProxy: true });
    const token = fountain.call(fountain.createSession(), "signIn", ["admin", "secret"]);
    const headers = (proto) => {
      const set = [];
      const request = { url: "/fountain/session", method: "POST", headers: { host: "a", "x-forwarded-proto": proto }, setEncoding() {}, on(event, listener) { if (event === "data") listener(token); if (event === "end") listener(); } };
      const response = { setHeader(name, value) { if (name === "Set-Cookie") set.push(value); }, end() {} };
      cookie.handle(request, response);
      return set[0];
    };
    assert.match(headers("https"), /Secure/);
    assert.doesNotMatch(headers("http"), /Secure/);
  });
});

describe("a store made before tokens were swept", function () {
  it("files its tokens by expiry when it is opened", function () {
    const store = new MemoryStore();
    const first = server({ store });
    const token = first.fountain.call(first.fountain.createSession(), "signIn", ["admin", "secret"]);
    first.well.atomic(() => { delete first.well.root.fountain.tokensByExpiry; });
    first.fountain.close();
    first.well.close();
    const again = server({ store, superUser: undefined });
    running.push(async () => { again.fountain.close(); again.well.close(); });
    assert.equal(again.well.root.fountain.tokensByExpiry.keys().length, 1);
    assert.notEqual(again.fountain.userOfToken(token), null);
  });
});
