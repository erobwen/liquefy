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
 */

import { WebSocketServer, WebSocket } from "ws";

export function serveWebSockets(fountain, { server, port, path = "/fountain", heartbeat = 30000, maxMessage = 1 << 20, maxBuffered = 64 << 20 } = {}) {
  if (server === undefined && port === undefined) throw new Error("serveWebSockets() takes an HTTP server to attach to, { server }, or a port, { port }.");
  // Attached to an HTTP server, it takes the upgrades to its path only, and leaves the rest to
  // whoever else listens, such as a development server's own socket.
  const sockets = server !== undefined ? new WebSocketServer({ noServer: true, maxPayload: maxMessage }) : new WebSocketServer({ port, path, maxPayload: maxMessage });
  const upgrade = (request, socket, head) => {
    if (new URL(request.url, "http://localhost").pathname !== path) return;
    sockets.handleUpgrade(request, socket, head, (accepted) => sockets.emit("connection", accepted, request));
  };
  if (server !== undefined) server.on("upgrade", upgrade);
  const alive = new WeakMap(); // socket → whether it answered the last ping

  sockets.on("connection", (socket) => {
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
    }, { text: true });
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
