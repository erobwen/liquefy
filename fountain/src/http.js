/**
 * A Fountain's sign-in over HTTP: an HttpOnly cookie that holds a browser's token, shared by all
 * its tabs, and the authorizing of plain HTTP requests, such as uploads and downloads, by the
 * same sign-in. Specified in documents/user-model.md, section 4 (A7, A8).
 *
 *   import { sessionCookie, authenticate } from "@liquefy/fountain/http";
 *
 *   const cookie = sessionCookie(fountain, { name: "app_session", secure: true });
 *   const http = createServer((req, res) => {
 *     if (cookie.handle(req, res)) return;               // POST and DELETE at /fountain/session
 *     const user = authenticate(fountain, req, { cookie });   // from the cookie, or a Bearer header
 *     if (user === null) { res.statusCode = 401; return res.end(); }
 *     ...
 *   });
 *   serveWebSockets(fountain, { server: http, cookie });       // a socket opens signed in by the cookie
 *
 * In the browser, after signing in, `rememberSignIn(token)` from
 * `@liquefy/fountain/client/websocket` gives the token to the server, which puts it in the
 * cookie, and the page keeps no token itself.
 *
 * And the bytes of blobs (Deepwell's `Blob`), which a selection does not deliver:
 *
 *   import { serveBlobs } from "@liquefy/fountain/http";
 *
 *   const blobs = serveBlobs(fountain, { cookie });
 *   ... if (blobs.handle(req, res)) return;            // GET at /fountain/blob/<identity>/<hash>
 *
 * A client store gives the URL of a blob it holds (`store.blobUrl(blob)`).
 */

import { Blob } from "@liquefy/deepwell/blobs";

/** The cookies of a request, by name. */
export function cookiesOf(request) {
  const cookies = new Map();
  const header = request && request.headers ? request.headers.cookie : undefined;
  if (typeof(header) !== "string") return cookies;
  for (const part of header.split(";")) {
    const at = part.indexOf("=");
    if (at === -1) continue;
    const name = part.slice(0, at).trim();
    let value = part.slice(at + 1).trim();
    if (value.startsWith("\"") && value.endsWith("\"")) value = value.slice(1, -1);
    try {
      value = decodeURIComponent(value);
    } catch (error) {
      continue;
    }
    if (!cookies.has(name)) cookies.set(name, value);
  }
  return cookies;
}

/** The token of an `Authorization: Bearer` header, or null. */
function bearerOf(request) {
  const header = request && request.headers ? request.headers.authorization : undefined;
  if (typeof(header) !== "string") return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match === null ? null : match[1];
}

/**
 * The user a request is signed in as: by the token of an `Authorization: Bearer` header, or of
 * the session cookie, if `cookie` is given. Null if it has none, or its token is unknown, has
 * expired, or is a disabled user's. With sliding tokens, the request counts as a use.
 */
export function authenticate(fountain, request, { cookie = null } = {}) {
  const token = bearerOf(request) ?? (cookie !== null ? cookie.tokenOf(request) : null);
  return token === null ? null : fountain.userOfToken(token);
}

/**
 * The session cookie of a Fountain: where a browser keeps its token, HttpOnly, so that no
 * script of the page reads it, and shared by all the browser's tabs.
 *
 * - `name`: the cookie's name ("fountain_session").
 * - `path`: where `handle` answers: POST with a token as the body sets the cookie, DELETE clears
 *   it and ends the sign-in ("/fountain/session").
 * - `secure`: whether the cookie is sent over HTTPS only: true (the default), false, or "auto",
 *   which is true for a request that came over HTTPS, and needs `trustProxy`.
 * - `trustProxy`: the server is behind a proxy that sets X-Forwarded-Proto, and the header is to
 *   be believed. Any client can send it, so it is not believed otherwise.
 * - `sameSite`: "Strict" (the default) or "Lax". The cookie is not sent with requests from other
 *   sites' pages, a WebSocket opened by them included.
 * - `allowedOrigins`: the origins whose pages may set and clear it: a list, or a function
 *   `(origin, request) => boolean`. By default, a page of the origin the request was sent to.
 */
