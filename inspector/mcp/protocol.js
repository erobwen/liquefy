/**
 * The Model Context Protocol, as much of it as a server of tools needs, over two streams: one
 * JSON-RPC message a line, in and out (MCP's stdio transport). Written here rather than taken
 * from a package: it is a few messages, and the inspector then needs nothing more to be installed.
 *
 *   const served = serveMcp({ input: process.stdin, output: process.stdout, tools, instructions });
 *   await served.closed;      // the input ended
 *
 * A tool is `{ name, description, inputSchema, run(args) }`. What `run` gives is the tool's
 * answer, as JSON; what it throws is the tool's answer too, marked as an error, which the agent
 * reads. Tools run one at a time, in the order they were called.
 */

import { createInterface } from "node:readline";

/** The versions of the protocol this speaks: it answers with the client's, if it is one of them. */
const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

/** The longest line that an object or an array is written on whole. */
const LINE = 110;

/**
 * JSON, laid out for a reader that pays for every character: an object or an array that fits
 * on a line is written on one, and only what does not is broken into lines.
 */
export function layOut(value, indent = "") {
  const flat = JSON.stringify(value);
  if (flat === undefined) return "null";
  if (value === null || typeof(value) !== "object" || flat.length + indent.length <= LINE) return flat;
  const inner = indent + " ";
  if (Array.isArray(value)) return "[\n" + value.map((each) => inner + layOut(each === undefined ? null : each, inner)).join(",\n") + "\n" + indent + "]";
  const fields = Object.keys(value).filter((key) => value[key] !== undefined);
  return "{\n" + fields.map((key) => inner + JSON.stringify(key) + ": " + layOut(value[key], inner)).join(",\n") + "\n" + indent + "}";
}

export function serveMcp({ input, output, tools, name = "liquefy", version = "0.0.0", instructions = null, onError = () => {} }) {
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  let queue = Promise.resolve();
  let ended = false;

  const send = (message) => {
    if (!ended) output.write(JSON.stringify(message) + "\n");
  };
  const answer = (id, result) => send({ jsonrpc: "2.0", id, result });
  const fail = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });

  async function call(id, params) {
    const tool = byName.get(params && params.name);
    if (tool === undefined) return fail(id, -32602, "Unknown tool: " + String(params && params.name));
    const args = params.arguments === undefined || params.arguments === null ? {} : params.arguments;
    try {
      const result = await tool.run(args);
      answer(id, { content: [{ type: "text", text: typeof(result) === "string" ? result : layOut(result) }] });
    } catch (error) {
      onError(error, tool.name);
      answer(id, { content: [{ type: "text", text: String((error && error.message) || error) }], isError: true });
    }
  }

  function handle(message) {
    if (message === null || typeof(message) !== "object" || Array.isArray(message)) return fail(null, -32600, "A message is an object.");
    const { id, method, params } = message;
    if (typeof(method) !== "string") return; // an answer to something this never asks
    if (id === undefined || id === null) return; // a notification: `notifications/initialized` and the like
    switch (method) {
      case "initialize": {
        const asked = params && params.protocolVersion;
        const result = { protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0], capabilities: { tools: {} }, serverInfo: { name, version } };
        if (instructions !== null) result.instructions = instructions;
        return answer(id, result);
      }
      case "ping":
        return answer(id, {});
      case "tools/list":
        return answer(id, {
          tools: tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
            annotations: { readOnlyHint: tool.writes !== true, openWorldHint: false },
          })),
        });
      case "tools/call":
        queue = queue.then(() => call(id, params));
        return;
      default:
        return fail(id, -32601, "Method not found: " + method);
    }
  }

  const lines = createInterface({ input, crlfDelay: Infinity });
  lines.on("line", (line) => {
    if (line.trim() === "") return;
    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      return fail(null, -32700, "A line is not JSON.");
    }
    try {
      handle(message);
    } catch (error) {
      onError(error, null);
      if (message && message.id !== undefined && message.id !== null) fail(message.id, -32603, "Internal error.");
    }
  });
  const closed = new Promise((resolve) => lines.once("close", () => queue.then(() => { ended = true; resolve(); })));
  return { closed };
}
