/**
 * The thumbnailer: a worker client (Fountain's documents/workers.md), started by the "thumbnails"
 * job with fountain.fork(), signed in as the library's thumbnailer user. It pages through the
 * library's pictures, a live query of a hundred at a time, as any client does (Fountain's
 * queries.md), and for each picture that has no thumbnail reads and decodes its original, scales
 * it down, and gives the picture the thumbnail: an object the worker makes itself, a batch of
 * pictures a transaction. Every client that shows thumbnails sees them arrive, and every client
 * sees the counts grow.
 *
 * It subscribes to the pictures without their thumbnails (the selector "list"): it needs to
 * know which have one, not to hold them. Decoding and scaling thousands of pictures is the work
 * the server's own thread is spared.
 *
 * Environment: ORIGINALS, the directory of originals; THUMBNAIL_BATCH, pictures a transaction
 * (20); THUMBNAIL_DELAY, milliseconds to wait between batches (0), to watch it, or to cancel it
 * in tests.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createClientStore } from "@liquefy/fountain/client";
import { connectParent } from "@liquefy/fountain/client/parent";
import { defineClasses } from "../shared/classes.js";
import { readImage, writeImage, operate } from "../converter/images.js";

const ORIGINALS = process.env.ORIGINALS;
const BATCH = Number(process.env.THUMBNAIL_BATCH) || 20;
const DELAY = Number(process.env.THUMBNAIL_DELAY) || 0;

const store = createClientStore();
const classes = defineClasses(store);
store.registerClasses(classes);
const { PicturesThumbnail: Thumbnail } = classes;
const parent = connectParent(store);
const { library, thumbnailing } = parent.given;

const pause = (ms = 1) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (condition) => { while (!condition()) await pause(); };

await until(() => store.session !== null); // signed in, with the token the server gave
await new Promise((resolve) => store.subscribe(library, "library", resolve)); // its counts, and the thumbnailing
const query = await store.session.browse();
await new Promise((resolve) => store.subscribe(query, "list", resolve));
const loaded = (picture) => store.world.meta(picture).sync.loaded === "loaded";

/** A picture's thumbnail, from its original: what a Thumbnail holds, or null if it cannot be made. */
function thumbnailOf(picture) {
  try {
    const small = operate(readImage(readFileSync(join(ORIGINALS, picture.original))), "thumb");
    return { data: new Uint8Array(writeImage(small, "bmp")), width: small.width, height: small.height };
  } catch (error) {
    return null; // missing or unreadable: the verifier says which
  }
}

let checked = 0;
let made = 0;
let failed = 0;

/** Makes the thumbnails a batch of the page shown lacks, and gives them, in one transaction. */
async function thumbnailBatch(pictures) {
  const found = [];
  for (const picture of pictures) {
    // Removed meanwhile: it has left the page, and is not the thumbnailer's to write any more.
    if (!query.items.includes(picture)) continue;
    found.push({ picture, thumbnail: picture.thumbnail === null ? thumbnailOf(picture) : undefined });
  }
  store.world.transaction(() => {
    for (const { picture, thumbnail } of found) {
      checked++;
      if (thumbnail === undefined || picture.thumbnail !== null) continue; // it has one
      if (thumbnail === null) failed++;
      else {
        picture.thumbnail = new Thumbnail(thumbnail.data, thumbnail.width, thumbnail.height);
        made++;
      }
    }
    thumbnailing.checked = checked;
    thumbnailing.made = made;
    thumbnailing.failed = failed;
  });
  await pause(DELAY); // its messages go, and the server's come, between batches
}

// A page at a time: the next is the page after the last entry of this one, so that a picture
// imported meanwhile gets its thumbnail if it comes later, and one removed meanwhile does not.
for (;;) {
  const page = [...query.items];
  for (let at = 0; at < page.length; at += BATCH) await thumbnailBatch(page.slice(at, at + BATCH));
  if (!query.more) break;
  const start = query.start;
  const end = query.end;
  store.world.transaction(() => { query.pageAfter = end; });
  await until(() => (query.start === null || query.start.sequence !== start.sequence) && [...query.items].every(loaded));
}

await until(() => store.pending.length === 0); // every transaction confirmed
parent.close();
