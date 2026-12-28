import { simulate } from "./simulation.js";

// The whole stack, simulated (simulation.js): a few seeds of each kind here, many more with
// `node tools/simulate.js`.
describe("the simulation of the whole stack", function () {
  this.timeout(120000);
  for (const seed of [1, 2, 3, 4]) {
    it("keeps clients converged, refuses what it should, and leaks nothing (seed " + seed + ")", async function () {
      await simulate({ seed, steps: 200 });
    });
  }
  for (const seed of [5, 6]) {
    it("does so with selections delivered gradually (seed " + seed + ")", async function () {
      await simulate({ seed, steps: 200, gradual: true });
    });
  }
  for (const seed of [7, 8]) {
    it("does so on LMDB, restarting from the files (seed " + seed + ")", async function () {
      await simulate({ seed, steps: 200, lmdb: true });
    });
  }
});

// Seeds that found bugs, kept as they are: they repeat runs that went wrong before.
describe("the simulation of the whole stack, again where it found bugs", function () {
  this.timeout(120000);
  const found = [
    [151, {}, "a field written while its object left every selection stayed missing"],
    [106, { gradual: true }, "a client cut off after welcome resumed from the welcome's commit"],
    [282, {}, "objects a lost answer would have named were made twice"],
    [317, { gradual: true }, "an object first named in a refusal's values was made without its class"],
    [364, { gradual: true }, "a selection growing a slice at a time read a reclaimed folder"],
  ];
  for (const [seed, options, what] of found) {
    it("seed " + seed + ": " + what, async function () {
      await simulate({ seed, steps: 200, ...options });
    });
  }
});
