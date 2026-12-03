#!/usr/bin/env node
/**
 * The test bench (Fountain whitepaper, section 8.19): how the stack holds up with thousands of
 * pictures. The server runs in a process of its own, on LMDB, as it would in production; this
 * process is its clients.
 *
 *   node bench.js [--pictures=1000] [--previews=500] [--concurrency=8] [--removeDelay=20]
 *
 * It measures, while it imports, verifies the originals, searches, makes previews, and removes everything:
 *   - how long the server takes to answer, from a connection that pings it all the while: the
 *     time a click would wait (median, 95th percentile, longest);
 *   - how long a client is busy applying one message from the server: the longest is how long
 *     the page would freeze;
 *   - for a client that arrives when the library is there: how long until its whole selection
 *     has arrived, and how large it is.
 */

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, readdirSync, existsSync } from "node:fs";
import { tmpdir, setPriority, constants } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createClientStore } from "@liquefy/fountain/client";
import { connectWebSocket } from "@liquefy/fountain/client/websocket";
import { defineClasses, CODE, PAGE_SIZE } from "./shared/classes.js";
import { generateOriginals } from "./converter/generate.js";

const here = dirname(fileURLToPath(import.meta.url));
const options = { pictures: 1000, previews: 500, concurrency: 8, removeDelay: 20 };
for (const arg of process.argv.slice(2)) {
  const match = /^--([A-Za-z]+)=(\d+)$/.exec(arg);
  if (match) options[match[1]] = Number(match[2]);
}

// With TRACE, gaps in this process's own event loop: what a client waits for that is not the server.
if (process.env.TRACE) {
  let last = performance.now();
  setInterval(() => {
    const now = performance.now();
    if (now - last > 200) console.log("BENCH gap " + Math.round(performance.timeOrigin + last) + " " + (now - last).toFixed(0) + "ms");
    last = now;
  }, 20).unref();
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(condition, what, ms = 600000) {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error("Timed out waiting for " + what + ".");
    await sleep(20);
  }
}

/** The server, in a process of its own. */
async function startServer(originals, data) {
  const child = spawn(process.execPath, [join(here, "server.js")], {
    env: { ...process.env, PORT: "0", VITE: "0", DATA: data, ORIGINALS: originals, DELAY: "0", CONCURRENCY: String(options.concurrency), LMDB_NOSYNC: process.env.LMDB_NOSYNC || "0", ...(process.env.PROFILE_FILE ? { PROFILE_FILE: process.env.PROFILE_FILE } : {}), REMOVE_DELAY: String(options.removeDelay) },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  // Above normal, so that the operating system does not run it on its slowest cores, as it may a
  // process in the background; what it starts, the converters, inherit it. And this process too.
  try {
    setPriority(child.pid, constants.priority.PRIORITY_ABOVE_NORMAL);
    setPriority(constants.priority.PRIORITY_ABOVE_NORMAL);
  } catch (error) {
    // not allowed here: the numbers may vary more
  }
  let output = "";
  child.stderr.on("data", (chunk) => { output += chunk; });
  const port = await new Promise((resolve, reject) => {
    child.stdout.on("data", (chunk) => {
      output += chunk;
      const match = /localhost:(\d+)/.exec(output);
      if (match) resolve(Number(match[1]));
    });
    child.on("exit", () => reject(new Error("The server stopped: " + output)));
  });
  return { child, port, url: "ws://127.0.0.1:" + port + "/fountain" };
}

/** A connection that pings the server, one ping at a time, and records how long each answer takes. */
function pinger(url, signature) {
  const socket = new WebSocket(url);
  const samples = [];
  let sent = 0;
  let running = false;
  let pinging = false;
  socket.onopen = () => socket.send(JSON.stringify({ type: "hello", protocol: 1, code: CODE, classes: signature, client: "pinger" }));
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.type === "welcome") running = true;
    if (message.type === "pong") {
      samples.push(performance.now() - sent);
      setTimeout(ping, 10);
    }
  };
  const ping = () => {
    if (socket.readyState !== 1) return;
    sent = performance.now();
    socket.send(JSON.stringify({ type: "ping" }));
  };
  return {
    ready: () => until(() => running, "the pinger"),
    /** Starts pinging, or, if it pings already, starts counting anew: one ping at a time, always. */
    start() {
      samples.length = 0;
      if (!pinging) {
        pinging = true;
        ping();
      }
    },
    take() {
      const sorted = [...samples].sort((a, b) => a - b);
      const at = (q) => (sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]);
      samples.length = 0;
      return { count: sorted.length, median: at(0.5), p95: at(0.95), max: sorted.at(-1) || 0 };
    },
    close() { socket.close(); },
  };
}

