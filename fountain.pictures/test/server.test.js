import assert from "assert";
import { mkdtempSync, mkdirSync, rmSync, existsSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClientStore } from "@liquefy/fountain/client";
import { connectWebSocket } from "@liquefy/fountain/client/websocket";
import { synchronized } from "@liquefy/deepwell";
import { startServer, PASSWORD, PicturesPage } from "../server.js";
import { defineClasses, tagsOf, CODE } from "../shared/classes.js";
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
    // The library's first page, which the client holds while the tests run; a second, for the
    // pictures after it, is asked for once they are imported.
    client.pages = [await shown(() => store.session.browse())];
  });

  after(async function () {
    for (const page of client.pages) page.subscription.release();
    client.transport.close();
    await server.close();
    rmSync(base, { recursive: true, force: true });
  });

  /** Asks for a query, subscribes to it, and waits until it and its items have arrived. */
  async function shown(ask, store = client.store) {
    const query = await ask();
    let arrived = false;
    const subscription = store.subscribe(query, "pictures", () => { arrived = true; });
    await until(() => arrived, "the query");
    return { query, subscription };
  }
  const loaded = (object) => client.store.world.meta(object).sync.loaded === "loaded";
  /** The pictures the client holds: those of the pages it shows, in the order of the library. */
  const pictures = () => [...new Set(client.pages.flatMap((page) => [...page.query.items]))];
  const named = (name) => pictures().find((picture) => picture.name === name);
  const serverNamed = (name) => server.well.root.pictures.members({}).find((picture) => picture.name === name);

  it("imports the originals, and every client sees them arrive on the page that shows them", async function () {
    const counts = [];
    client.store.world.repeat(() => counts.push(client.library.stats.pictures));
    const first = client.pages[0].query;
    assert.deepEqual([...first.items], [], "an empty library");
    assert.equal(await client.store.session.importOriginals(), true);
    await until(() => client.library.stats.pictures === 120 && first.items.length === 100 && first.items.every(loaded), "the import");
    assert.equal(first.more, true);
    assert.deepEqual([...first.items].map((picture) => picture.original), server.well.root.pictures.members({ limit: 100 }).map((picture) => picture.original), "in the order of the originals");
    const second = await shown(() => client.store.session.browse());
    client.pages.push(second);
    client.store.world.transaction(() => { second.query.pageAfter = first.end; });
    await until(() => second.query.items.length === 20 && second.query.items.every(loaded), "the second page");
    assert.equal(second.query.more, false);
    assert.equal(pictures().length, 120);
    assert.ok(counts.includes(100) && counts.at(-1) === 120, "the count grew as pictures were added: " + counts.join(","));
    await until(() => client.library.importJob.state === "done", "the import job to end");
    const broken = named("valley-00099");
    assert.equal(broken.broken, true);
    assert.equal(named("harbour-00000").format, "bmp");
    assert.ok(named("meadow-00001").width >= 64);
    // Each picture owns a work directory: an object, a stub on the client, made on disk when needed.
    assert.ok(named("harbour-00000").work !== null);
  });

  it("queues many previews a few at a time, the rest by a job, and none twice", async function () {
    const many = [...client.pages[0].query.items].slice(10, 45);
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

  it("makes previews, whose thumbnails arrive with the page that shows them", async function () {
    const three = [...client.pages[0].query.items].slice(0, 3);
    assert.equal(await client.store.session.preview(...three), 3);
    assert.ok(three.every((picture) => picture.job.state === "queued" || picture.job.state === "running"), "at once: queued");
    await until(() => three.every((picture) => picture.job.state === "done" && picture.thumbnail && loaded(picture.thumbnail)), "the previews");
    const thumbnail = three[0].thumbnail;
    assert.ok(thumbnail.data instanceof Uint8Array && thumbnail.data[0] === 0x42 && thumbnail.data[1] === 0x4d, "a BMP");
    assert.ok(thumbnail.width <= 32 && thumbnail.height <= 32);
  });

  it("gives a client the page it shows, and no more of the library", async function () {
    const store = createClientStore({ code: CODE });
    store.registerClasses(defineClasses(store));
    const transport = connectWebSocket(store, "ws://127.0.0.1:" + server.port + "/fountain", { minDelay: 20 });
    await until(() => store.session !== null, "ben's session");
    store.token = await store.session.signIn("ben", PASSWORD);
    await until(() => store.session.home, "ben's library");
    const session = server.fountain.sessionsOf(server.fountain.accountNamed("ben").user)[0];
    const view = [...server.fountain.views].find((each) => each.session === session && each.connection !== null); // its connection's
    const heldPictures = () => [...server.fountain.clientView(view).keys()].map((id) => server.fountain.objectFor(id)).filter((object) => server.well.root.pictures.has(object));
    await new Promise((resolve) => store.subscribe(store.session.home, "library", resolve));
    assert.deepEqual(heldPictures(), [], "the library's selection holds none of its pictures");
    const page = await shown(() => store.session.browse(), store);
    assert.equal(heldPictures().length, 100, "the first page");
    const end = page.query.end;
    store.world.transaction(() => { page.query.pageAfter = end; });
    await until(() => page.query.items.length === 20, "the second page");
    await until(() => heldPictures().length === 20, "the first page let go");
    page.subscription.release();
    await until(() => heldPictures().length === 0, "nothing, once it is not shown");
    assert.deepEqual(store.errors, []);
    transport.close();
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

    // Its directory is named for what it is, inside the picture's, and a second conversion of the
    // same kind is not made: the one there is converted already.
    const pictureDirectory = server.files.pathOf(serverNamed("lantern-00002").work);
    assert.equal(server.files.pathOf(serverNamed("lantern-00002").conversions[0].work), join(pictureDirectory, "ppm-gray"));
    assert.equal(await client.store.session.convert("ppm", "gray", picture), 0);
    assert.equal(picture.conversions.length, 1);

    // A conversion of a conversion: its directory is inside its source's.
    assert.equal(await client.store.session.convert("bmp", "half", conversion), 1);
    const second = conversion.conversions[0];
    await until(() => second.job && second.job.state === "done", "the second conversion");
    assert.equal(second.width, Math.max(1, picture.width >> 1));
    const serverPicture = serverNamed("lantern-00002");
    const secondDirectory = server.files.pathOf(serverPicture.conversions[0].conversions[0].work);
    assert.ok(secondDirectory.startsWith(server.files.pathOf(serverPicture.conversions[0].work)));
    assert.ok(existsSync(join(secondDirectory, "result.bmp")));
    node.release();
  });

  it("gives a conversion made again the directory of the one removed, and converts it anew", async function () {
    const picture = named("orchard-00004");
    const node = client.store.subscribe(picture, "node");
    await client.store.session.convert("pgm", "invert", picture);
    const first = picture.conversions[0];
    await until(() => first.job && first.job.state === "done", "the conversion");
    const directory = server.files.pathOf(serverNamed("orchard-00004").conversions[0].work);
    assert.equal(await client.store.session.remove(first), 1);
    // Made again before the collector has reclaimed the first: the same directory, with its result.
    assert.equal(await client.store.session.convert("pgm", "invert", picture), 1);
    const second = picture.conversions[0];
    assert.notEqual(second, first);
    assert.equal(second.file, null, "what is in the directory counts for nothing until it is converted");
    await until(() => second.job && second.job.state === "done", "the conversion made again");
    assert.equal(server.files.pathOf(serverNamed("orchard-00004").conversions[0].work), directory);
    // Once the first is reclaimed, the directory stays: the second has it.
    await server.work.settled();
    assert.ok(existsSync(join(directory, "result.pgm")));
    assert.deepEqual(readdirSync(directory).filter((name) => name.endsWith(".tmp")), [], "nothing left written aside");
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
    const serverPicture = serverNamed("lantern-00002");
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
    const picture = pictures()[0]; // previewed above
    const serverPicture = serverNamed(picture.name);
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

  const searched = (text) => shown(() => client.store.session.search(text));
  const byName = (a, b) => (a.name.toLowerCase() < b.name.toLowerCase() ? -1 : a.name.toLowerCase() > b.name.toLowerCase() ? 1 : 0);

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
    const paged = client.store.subscribe(whole, "pictures", () => { arrived = true; });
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
    assert.equal(server.well.root.pictures.size, server.well.root.library.stats.pictures);
  });
});

