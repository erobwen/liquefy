// A server in a process of its own, which forks a worker client that holds, and prints its pid.
// A test kills this server, and sees that the worker does not outlive it.
import { fileURLToPath } from "node:url";
import { MemoryStore } from "@liquefy/aquifer";
import { open } from "@liquefy/deepwell";
import { createFountain } from "../../index.js";

const well = open({ store: new MemoryStore() });
const fountain = createFountain({ well, superUser: { name: "admin", password: "x" }, scrypt: { N: 1 << 10, r: 8, p: 1 } });
const worker = fountain.fork(fileURLToPath(new URL("./endingWorker.js", import.meta.url)), {
  user: fountain.superUser,
  env: { WORKER_END: "hold", WORKER_PIDFILE: process.argv[2] },
});
process.stdout.write("server " + process.pid + " worker " + worker.pid + "\n");
setInterval(() => {}, 1 << 30);
