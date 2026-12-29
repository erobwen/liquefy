/**
 * The server's WebSocket transport: each WebSocket is one connection of the protocol, its
 * messages JSON text. Specified in documents/websocket.md.
 *
 *   const http = createServer(app);                       // or { port: 8080 }
 *   const sockets = serveWebSockets(fountain, { server: http, path: "/fountain" });
 *   http.listen(8080);
 *   ...
 *   await sockets.close();
 *
 * A socket that does not answer the server's pings within a heartbeat is closed (protocol T3).
 *
 * Which browsers' pages may connect (documents/websocket.md, WS6): pages of the server's own
 * origin, and those `allowedOrigins` names (a list, or a function; false lets any page connect),
 * reaching it by a name `allowedHosts` allows. With a Fountain that has a local user, it takes
 * connections that arrive over loopback only, from pages on a loopback name, unless
 * `loopbackOnly: false`.
 *
 * Then `accept(request)`, if given, decides on the rest (WS8), at once or as a promise: true,
 * false, the refusal to answer with, { status, reason }, or who the client is,
 * { identity: { issuer, subject, claims } }, which its session is signed in as:
 *
 *   serveWebSockets(fountain, { server: http, accept: async (request) => {
 *     const user = await whoseCookie(request.headers.cookie);
 *     return user ? { identity: { issuer: "intranet", subject: user.id, claims: user } } : { status: 401, reason: "Sign in first." };
 *   } });
 *
 * With `cookie`, a session cookie (`sessionCookie`, from `@liquefy/fountain/http`), a socket
 * whose upgrade carries the cookie is signed in by it, when its hello has no token (WS7).
 */

import { WebSocketServer, WebSocket } from "ws";

/** Whether an address is the machine's own: 127.0.0.0/8 or ::1, also as an IPv4-mapped IPv6 address. */
export function isLoopbackAddress(address) {
  if (typeof(address) !== "string") return false;
  const plain = address.startsWith("::ffff:") ? address.slice(7) : address;
  return plain === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(plain);
}

/** Whether a host name names the machine itself: localhost, a name under .localhost, or a loopback address. */
export function isLoopbackName(name) {
  if (typeof(name) !== "string") return false;
  const host = name.toLowerCase().replace(/^\[(.*)\]$/, "$1");
  return host === "localhost" || host.endsWith(".localhost") || isLoopbackAddress(host);
}

/** The host name of a Host header, without its port, or null. */
function hostNameOf(header) {
  if (typeof(header) !== "string" || header === "") return null;
  try {
    return new URL("http://" + header).hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
  } catch (error) {
    return null;
  }
}

/** An origin as the browser writes it, so that lists compare equal: "http://localhost:5191". */
function originOf(text) {
  if (text === "null") return "null";
  try {
    return new URL(text).origin;
  } catch (error) {
    return null;
  }
}

/** Whether an origin is that of a page on a loopback name. A page with no origin of its own ("null") is not. */
function loopbackOrigin(text) {
  const origin = originOf(text);
  return origin !== null && origin !== "null" && isLoopbackName(new URL(origin).hostname);
}

/**
 * Whether a page's origin is the server's own: it names the host the request was sent to, and
 * its port too when the Host header names one (a proxy in front may pass the host name alone).
 */
function sameOrigin(origin, request) {
  const host = request.headers.host;
  const sent = originOf(origin);
  if (sent === null || sent === "null" || typeof(host) !== "string" || host === "") return false;
  const page = new URL(sent);
  let asked;
  try {
    asked = new URL(page.protocol + "//" + host);
  } catch (error) {
    return false;
  }
  return asked.hostname === page.hostname && (!/:\d+$/.test(host) || asked.port === page.port);
}

/** Whether accept() named someone: an issuer and a subject, as strings that say something. */
function identified(identity) {
  return identity !== null && typeof(identity) === "object" && typeof(identity.issuer) === "string" && identity.issuer !== "" && typeof(identity.subject) === "string" && identity.subject !== "";
}

/**
 * What the application's accept() said of an upgrade (WS8), as a promise of true, of
 * { identity }, or of the { status, reason } to refuse it with. One that fails refuses, with 500,
 * as the server's own error.
 */
