// A worker client that ends in the way WORKER_END says, for the tests of how a worker ends
// (documents/workers.md, "How a worker ends"). It connects first, and signs in, unless the way
// is one that ends before.
//
//   throw        throws an error that nothing catches
//   exit3        writes to stderr, and exits with code 3
//   busy         loops without end, and so answers no heartbeat
//   ignore-term  ignores SIGTERM, and waits
//   grandchild   starts a program that waits, writes its pid to WORKER_PIDFILE, and waits
//   hold         waits, until stopped or its server is gone
//   done         ends at once, with code 0

import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createClientStore } from "../../client/store.js";
import { connectParent } from "../../client/parent.js";

const way = process.env.WORKER_END;
const store = createClientStore();
connectParent(store);
while (store.session === null || store.session.user === null) await new Promise((resolve) => setTimeout(resolve, 2));
if (process.env.WORKER_PIDFILE && way !== "grandchild") writeFileSync(process.env.WORKER_PIDFILE, String(process.pid));

const forever = () => new Promise(() => setInterval(() => {}, 1 << 30));
if (way === "throw") {
  setTimeout(() => { throw new Error("A bad book."); }, 5);
  await forever();
} else if (way === "exit3") {
  process.stderr.write("first line\ncannot convert book 17\n");
  process.exit(3);
} else if (way === "busy") {
  setTimeout(() => { for (;;) { /* answers nothing */ } }, 20);
  await forever();
} else if (way === "ignore-term") {
  process.on("SIGTERM", () => {});
  await forever();
} else if (way === "grandchild") {
  const program = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  writeFileSync(process.env.WORKER_PIDFILE, String(program.pid));
  await forever();
} else if (way === "hold") {
  await forever();
} else {
  process.exit(0);
}
