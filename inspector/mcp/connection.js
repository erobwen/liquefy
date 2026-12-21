/**
 * The MCP server's connection to an application: a client store on the application's own
 * server, signed in as a user, as a page of it is. It has none of the application's classes: an
 * object of one arrives as a plain object.
 *
 *   const link = connectApplication({ url: "ws://localhost:5191/fountain", user: "admin", password });
 *   const store = await link.ready();    // connected, signed in, and allowed to inspect
 *   link.close();
 *
 * It keeps up with a server under development. When the server restarts, the transport connects
 * again, and `ready()` waits for it. When the server asks for another code version, which it
 * names (Fountain's code-versions.md, V1), a new store states that version.
 */

import { createClientStore } from "@liquefy/fountain/client";
import { connectWebSocket } from "@liquefy/fountain/client/websocket";
import { registerInspector } from "../src/inspection.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A WebSocket that also gives its token on the upgrade, as `Authorization: Bearer`, besides in
 * its hello: for an application whose `accept()` lets in only who is signed in (Fountain's
 * WebSockets, WS8), as a page's upgrade carries the session cookie. A token the store has when
 * it connects, given or from a sign-in made here, so also after the server restarts. Node's
 * WebSocket takes headers (undici's second argument), as does the ws package's.
 */
export function bearing(WebSocket, tokenOf) {
  if (typeof(WebSocket) !== "function") return WebSocket; // connectWebSocket says that there is none
  return function BearingWebSocket(target) {
    const token = tokenOf();
    if (typeof(token) !== "string" || token === "") return new WebSocket(target);
    return new WebSocket(target, { headers: { Authorization: "Bearer " + token } });
  };
}

export function connectApplication({ url, user = null, password = null, token = null, code = null, timeout = 10000, WebSocket = globalThis.WebSocket } = {}) {
  if (typeof(url) !== "string" || url === "") throw new Error("connectApplication() needs the address of the application's Fountain, such as ws://localhost:5191/fountain.");
  let store = null;
  let transport = null;
  let closed = false;
  let signingIn = null;
  let signedInHere = false; // by the name and the password, with a token of its own to end

  function open() {
    store = createClientStore({ code, token });
    registerInspector(store);
    transport = connectWebSocket(store, url, { WebSocket: bearing(WebSocket, () => store.token), minDelay: 100, maxDelay: 2000 });
  }

  /** The store states what the server asked for, and connects again; or says why it cannot. */
  function reload() {
    const told = store.closedWith || {};
    transport.close();
    if (told.reason === "code" && typeof(told.code) === "string" && told.code !== code) {
      code = told.code;
      open();
      return;
    }
    if (told.reason === "database") {
      token = null; // of another database: signs in again
      open();
      return;
    }
    if (told.reason === "code") {
      throw new Error("The server has another code version, and does not say which (its Fountain is older than 0.3.2). Give it with --code.");
    }
    if (told.reason === "classes") {
      throw new Error("The server does not have the inspector's classes, or has another version of them: it needs mountInspector(fountain), from @liquefy/inspector/server of this version.");
    }
    throw new Error("The server asked for a reload: " + JSON.stringify(told) + ".");
  }

  async function signIn() {
    if (user === null || password === null) throw new Error("Not signed in: give a user and a password (--user, and --password or LIQUEFY_PASSWORD), or a token.");
    const session = store.session;
    const given = await session.signIn(user, password);
    if (given === null || given === undefined) throw new Error("The server did not sign in \"" + user + "\": the name or the password is wrong.");
    token = given;
    signedInHere = true;
    store.token = given;
    // The session's user arrives as a change to the session, which may come after the answer.
    const end = Date.now() + timeout;
    while (store.session === null || store.session.user === null || store.session.user === undefined) {
      if (transport.status.state !== "open") return; // lost meanwhile: the token signs in the next connection
      if (Date.now() > end) throw new Error("Signed in as \"" + user + "\", but the session's user did not arrive.");
      await sleep(10);
    }
  }

  /**
   * The store, once it is connected, signed in, and its session may inspect. Waits at most
   * `timeout` for a server that is restarting.
   */
  async function ready() {
    if (closed) throw new Error("The connection is closed.");
    if (store === null) open();
    const end = Date.now() + timeout;
    let reloads = 0;
    for (;;) {
      const state = transport.status.state;
      if (state === "reload") {
        if (++reloads > 3) throw new Error("The server keeps asking for a reload: " + JSON.stringify(store.closedWith) + ".");
        reload();
        continue;
      }
      if (state === "closed") {
        const told = store.closedWith;
        store = null;
        throw new Error("The server closed the connection" + (told ? ": " + JSON.stringify(told) : "") + ".");
      }
      const session = store.session;
      if (state === "open" && session !== null) {
        if (session.user !== null && session.user !== undefined) break;
        if (signingIn === null) signingIn = signIn().finally(() => { signingIn = null; });
        await signingIn;
        continue;
      }
      if (Date.now() > end) throw new Error("Could not connect to " + url + " (" + state + "): is the application's server running?");
      await sleep(25);
    }
    const session = store.session;
    if (typeof(session.inspectObject) !== "function") {
      throw new Error(typeof(session.inspectRoot) === "function"
        ? "The server's inspector is older than 0.4.0: update @liquefy/inspector in the application."
        : "The server's session class is not inspectable: it needs `class AppSession extends inspectable(Session)` and mountInspector(fountain), from @liquefy/inspector/server.");
    }
    return store;
  }

  return {
    ready,
    url,
    get user() { return user; },
    get code() { return code; },
    get state() { return transport === null ? "not connected" : transport.status.state; },
    /**
     * Closes the connection. A sign-in made here is ended first, so that each run does not leave
     * a token and a session behind in the application; a token that was given is left as it is.
     */
    async close() {
      if (closed) return;
      closed = true;
      if (transport === null) return;
      if (signedInHere && transport.status.state === "open" && store.session !== null && store.session.user) {
        try {
          await Promise.race([store.session.signOut(), sleep(1000)]);
        } catch (error) {
          // the server is going, or gone: its token ends with its lifetime
        }
      }
      transport.close();
    },
  };
}
