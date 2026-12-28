/**
 * The client's WebSocket transport: connects a client store to a server, and connects it again
 * when the connection is lost. Specified in documents/websocket.md.
 *
 *   const transport = connectWebSocket(store, "wss://example.com/fountain");
 *   transport.status.state;     // "connecting", "open", "waiting", "reload" or "closed": observable
 *   transport.check();         // is it still there? asked by itself when the page is shown again
 *   transport.close();
 *
 * It uses the WebSocket of the browser, or of Node 22 and later, or one given.
 */

/**
 * Gives the server a token to keep in the browser's session cookie (`sessionCookie` on the
 * server), after signing in: `rememberSignIn(await store.session.signIn(name, password))`. Every
 * tab of the browser, and every socket opened again, is then signed in by the cookie, and the
 * page keeps no token where its scripts could read it.
 */
export async function rememberSignIn(token, { path = "/fountain/session", fetch = globalThis.fetch } = {}) {
  if (typeof(token) !== "string" || token === "") throw new Error("rememberSignIn() takes the token a sign-in gave.");
  const response = await fetch(path, { method: "POST", body: token, credentials: "same-origin", headers: { "Content-Type": "text/plain" } });
  if (!response.ok) throw new Error("The server did not keep the sign-in: " + response.status + ".");
}

/** Clears the browser's session cookie, and ends its sign-in, in every tab. */
export async function forgetSignIn({ path = "/fountain/session", fetch = globalThis.fetch } = {}) {
  const response = await fetch(path, { method: "DELETE", credentials: "same-origin" });
  if (!response.ok) throw new Error("The server did not end the sign-in: " + response.status + ".");
}

/**
 * Calls `woken` when the page may have been away from its connection: shown again (a hidden
 * tab's timers are slowed, and a computer that slept has lost its connections), brought back
 * from the browser's cache, or back on a network. Returns what stops it. Nothing outside a page.
 */
function whenWoken(woken) {
  const { document } = globalThis;
  if (document === undefined || typeof(globalThis.addEventListener) !== "function") return () => {};
  const shown = () => { if (document.visibilityState === "visible") woken(); };
  document.addEventListener("visibilitychange", shown);
  globalThis.addEventListener("pageshow", woken);
  globalThis.addEventListener("online", woken);
  return () => {
    document.removeEventListener("visibilitychange", shown);
    globalThis.removeEventListener("pageshow", woken);
    globalThis.removeEventListener("online", woken);
  };
}

export function connectWebSocket(store, url, {
  WebSocket = globalThis.WebSocket,
  reconnect = true,
  minDelay = 250, // the wait before the first attempt to connect again; it doubles, up to maxDelay
  maxDelay = 10000,
  heartbeat = 15000, // how often the client pings (protocol T3)
  timeout = 2 * heartbeat, // how long pings may go unanswered before it takes the connection as lost
  checkTimeout = 10000, // how long the ping of check() may
  connectTimeout = 10000, // how long an attempt to connect may take before it is given up, and tried again
  wake = whenWoken, // (woken) => stop: what tells it that the page was away
} = {}) {
  if (typeof(WebSocket) !== "function") throw new Error("connectWebSocket() needs a WebSocket: this environment has none; give one as { WebSocket }.");
  const status = store.world.observable({ state: "connecting", attempts: 0, closedWith: null, closeCode: null });
  let socket = null;
  let stopped = false;
  let retry = null;
  let beat = null;
  let opening = null;
  let heard = 0; // when the server was last heard
  let asked = 0; // when the first ping it has not answered was sent; 0: none
  let missed = 0; // how many beats have found it unanswered
  let checking = null;

  function open() {
    retry = null;
    status.state = "connecting";
    const current = new WebSocket(url);
    socket = current;
    // An attempt can hang, neither opening nor closing: one made while the server restarts did,
    // every time, with Node's WebSocket (2026-12-06). Nothing else would end it.
    opening = setTimeout(() => lost(current), connectTimeout);
    current.onopen = () => {
      if (socket !== current) return;
      clearTimeout(opening);
      opening = null;
      heard = Date.now();
      asked = missed = 0;
      store.connect((message) => {
        if (socket === current && current.readyState === 1) current.send(JSON.stringify(message));
      });
      // Lost when pings go unanswered, not when nothing has been heard for a while: a hidden
      // tab's timer comes once a minute, and it took a sound connection as lost each time. One
      // unanswered ping is not enough: the first beat after a sleep finds the last one so.
      beat = setInterval(() => {
        if (asked !== 0) {
          missed++;
          if (missed >= 2 && Date.now() - asked >= timeout) return lost(current);
        }
        ping(current);
      }, heartbeat);
    };
    current.onmessage = (event) => {
      if (socket !== current) return;
      heard = Date.now();
      asked = missed = 0;
      const message = JSON.parse(typeof(event.data) === "string" ? event.data : String(event.data));
      store.receive(message);
      // Connected once the server has welcomed it: a server that takes the socket, and then
      // fails on hello or what it resumes, is tried again later and later, not at once.
      if (message !== null && message.type === "welcome") {
        status.attempts = 0;
        status.state = "open";
      }
    };
    current.onclose = (event) => {
      if (socket === current) status.closeCode = event?.code ?? null;
      lost(current);
    };
    current.onerror = () => {}; // followed by close
  }

  function ping(current) {
    if (current.readyState !== 1) return;
    if (asked === 0) asked = Date.now();
    current.send(JSON.stringify({ type: "ping" }));
  }

  /** Whether the connection is still there, asked now: connected again at once if it is not. */
  function check() {
    if (stopped) return;
    if (retry !== null) {
      clearTimeout(retry);
      return open();
    }
    const current = socket;
    if (current === null || current.readyState !== 1 || checking !== null) return;
    const at = Date.now();
    ping(current);
    checking = setTimeout(() => {
      checking = null;
      if (socket === current && heard < at) lost(current);
    }, checkTimeout);
  }

  /** The socket is gone, or taken to be: the store is told, and, unless told not to, it connects again. */
  function lost(current) {
    if (socket !== current) return;
    socket = null;
    clearInterval(beat);
    beat = null;
    clearTimeout(opening);
    opening = null;
    clearTimeout(checking);
    checking = null;
    try {
      current.close();
    } catch (error) {
      // already closed
    }
    store.disconnected();
    const closedWith = store.closedWith;
    status.closedWith = closedWith;
    if (closedWith !== null && closedWith.type === "reload") {
      status.state = "reload"; // the application reloads, through the store's onReload
      return;
    }
    if (closedWith !== null && closedWith.type === "refused" && closedWith.reason === "token") store.token = null; // anonymous, then
    else if (closedWith !== null) stopped = true; // another protocol version, or the server is closing
    if (stopped || !reconnect) {
      status.state = "closed";
      return;
    }
    status.state = "waiting";
    const delay = Math.min(maxDelay, minDelay * 2 ** status.attempts);
    status.attempts++;
    retry = setTimeout(open, delay * (0.5 + Math.random() / 2));
  }

  open();
  const sleep = wake(check);

  return {
    status,
    check,
    /** Connects now, without waiting for the next attempt. */
    retry() {
      if (retry === null || stopped) return;
      clearTimeout(retry);
      open();
    },
    /** Closes the connection, and does not connect again. */
    close() {
      stopped = true;
      sleep();
      if (retry !== null) clearTimeout(retry);
      retry = null;
      if (socket !== null) lost(socket);
      status.state = "closed";
    },
  };
}
