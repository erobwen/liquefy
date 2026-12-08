/**
 * Ending processes, and telling how they ended: for worker clients (fork, in index.js) and the
 * programs of jobs (runProcess, in jobs.js and spawner.js). Specified in documents/workers.md,
 * "How a worker ends".
 */

import { execFile } from "node:child_process";

/**
 * Sends a signal to a child process, or with `tree` to it and every process it started: on
 * POSIX to its process group, which it leads when it was started `detached`; on Windows by
 * `taskkill /T /F`, which ends the tree at once whatever the signal. Sending to a process that
 * has ended is no error.
 */
export function killProcess(child, signal = "SIGTERM", tree = false) {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  if (tree && process.platform === "win32") {
    execFile("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true }, () => {});
    return;
  }
  if (tree) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch (error) {
      // no group of its own: the child alone
    }
  }
  try {
    child.kill(signal);
  } catch (error) {
    // it has ended
  }
}

/** Whether a child that is to be killed as a tree is started in a process group of its own. */
export const detachForTree = (tree) => tree && process.platform !== "win32";

/**
 * The error a Node process died of, from the end of what it wrote to stderr: the line that
 * names the error, before its stack, or a fatal error of V8, such as running out of memory.
 * Null if there is none.
 */
export function crashIn(stderr) {
  if (typeof(stderr) !== "string" || stderr === "") return null;
  const fatal = /^FATAL ERROR: .*$/m.exec(stderr);
  if (fatal !== null) return fatal[0];
  // The first line that names an error and is followed by its stack: what Node prints of an
  // error that was not caught. The stacks of its causes come after it.
  const lines = stderr.split(/\r?\n/);
  for (let i = 0; i < lines.length - 1; i++) {
    if (/^\s+at /.test(lines[i + 1]) && /^(?:[\w$.]*(?:Error|Exception)|Uncaught)\b/.test(lines[i])) return lines[i].trim();
  }
  return null;
}

/** Keeps the last `size` characters of what a stream gives, and passes it on to `through`, if given. */
export function tail(stream, size, through = null) {
  const kept = { text: "" };
  if (!stream) return kept;
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    if (through) through.write(chunk);
    kept.text = (kept.text + chunk).slice(-size);
  });
  return kept;
}
