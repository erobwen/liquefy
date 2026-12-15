/**
 * The inspector standing alone: a server of its own on an application's database, for when the
 * application is not running, or has no Inspect page. It opens the database, makes a Fountain
 * whose sessions may inspect, and serves the inspector's page.
 *
 *   const server = await startInspector({ db: "data/db", classes: ["server.js"] });
 *   // http://127.0.0.1:5200, signed in as the database's super user
 *   await server.close();
 *
 * Or from the command line: `liquefy-inspector --db data/db --classes server.js`.
 *
 * Options:
 *
 *   db        the directory of the LMDB database: required.
 *   classes   modules that define the application's classes: each is imported, which registers
 *             what it registers when imported, as an application's server module does; one that
 *             exports `defineClasses({ Synchronized, synchronized, Index })` has the classes it
 *             returns registered too. Every stored record is read once at the start, and a class
 *             of them that is still not registered is given a stand-in: a class of that name
 *             and its stored version, with none of the application's methods, so that its
 *             objects can be loaded, shown and edited field by field. What the class would do
 *             is not done: an index of a stand-in class does not file, and a stand-in releases
 *             nothing (see `work`).
 *   files     the directory of the application's file root, for what objects own on disk.
 *   work      whether to collect and release in the background, as the application does. Off
 *             by default; and not started while a class has a stand-in, since an object of one
 *             that owns something outside the database would be collected without releasing it.
 *   superUser { name, password } for a new database; an existing one has its own. For a new
 *             one without it, "admin" with a password made here, which is logged.
 *   port, host  where to listen: 5200 on 127.0.0.1 by default. 0 for any free port.
 *   dev       serve the page from its sources with Vite, which must be installed; by default
 *             only when there is no build of it in standalone/dist (`npm run build`).
 *
 * It is for an application that is stopped: a database is opened by one process at a time, and
 * opening one that a running application has open is refused (Aquifer's lock). Against a
 * running application, the inspector is mounted in its server.
 */

import { createServer } from "node:http";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, dirname, extname, resolve, normalize, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { randomBytes } from "node:crypto";
import { LmdbStore } from "@liquefy/aquifer/lmdb";
import { open, registerClasses, Synchronized, synchronized, Index, model } from "@liquefy/deepwell";
import { fileRoot } from "@liquefy/deepwell/files";
import "@liquefy/deepwell/blobs";
import { createFountain, Session } from "@liquefy/fountain";
import { serveWebSockets } from "@liquefy/fountain/websocket";
import { inspectable, mountInspector } from "../src/server.js";
import { CODE } from "./code.js";

const here = dirname(fileURLToPath(import.meta.url));
const built = join(here, "dist");

/** A session that may inspect when signed in as the super user, as inspectable sessions may. */
class InspectorSession extends inspectable(Session) {}

const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".json": "application/json", ".map": "application/json",
};

function isRegistered(name) {
  try {
    return model.findClass(name) !== undefined;
  } catch (error) {
    return false;
  }
}

/** Imports the modules of the application's classes, and registers what they define and do not register themselves. */
export async function loadClasses(modules, log = () => {}) {
  for (const path of modules) {
    const module = await import(pathToFileURL(resolve(path)).href);
    if (typeof(module.defineClasses) !== "function") continue;
    const made = module.defineClasses({ Synchronized, synchronized, Index });
    const fresh = Object.fromEntries(Object.entries(made || {}).filter(([name]) => !isRegistered(name)));
    if (Object.keys(fresh).length > 0) registerClasses(fresh);
    log("registered " + Object.keys(fresh).length + " classes defined by " + path);
  }
}

/**
 * The classes of the stored records that are not registered here: name → { count, version },
 * with the highest version stored. Every record is read.
 */
export function missingClasses(well) {
  const missing = new Map();
  const ids = well.db.objectIds();
  for (let at = 0; at < ids.length; at += 1000) {
    for (const record of well.db.getMany(ids.slice(at, at + 1000)).values()) {
      const name = record.$class;
      if (typeof(name) !== "string" || name === "Object" || name === "Array" || isRegistered(name)) continue;
      const version = Number.isInteger(record.$version) ? record.$version : 0;
      const known = missing.get(name);
      if (known === undefined) missing.set(name, { count: 1, version });
      else {
        known.count++;
        known.version = Math.max(known.version, version);
      }
    }
  }
  return missing;
}