/** A client store over a WebSocket, which records how long it is busy with each message, and how much arrives. */
async function client(url, name) {
  const store = createClientStore({ code: CODE });
  store.registerClasses(defineClasses(store));
  const busy = { longest: 0, bytes: 0, messages: 0 };
  const receive = store.receive.bind(store);
  store.receive = (message) => {
    busy.bytes += JSON.stringify(message).length;
    busy.messages++;
    const before = performance.now();
    receive(message);
    busy.longest = Math.max(busy.longest, performance.now() - before);
  };
  const transport = connectWebSocket(store, url, { minDelay: 50 });
  await until(() => store.session !== null, "the session of " + name);
  store.token = await store.session.signIn(name, "pictures");
  await until(() => store.session.home, "the library, for " + name);
  return {
    store, transport, busy,
    reset() { busy.longest = 0; busy.bytes = 0; busy.messages = 0; },
    get library() { return store.session.home; },
  };
}

const ms = (value) => (value < 10 ? value.toFixed(1) : value.toFixed(0)) + " ms";
const latency = ({ median, p95, max }) => `${ms(median)} / ${ms(p95)} / ${ms(max)}`;
const rows = [];
const row = (step, values) => {
  rows.push({ step, ...values });
  console.log(step.padEnd(34), Object.entries(values).map(([key, value]) => key + " " + value).join(" | "));
};