export function sessionCookie(fountain, { name = "fountain_session", path = "/fountain/session", secure = true, trustProxy = false, sameSite = "Strict", allowedOrigins = null } = {}) {
  if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error("sessionCookie(): a cookie's name is letters, digits, \"_\" and \"-\".");
  if (secure === "auto" && !trustProxy) throw new Error("sessionCookie(): secure: \"auto\" reads X-Forwarded-Proto, which any client can send: give trustProxy: true, behind a proxy that sets it, or secure: true or false.");
  if (secure !== true && secure !== false && secure !== "auto") throw new Error("sessionCookie(): secure is true, false or \"auto\".");
  if (sameSite !== "Strict" && sameSite !== "Lax") throw new Error("sessionCookie(): sameSite is \"Strict\" or \"Lax\".");
  const allowed = Array.isArray(allowedOrigins) ? new Set(allowedOrigins.map((origin) => new URL(origin).origin)) : null;

  const isSecure = (request) => {
    if (secure !== "auto") return secure;
    const forwarded = request.headers["x-forwarded-proto"];
    if (typeof(forwarded) === "string") return forwarded.split(",")[0].trim().toLowerCase() === "https";
    return request.socket !== undefined && request.socket.encrypted === true;
  };
  const originAllowed = (request) => {
    const origin = request.headers.origin;
    if (origin === undefined) return true; // not a page of a browser: it has no cookie to be tricked with
    if (typeof(allowedOrigins) === "function") return allowedOrigins(origin, request) === true;
    let parsed;
    try {
      parsed = new URL(origin).origin;
    } catch (error) {
      return false;
    }
    if (allowed !== null) return allowed.has(parsed);
    return new URL(parsed).host === request.headers.host;
  };
  const header = (request, value, maxAge) => [
    name + "=" + encodeURIComponent(value),
    "Path=/",
    "HttpOnly",
    "SameSite=" + sameSite,
    "Max-Age=" + maxAge,
    ...(isSecure(request) ? ["Secure"] : []),
  ].join("; ");
  const answer = (response, status, cookieHeader = null) => {
    response.statusCode = status;
    if (cookieHeader !== null) response.setHeader("Set-Cookie", cookieHeader);
    response.setHeader("Cache-Control", "no-store");
    response.end();
  };

  return {
    name,
    path,
    /** The token in a request's cookie, or null. */
    tokenOf(request) {
      const value = cookiesOf(request).get(name);
      return typeof(value) === "string" && value !== "" ? value : null;
    },
    /**
     * Answers a request to `path`, and returns true; returns false for any other, which the
     * application answers. POST, with a token that is good as the body, sets the cookie; DELETE
     * clears it, and ends the sign-in it held, in every tab.
     */
    handle(request, response) {
      let pathname;
      try {
        pathname = new URL(request.url, "http://localhost").pathname;
      } catch (error) {
        return false;
      }
      if (pathname !== path) return false;
      if (!originAllowed(request)) {
        answer(response, 403);
        return true;
      }
      if (request.method === "DELETE") {
        const token = this.tokenOf(request);
        if (token !== null) fountain.endToken(token);
        answer(response, 204, header(request, "", 0));
        return true;
      }
      if (request.method !== "POST") {
        response.setHeader("Allow", "POST, DELETE");
        answer(response, 405);
        return true;
      }
      let body = "";
      let tooLong = false;
      request.setEncoding("utf8");
      request.on("data", (chunk) => {
        body += chunk;
        if (body.length > 1024) {
          tooLong = true;
          request.destroy();
        }
      });
      request.on("end", () => {
        if (tooLong) return;
        const token = body.trim();
        if (fountain.userOfToken(token) === null) return answer(response, 401);
        // A sliding token lives as long as it is used: the cookie as long as browsers keep one.
        const maxAge = fountain.slidingTokens ? 400 * 24 * 60 * 60 : Math.floor(fountain.tokenLifetime / 1000);
        answer(response, 204, header(request, token, maxAge));
      });
      return true;
    },
  };
}

/** The identity and the hash a request for a blob names, under `path`, or null if it is not one. */
function blobNamedBy(request, path) {
  let pathname;
  try {
    pathname = new URL(request.url, "http://localhost").pathname;
  } catch (error) {
    return null;
  }
  if (!pathname.startsWith(path + "/")) return null;
  const match = /^([A-Za-z0-9]+)\/([0-9a-f]{64})$/.exec(pathname.slice(path.length + 1));
  return match === null ? { id: null, hash: null } : { id: match[1], hash: match[2] };
}

