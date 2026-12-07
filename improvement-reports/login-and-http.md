# Login through another system, and HTTP requests

## What the studio needs

The studio runs in two ways:

1. **On a developer's own machine:** no login at all. Only this machine reaches it (it listens on 127.0.0.1), and
   whoever opens the page is the one local user.
2. **On a shared server:** people log in with their **webarch account**, and only webarch superadmins get in (or any
   active account: the setting `login_for`).

How the shared-server login works today (`wastudio/login.py`):

- The browser sends the name and password straight to webarch over HTTPS (`POST <webarch>/api/spokenwords/v1/sessions`),
  never to the studio, which may be plain HTTP. Webarch answers with an **opaque token, not a JWT**.
- The browser hands that token to the studio. The studio asks webarch whose it is, either by an HTTPS call
  (`GET .../sessions/<token>`) or, if the site can't be reached, by running `lib/login.php` against webarch's
  database. Both are **asynchronous** and take 50 ms to 2 s.
- Whoever may get in gets a session of the studio's own, in an **HttpOnly cookie** that lasts **12 hours after it was
  last used** (sliding).
- The studio also serves **plain HTTP**, not just API calls: uploads (raw request bodies of hundreds of MB), file
  downloads, cover images, and the page's warning log. Each must be authorized by the same session as the
  WebSocket.

## What liquefy does today

- `signInWith(issuer, accessToken)` (`fountain/src/index.js:252-266`) calls `identityProviders[issuer](accessToken)`
  and uses the result at once: **the provider must be synchronous**. A provider that asks another server
  over the network can't be one.
- Every session method runs synchronously in one transaction (`index.js:1854-1876`; `protocol.js:642-650`), and the
  guide forbids waiting on the network inside one (`documents/full-stack-guide.md:75`). Only the three built-in
  password methods get an asynchronous prepare step (`preparesCall`, `index.js:~1904`). An app method can't have one.
- The only way to sign a session in from an app method is the undocumented `fountain.bind(session, account)`
  (`:1798-1812`). It still can't wait for webarch.
- Tokens have a fixed expiry (`tokenLifetime`, 30 days by default). `resume` doesn't extend it. Expired tokens are
  deleted only when presented.
- No cookies. The token travels in the protocol's `hello`, and the example apps keep it in `sessionStorage`, where
  any script on the page can read it.
- Nothing authorizes a plain HTTP request by a session. Whitepaper 8.17 (blobs over HTTP) is not built.
- A connection without a token is anonymous: `user === null`. There is no "everyone is the local user" mode.

## Proposal

### 1. Identity providers may be asynchronous

```js
createFountain({
  identityProviders: {
    webarch: async (accessToken) => {                    // run outside any transaction
      const who = await askWebarch(accessToken);          // HTTPS, or lib/login.php
      if (!who.ok) return null;                           // refused: signInWith answers null
      return { subject: who.username, claims: { name: who.name, superadmin: who.superadmin } };
    },
  },
  externalUser: (issuer, claims) => mayEnter(claims) ? { name: claims.name } : null,
});
```

Like `preparesCall` for passwords: the provider is awaited first, then the lookup, user creation and `bind` run in
one transaction. A synchronous provider keeps working unchanged.

### 2. Claims checked again: may this user still get in?

Being a superadmin can be taken away in webarch. So:

- `identityProviders` may return `claims` every time, not only on the first sign-in;
- a hook `admit(user, issuer, claims)` decides on each sign-in. Returning false disables or refuses the user.

That keeps "who may enter" in one place, rather than only at user creation (`externalUser`).

### 3. Token lifetime: sliding, and swept

```js
createFountain({ tokenLifetime: 12 * 3600e3, slidingTokens: true })
```

`resume` and every message move the expiry forward (written at most once a minute, say). A background step of
`startWork` deletes expired tokens.

### 4. HTTP: a cookie, and authorizing a request

```js
import { sessionCookie, authenticate } from "@liquefy/fountain/http";

// The token can be kept in an HttpOnly cookie instead of sessionStorage:
serveWebSockets(fountain, { server, path: "/fountain", cookie: { name: "wastudio_session", secure: "auto" } });
// On "auto", Secure is set behind HTTPS (X-Forwarded-Proto) and not on plain HTTP.

// Any plain HTTP route, authorized by the same session:
http.on("request", (req, res) => {
  const user = authenticate(fountain, req);   // from the cookie or an Authorization: Bearer header; null if none or expired
  if (!user) return refuse(res, 401);
  ...
});
```

The WebSocket client then needs no token in JavaScript: the browser sends the cookie with the upgrade request. Keep
the token-in-`hello` path for workers and non-browser clients.

It also gives **one sign-in per browser, shared by all of a user's tabs**. With the token in `sessionStorage`, as the
example apps keep it, every new tab is signed out and must sign in again. The studio's users routinely work in
several tabs (an item in one, a batch run in another). Signing out in one tab should end the sign-in in all of them:
`signOut` forgets the token, and the other tabs' sessions are unbound and told so (a `refused/token` they already
handle).

### 5. A trusted local mode

```js
createFountain({ localUser: { name: "local" } })   // every connection is signed in as this user
```

The studio's own-machine mode. `canRead`/`canWrite` and session methods then see a real user and are the same code
in both modes, instead of every rule also having to allow `user === null`. Combine it with listening on 127.0.0.1;
the studio already refuses other hosts' Origins and DNS rebinding, which should move into `serveWebSockets` (an
`allowedOrigins` option) too.

### 6. Smaller items

- Document `bind` or replace it with `fountain.signInAs(session, user)`, for server code that has done its own check.
- Add an admin password reset (`fountain.setPassword(user, password)`), not an assignment to `account.password`.
- `enable(user)` writes outside `well.atomic` (`index.js:1620`).

## How the studio will use it

- **Phase 2:** `localUser`, so there is no login on one's own machine.
- **Phase 7 (shared servers):**
  - an async `webarch` identity provider, with `admit` checking `login_for`;
  - a sliding 12-hour lifetime;
  - the HttpOnly cookie;
  - `authenticate` on the upload, download and cover routes.
- The webarch password still never reaches the studio.

## Tests that would show it done

- An async provider that takes 500 ms: other sessions' calls are answered meanwhile, then the session is signed in.
- A provider that returns null, and one that throws: both refuse without a half-made user.
- `admit` returning false on a second sign-in disables the user, and their live sessions end.
- A sliding token used every 10 minutes lives past `tokenLifetime`, and an unused one expires and is swept.
- `authenticate`:
  - a cookie works;
  - a bearer header works;
  - an expired token returns null;
  - a disabled user returns null.
- With `localUser`, a connection without a token is that user, and `canWrite(user)` sees it.
- Two tabs on one cookie are the same user, each with a session of its own. Signing out in one ends the other's.
