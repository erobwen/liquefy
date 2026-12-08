// A server whose one job kills it, on every run: SIGKILL, so it does not close. Each start
// appends the job, as it is once jobs are started, to the log in argv[3], as a line of JSON.
// Run on the database in argv[2].
import { appendFileSync } from "node:fs";
import { LmdbStore } from "@liquefy/aquifer/lmdb";
import { open } from "@liquefy/deepwell";
import { createFountain, Job } from "../../index.js";

const store = new LmdbStore(process.argv[2], { warn: () => {} });
const well = open({ store });
const fountain = createFountain({ well, superUser: { name: "admin", password: "x" }, scrypt: { N: 1 << 10, r: 8, p: 1 } });
if (well.root.job === undefined) well.atomic(() => { well.root.job = fountain.enqueue(new Job("crash")); });
fountain.startJobs({ bootRestarts: 2, handlers: { crash: () => { process.kill(process.pid, "SIGKILL"); return new Promise(() => {}); } } });
const { state, boots, error } = well.root.job;
appendFileSync(process.argv[3], JSON.stringify({ state, boots: boots || 0, error }) + "\n");
if (state !== "queued" && state !== "running") {
  fountain.close();
  well.close();
  await store.close();
} else {
  // The jobs' timers do not keep a process alive, and this one has no socket that would: it
  // is kept alive until its job kills it.
  setInterval(() => {}, 1000);
}
