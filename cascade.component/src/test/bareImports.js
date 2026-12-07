import assert from "assert";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// The Cascade packages work without a bundler, with an import map of one
// line per package (README, "Without a bundler"). That holds as long as
// every import in their published code is relative within its own package,
// or a package's bare name - `@liquefy/cascade.dom`, not a path into it,
// and never `../../cascade.DOM/src`. This keeps it so.
const liquefy = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const packages = ["reactive", "cascade.component", "cascade.DOM", "cascade.ui", "cascade.ui.material", "cascade.print"];

const skipped = new Set(["node_modules", "test", "experiments", "dist"]);
function sources(directory) {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    if (skipped.has(name)) return [];
    if (statSync(path).isDirectory()) return sources(path);
    return /\.(m?js|jsx)$/.test(name) ? [path] : [];
  });
}

// What a module imports: static imports, re-exports, side-effect imports and import().
function specifiers(code) {
  const pattern = /(?:^|[^\w.$])(?:import|export)\s[^'";]*?\bfrom\s*["']([^"']+)["']|(?:^|[^\w.$])import\s*["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/gm;
  return [...code.matchAll(pattern)].map((match) => match[1] ?? match[2] ?? match[3]);
}

describe("imports between the Cascade packages", function () {
  for (const name of packages) {
    it(name + " imports only within itself, and other packages by their bare names", function () {
      const root = join(liquefy, name);
      const published = ["src", "index.js"].map((entry) => join(root, entry)).filter((path) => {
        try { statSync(path); return true; } catch { return false; }
      });
      const files = published.flatMap((path) => statSync(path).isDirectory() ? sources(path) : [path]);
      assert.ok(files.length > 0, "found the package's sources");
      const wrong = [];
      for (const file of files) {
        for (const specifier of specifiers(readFileSync(file, "utf8"))) {
          const where = relative(liquefy, file).replaceAll("\\", "/") + ": " + specifier;
          if (specifier.startsWith(".")) {
            if (relative(root, resolve(dirname(file), specifier)).startsWith("..")) wrong.push(where + " (leaves the package)");
          } else if (specifier.startsWith("/") || /^[a-z]+:\/\//i.test(specifier)) {
            wrong.push(where + " (a path, not a package)");
          } else if (specifier.startsWith("@liquefy/") && specifier.split("/").length > 2) {
            wrong.push(where + " (a path into a package: import maps need a line for each)");
          }
        }
      }
      assert.deepEqual(wrong, []);
    });
  }
});