describe("a picture library from before its pages were queries", function () {
  this.timeout(60000);

  it("is migrated as the server starts: its pictures indexed, its pages let go", async function () {
    const base = mkdtempSync(join(tmpdir(), "pictures-migrate-"));
    const options = { port: 0, vite: false, data: join(base, "data"), originals: join(base, "originals") };
    generateOriginals(options.originals, 30);
    try {
      let server = await startServer(options);
      const ann = () => server.fountain.sessionFor(server.fountain.accountNamed("ann").user);
      server.fountain.call(ann(), "importOriginals");
      await until(() => server.well.root.library.importJob.state === "done", "the import");
      // The library as it was kept before: its pictures in a page, and no indexes.
      const { well } = server;
      const names = well.root.pictures.members({}).map((picture) => picture.name);
      well.atomic(() => {
        const library = well.root.library;
        const page = new PicturesPage();
        page.number = 1;
        page.library = library;
        page.pictures = synchronized([]);
        for (const picture of well.root.pictures.members({})) {
          picture.page = page;
          delete picture.library;
          page.pictures.push(picture);
        }
        library.pages = synchronized([page]);
        delete well.root.pictures;
        delete well.root.picturesByName;
      });
      await server.close();

      server = await startServer(options);
      const root = server.well.root;
      assert.equal(root.library.pages, undefined, "the pages are let go");
      assert.deepEqual(root.pictures.members({}).map((picture) => picture.name), names, "in the order of the originals");
      assert.equal(root.picturesByName.size, 30);
      assert.ok(root.pictures.members({}).every((picture) => picture.library === root.library && picture.page === undefined));
      const query = server.fountain.call(ann(), "browse");
      assert.equal(query.items.length, 30);
      await server.close();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("the tags of a picture library", function () {
  this.timeout(60000);
  let base;
  let server;
  const ann = () => server.fountain.sessionFor(server.fountain.accountNamed("ann").user);
  const call = (method, ...parameters) => server.fountain.call(ann(), method, parameters);
  const all = () => server.well.root.pictures.members({});
  const originalsOf = (pictures) => [...pictures].map((picture) => picture.original);
  const tagged = (...tags) => originalsOf(all().filter((picture) => tags.every((tag) => picture.tags.includes(tag))));
  const tagCounts = () => Object.fromEntries(server.well.root.tags.members({}).filter((tag) => tag.count > 0).map((tag) => [tag.name, tag.count]));

  before(async function () {
    base = mkdtempSync(join(tmpdir(), "pictures-tags-"));
    const originals = join(base, "originals");
    generateOriginals(originals, 60);
    mkdirSync(join(originals, "Trips", "2024"), { recursive: true });
    writeFileSync(join(originals, "Trips", "2024", "bay-at-dusk.ppm"), writeImage(generate(3, 64, 64), "ppm"));
    writeFileSync(join(originals, "Trips", "old harbour 2.bmp"), writeImage(generate(4, 64, 64), "bmp"));
    server = await startServer({ port: 0, vite: false, data: join(base, "data"), originals });
    call("importOriginals");
    await until(() => server.well.root.library.importJob.state === "done", "the import");
  });

  after(async function () {
    await server.close();
    rmSync(base, { recursive: true, force: true });
  });

  it("derives the tags of an original from its path and its name", function () {
    assert.deepEqual(tagsOf("bay-00018.bmp"), ["bay", "bmp"]);
    assert.deepEqual(tagsOf("Trips/2024/bay-at-dusk.ppm"), ["trips", "2024", "bay", "at", "dusk", "ppm"]);
    assert.deepEqual(tagsOf("Trips/old harbour 2.bmp"), ["trips", "old", "harbour", "bmp"]);
    assert.deepEqual(tagsOf("ppm/ppm.ppm"), ["ppm"], "each once");
    assert.deepEqual(tagsOf("README"), ["readme"]);
  });

  it("imports the originals of the directories inside, and tags each by where it was found", function () {
    assert.equal(all().length, 62);
    const dusk = all().find((picture) => picture.original === "Trips/2024/bay-at-dusk.ppm");
    assert.equal(dusk.name, "bay-at-dusk");
    assert.deepEqual([...dusk.tags], ["trips", "2024", "bay", "at", "dusk", "ppm"]);
    const counts = tagCounts();
    assert.equal(counts.trips, 2);
    assert.equal(counts.bay, 4, "three of the sixty, and the one at dusk");
    assert.equal(counts.bmp + counts.ppm + counts.pgm, 62);
    for (const tag of server.well.root.tags.members({})) assert.equal(tag.pictures.size, tag.count, tag.name);
  });

  it("gives the pictures of a path: those that have every tag of it, and of those, the ones named so", function () {
    assert.equal(call("explore").items.length, 62);
    assert.deepEqual(originalsOf(call("explore", ["bay"]).items), tagged("bay"));
    assert.deepEqual(originalsOf(call("explore", ["bmp", "bay"]).items), tagged("bay", "bmp"));
    assert.equal(tagged("bay", "bmp").length, 1);
    assert.deepEqual(originalsOf(call("explore", ["ppm", "trips", "bay"]).items), ["Trips/2024/bay-at-dusk.ppm"]);
    assert.deepEqual(originalsOf(call("explore", ["bay", "nothing"]).items), [], "a tag that no picture has");
    assert.deepEqual(originalsOf(call("explore", ["harbour"], "OLD").items), ["Trips/old harbour 2.bmp"]);
    assert.deepEqual(originalsOf(call("explore", [], "old").items), ["Trips/old harbour 2.bmp"], "without tags, a search");
    assert.throws(() => call("explore", "bay"), /list of tags/);
  });

  it("is live: a picture tagged or untagged comes and goes, in the path and in the tags", async function () {
    const path = call("explore", ["bmp", "favourite"]);
    const tags = call("tags");
    const names = () => [...tags.items].map((tag) => tag.name);
    assert.deepEqual(names(), Object.keys(tagCounts()).sort(), "in order of their names");
    assert.ok(!names().includes("favourite"));
    const [first, second] = all().filter((picture) => picture.tags.includes("bmp"));
    const other = all().find((picture) => picture.tags.includes("ppm"));
    assert.equal(call("tag", " Favourite ", first, second, other), 3);
    assert.equal(call("tag", "favourite", first), 0, "it has it already");
    await until(() => path.items.length === 2 && names().includes("favourite"), "the tagged pictures");
    assert.deepEqual(originalsOf(path.items), originalsOf([first, second]));
    assert.equal(tagCounts().favourite, 3);
    assert.equal(call("untag", "favourite", first), 1);
    await until(() => path.items.length === 1, "the untagged picture to leave");
    assert.equal(call("untag", "favourite", second, other), 2);
    await until(() => path.items.length === 0 && !names().includes("favourite"), "the tag to go");
    // A tag that no picture has any more is kept, and not listed: the path that has it is still live.
    assert.equal(call("tag", "favourite", first), 1);
    await until(() => path.items.length === 1 && names().includes("favourite"), "the picture tagged again");
    assert.equal(call("untag", "favourite", first), 1);
    // And a path with a tag that was never given shows what is given it later.
    const never = call("explore", ["starred"]);
    assert.equal(never.items.length, 0);
    assert.equal(call("tag", "starred", other), 1);
    await until(() => never.items.length === 1, "the first picture of a new tag");
    assert.equal(call("untag", "starred", other), 1);
    assert.throws(() => call("tag", "  ", first), /Not a tag/);
  });

  it("takes a removed picture out of its tags", async function () {
    const path = call("explore", ["trips"]);
    const dusk = all().find((picture) => picture.name === "bay-at-dusk");
    assert.equal(path.items.length, 2);
    assert.equal(call("remove", dusk), 1);
    await until(() => path.items.length === 1, "the removed picture to leave");
    const counts = tagCounts();
    assert.equal(counts.trips, 1);
    assert.equal(counts.bay, 3);
    assert.equal(counts.dusk, undefined, "the last picture of a tag takes the tag with it");
    for (const tag of server.well.root.tags.members({})) assert.equal(tag.pictures.size, tag.count, tag.name);
  });

  it("tags a library from before its pictures had tags, as the server starts", async function () {
    const before = tagCounts();
    const { well } = server;
    well.atomic(() => {
      for (const picture of well.root.pictures.members({})) delete picture.tags;
      delete well.root.tags;
    });
    await server.close();
    server = await startServer({ port: 0, vite: false, data: join(base, "data"), originals: join(base, "originals") });
    assert.deepEqual(tagCounts(), before);
    assert.deepEqual(originalsOf(call("explore", ["bay", "bmp"]).items), tagged("bay", "bmp"));
  });
});

describe("the thumbnails of a picture library", function () {
  this.timeout(60000);
  let base;
  let server;
  let store;
  let transport;
  const loaded = (object) => store.world.meta(object).sync.loaded === "loaded";
  const all = () => server.well.root.pictures.members({});

  before(async function () {
    base = mkdtempSync(join(tmpdir(), "pictures-thumbnails-"));
    generateOriginals(join(base, "originals"), 130); // the hundredth is broken
    server = await startServer({ port: 0, vite: false, originals: join(base, "originals"), thumbnailDelay: 20 });
    store = createClientStore({ code: CODE });
    store.registerClasses(defineClasses(store));
    transport = connectWebSocket(store, "ws://127.0.0.1:" + server.port + "/fountain", { minDelay: 20 });
    await until(() => store.session !== null, "the session");
    store.token = await store.session.signIn("ann", PASSWORD);
    await until(() => store.session.home, "the library");
    await new Promise((resolve) => store.subscribe(store.session.home, "library", resolve));
    await store.session.importOriginals();
    await until(() => store.session.home.stats.pictures === 130, "the import");
  });

  after(async function () {
    transport.close();
    await server.close();
    rmSync(base, { recursive: true, force: true });
  });

  it("are made by a worker client for every picture without one, and held only by a client that shows them", async function () {
    const library = store.session.home;
    const query = await store.session.browse();
    const list = store.subscribe(query, "list");
    await until(() => loaded(query) && query.items.length === 100 && [...query.items].every(loaded), "the list");
    const counts = [];
    store.world.repeat(() => { if (library.thumbnailing && loaded(library.thumbnailing)) counts.push(library.thumbnailing.checked); });
    assert.equal(await store.session.makeThumbnails(), true);
    assert.equal(await store.session.makeThumbnails(), false, "one at a time");
    await until(() => library.thumbnailing && loaded(library.thumbnailing) && library.thumbnailing.job && loaded(library.thumbnailing.job) && library.thumbnailing.job.state === "done", "the thumbnails");
    const thumbnailing = library.thumbnailing;
    assert.deepEqual([thumbnailing.total, thumbnailing.checked, thumbnailing.made, thumbnailing.failed], [130, 130, 129, 1]);
    assert.ok(counts.some((count) => count > 0 && count < 130), "the count grew as it went: " + counts.join(","));
    assert.deepEqual(all().filter((picture) => picture.thumbnail === null).map((picture) => picture.name), ["valley-00099"], "all but the broken one");
    const thumbnail = all()[0].thumbnail;
    assert.ok(thumbnail.data instanceof Uint8Array && thumbnail.width <= 32 && thumbnail.height <= 32 && Math.max(thumbnail.width, thumbnail.height) === 32);
    // The list knows that its pictures have thumbnails, and holds none of them.
    await until(() => [...query.items].every((picture) => picture.broken || picture.thumbnail !== null), "the list to know of them");
    assert.ok([...query.items].every((picture) => picture.thumbnail === null || !loaded(picture.thumbnail)), "a list holds no thumbnails");
    // Shown with thumbnails, the same page holds them.
    const shown = store.subscribe(query, "pictures");
    list.release();
    await until(() => [...query.items].every((picture) => picture.thumbnail === null || loaded(picture.thumbnail)), "the thumbnails to arrive");
    assert.ok(query.items[0].thumbnail.data.length > 0);
    shown.release();
    await until(() => server.fountain.sessionsOf(server.well.root.library.thumbnailer).length === 0, "the thumbnailer's sign-in to end");
  });

  it("makes none a second time, and lets no one but the thumbnailer give a picture its thumbnail", async function () {
    const library = store.session.home;
    const first = library.thumbnailing;
    assert.equal(await store.session.makeThumbnails(), true);
    await until(() => library.thumbnailing !== first && loaded(library.thumbnailing) && library.thumbnailing.job && loaded(library.thumbnailing.job) && library.thumbnailing.job.state === "done", "the second pass");
    assert.deepEqual([library.thumbnailing.checked, library.thumbnailing.made, library.thumbnailing.failed], [130, 0, 1]);
    const root = server.well.root;
    const picture = all()[0];
    assert.equal(picture.canWrite(server.fountain.accountNamed("ann").user, "thumbnail"), false);
    assert.equal(picture.canWrite(root.library.thumbnailer, "thumbnail"), true);
    assert.equal(picture.canWrite(root.library.thumbnailer, "name"), true, "as any user");
    assert.equal(picture.canWrite(root.library.thumbnailer, "checksum"), false);
  });
});

describe("the batch conversions of a picture library", function () {
  this.timeout(60000);
  let base;
  let server;
  const ann = () => server.fountain.sessionFor(server.fountain.accountNamed("ann").user);
  const call = (method, ...parameters) => server.fountain.call(ann(), method, parameters);
  const all = () => server.well.root.pictures.members({});
  const tagged = (...tags) => all().filter((picture) => tags.every((tag) => picture.tags.includes(tag)));
  const converted = (picture, format, operation) => [...picture.conversions].filter((each) => each.format === format && each.operation === operation);
  const counts = (batch) => ({ state: batch.state, total: batch.total, made: batch.made, pending: batch.pending, failed: batch.failed, missing: batch.missing });
  const settled = (batch, state = "done") => until(() => batch.state === state, "batch " + batch.number + " to be " + state + ": " + JSON.stringify(counts(batch)));

  before(async function () {
    base = mkdtempSync(join(tmpdir(), "pictures-batches-"));
    generateOriginals(join(base, "originals"), 120); // the hundredth, valley-00099, is broken
    server = await startServer({ port: 0, vite: false, originals: join(base, "originals"), delay: 5 });
    call("importOriginals");
    await until(() => server.well.root.library.importJob.state === "done", "the import");
  });

  after(async function () {
    await server.close();
    rmSync(base, { recursive: true, force: true });
  });

  it("converts every original of a path, and counts as it goes", async function () {
    const bay = tagged("bay");
    const batch = call("batchConvert", ["bay"], "", "ppm", "gray");
    assert.equal(batch.number, 1);
    assert.equal(batch.by, "ann");
    await settled(batch);
    assert.deepEqual(counts(batch), { state: "done", total: bay.length, made: bay.length, pending: 0, failed: 0, missing: 0 });
    for (const picture of bay) {
      const [conversion, ...more] = converted(picture, "ppm", "gray");
      assert.equal(more.length, 0);
      assert.ok(conversion.file !== null && conversion.madeBy === batch);
    }
    assert.equal(batch.conversions.size, bay.length);
    assert.equal(server.well.root.library.batch, null);
    assert.throws(() => call("batchConvert", ["bay"], "", "gif", "gray"), /No format/);
  });

  it("shares the conversions that are there already, with a batch before it or a single conversion", async function () {
    const bmp = tagged("bmp");
    const alone = bmp.find((picture) => !picture.tags.includes("bay"));
    call("convert", "ppm", "gray", alone);
    const there = bmp.filter((picture) => converted(picture, "ppm", "gray").length > 0).length;
    assert.ok(there >= 2, "one of the first batch's, and the one converted alone");
    const batch = call("batchConvert", ["bmp"], "", "ppm", "gray");
    await settled(batch);
    assert.deepEqual(counts(batch), { state: "done", total: bmp.length, made: bmp.length - there, pending: 0, failed: bmp.filter((picture) => picture.broken).length, missing: 0 });
    assert.equal(bmp.filter((picture) => picture.broken).length, 1, "the broken original is one of them");
    for (const picture of bmp) assert.equal(converted(picture, "ppm", "gray").length, 1, picture.name + " is converted once");
    assert.equal(batch.conversions.size, bmp.length);
    const shared = converted(tagged("bay", "bmp")[0], "ppm", "gray")[0];
    assert.deepEqual([...shared.batches].map((each) => each.number), [1, 2], "expected by both");
    assert.equal(converted(alone, "ppm", "gray")[0].madeBy, null);
  });

  it("runs batches one after another, in the order they were asked for", async function () {
    const library = server.well.root.library;
    const first = call("batchConvert", ["pgm"], "", "bmp", "invert");
    const second = call("batchConvert", ["harbour"], "", "bmp", "sepia");
    const third = call("batchConvert", ["meadow"], "", "bmp", "sepia");
    assert.deepEqual([first.state, second.state, third.state], ["running", "queued", "queued"]);
    assert.equal(library.batch, first);
    assert.deepEqual([...library.waiting], [second, third]);
    // A batch that waits is cancelled, and never runs.
    call("cancel", third);
    assert.equal(third.state, "cancelled");
    const seen = [];
    server.well.world.repeat(() => { if (second.state === "running") seen.push(first.state); });
    await settled(second);
    assert.equal(first.state, "done");
    assert.ok(seen.length > 0 && seen.every((state) => state === "done"), "the second ran when the first was done: " + seen.join(","));
    assert.equal(third.total, 0);
    assert.equal(first.total, tagged("pgm").length);
    // The batches, the last first, as a client is given them.
    assert.deepEqual([...call("batches").items].map((batch) => batch.number), [5, 4, 3, 2, 1]);
  });

  it("counts the conversions that fail, and tries them again when it is run again", async function () {
    const valley = tagged("valley");
    const batch = call("batchConvert", ["valley"], "", "pgm", "none");
    await settled(batch);
    assert.deepEqual(counts(batch), { state: "done", total: valley.length, made: valley.length, pending: 0, failed: 1, missing: 0 });
    assert.equal(call("redo", batch), true);
    await settled(batch);
    assert.deepEqual(counts(batch), { state: "done", total: valley.length, made: 0, pending: 0, failed: 1, missing: 0 }, "the broken one fails again");
    for (const picture of valley) assert.equal(converted(picture, "pgm", "none").length, 1);
  });

  it("is incomplete when what it expected is removed, and complete when run again", async function () {
    const [first, second] = [...call("batches").items].filter((batch) => batch.number <= 2).reverse();
    const picture = tagged("bay", "bmp")[0];
    assert.equal(call("clear", picture), 1, "everything converted from one original");
    assert.equal(picture.conversions.length, 0);
    assert.deepEqual([first.missing, second.missing], [1, 1], "missing from both that expected it");
    const other = tagged("bay").find((each) => each !== picture);
    assert.equal(call("remove", converted(other, "ppm", "gray")[0]), 1);
    assert.equal(first.missing, 2);
    assert.equal(first.conversions.size, first.total - 2);
    call("redo", first);
    await settled(first);
    assert.deepEqual(counts(first), { state: "done", total: tagged("bay").length, made: 2, pending: 0, failed: 0, missing: 0 });
    assert.equal(converted(picture, "ppm", "gray").length, 1);
    // The second finds what the first made again, when it is run again.
    call("redo", second);
    await settled(second);
    assert.deepEqual([second.made, second.missing], [0, 0]);
  });

  it("scrubs a batch: what it made is removed, what it found there and the originals stay", async function () {
    const second = [...call("batches").items].find((batch) => batch.number === 2);
    const bmp = tagged("bmp");
    const mine = bmp.filter((picture) => converted(picture, "ppm", "gray")[0].madeBy === second);
    assert.ok(mine.length > 0 && mine.length < bmp.length);
    assert.equal(call("scrub", second), true);
    assert.equal(second.state, "scrubbing");
    await settled(second);
    assert.equal(all().length, 120, "the originals stay");
    for (const picture of bmp) assert.equal(converted(picture, "ppm", "gray").length, mine.includes(picture) ? 0 : 1, picture.name);
    assert.equal(second.missing, mine.length);
    assert.equal(second.conversions.size, bmp.length - mine.length);
    call("redo", second);
    await settled(second);
    assert.deepEqual(counts(second), { state: "done", total: bmp.length, made: mine.length, pending: 0, failed: 1, missing: 0 });
  });

  it("lets go of the conversions of a removed original, and stops when it is cancelled", async function () {
    const first = [...call("batches").items].find((batch) => batch.number === 1);
    const picture = tagged("bay")[0];
    const size = first.conversions.size;
    assert.equal(call("remove", picture), 1);
    assert.equal(first.conversions.size, size - 1);
    assert.equal(first.missing, 1);
    // A running batch that is cancelled: the next starts, and what it had not converted fails.
    const long = call("batchConvert", ["ppm"], "", "pgm", "half");
    const next = call("batchConvert", ["island"], "", "pgm", "half");
    await until(() => long.total > 0, "the batch to find originals");
    call("cancel", long);
    assert.equal(long.state, "cancelled");
    await settled(next);
    await until(() => long.pending === 0, "what the cancelled batch made to end");
    assert.equal(long.state, "cancelled");
    assert.ok(long.failed > 0, "what it had not converted failed: " + JSON.stringify(counts(long)));
  });
});
