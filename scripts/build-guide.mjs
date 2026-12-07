// Builds the guide: the documents of Liquefy as pages of the site, under guide/, beside the
// landing page, which it copies too, so that the guide can be looked at without building the
// demos:
//
//   npm run build:guide        into site/
//   npm start                  the same, served at http://localhost:5180, and built again on changes
//
// build-site.mjs runs it as part of the site. The documents stay where they are, in markdown,
// beside the code they describe; this makes pages of those listed below, in that order, with
// the landing page's look. A link from one listed document to another goes to its page; a link
// to anything else in the repository goes to GitHub.
//
// For coding agents, each page's markdown is served beside it (guide/building.md beside
// guide/building.html), with its links made to work there, and llms.txt at the root of the site
// lists them, starting with AGENTS.md: what an agent building on the stack should read first.
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync, statSync } from "node:fs";
import { dirname, join, relative, posix } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Marked } from "marked";
import hljs from "highlight.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const GITHUB = "https://github.com/erobwen/liquefy";

/**
 * The pages, by section, and within Fountain by group. `src` is the document, from the root of
 * the repository; `out` is its page, under guide/.
 */
export const sections = [
  { name: "Start", pages: [
    { src: "documents/getting-started.md", out: "index.html", title: "Getting started" },
    { src: "AGENTS.md", out: "agents.html", title: "For coding agents" },
    { src: "documents/full-stack-guide.md", out: "building.html", title: "Building on Liquefy" },
    { src: "fountain.demo/README.md", out: "examples/demo.html", title: "The demo" },
    { src: "fountain.pictures/README.md", out: "examples/pictures.html", title: "The picture library" },
  ] },
  { name: "Fountain", color: "fountain", pages: [
    { src: "fountain/README.md", out: "fountain/index.html", title: "Overview" },
    { group: "Using it" },
    { src: "fountain/documents/user-model.md", out: "fountain/user-model.html", title: "Users and sessions" },
    { src: "fountain/documents/selections.md", out: "fountain/selections.html", title: "Selections" },
    { src: "fountain/documents/client-store.md", out: "fountain/client-store.html", title: "The client store" },
    { src: "fountain/documents/queries.md", out: "fountain/queries.html", title: "Queries" },
    { src: "fountain/documents/presence.md", out: "fountain/presence.html", title: "Presence" },
    { src: "fountain/documents/jobs.md", out: "fountain/jobs.html", title: "Jobs" },
    { src: "fountain/documents/workers.md", out: "fountain/workers.html", title: "Worker clients" },
    { src: "fountain/documents/code-versions.md", out: "fountain/code-versions.html", title: "Code versions" },
    { src: "fountain/documents/websocket.md", out: "fountain/websocket.html", title: "The WebSocket transport" },
    { group: "Reference" },
    { src: "fountain/documents/protocol.md", out: "fountain/protocol.html", title: "The protocol" },
    { src: "fountain/documents/protocol-status.md", out: "fountain/protocol-status.html", title: "What is implemented" },
    { src: "fountain/documents/observation.md", out: "fountain/observation.html", title: "Observation" },
    { src: "fountain/documents/background.md", out: "fountain/background.html", title: "Background work" },
    { group: "Design" },
    { src: "fountain/whitepaper.md", out: "fountain/whitepaper.html", title: "The whitepaper" },
  ] },
  { name: "Deepwell", color: "deepwell", pages: [
    { src: "deepwell/README.md", out: "deepwell/index.html", title: "Overview" },
    { src: "deepwell/documents/data-model.md", out: "deepwell/data-model.html", title: "The data model" },
    { src: "deepwell/documents/indexes.md", out: "deepwell/indexes.html", title: "Indexes" },
    { src: "deepwell/documents/design.md", out: "deepwell/design.html", title: "Design" },
  ] },
  { name: "Aquifer", color: "aquifer", pages: [
    { src: "aquifer/README.md", out: "aquifer/index.html", title: "Overview" },
    { src: "aquifer/documents/persistent-garbage-collection.md", out: "aquifer/garbage-collection.html", title: "The garbage collector" },
    { src: "aquifer/documents/invariants.md", out: "aquifer/invariants.html", title: "Invariants" },
    { src: "aquifer/documents/backlog.md", out: "aquifer/backlog.html", title: "Backlog" },
  ] },
  { name: "Cascade", color: "cascade", pages: [
    { href: "../cascade/", title: "The demo" },
    { href: `${GITHUB}#cascade`, title: "Documentation" },
  ] },
];

const pages = sections.flatMap((section) => section.pages.filter((page) => page.src).map((page) => ({ ...page, section })));
const bySource = new Map(pages.map((page) => [page.src, page]));

/** GitHub's anchor for a heading, so that links written for GitHub find the same place here. */
function slug(text) {
  return text.toLowerCase().trim().replace(/<[^>]*>/g, "").replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-");
}

