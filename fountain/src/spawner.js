/**
 * The thread that starts programs for runProcess (jobs.js). Starting a process blocks the thread
 * that starts it: on Windows, for 5 to 20 ms (measured 2026-12-02), during which a server on that
 * thread answers no one. Here it blocks this thread instead.
 *
 * Messages in: { run: id, command, args, cwd, env, input, tree } and { kill: id, grace }. A kill
 * sends SIGTERM, and SIGKILL after `grace` milliseconds if the program is still there; with
 * `tree`, to the processes it started too (processes.js).
 * Messages out: { id, code, stdout, stderr } when a program has exited, { id, error } when it
 * could not be started.
 */

import { parentPort } from "node:worker_threads";
import { spawn } from "node:child_process";
import { killProcess, detachForTree } from "./processes.js";

const children = new Map(); // id → { child, tree }

parentPort.on("message", (message) => {
  if (message.kill !== undefined) {
    const entry = children.get(message.kill);
    if (!entry) return;
    killProcess(entry.child, "SIGTERM", entry.tree);
    const grace = message.grace === undefined ? 5000 : message.grace;
    setTimeout(() => {
      if (children.get(message.kill) === entry) killProcess(entry.child, "SIGKILL", entry.tree);
    }, grace).unref();
    return;
  }
  const { run: id, command, args, cwd, env, input, tree = false } = message;
  let child;
  try {
    child = spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, detached: detachForTree(tree) });
  } catch (error) {
    parentPort.postMessage({ id, error: error.message });
    return;
  }
  children.set(id, { child, tree });
  let stdout = "";
  let stderr = "";
  let done = false;
  const finish = (result) => {
    if (done) return;
    done = true;
    children.delete(id);
    parentPort.postMessage({ id, ...result });
  };
  child.stdout.on("data", (chunk) => { stdout = (stdout + chunk).slice(-65536); });
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-65536); });
  child.on("error", (error) => finish({ error: error.message }));
  child.on("close", (code) => finish({ code, stdout, stderr }));
  child.stdin.on("error", () => {}); // a program that exits without reading its input
  child.stdin.end(input === null ? undefined : input);
});
