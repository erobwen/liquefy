/**
 * The thread that starts programs for runProcess (jobs.js). Starting a process blocks the thread
 * that starts it: on Windows, for 5 to 20 ms (measured 2026-12-02), during which a server on that
 * thread answers no one. Here it blocks this thread instead.
 *
 * Messages in: { run: id, command, args, cwd, env, input, lines, tree } and { kill: id, grace }. A
 * kill sends SIGTERM, and SIGKILL after `grace` milliseconds if the program is still there; with
 * `tree`, to the processes it started too (processes.js).
 * Messages out: { id, pid, group } when a program has started, { id, lines: [[stream, line]] } as
 * it writes lines (with `lines`), { id, code, signal, stdout, stderr } when it has exited, and
 * { id, error } when it could not be started.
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
  const { run: id, command, args, cwd, env, input, lines = false, tree = false } = message;
  let child;
  try {
    child = spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, detached: detachForTree(tree) });
  } catch (error) {
    parentPort.postMessage({ id, error: error.message });
    return;
  }
  children.set(id, { child, tree });
  if (child.pid !== undefined) parentPort.postMessage({ id, pid: child.pid, group: detachForTree(tree) });
  // What it writes: the end of each stream kept, and its lines passed on as they come
  const kept = { stdout: "", stderr: "" };
  const partial = { stdout: "", stderr: "" };
  const take = (stream) => (chunk) => {
    const text = chunk.toString();
    kept[stream] = (kept[stream] + text).slice(-65536);
    if (lines) passLines(id, stream, partial, text);
  };
  let done = false;
  const finish = (result) => {
    if (done) return;
    done = true;
    children.delete(id);
    // The last lines, unfinished, are passed on too
    const last = lines ? ["stdout", "stderr"].filter((stream) => partial[stream] !== "").map((stream) => [stream, partial[stream]]) : [];
    if (last.length > 0) parentPort.postMessage({ id, lines: last });
    parentPort.postMessage({ id, ...result });
  };
  child.stdout.on("data", take("stdout"));
  child.stderr.on("data", take("stderr"));
  child.on("error", (error) => finish({ error: error.message }));
  child.on("close", (code, signal) => finish({ code, signal, stdout: kept.stdout, stderr: kept.stderr }));
  child.stdin.on("error", () => {}); // a program that exits without reading its input
  child.stdin.end(input === null ? undefined : input);
});

/** A chunk of a stream as its whole lines, passed on in one message; what follows the last newline waits for the rest. */
function passLines(id, stream, partial, text) {
  const parts = (partial[stream] + text).split("\n");
  partial[stream] = parts.pop();
  if (parts.length > 0) parentPort.postMessage({ id, lines: parts.map((line) => [stream, line.endsWith("\r") ? line.slice(0, -1) : line]) });
}
