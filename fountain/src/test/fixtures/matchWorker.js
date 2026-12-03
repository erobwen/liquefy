// A worker client (whitepaper section 8.21): started by fountain.fork(), it subscribes to two
// tables and a result, finds the pairs of rows with the same key, and writes them to the result
// a batch a transaction, for every client to see as they come. Then it says it is done, waits
// until the server has confirmed what it wrote, and ends.
//
// MATCH_BATCH: pairs written a transaction. MATCH_HOLD: subscribe, and then wait to be stopped.

import { createClientStore } from "../../client/store.js";
import { connectParent } from "../../client/parent.js";
import { defineMatchClasses } from "./matchClasses.js";

const store = createClientStore();
store.registerClasses(defineMatchClasses(store));
const parent = connectParent(store);
const { left, right, result } = parent.given;

const subscribed = (start, selector) => new Promise((resolve) => store.subscribe(start, selector, resolve));
const pause = () => new Promise((resolve) => setTimeout(resolve, 1));
const until = async (condition) => { while (!condition()) await pause(); };

await until(() => store.session !== null); // signed in, with the token the server gave
await Promise.all([subscribed(left, "table"), subscribed(right, "table"), subscribed(result, "result")]);

if (process.env.MATCH_HOLD) {
  await new Promise(() => {}); // until stopped
}

// The work: an index of one table by key, and a pass over the other.
const byKey = new Map();
for (const row of right.rows) {
  if (!byKey.has(row.key)) byKey.set(row.key, []);
  byKey.get(row.key).push(row);
}
const batch = Number(process.env.MATCH_BATCH || 20);
let found = [];
let compared = 0;
const write = () => {
  const pairs = found;
  found = [];
  store.world.transaction(() => {
    for (const [a, b] of pairs) result.matches.push(store.synchronized({ left: a, right: b }));
    result.compared = compared;
  });
};
for (const row of left.rows) {
  compared++;
  for (const other of byKey.get(row.key) || []) {
    found.push([row, other]);
    if (found.length >= batch) {
      write();
      await pause(); // its messages go, and the server's come, between batches
    }
  }
}
write();
store.world.transaction(() => { result.done = true; });
await until(() => store.pending.length === 0); // every transaction confirmed
parent.close();
