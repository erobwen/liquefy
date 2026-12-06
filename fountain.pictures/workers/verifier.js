/**
 * The verifier: a worker client (Fountain's documents/workers.md), started by the "verify" job
 * with fountain.fork(), signed in as the library's verifier user. It pages through the library's
 * pictures, a live query of a hundred at a time, as any client does (Fountain's queries.md),
 * reads and decodes each original, and writes what it finds, a batch of pictures a
 * transaction, while every client watches the counts grow and the marks appear:
 *
 * - an original that is gone is "missing";
 * - one that cannot be decoded is "unreadable", and its picture broken;
 * - one whose checksum is not the one the last pass found is "changed", and its picture's
 *   format and size are put right from it.
 *
 * The first pass finds every checksum. Reading and decoding thousands of files is the work the
 * server's own thread is spared.
 *
 * Environment: ORIGINALS, the directory of originals; VERIFY_BATCH, pictures a transaction (50);
 * VERIFY_DELAY, milliseconds to wait between batches (0), to watch it, or to cancel it in tests.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { createClientStore } from "@liquefy/fountain/client";
import { connectParent } from "@liquefy/fountain/client/parent";
import { defineClasses } from "../shared/classes.js";
import { infoOf, readImage } from "../converter/images.js";

const ORIGINALS = process.env.ORIGINALS;
const BATCH = Number(process.env.VERIFY_BATCH) || 50;
const DELAY = Number(process.env.VERIFY_DELAY) || 0;

const store = createClientStore();
store.registerClasses(defineClasses(store));
const parent = connectParent(store);
const { library, verification } = parent.given;

const pause = (ms = 1) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (condition) => { while (!condition()) await pause(); };

await until(() => store.session !== null); // signed in, with the token the server gave
await new Promise((resolve) => store.subscribe(library, "library", resolve)); // its counts, and the verification
const query = await store.session.browse();
await new Promise((resolve) => store.subscribe(query, "list", resolve)); // the pictures, without their thumbnails
const loaded = (picture) => store.world.meta(picture).sync.loaded === "loaded";

/** What a picture's original says of it now: the fields to write, and the problem, if any. */
function examine(picture) {
  let bytes;
  try {
    bytes = readFileSync(join(ORIGINALS, picture.original));
  } catch (error) {
    if (error.code === "ENOENT") return { problem: "missing", fields: {} };
    throw error;
  }
  const checksum = createHash("sha256").update(bytes).digest("hex");
  const changed = picture.checksum !== null && picture.checksum !== checksum;
  let fields;
  try {
    const { format, width, height } = infoOf(bytes);
    readImage(bytes); // the whole picture decodes
    fields = { checksum, format, width, height, broken: false };
  } catch (error) {
    return { problem: "unreadable", fields: { checksum, broken: true } };
  }
  return { problem: changed ? "changed" : null, fields };
}

let checked = 0;
let problems = 0;
let fixed = 0;

/** Examines a batch of the page shown, and writes what it found, in one transaction. */
async function verifyBatch(pictures) {
  const found = [];
  for (const picture of pictures) {
    // Removed meanwhile: it has left the page, and is not the verifier's to write any more.
    if (!query.items.includes(picture)) continue;
    const { problem, fields } = examine(picture);
    found.push({ picture, problem, fields });
  }
  store.world.transaction(() => {
    for (const { picture, problem, fields } of found) {
      checked++;
      if (problem !== null) problems++;
      const readable = problem === null || problem === "changed";
      if (readable && ["format", "width", "height", "broken"].some((field) => picture[field] !== fields[field])) fixed++;
      // Only what differs is written: a pass that finds nothing new writes only its counts.
      for (const [field, value] of Object.entries({ ...fields, problem })) {
        if (picture[field] !== value) picture[field] = value;
      }
    }
    verification.checked = checked;
    verification.problems = problems;
    verification.fixed = fixed;
  });
  await pause(DELAY); // its messages go, and the server's come, between batches
}

// A page at a time: the next is the page after the last entry of this one, so that a picture
// imported meanwhile is verified if it comes later, and one removed meanwhile is not.
for (;;) {
  const page = [...query.items];
  for (let at = 0; at < page.length; at += BATCH) await verifyBatch(page.slice(at, at + BATCH));
  if (!query.more) break;
  const start = query.start;
  const end = query.end;
  store.world.transaction(() => { query.pageAfter = end; });
  await until(() => (query.start === null || query.start.sequence !== start.sequence) && [...query.items].every(loaded));
}

await until(() => store.pending.length === 0); // every transaction confirmed
parent.close();