/** Whether a request has the content its `If-None-Match` names already. */
function hasAlready(request, etag) {
  const header = request.headers["if-none-match"];
  if (typeof(header) !== "string") return false;
  return header.split(",").some((tag) => tag.trim().replace(/^W\//, "") === etag);
}

/**
 * Serves the bytes of blobs over HTTP, to whoever may read them.
 *
 * A blob's fields reach a client with a selection; its bytes are asked for here, by the URL
 * `store.blobUrl(blob)` gives: `<path>/<identity>/<hash>`. The request is authorized by its
 * sign-in, the session cookie or a Bearer header, as `authenticate` does (with a local user,
 * a request without one is that user's), and the blob is served if that user may read it:
 * what `canRead` of the blob's class says, as for any object (`fountain.userMayRead`).
 *
 * A blob never changes, and its URL names its content by its hash, so the answer is cached for
 * good: `Cache-Control: private, max-age=<maxAge>, immutable`. A browser that has seen a blob
 * does not ask for it again. Two things follow. A user who has fetched a blob keeps it after
 * the right to read it is taken away, as with anything a client has been sent. And nothing
 * else must be served under these URLs.
 *
 * - `cookie`: the session cookie (`sessionCookie`), for requests of a browser's pages.
 * - `path`: where it answers ("/fountain/blob"): give the client store the same (`blobs`).
 * - `maxAge`: for how long a browser keeps a blob, in seconds (a year).
 *
 * Returns `{ path, handle(request, response) }`: `handle` answers a request under `path`, and
 * returns true; it returns false for any other, which the application answers. It answers 401
 * without a sign-in, 403 to a user who may not read the blob, and 404 for what is no blob, is
 * gone, or has another hash.
 */
export function serveBlobs(fountain, { cookie = null, path = "/fountain/blob", maxAge = 365 * 24 * 60 * 60 } = {}) {
  if (typeof(path) !== "string" || !path.startsWith("/") || path.endsWith("/")) throw new Error("serveBlobs(): path begins with \"/\" and does not end with one.");

  /** Ends a request with a status and no content, never cached. */
  const refuse = (response, status) => {
    response.statusCode = status;
    response.setHeader("Cache-Control", "no-store");
    response.end();
  };
  /** The user of a request: its sign-in's, or the local user where every connection is that user. */
  const userOf = (request) => {
    const user = authenticate(fountain, request, { cookie });
    if (user !== null) return user;
    return fountain.localUser && !fountain.localUser.disabled ? fountain.localUser : null;
  };
  /** The blob a request names, if `user` may read it: `{ blob }`, or `{ status }` to refuse with. */
  const find = (user, named) => {
    const object = named.id === null ? null : fountain.objectFor(named.id);
    const blob = object instanceof Blob && object.hash === named.hash ? object : null;
    // Without a sign-in, nothing is said of what exists.
    if (blob === null) return { status: user === null ? 401 : 404 };
    let allowed = false;
    try {
      allowed = fountain.userMayRead(user, blob);
    } catch (error) {
      fountain.onError(error, { what: "canRead" });
      return { status: 500 };
    }
    return allowed ? { blob } : { status: user === null ? 401 : 403 };
  };

  return {
    path,
    handle(request, response) {
      // Is it a request for a blob, and one this answers?
      const named = blobNamedBy(request, path);
      if (named === null) return false;
      if (request.method !== "GET" && request.method !== "HEAD") {
        response.setHeader("Allow", "GET, HEAD");
        refuse(response, 405);
        return true;
      }
      // Who asks, and may they read it?
      const found = find(userOf(request), named);
      if (found.blob === undefined) {
        refuse(response, found.status);
        return true;
      }
      // It never changes: whoever has it keeps it
      const etag = "\"" + found.blob.hash + "\"";
      response.setHeader("ETag", etag);
      response.setHeader("Cache-Control", "private, max-age=" + maxAge + ", immutable");
      if (hasAlready(request, etag)) {
        response.statusCode = 304;
        response.end();
        return true;
      }
      // The bytes, as what the blob says they are and nothing a browser guesses
      const bytes = found.blob.bytes();
      if (bytes === null) {
        refuse(response, 404);
        return true;
      }
      response.statusCode = 200;
      response.setHeader("Content-Type", found.blob.type);
      response.setHeader("Content-Length", bytes.length);
      response.setHeader("X-Content-Type-Options", "nosniff");
      response.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
      response.end(request.method === "HEAD" ? undefined : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length));
      return true;
    },
  };
}
