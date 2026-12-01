#!/usr/bin/env node
/**
 * Makes a directory of original pictures to import: `count` of them, in the three formats, of
 * different sizes, with names. One in a hundred is broken, so that conversions can fail.
 *
 *   node generate.js <directory> <count>
 */

import { mkdirSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { generate, writeImage, FORMATS } from "./images.js";

const WORDS = ["harbour", "meadow", "lantern", "glacier", "orchard", "canyon", "lighthouse", "market", "station", "forest",
  "bridge", "island", "garden", "river", "cathedral", "desert", "village", "summit", "bay", "valley"];

/** Makes the originals, unless the directory has them already. Returns how many there are. */
export function generateOriginals(directory, count) {
  mkdirSync(directory, { recursive: true });
  const present = readdirSync(directory).length;
  if (present >= count) return present;
  for (let i = present; i < count; i++) {
    const format = FORMATS[i % FORMATS.length];
    const width = 64 + ((i * 37) % 5) * 48;
    const height = 64 + ((i * 53) % 4) * 48;
    const name = WORDS[i % WORDS.length] + "-" + String(i).padStart(5, "0") + "." + format;
    let bytes = writeImage(generate(i + 1, width, height), format);
    if (i % 100 === 99) bytes = bytes.subarray(0, 40); // broken: its header promises more than there is
    writeFileSync(join(directory, name), bytes);
  }
  return count;
}

if (process.argv[1] && process.argv[1].endsWith("generate.js")) {
  const [directory, count] = process.argv.slice(2);
  if (!directory || !count) {
    process.stderr.write("Usage: generate.js <directory> <count>\n");
    process.exit(1);
  }
  console.log(generateOriginals(directory, Number(count)) + " originals in " + directory);
}
