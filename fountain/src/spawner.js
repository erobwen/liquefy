/**
 * The thread that starts programs for runProcess (jobs.js). Starting a process blocks the thread
 * that starts it: on Windows, for 5 to 20 ms (measured 2026-12-02), during which a server on that
 * thread answers no one. Here it blocks this thread instead.
 *
 * Messages in: { run: id, command, args, cwd, env, input, lines, tree, keep } and { kill: id, grace }. A
 * kill sends SIGTERM, and SIGKILL after `grace` milliseconds if the program is still there; with
 * `tree`, to the processes it started too (processes.js).
 * Messages out: { id, pid, group } when a program has started, { id, lines: [[stream, line]] } as
 * it writes lines (with `lines`), { id, code, signal, stdout, stderr } when it has exited, and
 * { id, error } when it could not be started.
 */

import { parentPort } from "node:worker_threads";
import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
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
  const { run: id, command, args, cwd, env, input, lines = false, tree = false, keep = 65536 } = message;
  let child;
  try {
    child = spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, detached: detachForTree(tree) });
  } catch (error) {
    parentPort.postMessage({ id, error: error.message });
    return;
  }
  children.set(id, { child, tree });
  if (child.pid !== undefined) parentPort.postMessage({ id, pid: child.pid, group: detachForTree(tree) });
  // What it writes: the end of each stream kept (`keep` characters of it; Infinity: all of it),
  // and its lines passed on as they come - as UTF-8, a character written in two chunks one character
  const kept = { stdout: [], stderr: [] };
  const size = { stdout: 0, stderr: 0 };
  const partial = { stdout: "", stderr: "" };
  const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
  const took = (stream, text) => {
    keepText(kept, size, stream, text, keep);
    if (lines) passLines(id, stream, partial, text);
  };
  const take = (stream) => (chunk) => took(stream, decoders[stream].write(chunk));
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
  child.on("close", (code, signal) => {
    // (What a decoder still holds: the bytes of a character that never came whole)
    for (const stream of ["stdout", "stderr"]) took(stream, decoders[stream].end());
    finish({ code, signal, stdout: kept.stdout.join(""), stderr: kept.stderr.join("") });
  });
  child.stdin.on("error", () => {}); // a program that exits without reading its input
  child.stdin.end(input === null ? undefined : input);
});

/** Text a program wrote, kept: its stream's last `keep` characters (chunks joined at its end, not each time). */
function keepText(kept, size, stream, text, keep) {
  if (text === "") return;
  kept[stream].push(text);
  size[stream] += text.length;
  if (size[stream] <= keep) return;
  const whole = kept[stream].join("").slice(-keep);
  kept[stream] = [whole];
  size[stream] = whole.length;
}

/** A chunk of a stream as its whole lines, passed on in one message; what follows the last newline waits for the rest. */
function passLines(id, stream, partial, text) {
  const parts = (partial[stream] + text).split("\n");
  partial[stream] = parts.pop();
  if (parts.length > 0) parentPort.postMessage({ id, lines: parts.map((line) => [stream, line.endsWith("\r") ? line.slice(0, -1) : line]) });
}
