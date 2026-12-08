# The WebSocket transport

*Specification, draft. Part of [Fountain](../README.md). It carries [the protocol](protocol.md) over WebSockets, which give what the protocol asks of a transport (section 3: T1 to T3). The server's side is `src/websocket.js`, published as `@liquefy/fountain/websocket`; the client's is `src/client/websocket.js`, published as `@liquefy/fountain/client/websocket`.*

---

# 1. The interface

```javascript
// The server, attached to an HTTP server, or on a port of its own ({ port: 8080 }):
import { serveWebSockets } from "@liquefy/fountain/websocket";
const sockets = serveWebSockets(fountain, { server: http, path: "/fountain" });
// Who may connect (WS6): allowedOrigins, allowedHosts, loopbackOnly.
serveWebSockets(fountain, { server: http, allowedOrigins: ["https://app.example.com"] });
// Signed in by a session cookie (WS7), from @liquefy/fountain/http:
serveWebSockets(fountain, { server: http, cookie: sessionCookie(fountain) });
await sockets.close();

// The client, in a browser or in Node 22 and later:
import { connectWebSocket } from "@liquefy/fountain/client/websocket";
const transport = connectWebSocket(store, "wss://example.com/fountain");
transport.status.state;   // "connecting", "open", "waiting", "reload" or "closed"
transport.close();
```

`transport.status` is observable: a user interface that shows whether it is connected reads it, and is updated as it changes. It also has `attempts`, the attempts to connect since the last that succeeded, which is one the server welcomed (an open socket that the server then closes, with `protocolError` say, counts as failed, so the wait before the next attempt still grows), and `closedWith`, the server's `reload` or `refused` message, if it sent one.

Attached to an HTTP server, the server's side takes the upgrades to its path only, and leaves others, such as a development server's own socket, to whoever else listens. It uses the `ws` package. The client's uses the environment's `WebSocket`, or one given as `{ WebSocket }`.

---

# 2. Rules

**WS1. One socket is one connection.** Each WebSocket the server accepts is a connection of the protocol (`fountain.connect`), and each message is one protocol message, as JSON text. A message that is binary, or not JSON, is answered with `protocolError`, and the connection is closed. A message larger than `maxMessage`, a megabyte by default, closes the socket. A socket with more than `maxBuffered` bytes sent and not yet taken, 64 megabytes by default, is dropped: a client that does not read is not buffered for without end. It resumes when it connects again (WS4).
*Verified by:* a test that sends text that is not JSON, and one with a limit of a few bytes.

**WS2. Closing goes both ways.** When the socket closes, the connection closes: its subscriptions end and its presence ends. When the server closes the connection, after `reload`, `refused` or `protocolError`, the socket is closed, after what was sent before it.
*Verified by:* the tests of a deploy and of a message that is not JSON.

**WS3. A silent socket is closed** (protocol T3). The server pings every socket each `heartbeat`, thirty seconds by default, and closes one that has not answered the last ping. Browsers answer pings by themselves. The client sends the protocol's `ping` each `heartbeat`, fifteen seconds by default, and takes the connection as lost when it has heard nothing for `timeout`, twice that. An attempt to connect that has not opened after `connectTimeout`, ten seconds by default, is given up, and the next attempt follows as after a lost connection (WS4). An attempt made while a server restarted could hang otherwise, neither opening nor closing, as it did with Node's WebSocket.
*Verified by:* a test with a socket that does not answer pings, one with a server that stops sending, and one with a server that takes connections and never answers the handshake.

**WS4. The client connects again.** When the connection is lost, the client store is told, and the transport connects again, after a wait that starts at `minDelay`, a quarter of a second, and doubles at each attempt, up to `maxDelay`, ten seconds, with some randomness, so that clients that lost a server together do not all return at once. The store then resumes (protocol section 11): its subscriptions, its pending transactions, and writes made while away. `transport.retry()` connects at once.
*Verified by:* a test where the server drops every socket, a client writes while away, and another client sees the write once both are back.

**WS5. A reload stops it.** After `reload`, the transport does not connect again: the application reloads, through the store's `onReload` ([code versions](code-versions.md)). After `refused` for a token that is no longer good, it connects again without the token, as an anonymous session. After any other `refused`, it stops.
*Verified by:* a test that deploys new code while a client is connected.

---

**WS6. Who may connect is checked before the socket opens.** An upgrade that is refused is answered with HTTP 403, and no connection is made.
- `allowedOrigins`: the origins whose pages may connect, as a list (`["https://app.example.com"]`, compared as the browser writes an origin) or a function `(origin, request) => boolean`. A page elsewhere that a user's browser was sent to would otherwise connect with the user's own reach. A client that is not a browser sends no Origin, and is not asked: the check keeps out other sites' pages, not other programs.
- `allowedHosts`: the names the server may be reached by, in the Host header, as a list (`["localhost", "app.example.com"]`, without ports) or a function `(host, request) => boolean`. It keeps out DNS rebinding, where a name of an attacker's resolves to the server's own address.
- `loopbackOnly`: a connection must come in over loopback, and both lists default to loopback names (`localhost`, names under `.localhost`, `127.0.0.1`, `[::1]`). It is on when the Fountain has a local user (user-model.md N6), and off otherwise. On a port of its own it then listens on `127.0.0.1` (or on `host`). Attached to an HTTP server that listens beyond loopback, it says so through the Fountain's `onError`, and refuses every connection from elsewhere. `loopbackOnly: false` is the application's decision that the local user may be reached from other machines.

Without any of them, any page may connect, as before.
*Verified by:* tests of pages of other origins and of a Host name that is not loopback, with a local user; of the two lists without one; of a server that listens everywhere, reached by an address that is not loopback; and of `loopbackOnly: false`.

**WS7. A socket may be signed in by a cookie.** With `cookie`, a session cookie (`sessionCookie`, [the user model](user-model.md) A7), the token in the cookie of a socket's upgrade signs it in when its hello has none. A cookie whose sign-in has ended opens an anonymous socket, not a refused one.
*Verified by:* the tests of the user model's A7.

---

# 3. Not done

- **Limits** on the server: how many sockets a client may open, and how many messages it may send.
- **Compression** of messages (`permessage-deflate`).
- **Back pressure.** A client that reads slowly is sent everything, and the server buffers it.
