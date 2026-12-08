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
 * An upgrade is checked before it becomes a connection (WS6): one from a page of another site is
 * refused, and `accept(request)`, if given, decides on the rest - true, false, the refusal to
 * answer with, { status, reason }, or who the client is, { identity: { issuer, subject, claims } },
 * which its session is signed in as - at once or as a promise:
 *
 *   serveWebSockets(fountain, { server: http, accept: async (request) => {
 *     const user = await whoseCookie(request.headers.cookie);
 *     return user ? { identity: { issuer: "intranet", subject: user.id, claims: user } } : { status: 401, reason: "Sign in first." };
 *   } });
 */

import { STATUS_CODES } from "node:http";
import { WebSocketServer, WebSocket } from "ws";

export function serveWebSockets(fountain, { server, port, path = "/fountain", heartbeat = 30000, maxMessage = 1 << 20, maxBuffered = 64 << 20, origins: originsGiven = "same", accept = null } = {}) {
  if (server === undefined && port === undefined) throw new Error("serveWebSockets() takes an HTTP server to attach to, { server }, or a port, { port }.");
  // Origins it does not understand are reported, and the safe default taken
  const origins = originsGiven === "same" || originsGiven === false || Array.isArray(originsGiven) ? originsGiven : "same";
  if (origins !== originsGiven) fountain.onError(new Error("serveWebSockets()'s origins is \"same\", a list of the other origins allowed, or false: same-origin is checked."), { what: "serveWebSockets() was given origins it does not understand" });
  // Each upgrade is admitted, or refused with an HTTP answer, before it becomes a connection (WS6)
  // (and who it was verified to be kept for its connection)
  const identities = new WeakMap(); // request → { issuer, subject, claims }
  const admit = (request) => admission(fountain, request, origins, accept).then((verdict) => {
    if (verdict.identity === undefined) return verdict;
    identities.set(request, verdict.identity);
    return true;
  });
  // Attached to an HTTP server, it takes the upgrades to its path only, and leaves the rest to
  // whoever else listens, such as a development server's own socket. On a port of its own, ws
  // asks verifyClient, which answers a refusal the same way.
  const verifyClient = (info, done) => admit(info.req).then((verdict) => (verdict === true ? done(true) : done(false, verdict.status, verdict.reason, { "Content-Type": "text/plain; charset=utf-8" })));
  const sockets = server !== undefined ? new WebSocketServer({ noServer: true, maxPayload: maxMessage }) : new WebSocketServer({ port, path, maxPayload: maxMessage, verifyClient });
  const upgrade = (request, socket, head) => {
    if (new URL(request.url, "http://localhost").pathname !== path) return;
    admit(request).then((verdict) => {
      if (verdict !== true) return refuse(socket, verdict);
      sockets.handleUpgrade(request, socket, head, (accepted) => sockets.emit("connection", accepted, request));
    });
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
    }, { text: true, identity: identities.get(request) ?? null });
    // The server closes the connection after reload, refused and protocolError; the socket follows.
    connection.onClose = () => {
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) socket.close(1000);
    };
    socket.on("message", (data, isBinary) => {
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
    socket.on("error", () => connection.close());
  });

  // Every heartbeat, a socket that did not answer the last ping is closed; the rest are pinged.
  const beat = setInterval(() => {
    for (const socket of sockets.clients) {
      if (alive.get(socket) === false) {
        socket.terminate();
        continue;
      }
      alive.set(socket, false);
      socket.ping();
    }
  }, heartbeat);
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

/**
 * Whether an upgrade is admitted (WS6): a promise of true, or of the { status, reason } to refuse
 * it with. First its Origin: a browser sends one with every upgrade, and does not keep a page
 * from opening a socket to another site, so the server must. Without an Origin it is no browser's
 * (a worker, a script), and is let through. Then the application's accept, which may take its time.
 */
function admission(fountain, request, origins, accept) {
  // A page of another site
  const origin = request.headers.origin;
  if (origin !== undefined && origins !== false && !originAllowed(origin, request.headers.host, origins)) {
    return Promise.resolve({ status: 403, reason: "Refused: a page of another site (" + String(origin).slice(0, 200) + ")." });
  }
  if (accept === null) return Promise.resolve(true);
  // The application's say; one that fails refuses, as the server's own error
  const verdict = Promise.resolve().then(() => accept(request));
  return verdict.then((said) => {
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

/**
 * Whether a page of this origin may connect. "same": the origin names the host the request was
 * sent to, and its port too when the Host header names one (a proxy in front may pass the host
 * name alone). A list adds the origins named in it.
 */
function originAllowed(origin, host, origins) {
  // One it does not name, such as "null" from a sandboxed page or a file, is not the same
  if (!URL.canParse(origin)) return false;
  const sent = new URL(origin);
  if (Array.isArray(origins) && origins.some((allowed) => URL.canParse(allowed) && new URL(allowed).origin === sent.origin)) return true;
  // The host asked for, with the origin's scheme for its default port
  const askedFor = sent.protocol + "//" + (host ?? "");
  if (host === undefined || !URL.canParse(askedFor)) return false;
  const asked = new URL(askedFor);
  return asked.hostname === sent.hostname && (!/:\d+$/.test(host) || asked.port === sent.port);
}

/** An upgrade refused: answered over plain HTTP, so that the client can tell why, and closed. */
function refuse(socket, { status, reason }) {
  if (!socket.writable) return socket.destroy();
  const body = Buffer.from(String(reason), "utf8");
  const head = "HTTP/1.1 " + status + " " + (STATUS_CODES[status] ?? "Refused") + "\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: " + body.length + "\r\n\r\n";
  socket.end(Buffer.concat([Buffer.from(head, "latin1"), body]));
}

/** Whether accept() named someone: an issuer and a subject, as strings that say something. */
function identified(identity) {
  return identity !== null && typeof(identity) === "object" && typeof(identity.issuer) === "string" && identity.issuer !== "" && typeof(identity.subject) === "string" && identity.subject !== "";
}