function acceptance(fountain, accept, request) {
  return Promise.resolve().then(() => accept(request)).then((said) => {
    if (said === true) return true;
    if (said && typeof(said) === "object" && identified(said.identity)) return { identity: { issuer: said.identity.issuer, subject: said.identity.subject, claims: said.identity.claims ?? {} } };
    if (said && typeof(said) === "object" && said.identity !== undefined) {
      fountain.onError(new Error("accept() gave an identity without a string issuer and subject."), { what: "a WebSocket upgrade was refused" });
      return { status: 500, reason: "The server could not check this connection." };
    }
    if (said && typeof(said) === "object") return { status: said.status ?? 403, reason: said.reason ?? "Refused." };
    return { status: 403, reason: "Refused." };
  }, (error) => {
    fountain.onError(error, { what: "accept() of a WebSocket upgrade failed" });
    return { status: 500, reason: "The server could not check this connection." };
  });
}

/** A list of allowed values, or a function, as a function of the value and the request. */
function allowing(given, normalize, what) {
  if (given === undefined || given === null) return null;
  if (typeof(given) === "function") return given;
  if (!Array.isArray(given) || given.some((entry) => typeof(entry) !== "string")) throw new Error("serveWebSockets(): " + what + " is a list of strings, or a function.");
  const allowed = new Set(given.map(normalize));
  return (value) => allowed.has(normalize(value));
}

