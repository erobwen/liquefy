#!/usr/bin/env node
/**
 * The converter: a program of its own, run once for each conversion, as an external converter
 * would be. It takes one picture and an output directory, and writes one file there.
 *
 *   node convert.js <input> <output directory> <format> [operation] [--name=result] [--delay=ms]
 *
 * On success it prints, as JSON, the file it wrote and its size: { file, width, height, bytes }.
 * A picture it cannot read makes it exit with code 2, and a message on stderr. `--delay` makes
 * it take at least that long, as a real converter on a large file does.
 */

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { readImage, writeImage, operate, FORMATS, OPERATIONS, ImageError } from "./images.js";

const positional = [];
const options = { name: "result", delay: "0" };
for (const arg of process.argv.slice(2)) {
  const match = /^--([a-z]+)=(.*)$/.exec(arg);
  if (match) options[match[1]] = match[2];
  else positional.push(arg);
}
const [input, output, format, operation = "none"] = positional;

function fail(message, code = 1) {
  process.stderr.write(message + "\n");
  process.exit(code);
}

if (!input || !output || !format) fail("Usage: convert.js <input> <output directory> <format> [operation] [--name=result] [--delay=ms]");
if (!FORMATS.includes(format)) fail("No format \"" + format + "\". Formats: " + FORMATS.join(", ") + ".");
if (!OPERATIONS.includes(operation)) fail("No operation \"" + operation + "\". Operations: " + OPERATIONS.join(", ") + ".");

const started = Date.now();
let result;
try {
  result = operate(readImage(readFileSync(input)), operation);
} catch (error) {
  if (error instanceof ImageError) fail("Cannot read " + input + ": " + error.message, 2);
  fail("Cannot read " + input + ": " + error.message);
}
const bytes = writeImage(result, format);
const wait = Math.max(0, Number(options.delay) - (Date.now() - started));
setTimeout(() => {
  mkdirSync(output, { recursive: true });
  const file = options.name + "." + format;
  writeFileSync(join(output, file), bytes);
  process.stdout.write(JSON.stringify({ file, width: result.width, height: result.height, bytes: bytes.length }) + "\n");
}, wait);
