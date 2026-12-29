# The WebSocket transport

*Specification, draft. Part of [Fountain](../README.md). It carries [the protocol](protocol.md) over WebSockets, which give what the protocol asks of a transport (section 3: T1 to T3). The server's side is `src/websocket.js`, published as `@liquefy/fountain/websocket`; the client's is `src/client/websocket.js`, published as `@liquefy/fountain/client/websocket`.*

---

# 1. The interface

```javascript
// The server, attached to an HTTP server, or on a port of its own ({ port: 8080 }):
import { serveWebSockets } from "@liquefy/fountain/websocket";
const sockets = serveWebSockets(fountain, { server: http, path: "/fountain" });
// Who may connect (WS6): pages of its own origin, and allowedOrigins, allowedHosts, loopbackOnly.
serveWebSockets(fountain, { server: http, allowedOrigins: ["https://app.example.com"] });
// Signed in by a session cookie (WS7), from @liquefy/fountain/http:
serveWebSockets(fountain, { server: http, cookie: sessionCookie(fountain) });
// The application's say on each upgrade, and who it verified the client to be (WS8):
serveWebSockets(fountain, { server: http, accept: async (request) => {
  const person = await intranet.whoseCookie(request.headers.cookie);
  return person ? { identity: { issuer: "intranet", subject: person.id, claims: person } } : { status: 401, reason: "Sign in first." };
} });
await sockets.close();

// The client, in a browser or in Node 22 and later:
import { connectWebSocket } from "@liquefy/fountain/client/websocket";
const transport = connectWebSocket(store, "wss://example.com/fountain");
transport.status.state;   // "connecting", "open", "waiting", "reload" or "closed"
transport.close();
```

`transport.status` is observable: a user interface that shows whether it is connected reads it, and is updated as it changes. It also has `attempts`, the attempts to connect since the last that succeeded, which is one the server welcomed (`state` is "open" only then: an open socket that the server then closes, with `protocolError` say, counts as failed, so the wait before the next attempt still grows), `closedWith`, the server's `reload` or `refused` message, if it sent one, and `closeCode`, the code the last socket closed with (1009 for a message over the server's limit), or null.

Attached to an HTTP server, the server's side takes the upgrades to its path only, and leaves others, such as a development server's own socket, to whoever else listens. It uses the `ws` package. The client's uses the environment's `WebSocket`, or one given as `{ WebSocket }`.

---

# 2. Rules

**WS1. One socket is one connection.** Each WebSocket the server accepts is a connection of the protocol (`fountain.connect`), and each message is one protocol message, as JSON text. A message that is binary, or not JSON, is answered with `protocolError`, and the connection is closed. A message larger than `maxMessage`, a megabyte by default, closes the socket, and is said through the Fountain's `onError`. A socket with more than `maxBuffered` bytes sent and not yet taken, 64 megabytes by default, is dropped: a client that does not read is not buffered for without end. It resumes when it connects again (WS4).
*Verified by:* a test that sends text that is not JSON, and one with a limit of a few bytes.

**WS2. Closing goes both ways.** When the socket closes, the connection closes: its subscriptions end and its presence ends. When the server closes the connection, after `reload`, `refused` or `protocolError`, the socket is closed, after what was sent before it.
*Verified by:* the tests of a deploy and of a message that is not JSON.

**WS3. A silent socket is closed** (protocol T3). The server pings every socket each `heartbeat`, thirty seconds by default, and closes one it has not heard since: neither an answer to the ping nor any message. Browsers answer pings by themselves, but only once they have taken what was sent before the ping: a page that is sent much (one that connects again holding a hundred thousand objects) answered later than a heartbeat, and was closed every time, in a loop; its own pings came meanwhile, and count. The client sends the protocol's `ping` each `heartbeat`, fifteen seconds by default, and takes the connection as lost when two of them have gone unanswered, the first for `timeout`, twice that. Not when it has merely heard nothing for so long: a browser lets a hidden tab's timers come once a minute, and the last answer was then always too old. When the page is shown again, brought back from the browser's cache, or back on a network, it asks at once (`transport.check()`, and `wake`, which says when): a ping not answered within `checkTimeout`, ten seconds, and the connection is lost; and one that waits to connect again does so then. An attempt to connect that has not opened after `connectTimeout`, ten seconds by default, is given up, and the next attempt follows as after a lost connection (WS4). An attempt made while a server restarted could hang otherwise, neither opening nor closing, as it did with Node's WebSocket.
*Verified by:* a test with a socket that does not answer pings, one with a socket that does not answer them but sends its own, one with a server that stops sending, and one with a server that takes connections and never answers the handshake.