export function serveWebSockets(fountain, { server, port, host, path = "/fountain", heartbeat = 30000, maxMessage = 1 << 20, maxBuffered = 64 << 20, allowedOrigins, allowedHosts, loopbackOnly = fountain.localUser != null, cookie = null, accept = null, priority = "interactive" } = {}) {
  if (server === undefined && port === undefined) throw new Error("serveWebSockets() takes an HTTP server to attach to, { server }, or a port, { port }.");
  if (accept !== null && typeof(accept) !== "function") throw new Error("serveWebSockets(): accept is a function of the request.");
  if (typeof(priority) !== "function" && fountain.scheduler !== null) fountain.scheduler.check(priority);
  // Who may connect. A page's origin is checked: a browser does not keep a page from opening a
  // WebSocket to another site, and sends its cookies with it, so a page elsewhere that a browser
  // was sent to would otherwise connect with the user's own reach, and, by DNS rebinding, to a
  // server that listens on loopback only. Pages of the server's own origin may, and those
  // `allowedOrigins` names; with `loopbackOnly`, pages on loopback names; with
  // `allowedOrigins: false`, any. A client that is not a browser sends no Origin, and is not
  // asked. The Host header is checked against `allowedHosts`. With `loopbackOnly`, a connection
  // must come in over loopback, and the Host defaults to loopback names.
  const listed = allowedOrigins === false ? null : allowing(allowedOrigins, (origin) => originOf(origin), "allowedOrigins");
  const originAllowed = allowedOrigins === false ? null
    : typeof(allowedOrigins) === "function" ? listed
    : loopbackOnly && listed === null ? loopbackOrigin
    : (origin, request) => sameOrigin(origin, request) || (listed !== null && listed(origin, request));
  const hostAllowed = allowing(allowedHosts, (name) => hostNameOf(name) || name.toLowerCase(), "allowedHosts")
    || (loopbackOnly ? (name) => isLoopbackName(hostNameOf(name)) : null);
  const refusal = (request) => {
    if (loopbackOnly && !isLoopbackAddress(request.socket.localAddress)) return "Not over loopback";
    const origin = request.headers.origin;
    if (originAllowed !== null && origin !== undefined && !originAllowed(origin, request)) return "Refused: a page of another site (" + String(origin).slice(0, 200) + ").";
    if (hostAllowed !== null && !hostAllowed(request.headers.host || "", request)) return "Host not allowed";
    return null;
  };
  // Each upgrade is admitted, or refused over plain HTTP, before it becomes a connection; who
  // accept() verified the client to be is kept for its connection.
  const identities = new WeakMap(); // request → { issuer, subject, claims }
  const verifyClient = (info, done) => {
    const reason = refusal(info.req);
    if (reason !== null) return done(false, 403, reason);
    if (accept === null) return done(true);
    acceptance(fountain, accept, info.req).then((verdict) => {
      if (verdict === true) return done(true);
      if (verdict.identity !== undefined) {
        identities.set(info.req, verdict.identity);
        return done(true);
      }
      done(false, verdict.status, verdict.reason, { "Content-Type": "text/plain; charset=utf-8" });
    });
  };
  // Attached to an HTTP server, it takes the upgrades to its path only, and leaves the rest to
  // whoever else listens, such as a development server's own socket. On a port of its own, with
  // `loopbackOnly`, it listens on loopback only.
  const sockets = server !== undefined
    ? new WebSocketServer({ noServer: true, maxPayload: maxMessage, verifyClient })
    : new WebSocketServer({ port, host: host !== undefined ? host : loopbackOnly ? "127.0.0.1" : undefined, path, maxPayload: maxMessage, verifyClient });
  // An HTTP server it is attached to listens where the application says. Listening beyond
  // loopback with `loopbackOnly` is reported: every connection from elsewhere is refused.
  if (server !== undefined && loopbackOnly) {
    const check = () => {
      const address = server.address();
      if (address && typeof(address) === "object" && !isLoopbackAddress(address.address)) {
        fountain.onError(new Error("The server listens on " + address.address + ", beyond loopback, and its Fountain has a local user: connections from other machines are refused. Listen on 127.0.0.1, or give serveWebSockets loopbackOnly: false."), { what: "serveWebSockets" });
      }
    };
    if (server.listening) check();
    else server.once("listening", check);
  }
  const upgrade = (request, socket, head) => {
    if (new URL(request.url, "http://localhost").pathname !== path) return;
    sockets.handleUpgrade(request, socket, head, (accepted) => sockets.emit("connection", accepted, request));
  };
  if (server !== undefined) server.on("upgrade", upgrade);
  const alive = new WeakMap(); // socket → whether it answered the last ping

  sockets.on("connection", (socket, request) => {
    alive.set(socket, true);
    // As text: the records a commit sends to many connections are serialized once for all.
    // A client that does not read what it is sent is not buffered for without end: past
    // maxBuffered bytes unsent, its socket is dropped, and it resumes when it connects again.
    const connection = fountain.connect((text) => {
      if (socket.readyState !== WebSocket.OPEN) return;
      if (socket.bufferedAmount > maxBuffered) {
        socket.terminate();
        return;
      }
      socket.send(text);
    }, { text: true, token: cookie !== null ? cookie.tokenOf(request) : null, identity: identities.get(request) ?? null, priority: typeof(priority) === "function" ? priority(request) : priority });
    // The server closes the connection after reload, refused and protocolError; the socket follows.
    connection.onClose = () => {
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) socket.close(1000);
    };
    socket.on("message", (data, isBinary) => {
      // Heard: it is there, whether or not the last ping is answered yet. A page that is sent much
      // answers a ping only once it has taken what was sent before it, which can take longer than
      // a heartbeat; its own pings come meanwhile.
      alive.set(socket, true);
      let message = null;
      if (!isBinary) {
        try {
          message = JSON.parse(data.toString("utf8"));
        } catch (error) {
          message = null; // answered with protocolError, and closed
        }
      }
      connection.receive(message);
    });
    socket.on("pong", () => alive.set(socket, true));
    socket.on("close", () => connection.close());
    socket.on("error", (error) => {
      // What the socket's own protocol refused, such as a message over maxMessage, is said: the
      // client only sees its socket closed. A connection that was reset is no error of anyone's.
      if (String(error?.code).startsWith("WS_ERR")) fountain.onError(error, { what: "a WebSocket was closed" });
      connection.close();
    });
  });

  // Every heartbeat, a socket not heard since the last ping - neither its answer nor a message -
  // is closed; the rest are pinged.
  // After a turn for reading: a server that was busy for long has answers it has not read.
  const judge = () => {
    for (const socket of sockets.clients) {
      if (alive.get(socket) === false) {
        socket.terminate();
        continue;
      }
      alive.set(socket, false);
      socket.ping();
    }
  };
  const beat = setInterval(() => setImmediate(judge), heartbeat);
  if (typeof(beat.unref) === "function") beat.unref();

  return {
    sockets,
    /** The port it listens on, when it was given one of its own (0 chooses one). */
    get port() {
      const address = server !== undefined ? server.address() : sockets.address();
      return address && typeof(address) === "object" ? address.port : undefined;
    },
    /** Closes every socket, and stops listening if it listens on a port of its own. */
    close() {
      clearInterval(beat);
      if (server !== undefined) server.off("upgrade", upgrade);
      for (const socket of sockets.clients) socket.terminate();
      return new Promise((resolve) => sockets.close(() => resolve()));
    },
  };
}
