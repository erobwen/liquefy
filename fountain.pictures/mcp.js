/**
 * The inspector as an MCP server on the picture library, for a coding agent: tools that read the
 * library's live objects, through this application's own server (@liquefy/inspector's README).
 * `.mcp.json` names this file, so an agent started in this directory is offered the tools. It
 * signs in as the super user, who may inspect; the server must be running.
 *
 *   node mcp.js                                   # serves the Model Context Protocol, for the agent
 *   node mcp.js liquefy_object path=library       # calls one tool, and prints its answer
 *   node mcp.js tools                             # what there is
 */

import { runCli } from "@liquefy/inspector/mcp";

process.exit(await runCli(process.argv.slice(2), {
  url: "ws://localhost:" + (Number(process.env.PORT) || 5191) + "/fountain",
  user: "admin",
  password: "pictures", // PASSWORD of server.js: a demo's. An application of yours takes it from LIQUEFY_PASSWORD
}));