**WS4. The client connects again.** When the connection is lost, the client store is told, and the transport connects again, after a wait that starts at `minDelay`, a quarter of a second, and doubles at each attempt, up to `maxDelay`, ten seconds, with some randomness, so that clients that lost a server together do not all return at once. The store then resumes (protocol section 11): its subscriptions, its pending transactions, and writes made while away. `transport.retry()` connects at once, and `transport.check()` does if it is waiting.
*Verified by:* a test where the server drops every socket, a client writes while away, and another client sees the write once both are back.

**WS5. A reload stops it.** After `reload`, the transport does not connect again: the application reloads, through the store's `onReload` ([code versions](code-versions.md)). After `refused` for a token that is no longer good, it connects again without the token, as an anonymous session. After any other `refused`, it stops.
*Verified by:* a test that deploys new code while a client is connected.

---

**WS6. Who may connect is checked before the socket opens.** A browser does not keep a page from opening a WebSocket to another site, and sends its cookies with it. So the server checks each upgrade before it accepts it, both on a port of its own and attached to an HTTP server. An upgrade that is refused is answered over plain HTTP, 403 with the reason as its text, and no connection is made.
- **The page's origin.** By default, a page of the server's own origin may connect, and no other: its origin names the host the request was sent to, and its port too when the `Host` header names one, since a proxy in front may pass the host name alone. An `Origin` of `null`, from a sandboxed page or a file, is refused. A client that is not a browser sends no Origin, and is not asked: the check keeps out other sites' pages, not other programs.
- `allowedOrigins`: more origins whose pages may connect, as a list (`["https://app.example.com"]`, compared as the browser writes an origin), or a function `(origin, request) => boolean` that decides alone. `false` lets any page connect. Anything else is refused as `serveWebSockets` is called. A page served from another origin, such as a development server on a port of its own, is listed.
- `allowedHosts`: the names the server may be reached by, in the Host header, as a list (`["localhost", "app.example.com"]`, without ports) or a function `(host, request) => boolean`. It keeps out DNS rebinding, where a name of an attacker's resolves to the server's own address.
- `loopbackOnly`: a connection must come in over loopback, and both lists default to loopback names (`localhost`, names under `.localhost`, `127.0.0.1`, `[::1]`). It is on when the Fountain has a local user (user-model.md N6), and off otherwise. On a port of its own it then listens on `127.0.0.1` (or on `host`). Attached to an HTTP server that listens beyond loopback, it says so through the Fountain's `onError`, and refuses every connection from elsewhere. `loopbackOnly: false` is the application's decision that the local user may be reached from other machines.

*Verified by:* tests of pages of other origins and of a Host name that is not loopback, with a local user; of the two lists without one; of a server that listens everywhere, reached by an address that is not loopback; and of `loopbackOnly: false`; and, both on a port of its own and attached to an HTTP server: of another site, the same host on another port, an `Origin` of `null`, a listed origin, `allowedOrigins: false`, a `Host` without a port, and no `Origin`.

**WS7. A socket may be signed in by a cookie.** With `cookie`, a session cookie (`sessionCookie`, [the user model](user-model.md) A7), the token in the cookie of a socket's upgrade signs it in when its hello has none. A cookie whose sign-in has ended opens an anonymous socket, not a refused one.
*Verified by:* the tests of the user model's A7.

**WS8. The application may decide on an upgrade, and say who the client is.** `accept(request)`, if given, is asked about each upgrade that WS6 let through, and may return a promise. `true` admits it. `false` refuses it with 403. `{ status, reason }` refuses it with that status and that text. `{ identity: { issuer, subject, claims } }` admits it as a client whose identity the application verified, such as by another system's cookie, or a header a proxy in front sets: its session is signed in as that identity's user, found as `signInWith` finds it, made by `externalUser(issuer, claims)` the first time, and asked about by `admit` each time (`fountain.sessionForIdentity`, [the user model](user-model.md) A3, A5). No token is issued, as each connection is verified again, and a token the client sends is not asked about. When no user is made or admitted for the identity, the connection is refused with `refused`, reason `identity`. An identity without a string issuer and subject refuses the upgrade with 500, reported to `onError`, and so does an `accept` that throws or rejects.
*Verified by:* tests, in both modes, of `accept` returning `false`, `{ status: 401, reason }`, or after a wait; of an `accept` that fails; of one not asked about another site's page; and of a connection admitted that then carries the protocol; and of an identity: the session signed in as its user, made the first time; one user for every connection of one identity; the connection refused when no user is made, and when `admit` refuses; a token of another user not asked about; and an identity without an issuer or subject.

**WS9. A socket's messages are a person's.** A connection is of the priority class `interactive`, unless `priority` says another: a class, or a function of the upgrade's request that gives one ([scheduling](scheduling.md), SC1).

---

# 3. Not done

- **Limits** on the server: how many sockets a client may open, and how many messages it may send.
- **Compression** of messages (`permessage-deflate`).
- **Back pressure.** A client that reads slowly is sent everything, and the server buffers it, up to `maxBuffered` (WS1).
