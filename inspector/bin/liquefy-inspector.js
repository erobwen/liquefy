#!/usr/bin/env node
/**
 * The inspector standing alone, from the command line:
 *
 *   liquefy-inspector --db data/db [--classes server.js]... [--files data/work] [--work]
 *                     [--port 5200] [--host 127.0.0.1] [--dev] [--password secret]
 *
 * See standalone/server.js for what each does.
 */

import { parseArgs } from "node:util";
import { startInspector } from "../standalone/server.js";

const { values } = parseArgs({
  options: {
    db: { type: "string" },
    classes: { type: "string", multiple: true, default: [] },
    files: { type: "string" },
    work: { type: "boolean", default: false },
    port: { type: "string", default: "5200" },
    host: { type: "string", default: "127.0.0.1" },
    dev: { type: "boolean" },
    password: { type: "string" },
    help: { type: "boolean", short: "h", default: false },
  },
});

if (values.help || !values.db) {
  console.log("liquefy-inspector --db <database directory> [--classes <module>]... [--files <directory>] [--work] [--port 5200] [--host 127.0.0.1] [--dev] [--password <for a new database>]");
  process.exit(values.help ? 0 : 1);
}

const server = await startInspector({
  db: values.db,
  classes: values.classes,
  files: values.files || null,
  work: values.work,
  port: Number(values.port),
  host: values.host,
  dev: values.dev === undefined ? null : values.dev,
  superUser: values.password ? { name: "admin", password: values.password } : null,
  log: (message) => console.log(message),
});
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => server.close().then(() => process.exit(0)));