const originals = join(tmpdir(), "pictures-bench", "originals-" + options.pictures);
console.log(`Pictures: ${options.pictures}, previews: ${options.previews}, conversions at once: ${options.concurrency}, ${options.removeDelay} ms added to each directory's deletion.\n`);
generateOriginals(originals, options.pictures);
const data = mkdtempSync(join(tmpdir(), "pictures-bench-data-"));
const server = await startServer(originals, data);
try {
  const ann = await client(server.url, "ann");
  const ping = pinger(server.url, ann.store.signature());
  await ping.ready();
  let subscribed = false;
  ann.store.subscribe(ann.library, "library", () => { subscribed = true; });
  await until(() => subscribed, "ann's subscription");

  // Import, with a client watching the library grow.
  ping.start();
  ann.reset();
  let begun = performance.now();
  await ann.store.session.importOriginals();
  await until(() => ann.library.stats.pictures === options.pictures && ann.library.importJob && ann.library.importJob.state === "done", "the import");
  row("import", { time: ms(performance.now() - begun), "server answers (median / p95 / max)": latency(ping.take()), "watching client's longest message": ms(ann.busy.longest) });

  // A client that arrives now: the whole library in one selection.
  ping.start();
  const ben = await client(server.url, "ben");
  begun = performance.now();
  let arrived = false;
  ben.store.subscribe(ben.library, "library", () => { arrived = true; });
  await until(() => arrived, "ben's selection");
  row("a new client subscribes", { "until whole": ms(performance.now() - begun), size: (ben.busy.bytes / 1e6).toFixed(1) + " MB", "longest message": ms(ben.busy.longest), "server answers": latency(ping.take()) });

  // A verification of every original, by a worker client, with both clients watching: the
  // first pass, which writes every picture's checksum.
  ping.start();
  ann.reset();
  ben.reset();
  begun = performance.now();
  await ann.store.session.verify();
  await until(() => ann.library.verification && ann.library.verification.job && ann.library.verification.job.state === "done", "the verification");
  row("verify", { time: ms(performance.now() - begun), checked: ann.library.verification.checked, "server answers": latency(ping.take()), "clients' longest message": ms(Math.max(ann.busy.longest, ben.busy.longest)) });

  // A search through every picture by name, a hundred a page, by a client that arrives now:
  // what it waits for the first page, and for each page after, while the server answers others.
  ping.start();
  const cy = await client(server.url, "cy");
  begun = performance.now();
  const search = await cy.store.session.search("");
  let found = false;
  const searching = cy.store.subscribe(search, "search", () => { found = true; });
  await until(() => found, "the search");
  const firstPage = performance.now() - begun;
  const firstBytes = cy.busy.bytes;
  let slowestPage = 0;
  let turned = 0;
  while (search.more) {
    const before = performance.now();
    const end = search.end;
    const start = search.start;
    cy.store.world.transaction(() => { search.pageAfter = end; });
    await until(() => search.start !== null && search.start.sequence !== start.sequence && [...search.items].every((picture) => cy.store.world.meta(picture).sync.loaded === "loaded"), "a page");
    slowestPage = Math.max(slowestPage, performance.now() - before);
    turned++;
  }
  searching.release();
  row("search, a new client", { "first page": ms(firstPage), size: (firstBytes / 1e3).toFixed(0) + " kB", pages: turned + 1, "slowest page": ms(slowestPage), "server answers": latency(ping.take()) });
  cy.transport.close();

  // Previews of the first pictures, with both clients watching.
  const wanted = ann.library.pages.flatMap((page) => [...page.pictures]).slice(0, options.previews);
  const doneBefore = ann.library.stats.done + ann.library.stats.failed;
  ping.start();
  ann.reset();
  ben.reset();
  begun = performance.now();
  let slowestCall = 0;
  for (let i = 0; i < wanted.length; i += PAGE_SIZE) {
    const before = performance.now();
    await ann.store.session.preview(...wanted.slice(i, i + PAGE_SIZE));
    slowestCall = Math.max(slowestCall, performance.now() - before);
  }
  await until(() => ann.library.stats.done + ann.library.stats.failed - doneBefore >= wanted.length && ann.library.stats.running === 0, "the previews");
  row("previews", { count: wanted.length, time: ms(performance.now() - begun), "slowest call": ms(slowestCall), "server answers": latency(ping.take()), "clients' longest message": ms(Math.max(ann.busy.longest, ben.busy.longest)) });

  // Remove everything: one call for each page. Then the collector, and the slow disk.
  const work = join(data, "work");
  const directories = readdirSync(work).length;
  ping.start();
  ann.reset();
  ben.reset();
  begun = performance.now();
  slowestCall = 0;
  for (const page of [...ann.library.pages]) {
    const before = performance.now();
    await ann.store.session.remove(...page.pictures);
    slowestCall = Math.max(slowestCall, performance.now() - before);
  }
  const answered = performance.now() - begun;
  await until(() => ann.library.stats.pictures === 0 && ben.library.pages.every((page) => page.pictures.length === 0), "the clients to see it");
  const seen = performance.now() - begun;
  const removing = ping.take();
  ping.start();
  await until(() => !existsSync(work) || readdirSync(work).length === 0, "the directories to be deleted");
  row("remove everything", {
    "all calls answered": ms(answered), "slowest call": ms(slowestCall), "clients see it": ms(seen),
    "server answers": latency(removing), "clients' longest message": ms(Math.max(ann.busy.longest, ben.busy.longest)),
  });
  row("  and in the background", { directories, "all deleted after": ms(performance.now() - begun), "server answers meanwhile": latency(ping.take()) });

  ping.close();
  ann.transport.close();
  ben.transport.close();
} finally {
  if (process.env.PROFILE_FILE) {
    const written = new Promise((resolve) => server.child.once("message", resolve));
    server.child.send("profile");
    await Promise.race([written, sleep(20000)]);
  }
  const exited = new Promise((resolve) => server.child.once("exit", resolve));
  server.child.kill("SIGINT");
  await Promise.race([exited, sleep(15000)]);
  rmSync(data, { recursive: true, force: true });
}