function escapeHtml(text) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Where a link in `page` goes: to another page of the guide, or to GitHub. */
function rewrite(href, page) {
  if (/^([a-z]+:|#|\/\/)/i.test(href)) return href;
  const [path, anchor = ""] = href.split("#");
  const target = posix.normalize(posix.join(posix.dirname(page.src), path));
  // A directory stands for its README, as on GitHub ("../fountain#readme").
  const absolute = join(root, target);
  const isDirectory = existsSync(absolute) && statSync(absolute).isDirectory();
  const document = isDirectory ? posix.join(target, "README.md") : target;
  const linked = bySource.get(document);
  const fragment = anchor === "" || anchor === "readme" ? "" : "#" + anchor;
  if (linked !== undefined) {
    const to = posix.relative(posix.dirname(page.out), linked.out) || posix.basename(linked.out);
    return to + fragment;
  }
  return `${GITHUB}/${isDirectory ? "tree" : "blob"}/main/${target}${anchor ? "#" + anchor : ""}`;
}

/** A page's markdown, as served beside its page: links to other pages go to their markdown, the rest to GitHub. */
function markdownOf(page) {
  const text = readFileSync(join(root, page.src), "utf8");
  return text.replace(/\]\(([^)\s]+)\)/g, (match, href) => {
    const to = rewrite(href, page);
    return "](" + (/^([a-z]+:|#|\/\/)/i.test(to) ? to : to.replace(/\.html(#|$)/, ".md$1")) + ")";
  });
}

/** Where a page's markdown is served, under guide/. */
const markdownPath = (page) => page.out.replace(/\.html$/, ".md");

/**
 * llms.txt, at the root of the site: what Liquefy is, and every page of the guide, as markdown,
 * for a language model or a coding agent given the address of the site.
 */
function llmsTxt() {
  const lines = [
    "# Liquefy",
    "",
    "> Full stack reactivity for JavaScript: the browser and the server share the same objects, of the application's own classes, and every change flows to wherever it is shown. No API layer, no serialization code, no deletion code, no cache, no polling. Cascade (the front end) is released; Fountain (the server), Deepwell (persistent objects) and Aquifer (storage) are prototypes, on npm since 0.1.",
    "",
    "Liquefy is not in any model's training data: read these pages rather than guess from other frameworks. An agent building an application on the stack starts with \"For coding agents\", which says what to read, in what order, which example to start from, and what an application must never do.",
    "",
  ];
  for (const section of sections) {
    lines.push(`## ${section.name}`, "");
    for (const page of section.pages) {
      if (page.group) continue;
      if (page.src) lines.push(`- [${page.title}](guide/${markdownPath(page)})`);
      else lines.push(`- [${page.title}](${page.href.startsWith("../") ? page.href.slice(3) : page.href})`);
    }
    lines.push("");
  }
  lines.push("## Source", "", `- [The repository](${GITHUB}): the code, the tests, and the two example applications, fountain.demo and fountain.pictures, to start an application from.`, "");
  return lines.join("\n");
}

function render(page) {
  const source = readFileSync(join(root, page.src), "utf8");
  const used = new Map();
  const headings = [];
  const marked = new Marked({ gfm: true });
  // A document whose sections are top-level headings, as several are, has them one level down
  // here, under its title: a page has one h1.
  const shift = marked.lexer(source).filter((token) => token.type === "heading" && token.depth === 1).length > 1 ? 1 : 0;
  marked.use({
    renderer: {
      heading({ tokens, depth, text }) {
        const html = this.parser.parseInline(tokens);
        let id = slug(text);
        const times = used.get(id) || 0;
        used.set(id, times + 1);
        if (times > 0) id += "-" + times;
        const level = headings.length > 0 ? Math.min(depth + shift, 6) : depth;
        headings.push({ level, text: html.replace(/<[^>]*>/g, ""), id });
        return `<h${level} id="${id}"><a class="anchor" href="#${id}" aria-hidden="true" tabindex="-1">#</a>${html}</h${level}>\n`;
      },
      link({ href, title, tokens }) {
        const text = this.parser.parseInline(tokens);
        const to = rewrite(href, page);
        const external = /^https?:/.test(to) ? ` rel="noopener"` : "";
        return `<a href="${escapeHtml(to)}"${title ? ` title="${escapeHtml(title)}"` : ""}${external}>${text}</a>`;
      },
      code({ text, lang }) {
        const language = { js: "javascript", console: "bash", sh: "bash" }[lang] || lang;
        const highlighted = language && hljs.getLanguage(language) ? hljs.highlight(text, { language }).value : escapeHtml(text);
        return `<pre tabindex="0"><code class="hljs${language ? " language-" + language : ""}">${highlighted}</code></pre>\n`;
      },
      table(token) {
        // Wide tables scroll, inside a region a keyboard can reach.
        const header = token.header.map((cell) => `<th${cell.align ? ` style="text-align:${cell.align}"` : ""}>${this.parser.parseInline(cell.tokens)}</th>`).join("");
        const rows = token.rows.map((row) => "<tr>" + row.map((cell) => `<td${cell.align ? ` style="text-align:${cell.align}"` : ""}>${this.parser.parseInline(cell.tokens)}</td>`).join("") + "</tr>").join("\n");
        return `<div class="table" tabindex="0"><table><thead><tr>${header}</tr></thead><tbody>${rows}</tbody></table></div>\n`;
      },
    },
  });
  const html = marked.parse(source);
  return { html, headings };
}

/**
 * A link out of the guide, written relative to the guide's own directory ("../cascade/"), made
 * relative to the page it is on, so that it leads to the same place from a page in a
 * subdirectory (fountain/protocol.html). An absolute address is left as it is.
 */
function outside(current, href) {
  if (!href.startsWith("../")) return href;
  const to = posix.relative(posix.dirname(current.out), href);
  return href.endsWith("/") ? to + "/" : to;
}

function navigation(current) {
  let html = "";
  for (const section of sections) {
    html += `<li class="section"${section.color ? ` style="--color: var(--${section.color})"` : ""}><span class="section-name">${section.name}</span><ul>`;
    for (const page of section.pages) {
      if (page.group) {
        html += `<li class="group">${page.group}</li>`;
        continue;
      }
      const href = page.href ? outside(current, page.href) : (posix.relative(posix.dirname(current.out), page.out) || posix.basename(page.out));
      const here = page.src === current.src ? ` aria-current="page"` : "";
      html += `<li><a href="${href}"${here}>${page.title}</a></li>`;
    }
    html += "</ul></li>";
  }
  return html;
}

function onThisPage(headings) {
  const shown = headings.slice(1).filter((heading) => heading.level === 2);
  if (shown.length < 3) return "";
  const items = shown.map((heading) => `<li><a href="#${heading.id}">${heading.text}</a></li>`).join("");
  return `<nav class="toc" aria-label="On this page"><details${shown.length <= 10 ? " open" : ""}><summary>On this page</summary><ul>${items}</ul></details></nav>`;
}

/** The contents go after the title, and the paragraph that says what the document is, if one follows it. */
function withContents(html, contents) {
  const title = html.indexOf("</h1>");
  if (contents === "" || title === -1) return contents + html;
  let at = title + "</h1>".length;
  const next = html.slice(at).match(/^\s*<p>[\s\S]*?<\/p>\n?/);
  if (next) at += next[0].length;
  return html.slice(0, at) + contents + html.slice(at);
}

function template(page, { html, headings }) {
  const up = posix.relative(posix.dirname(posix.join("guide", page.out)), ".") || ".";
  const title = page.title;
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapeHtml(title)} - ${page.section.name === "Start" ? "" : page.section.name + " - "}Liquefy guide</title>
    <link rel="icon" type="image/svg+xml" href="${up}/images/liquefy-icon.svg" />
    <link rel="stylesheet" href="${up}/guide/guide.css" />
    <link rel="alternate" type="text/markdown" href="${posix.basename(markdownPath(page))}" />
  </head>
  <body>
    <a class="skip" href="#content">Skip to the content</a>
    <header class="bar">
      <a class="home" href="${up}/index.html"><img src="${up}/images/liquefy-logo.svg" alt="Liquefy" width="620" height="100" /></a>
      <span class="label">Guide</span>
    </header>
    <div class="layout">
      <nav class="sidebar" aria-label="The guide">
        <details class="menu" open><summary>The guide</summary><ul>${navigation(page)}</ul></details>
      </nav>
      <main id="content">
        <article class="document">${withContents(html, onThisPage(headings))}</article>
        <footer>
          <p>From <a href="${GITHUB}/blob/main/${page.src}" rel="noopener">${page.src}</a>, in the repository on GitHub.</p>
        </footer>
      </main>
    </div>
    <script>
      // On a narrow screen the guide's menu starts closed, below the bar.
      if (matchMedia("(max-width: 860px)").matches) document.querySelector(".menu").open = false;
    </script>
  </body>
</html>
`;
}

/** Writes the landing page and the guide into `site`. */
export function buildGuide(site = join(root, "site")) {
  mkdirSync(site, { recursive: true });
  cpSync(join(root, "landing"), site, { recursive: true });
  const guide = join(site, "guide");
  rmSync(guide, { recursive: true, force: true });
  // Titles first: a page's title is in the navigation of every page.
  const rendered = pages.map((page) => [page, render(page)]);
  for (const [page, content] of rendered) {
    const file = join(guide, page.out);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, template(page, content));
    writeFileSync(join(guide, markdownPath(page)), markdownOf(page));
  }
  writeFileSync(join(site, "llms.txt"), llmsTxt());
  cpSync(join(root, "scripts", "guide.css"), join(guide, "guide.css"));
  console.log(`The guide: ${pages.length} pages, in ${relative(root, guide)}`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) buildGuide();
