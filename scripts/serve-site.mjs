// Serves the site while it is worked on: the landing page and the guide, built into ./site,
// built again when a document, the landing page or the guide's style changes, and reloaded in
// the browser.
//
//   npm start                  http://localhost:5180
//   PORT=8080 npm start
//
// The demos are not built here. Once `npm run build:site` has put them into ./site, built for
// GitHub Pages, this server serves the whole site as Pages does, at /liquefy/ (and with
// `SITE_BASE=/ npm run build:site`, at the root).
import { createServer } from "node:http";
import { existsSync, readFileSync, statSync, watch } from "node:fs";
import { dirname, extname, join, normalize, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { buildGuide, sections } from "./build-guide.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const site = join(root, "site");
const firstPort = Number(process.env.PORT) || 5180;

const types = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".xml": "application/xml",
  ".txt": "text/plain; charset=utf-8",
};

// Each page is told to reload when the site has been built again.
const listeners = new Set();
const RELOAD = `<script>new EventSource("/__reload").onmessage = () => location.reload();</script>`;

function build() {
  try {
    buildGuide(site);
    return true;
  } catch (error) {
    console.error("The build failed:", error.message);
    return false;
  }
}

function serve(request, response) {
  let path = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
  // The site as GitHub Pages serves it, under /liquefy/, as `npm run build:site` builds the demos.
  if (path === "/liquefy") path = "/liquefy/";
  if (path.startsWith("/liquefy/")) path = path.slice("/liquefy".length);
  if (path === "/__reload") {
    response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
    response.write(": connected\n\n");
    listeners.add(response);
    request.on("close", () => listeners.delete(response));
    return;
  }
  let file = normalize(join(site, path));
  if (file !== site && !file.startsWith(site + sep)) return notFound(response, path);
  if (existsSync(file) && statSync(file).isDirectory()) {
    // A directory's address ends with a slash, so that the links in its index.html resolve.
    const asked = new URL(request.url, "http://localhost").pathname;
    if (!asked.endsWith("/")) {
      response.writeHead(301, { Location: asked + "/" });
      return response.end();
    }
    file = join(file, "index.html");
  }
  // As GitHub Pages does: a page's address without its .html, which the prerendered pages of the
  // Cascade demo are; and for any other address, the site's 404.html, which loads the demo the
  // address belongs to (build-site.mjs).
  if (!existsSync(file) && existsSync(file + ".html")) file += ".html";
  let status = 200;
  if (!existsSync(file) && /^\/(cascade|flow)\//.test(path) && existsSync(join(site, "404.html"))) {
    file = join(site, "404.html");
    status = 404;
  }
  if (!existsSync(file)) return notFound(response, path);
  const type = types[extname(file)] || "application/octet-stream";
  let body = readFileSync(file);
  if (type.startsWith("text/html")) body = body.toString("utf8").replace("</body>", RELOAD + "</body>");
  response.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
  response.end(body);
}

function notFound(response, path) {
  const demo = /^\/(cascade|flow)\//.test(path);
  response.writeHead(404, { "Content-Type": "text/html; charset=utf-8" });
  response.end(`<!doctype html><title>Not found</title><body style="font-family:system-ui;background:#16212c;color:#e6eef6;padding:40px">` +
    `<h1>Not found: ${path.replace(/</g, "&lt;")}</h1>` +
    (demo ? `<p>The demos are not built by <code>npm start</code>. Build the whole site for this server with <code>SITE_BASE=/ npm run build:site</code>, and start it again.</p>` : "") +
    `<p><a style="color:#95d8f8" href="/">The landing page</a> &middot; <a style="color:#95d8f8" href="/guide/">The guide</a></p>${RELOAD}</body>`);
}

/** What the site is built from: the landing page, the guide's style, and every document in the guide. */
function watchSources(onChange) {
  const documents = new Set(sections.flatMap((section) => section.pages).filter((page) => page.src).map((page) => normalize(page.src)));
  const directories = new Set([...documents].map((src) => dirname(src)));
  const watched = [
    ["landing", () => true],
    ["scripts", (name) => name === "guide.css"],
    ...[...directories].map((directory) => [directory, (name) => documents.has(normalize(join(directory, name)))]),
  ];
  for (const [directory, matters] of watched) {
    watch(join(root, directory), { recursive: directory === "landing" }, (event, name) => {
      if (name && matters(String(name))) onChange(join(directory, String(name)));
    });
  }
}

let timer = null;
watchSources((changed) => {
  clearTimeout(timer);
  timer = setTimeout(() => {
    console.log(`${relative(root, join(root, changed))} changed: building again`);
    if (build()) for (const listener of listeners) listener.write("data: reload\n\n");
  }, 150);
});

build();

// The first free port from 5180 on, so that it starts beside a demo that is running.
function listen(port) {
  const server = createServer(serve);
  server.once("error", (error) => {
    if (error.code === "EADDRINUSE" && port < firstPort + 20) return listen(port + 1);
    throw error;
  });
  server.listen(port, () => {
    console.log(`\nThe site: http://localhost:${port}/  -  the guide: http://localhost:${port}/guide/`);
    console.log("It is built again when a document, the landing page or the guide's style changes. Ctrl+C stops it.\n");
  });
}
listen(firstPort);
