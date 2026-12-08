/**
 * The thread that starts programs for runProcess (jobs.js). Starting a process blocks the thread
 * that starts it: on Windows, for 5 to 20 ms (measured 2026-12-02), during which a server on that
 * thread answers no one. Here it blocks this thread instead.
 *
 * Messages in: { run: id, command, args, cwd, env, input, lines, tree } and { kill: id, grace }.
 * Messages out: { id, pid, group } when a program has started, { id, lines: [[stream, line]] } as
 * it writes lines (with `lines`), { id, code, signal, stdout, stderr } when it has exited, and
 * { id, error } when it could not be started.
 *
 * With `tree`, a program is the leader of a process group of its own (on Windows, of a process
 * tree), and is stopped with every process it started: a PHP that started a Java goes with its
 * Java. Stopping is SIGTERM, then SIGKILL after `grace` milliseconds if it has not ended.
 */

import { parentPort } from "node:worker_threads";
import { spawn, spawnSync } from "node:child_process";

const WINDOWS = process.platform === "win32";
const children = new Map(); // id → { child, tree, timer }

parentPort.on("message", (message) => {
  if (message.kill !== undefined) return stop(message.kill, message.grace);
  run(message);
});

function run({ run: id, command, args, cwd, env, input, lines, tree }) {
  // Started, in a group of its own if its tree is to be stopped with it
  let child;
  try {
    child = spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, detached: Boolean(tree) && !WINDOWS });
  } catch (error) {
    parentPort.postMessage({ id, error: error.message });
    return;
  }
  children.set(id, { child, tree: Boolean(tree), timer: null });
  if (child.pid !== undefined) parentPort.postMessage({ id, pid: child.pid, group: Boolean(tree) && !WINDOWS });
  // What it writes: the end of each stream kept, and its lines passed on as they come
  const kept = { stdout: "", stderr: "" };
  const partial = { stdout: "", stderr: "" };
  const take = (stream) => (chunk) => {
    const text = chunk.toString();
    kept[stream] = (kept[stream] + text).slice(-65536);
    if (lines) passLines(id, stream, partial, text);
  };
  child.stdout.on("data", take("stdout"));
  child.stderr.on("data", take("stderr"));
  // Ended: the last lines, unfinished, passed on too
  let done = false;
  const finish = (result) => {
    if (done) return;
    done = true;
    const entry = children.get(id);
    if (entry?.timer) clearTimeout(entry.timer);
    children.delete(id);
    const last = lines ? ["stdout", "stderr"].filter((stream) => partial[stream] !== "").map((stream) => [stream, partial[stream]]) : [];
    if (last.length > 0) parentPort.postMessage({ id, lines: last });
    parentPort.postMessage({ id, ...result });
  };
  child.on("error", (error) => finish({ error: error.message }));
  child.on("close", (code, signal) => finish({ code, signal, stdout: kept.stdout, stderr: kept.stderr }));
  child.stdin.on("error", () => {}); // a program that exits without reading its input
  child.stdin.end(input === null ? undefined : input);
}

/** A chunk of a stream as its whole lines, passed on in one message; what follows the last newline waits for the rest. */
function passLines(id, stream, partial, text) {
  const parts = (partial[stream] + text).split("\n");
  partial[stream] = parts.pop();
  if (parts.length > 0) parentPort.postMessage({ id, lines: parts.map((line) => [stream, line.endsWith("\r") ? line.slice(0, -1) : line]) });
}

/** A program stopped: SIGTERM, then SIGKILL after `grace` ms (at once with none); its whole tree, if it was started so. */
function stop(id, grace = 5000) {
  const entry = children.get(id);
  if (!entry) return;
  if (grace <= 0) return signal(entry, "SIGKILL");
  signal(entry, "SIGTERM");
  if (entry.timer === null) entry.timer = setTimeout(() => children.has(id) && signal(entry, "SIGKILL"), grace);
}

function signal({ child, tree }, name) {
  // The tree on Windows (taskkill /T, forced for SIGKILL), the group elsewhere, or the program alone
  if (tree && WINDOWS) {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", ...(name === "SIGKILL" ? ["/F"] : [])], { windowsHide: true });
    return;
  }
  try {
    if (tree) process.kill(-child.pid, name);
    else child.kill(name);
  } catch {
    // (Ended meanwhile: nothing to stop)
  }
}
