import assert from "assert";
import { mkdtempSync, rmSync, existsSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClientStore } from "@liquefy/fountain/client";
import { connectWebSocket } from "@liquefy/fountain/client/websocket";
import { startServer, PASSWORD } from "../server.js";
import { defineClasses, CODE } from "../shared/classes.js";
import { generateOriginals } from "../converter/generate.js";
import { generate, writeImage } from "../converter/images.js";

/** Waits until `condition()` is true, or fails after a while. */
async function until(condition, what, ms = 15000) {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error("Timed out waiting for " + what + ".");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("the picture library", function () {
  this.timeout(60000);
  let base;
  let server;
  let client;

  before(async function () {
    base = mkdtempSync(join(tmpdir(), "pictures-test-"));
    generateOriginals(join(base, "originals"), 120); // the hundredth is broken
    server = await startServer({ port: 0, vite: false, originals: join(base, "originals"), verifyDelay: 150 });
    const store = createClientStore({ code: CODE });
    store.registerClasses(defineClasses(store));
    const transport = connectWebSocket(store, "ws://127.0.0.1:" + server.port + "/fountain", { minDelay: 20 });
    await until(() => store.session !== null, "the session");
    store.token = await store.session.signIn("ann", PASSWORD);
    await until(() => store.session.home, "the library");
    let arrived = false;
    store.subscribe(store.session.home, "library", () => { arrived = true; });
    await until(() => arrived, "the library's selection");
    client = { store, transport, library: store.session.home };
  });

  after(async function () {
    client.transport.close();
    await server.close();
    rmSync(base, { recursive: true, force: true });
  });

  const pictures = () => client.library.pages.flatMap((page) => [...page.pictures]);
  const named = (name) => pictures().find((picture) => picture.name === name);

  it("imports the originals, a page at a time, and every client sees them arrive", async function () {
    const counts = [];
    client.store.world.repeat(() => counts.push(client.library.stats.pictures));
    assert.equal(await client.store.session.importOriginals(), true);
    await until(() => client.library.stats.pictures === 120 && pictures().length === 120, "the import");
    assert.equal(client.library.pages.length, 2);
    assert.equal(client.library.pages[0].pictures.length, 100);
    assert.ok(counts.includes(100) && counts.at(-1) === 120, "the count grew as pages were added: " + counts.join(","));
    await until(() => client.library.importJob.state === "done", "the import job to end");
    const broken = named("valley-00099");
    assert.equal(broken.broken, true);
    assert.equal(named("harbour-00000").format, "bmp");
    assert.ok(named("meadow-00001").width >= 64);
    // Each picture owns a work directory: an object, a stub on the client, made on disk when needed.
    assert.ok(named("harbour-00000").work !== null);
  });

  it("queues many previews a few at a time, the rest by a job, and none twice", async function () {
    const many = [...client.library.pages[0].pictures].slice(10, 45);
    const jobs = new Map(); // picture → the preview jobs it was given
    client.store.world.repeat(() => {
      for (const picture of many) {
        if (!picture.job || picture.job.kind !== "preview") continue;
        if (!jobs.has(picture)) jobs.set(picture, new Set());
        jobs.get(picture).add(picture.job);
      }
    });
    assert.equal(await client.store.session.preview(...many), 35);
    assert.equal(many.filter((picture) => picture.job && picture.job.kind === "preview").length, 10, "ten queued by the call");
    // Asked again before the job has queued the rest: those are queued by this call, and the
    // job leaves them as they are.
    const again = await client.store.session.preview(...many);
    assert.ok(again <= 25, "the ten are busy: " + again);
    await until(() => many.every((picture) => picture.job && picture.job.kind === "preview" && picture.job.state === "done"), "the previews", 60000);
    assert.ok(many.every((picture) => picture.thumbnail !== null));
    assert.ok(many.every((picture) => jobs.get(picture).size === 1), "each picture had one preview job");
  });

  it("makes previews, and a page's thumbnails arrive when the page is subscribed to", async function () {
    const first = client.library.pages[0];
    const three = [...first.pictures].slice(0, 3);
    assert.equal(await client.store.session.preview(...three), 3);
    assert.ok(three.every((picture) => picture.job.state === "queued" || picture.job.state === "running"), "at once: queued");
    await until(() => three.every((picture) => picture.job.state === "done"), "the previews");
    assert.ok(three[0].thumbnail !== null);
    assert.equal(client.store.world.meta(three[0].thumbnail).sync.loaded, "unloaded", "not loaded until the page is shown");
    let shown = false;
    const subscription = client.store.subscribe(first, "thumbnails", () => { shown = true; });
    await until(() => shown, "the page's thumbnails");
    const thumbnail = three[0].thumbnail;
    assert.equal(client.store.world.meta(thumbnail).sync.loaded, "loaded");
    assert.ok(thumbnail.data instanceof Uint8Array && thumbnail.data[0] === 0x42 && thumbnail.data[1] === 0x4d, "a BMP");
    assert.ok(thumbnail.width <= 32 && thumbnail.height <= 32);
    subscription.release();
  });

  it("converts at once into a new conversion, which fills in, and can be converted further", async function () {
    const picture = named("lantern-00002");
    const node = client.store.subscribe(picture, "node");
    assert.equal(await client.store.session.convert("ppm", "gray", picture), 1);
    const conversion = picture.conversions[0];
    assert.equal(conversion.format, "ppm");
    assert.equal(conversion.operation, "gray");
    assert.equal(conversion.file, null, "the conversion is there before its result");
    await until(() => conversion.job && conversion.job.state === "done", "the conversion");
    await until(() => conversion.thumbnail && client.store.world.meta(conversion.thumbnail).sync.loaded === "loaded", "its thumbnail");
    assert.equal(conversion.file, "result.ppm");
    assert.equal(conversion.width, picture.width);

    // A conversion of a conversion: its directory is inside its source's.
    assert.equal(await client.store.session.convert("bmp", "half", conversion), 1);
    const second = conversion.conversions[0];
    await until(() => second.job && second.job.state === "done", "the second conversion");
    assert.equal(second.width, Math.max(1, picture.width >> 1));
    const serverPicture = server.well.root.library.pages[0].pictures.find((each) => each.name === "lantern-00002");
    const secondDirectory = server.files.pathOf(serverPicture.conversions[0].conversions[0].work);
    assert.ok(secondDirectory.startsWith(server.files.pathOf(serverPicture.conversions[0].work)));
    assert.ok(existsSync(join(secondDirectory, "result.bmp")));
    node.release();
  });

  it("fails the conversion of a broken picture, and counts it", async function () {
    const broken = named("valley-00099");
    const node = client.store.subscribe(broken, "node"); // a conversion is a stub until it is subscribed to
    const failedBefore = client.library.stats.failed;
    await client.store.session.convert("bmp", "none", broken);
    const conversion = broken.conversions[0];
    await until(() => conversion.job && conversion.job.state === "failed", "the failure");
    assert.match(conversion.job.error, /too short/);
    assert.equal(client.library.stats.failed, failedBefore + 1);
    node.release();
  });

  it("removes at once, and deletes what was removed in the background", async function () {
    const picture = named("lantern-00002");
    const serverPicture = server.well.root.library.pages[0].pictures.find((each) => each.name === "lantern-00002");
    const work = server.files.pathOf(serverPicture.work);
    assert.ok(existsSync(work));
    const others = readdirSync(server.files.root).length;
    const before = client.library.stats.pictures;
    assert.equal(await client.store.session.remove(picture), 1);
    assert.equal(named("lantern-00002"), undefined, "gone from the client at once");
    assert.equal(client.library.stats.pictures, before - 1);
    await server.work.settled();
    assert.ok(!existsSync(work), "its directory, with its conversions', is deleted");
    assert.equal(readdirSync(server.files.root).length, others - 1, "and nothing else");
  });

  it("lets a preview go, and keeps the picture", async function () {
    const picture = client.library.pages[0].pictures[0]; // previewed above
    const serverPicture = server.well.root.library.pages[0].pictures[0];
    const preview = server.files.pathOf(serverPicture.preview);
    assert.ok(existsSync(join(preview, "full.bmp")));
    await client.store.session.dropPreview(picture);
    assert.equal(picture.thumbnail, null);
    await server.work.settled();
    assert.ok(!existsSync(preview));
    assert.ok(existsSync(server.files.pathOf(serverPicture.work)));
    assert.deepEqual(client.store.errors, []);
    const stats = client.library.stats;
    assert.equal(stats.queued + stats.running, 0);
  });

  const verified = async () => {
    assert.equal(await client.store.session.verify(), true);
    const verification = client.library.verification;
    await until(() => verification.job && verification.job.state === "done", "the verification", 30000);
    return verification;
  };
  const verifierSessions = () => server.fountain.sessionsOf(server.well.root.library.verifier);

  it("verifies the originals in a worker client, whose counts and marks every client sees as it goes", async function () {
    const counts = [];
    client.store.world.repeat(() => {
      const verification = client.library.verification;
      if (verification) counts.push(verification.checked);
    });
    const verification = await verified();
    const all = pictures();
    assert.equal(verification.total, all.length);
    assert.equal(verification.checked, all.length);
    assert.ok(counts.some((count) => count > 0 && count < all.length), "the count grew as it went: " + counts.join(","));
    assert.ok(all.every((picture) => typeof(picture.checksum) === "string" && picture.checksum.length === 64), "the first pass finds every checksum");
    assert.equal(named("valley-00099").problem, "unreadable");
    assert.deepEqual(all.filter((picture) => picture.problem !== null).map((picture) => picture.name), ["valley-00099"]);
    assert.equal(verification.problems, 1);
    assert.equal(verification.fixed, 0);
    await until(() => verifierSessions().length === 0, "the verifier's sign-in to end");
  });

  it("finds originals that are missing or changed, and puts right what changed", async function () {
    const originals = join(base, "originals");
    unlinkSync(join(originals, named("glacier-00003").original));
    const changed = named("orchard-00004");
    assert.equal(changed.width, 208);
    writeFileSync(join(originals, changed.original), writeImage(generate(7, 100, 80), "ppm"));
    const before = changed.checksum;
    const verification = await verified();
    assert.equal(named("glacier-00003").problem, "missing");
    assert.equal(changed.problem, "changed");
    assert.notEqual(changed.checksum, before);
    assert.equal(changed.width, 100);
    assert.equal(changed.height, 80);
    assert.equal(verification.problems, 3);
    assert.equal(verification.fixed, 1);
    // Asked again, a changed original is not a problem any more: its checksum is the one found.
    const again = await verified();
    assert.equal(changed.problem, null);
    assert.equal(again.problems, 2);
  });

  it("stops the verifier when its job is cancelled, and keeps what it wrote", async function () {
    assert.equal(await client.store.session.verify(), true);
    const verification = client.library.verification;
    await until(() => verification.checked > 0 && verifierSessions().length === 1, "the verifier to start");
    await client.store.session.cancel(verification);
    await until(() => verification.job.state === "cancelled", "the cancellation");
    await until(() => verifierSessions().length === 0, "the verifier's sign-in to end");
    assert.ok(verification.checked > 0 && verification.checked < verification.total, "stopped part way: " + verification.checked);
    assert.deepEqual(client.store.errors, []);
  });

  /** Searches, and waits until the query and its items have arrived. */
  async function searched(text) {
    const query = await client.store.session.search(text);
    let arrived = false;
    const subscription = client.store.subscribe(query, "search", () => { arrived = true; });
    await until(() => arrived, "the search");
    return { query, subscription };
  }
  const byName = (a, b) => (a.name.toLowerCase() < b.name.toLowerCase() ? -1 : a.name.toLowerCase() > b.name.toLowerCase() ? 1 : 0);
  const loaded = (object) => client.store.world.meta(object).sync.loaded === "loaded";

  it("searches by name, live: a renamed picture moves into the results, in every client", async function () {
    const { query, subscription } = await searched("ha");
    const expected = () => pictures().filter((picture) => picture.name.toLowerCase().startsWith("ha")).sort(byName).map((picture) => picture.name);
    assert.ok(expected().length >= 5, "the example has something to find");
    assert.deepEqual([...query.items].map((picture) => picture.name), expected());
    assert.ok([...query.items].every(loaded), "the results arrive with the query");
    // A rename, by this client: the picture moves into the results, where its name belongs.
    const renamed = named("meadow-00001");
    client.store.world.transaction(() => { renamed.name = "Hazel"; });
    await until(() => [...query.items].includes(renamed), "the renamed picture in the results");
    assert.deepEqual([...query.items].map((picture) => picture.name), expected());
    // And out again.
    client.store.world.transaction(() => { renamed.name = "meadow-00001"; });
    await until(() => ![...query.items].includes(renamed), "the renamed picture to leave");
    // A picture that is removed leaves the results.
    const gone = query.items[0];
    await client.store.session.remove(gone);
    await until(() => ![...query.items].includes(gone), "the removed picture to leave");
    assert.deepEqual([...query.items].map((picture) => picture.name), expected());
    // Let go: the server stops the query.
    const serverQuery = server.fountain.objectFor(client.store.model.identityOf(query));
    subscription.release();
    await until(() => !server.fountain.queries.isLive(serverQuery), "the query to stop");
    assert.deepEqual(client.store.errors, []);
  });

  it("pages through every picture, a hundred at a time, forwards and back", async function () {
    const all = pictures().sort(byName).map((picture) => picture.name);
    assert.ok(all.length > 100);
    const whole = await client.store.session.search("");
    assert.equal(whole.constructor, client.store.Query);
    let arrived = false;
    const paged = client.store.subscribe(whole, "search", () => { arrived = true; });
    await until(() => arrived, "the first page");
    assert.deepEqual([...whole.items].map((picture) => picture.name), all.slice(0, 100));
    assert.equal(whole.more, true);
    client.store.world.transaction(() => { whole.pageAfter = whole.end; });
    await until(() => whole.items.length === all.length - 100 && loaded(whole.items[0]), "the second page");
    assert.deepEqual([...whole.items].map((picture) => picture.name), all.slice(100));
    assert.equal(whole.more, false);
    client.store.world.transaction(() => { whole.pageBefore = whole.start; whole.pageAfter = null; });
    await until(() => whole.items.length === 100 && whole.items[0].name === all[0], "the first page again");
    paged.release();
    assert.deepEqual(client.store.errors, []);
    assert.equal(server.well.root.picturesByName.size, server.well.root.library.stats.pictures, "every picture, and nothing else, is indexed");
  });
});
