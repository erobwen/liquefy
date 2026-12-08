// A thread that answers, for threads.test.js: sums, a count it keeps between asks, an ask that
// throws, one that answers later, one that ends the thread, and one whose answer can't be copied.
import { workerData } from "node:worker_threads";
import { answerAsks } from "../../threads.js";

let asked = 0;
answerAsks({
  sum: (...numbers) => numbers.reduce((total, n) => total + n, 0),
  count: () => ++asked,
  given: () => workerData,
  fails: (message) => { throw new TypeError(message); },
  later: (ms, value) => new Promise((resolve) => setTimeout(() => resolve(value), ms)),
  crash: () => { setTimeout(() => { throw new Error("crashed on purpose"); }, 0); return new Promise(() => {}); },
  exits: () => process.exit(3),
  uncopyable: () => ({ f: () => 1 }),
});
