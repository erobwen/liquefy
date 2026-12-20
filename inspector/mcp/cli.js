/**
 * The MCP server's command line, shared by the package's `liquefy-mcp` and by an application's
 * own script that gives its address and user:
 *
 *   // mcp.js of an application, which its .mcp.json names
 *   import { runCli } from "@liquefy/inspector/mcp";
 *   await runCli(process.argv.slice(2), { url: "ws://localhost:5191/fountain", user: "admin" });
 *
 * Without a tool's name it serves the Model Context Protocol on its standard input and output,
 * until the input ends. With one, it calls that tool once, prints what it answers, and ends: for
 * an agent that has a shell and has not been given the tools, and for a person.
 *
 *   liquefy-mcp --url ws://localhost:5191/fountain --user admin                      # serve
 *   liquefy-mcp --url ... --user admin liquefy_object path=library depth=1           # once
 *   liquefy-mcp --url ... --user admin liquefy_index '{"path":"tags","limit":10}'    # once, as JSON
 *   liquefy-mcp --url ... tools                                                      # what there is
 *   liquefy-mcp --url ... --user admin --write                                       # serve, with the tools that write
 */

import { parseArgs } from "node:util";
import { startMcp } from "./server.js";
import { connectApplication } from "./connection.js";
import { createTools } from "./tools.js";
import { layOut } from "./protocol.js";

export const USAGE = [
  "liquefy-mcp --url <ws://host:port/fountain> --user <name> [--password <password>] [--token <token>] [--code <version>] [--timeout 10000] [--write] [<tool> [name=value]... | <tool> '<json>' | tools]",
  "Also from the environment: LIQUEFY_URL, LIQUEFY_USER, LIQUEFY_PASSWORD, LIQUEFY_TOKEN.",
  "--write adds the tools that change the application: liquefy_write (a field) and liquefy_call (a session method). Without it, every tool reads.",
  "Without a tool it serves the Model Context Protocol on its standard input and output; with one, it calls it once and prints the answer.",
].join("\n");

/** A tool's arguments from the command line: one JSON object, or name=value, each value JSON if it is, or else text. */
export function argumentsOf(words) {
  if (words.length === 1 && words[0].trim().startsWith("{")) return JSON.parse(words[0]);
  const args = {};
  for (const word of words) {
    const equals = word.indexOf("=");
    if (equals <= 0) throw new Error("A tool's argument is name=value, or all of them as one JSON object: not \"" + word + "\".");
    const text = word.slice(equals + 1);
    let value = text;
    try {
      value = JSON.parse(text);
    } catch (error) {
      value = text;
    }
    // A path or an identity that happens to be a number is still text.
    args[word.slice(0, equals)] = typeof(value) === "number" && ["id", "path", "name", "prefix"].includes(word.slice(0, equals)) ? text : value;
  }
  return args;
}

/**
 * Runs the command line. `defaults` are what the options and the environment do not give.
 * Resolves with the process's exit code, when the input has ended or the tool has answered.
 */
export async function runCli(argv, defaults = {}, { env = process.env, out = process.stdout, err = process.stderr, input = process.stdin } = {}) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      url: { type: "string" },
      user: { type: "string" },
      password: { type: "string" },
      token: { type: "string" },
      code: { type: "string" },
      timeout: { type: "string" },
      write: { type: "boolean" },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const options = {
    url: values.url || env.LIQUEFY_URL || defaults.url || null,
    user: values.user || env.LIQUEFY_USER || defaults.user || null,
    password: values.password || env.LIQUEFY_PASSWORD || defaults.password || null,
    token: values.token || env.LIQUEFY_TOKEN || defaults.token || null,
    code: values.code || defaults.code || null,
    timeout: Number(values.timeout) || defaults.timeout || 10000,
    write: values.write === true || defaults.write === true,
  };
  if (values.help || options.url === null) {
    err.write(USAGE + "\n");
    return values.help ? 0 : 1;
  }

  if (positionals.length === 0) {
    const served = startMcp({ ...options, input, output: out, log: (message) => err.write(message + "\n") });
    for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => served.close().then(() => process.exit(0)));
    await served.closed;
    return 0;
  }

  // One tool, once.
  const [name, ...words] = positionals;
  const link = connectApplication(options);
  const tools = createTools(link, { timeout: options.timeout, write: options.write });
  try {
    if (name === "tools") {
      for (const tool of tools) out.write(tool.name + " " + Object.keys(tool.inputSchema.properties).map((key) => "[" + key + "=]").join(" ") + "\n  " + tool.description + "\n");
      if (!options.write) out.write("With --write there are also liquefy_write and liquefy_call, which change the application.\n");
      return 0;
    }
    const tool = tools.find((each) => each.name === name || each.name === "liquefy_" + name);
    if (tool === undefined) throw new Error("No tool \"" + name + "\". The tools: " + tools.map((each) => each.name).join(", ") + ".");
    const result = await tool.run(argumentsOf(words));
    out.write(layOut(result) + "\n");
    return 0;
  } catch (error) {
    err.write(String((error && error.message) || error) + "\n");
    return 1;
  } finally {
    await link.close();
  }
}
