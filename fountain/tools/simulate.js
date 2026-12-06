// Runs the full-stack simulation (src/test/simulation.js) over many seeds, and reports each
// failure with the command that repeats it.
//
//   node tools/simulate.js                       seeds 1 to 100, 200 steps, every kind
//   node tools/simulate.js --seeds 1-1000 --steps 400
//   node tools/simulate.js --seeds 17 --kind lmdb       one run, to repeat a failure
//
// Kinds: memory, gradual, lmdb, or all (the default), which runs each seed as one of the three.
import { simulate } from "../src/test/simulation.js";

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const at = args.indexOf("--" + name);
  return at === -1 ? fallback : args[at + 1];
};
const [from, to = from] = option("seeds", "1-100").split("-").map(Number);
const steps = Number(option("steps", 200));
const kind = option("kind", "all");
const KINDS = ["memory", "gradual", "lmdb"];

const failures = [];
const totals = {};
const started = Date.now();
let runs = 0;
for (let seed = from; seed <= to; seed++) {
  const which = kind === "all" ? KINDS[seed % KINDS.length] : kind;
  runs++;
  try {
    const done = await simulate({ seed, steps, gradual: which === "gradual", lmdb: which === "lmdb" });
    for (const [key, value] of Object.entries(done)) if (key !== "seed") totals[key] = (totals[key] || 0) + value;
    process.stdout.write(".");
  } catch (error) {
    process.stdout.write("F");
    failures.push({ seed, which, message: error.message, stack: error.stack });
  }
}
const seconds = ((Date.now() - started) / 1000).toFixed(0);
console.log(`\n${runs} runs of ${steps} steps in ${seconds} s: ${failures.length} failed.`);
// What the runs that passed did, in all: each mechanism should have been exercised.
console.log("In all: " + Object.entries(totals).map(([key, value]) => key + " " + value).join(", "));
for (const { seed, which, message } of failures) {
  console.log(`\n  ${message}\n    node tools/simulate.js --seeds ${seed} --kind ${which} --steps ${steps}`);
}
if (failures.length > 0 && args.includes("--stacks")) for (const failure of failures) console.log("\n" + failure.stack);
process.exitCode = failures.length > 0 ? 1 : 0;
