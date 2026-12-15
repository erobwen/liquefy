/**
 * The inspector standing alone: on a database written by an application whose classes it is not
 * given, and one whose classes it is.
 */

import assert from "assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Database, ref } from "@liquefy/aquifer";
import { LmdbStore } from "@liquefy/aquifer/lmdb";
import { createClientStore } from "@liquefy/fountain/client";
import { connectWebSocket } from "@liquefy/fountain/client/websocket";
import { startInspector } from "../standalone/server.js";
import { CODE } from "../standalone/code.js";
import { inspectionOf, registerInspector, ExplorerTree, keyOf, fieldStep } from "../src/inspection.js";
import { until } from "./support/server.js";

describe("the inspector standing alone", function () {
  this.timeout(30000);
  let directory;
  let server = null;
  const transports = [];
  const logged = [];

  beforeEach(async function () {
    directory = mkdtempSync(join(tmpdir(), "inspector-standalone-"));
    // A database an application wrote, of a class this process has never registered.
    const store = new LmdbStore(join(directory, "db"));
    const db = new Database({ store });
    db.transaction((tx) => {
      const part = tx.create({ $class: "StandaloneThing", $version: 2, title: "kept", count: 3 });
      tx.set("root", "thing", ref(part));
    });
    await store.close();
  });

  afterEach(async function () {
    for (const transport of transports.splice(0)) transport.close();
    if (server !== null) await server.close();
    server = null;
    logged.length = 0;
    rmSync(directory, { recursive: true, force: true });
  });

  async function signIn(password) {
    const store = registerInspector(createClientStore({ code: CODE }));
    const transport = connectWebSocket(store, "ws://127.0.0.1:" + server.port + "/fountain", { minDelay: 20 });
    transports.push(transport);
    await until(() => store.session !== null, "the session");
    store.token = await store.session.signIn("admin", password);
    return store;
  }

  it("loads objects of a class it was not given through a stand-in, and does not collect meanwhile", async function () {
    server = await startInspector({ db: join(directory, "db"), superUser: { name: "admin", password: "secret" }, work: true, port: 0, dev: false, log: (message) => logged.push(message) });
    assert.ok(logged.some((message) => /Stand-ins .*StandaloneThing \(1\)/.test(message)));
    assert.ok(logged.some((message) => /Not collecting/.test(message)));

    // The page is not built here, and says so.
    const page = await fetch("http://127.0.0.1:" + server.port + "/");
    assert.ok(page.status === 404 ? /not built/.test(await page.text()) : page.status === 200);

    const store = await signIn("secret");
    const inspection = inspectionOf(store);
    await until(() => inspection.state.start !== null, "the root");
    assert.equal(inspection.state.inspecting, true);
    const root = inspection.state.start;
    const tree = new ExplorerTree(inspection, root);
    tree.attach(keyOf([]), root);
    await until(() => inspection.isLoaded(root), "the root's fields");
    const thing = root.thing;
    assert.equal(store.classNameOf(thing), "StandaloneThing");
    tree.attach(keyOf([fieldStep("thing")]), thing);
    await until(() => inspection.isLoaded(thing), "the thing");
    assert.equal(thing.title, "kept");

    // Edited field by field, and stored under the version it had.
    inspection.write(thing, "count", 4);
    await until(() => store.pending.length === 0, "the write");
    const record = server.well.db.get(store.model.identityOf(thing));
    assert.equal(record.count, 4);
    assert.equal(record.$version, 2);

    const graph = await store.session.inspectClassGraph();
    assert.equal(graph.find((node) => node.registered === "StandaloneThing").standIn, true);
    tree.dispose();
  });

  it("registers the classes of the modules it is given, and refuses a wrong password", async function () {
    const classes = fileURLToPath(new URL("./support/server.js", import.meta.url)); // registers InspectedBoard and the rest when imported
    server = await startInspector({ db: join(directory, "db"), classes: [classes], superUser: { name: "admin", password: "secret" }, port: 0, dev: false, log: (message) => logged.push(message) });
    const store = registerInspector(createClientStore({ code: CODE }));
    const transport = connectWebSocket(store, "ws://127.0.0.1:" + server.port + "/fountain", { minDelay: 20 });
    transports.push(transport);
    await until(() => store.session !== null, "the session");
    assert.equal(await store.session.signIn("admin", "wrong"), null);
    store.token = await store.session.signIn("admin", "secret");
    const graph = await store.session.inspectClassGraph();
    assert.ok(graph.some((node) => node.registered === "InspectedBoard" && !node.standIn));
  });
});
