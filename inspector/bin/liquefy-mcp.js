#!/usr/bin/env node
/**
 * The inspector as an MCP server, for a coding agent:
 *
 *   liquefy-mcp --url ws://localhost:5191/fountain --user admin [--password secret] [--code 7]
 *   liquefy-mcp --url ws://localhost:5191/fountain --user admin liquefy_object path=library
 *
 * The password is better given as LIQUEFY_PASSWORD in the environment than on the command line.
 * The first speaks the Model Context Protocol on its standard input and output, and logs to its
 * standard error; the second calls one tool and prints its answer. See mcp/cli.js and
 * mcp/server.js.
 */

import { runCli } from "../mcp/cli.js";

process.exit(await runCli(process.argv.slice(2)));
