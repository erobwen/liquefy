# The WebSocket transport

*Specification, draft. Part of [Fountain](../README.md). It carries [the protocol](protocol.md) over WebSockets, which give what the protocol asks of a transport (section 3: T1 to T3). The server's side is `src/websocket.js`, published as `@liquefy/fountain/websocket`; the client's is `src/client/websocket.js`, published as `@liquefy/fountain/client/websocket`.*

---

# 1. The interface

```javascript
// The server, attached to an HTTP server, or on a port of its own ({ port: 8080 }):
import { serveWebSockets } from "@liquefy/fountain/websocket";
const sockets = serveWebSockets(fountain, { server: http, path: "/fountain" });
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

**WS6. An upgrade is admitted before it becomes a connection.** A browser does not keep a page from opening a WebSocket to another site, and sends its cookies with it, so the server checks each upgrade before it accepts it, both when it listens on a port of its own and when it is attached to an HTTP server. First its `Origin` header. By default (`origins: "same"`), the origin must name the host the request was sent to, and its port too when the `Host` header names one: a proxy in front may pass the host name alone. A list, `origins: ["https://app.example"]`, adds the origins named in it. `origins: false` turns the check off. Any other value is reported to `onError`, and the same-origin check is made. An upgrade without an `Origin` was not sent by a browser, for example by a worker or a script, so it is let through to the next check. An `Origin` of `null` is refused. Then the application's `accept(request)`, if it gave one, which may return a promise: `true` admits the upgrade. `false` refuses it with 403. `{ status, reason }` refuses it with that status and that text. `{ identity: { issuer, subject, claims } }` admits it as a client whose identity the application verified, such as by a cookie: its session is signed in as that identity's user, found as `signInWith` finds it, or made by `externalUser(issuer, claims)` the first time (`fountain.sessionForIdentity`). No token is issued, as each connection is verified again, and a token the client sends is not asked about. When no user is made for the identity, the connection is refused with `refused`, reason `identity`. An identity without a string issuer and subject refuses the upgrade with 500, reported to `onError`. An `accept` that throws or rejects refuses it with 500, reported to the fountain's `onError`. A refusal is answered over plain HTTP with the status and the reason as a text body, the socket is closed, and no connection is made. `accept` is asked only about upgrades whose origin passed.
*Verified by:* the tests of the upgrade gate, in both modes: another site, the same host on another port, an `Origin` of `null`, a listed origin, a `Host` without a port, no `Origin`, `accept` returning `false`, `{ status: 401, reason }`, or after a wait, an `accept` that fails, and a connection admitted that then carries the protocol; and an identity: the session signed in as its user, made the first time, one user for every connection of one identity, the connection refused when no user is made, a token of another user not asked about, and an identity without an issuer or subject.

---

# 3. Not done

- **Limits** on the server: how many sockets a client may open, and how many messages it may send. Which origins may connect, and who, is checked (WS6).
- **Compression** of messages (`permessage-deflate`).
- **Back pressure.** A client that reads slowly is sent everything, and the server buffers it.