export async function startInspector({ db, classes = [], files = null, work = false, superUser = null, port = 5200, host = "127.0.0.1", dev = null, log = () => {} } = {}) {
  if (typeof(db) !== "string" || db === "") throw new Error("The inspector needs the directory of the database: startInspector({ db }).");
  await loadClasses(classes, log);
  const store = new LmdbStore(db);
  const well = open({ store });
  const root = files === null ? null : fileRoot(well, files);
  let made = null;
  const fresh = (well.db.get("root") || {}).fountain === undefined; // read raw: Fountain registers its classes as it is made
  if (fresh && superUser === null) {
    made = { name: "admin", password: randomBytes(12).toString("base64url") };
    superUser = made;
  }
  const fountain = createFountain({ well, Session: InspectorSession, superUser: superUser || undefined, code: CODE });
  if (made !== null) log("A new database: its super user is \"" + made.name + "\", with the password " + made.password);
  mountInspector(fountain);

  // Stand-ins for the classes of stored records that are still not registered: read after the
  // Fountain is made, which registers its own.
  const missing = missingClasses(well);
  for (const [name, { version }] of missing) {
    const StandIn = { [standInName(name)]: class extends Synchronized {} }[standInName(name)];
    StandIn.standIn = true;
    model.registerClass(StandIn, { name, version });
  }
  const listed = [...missing].map(([name, { count }]) => name + " (" + count + ")").join(", ");
  if (missing.size > 0) log("Stand-ins for the classes not registered here, which have none of their methods: " + listed + ". Give their modules with --classes.");

  let background = null;
  if (work) {
    if (missing.size > 0) {
      log("Not collecting in the background while classes have stand-ins: what an object of one owns outside the database would not be released.");
    } else {
      background = fountain.startWork({ onError: (error) => log(error && error.message ? error.message : String(error)) });
    }
  }

  const useVite = dev === null ? !existsSync(join(built, "index.html")) : dev === true;
  let viteServer = null;
  const http = createServer((request, response) => {
    if (viteServer !== null) return viteServer.middlewares(request, response);
    serveBuilt(request, response);
  });
  if (useVite) {
    const { createServer: createViteServer } = await import("vite");
    viteServer = await createViteServer({ root: realpathSync.native(here), server: { middlewareMode: true, hmr: { server: http } }, appType: "spa", logLevel: "warn" });
  }
  const sockets = serveWebSockets(fountain, { server: http, path: "/fountain" });
  await new Promise((resolve) => http.listen(port, host, resolve));
  const listening = http.address().port;
  log("The inspector is at http://" + (host === "0.0.0.0" ? "localhost" : host) + ":" + listening + "/");
  return {
    well, fountain, files: root, http,
    port: listening,
    async close() {
      if (background !== null) background.stop();
      await sockets.close();
      if (viteServer !== null) await viteServer.close();
      await new Promise((resolve) => http.close(resolve));
      fountain.close();
      well.close();
      await store.close();
    },
  };
}

/** A name for a stand-in class, as JavaScript allows. */
function standInName(name) {
  const plain = name.replace(/[^A-Za-z0-9_$]/g, "_");
  return /^[A-Za-z_$]/.test(plain) ? plain : "_" + plain;
}

/** Serves the page as built, and its index for any other address. */
function serveBuilt(request, response) {
  let path;
  try {
    path = decodeURIComponent(new URL(request.url, "http://here").pathname);
  } catch (error) {
    response.writeHead(400);
    response.end();
    return;
  }
  let file = normalize(join(built, path));
  if (!file.startsWith(built + sep) || !existsSync(file) || !statSync(file).isFile()) file = join(built, "index.html");
  if (!existsSync(file)) {
    response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    response.end("The inspector's page is not built: run `npm run build` in the inspector, or start it with --dev, which needs Vite.");
    return;
  }
  response.writeHead(200, { "content-type": TYPES[extname(file)] || "application/octet-stream" });
  response.end(readFileSync(file));
}
