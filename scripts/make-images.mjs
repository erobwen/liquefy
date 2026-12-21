// Makes the logos of Liquefy and its parts, and the illustrations of the landing page, into
// landing/images/:
//
//   node scripts/make-images.mjs
//
// One family, after Cascade's: a thick ring with a coral glyph that breaks out of it, and wide
// letters of even strokes. Each part has a ring of its own color, from deep (Aquifer, under
// ground) to light (Cascade, on the screen), and a glyph that says what it does to the data:
//
//   Aquifer   water, under ground                 stores
//   Deepwell  chevrons, flowing upward            lifts it up as objects
//   Fountain  a jet that opens upward (Algiz)     serves it to every client
//   Cascade   forward (Cascade's own)             renders it, step by step
//
// Liquefy's mark is a drop, its ring running through all four colors, with a shine.
//
// The letters are drawn here, as strokes, so that the logos depend on no font.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const out = join(dirname(fileURLToPath(import.meta.url)), "..", "landing", "images");
mkdirSync(out, { recursive: true });

export const colors = {
  aquifer: "#8b93ff",
  deepwell: "#5fd4c4",
  fountain: "#7ee0f0",
  cascade: "#95d8f8",
  coral: "#ff9595",
  ink: "#02141c", // the outline that cuts a glyph out of its ring
};

/*------------------------------------------------------------------
 *  Icons, in a box of 100
 *-----------------------------------------------------------------*/

const RING = 31;
const STROKE = 10.5;
const CUT = 3.2;

/** A glyph cut out of what is under it: drawn in ink, wider, then in coral. */
function glyph(d, { color = colors.coral, cap = "round", width = STROKE, cut = CUT } = {}) {
  const common = `fill="none" stroke-linecap="${cap}" stroke-linejoin="round" d="${d}"`;
  return `<path ${common} stroke="${colors.ink}" stroke-width="${+(width + 2 * cut).toFixed(2)}"/>` +
    `<path ${common} stroke="${color}" stroke-width="${width}"/>`;
}

function ring(color) {
  return `<circle cx="50" cy="50" r="${RING}" fill="none" stroke="${color}" stroke-width="${STROKE}"/>`;
}

/** A sine-like wave across the box, at height y. */
function wave(y, amplitude, x0 = 4, x1 = 96, periods = 1.5) {
  const steps = Math.round(periods * 2);
  const w = (x1 - x0) / steps;
  let d = `M${x0},${y}`;
  for (let i = 0; i < steps; i++) {
    const up = i % 2 === 0 ? -1 : 1;
    d += ` q${w / 2},${up * amplitude * 2} ${w},0`;
  }
  return d;
}

// The drop's shine: coral 8 thick, in an ink edge 12.3 wide, so that the coral is 65% of it.
const SHINE_WIDTH = 8;
const SHINE_CUT = 2.15;

const icons = {
  aquifer: () => ring(colors.aquifer) + glyph(wave(54, 4.5, 4, 96, 2)),
  // Two chevrons, one above the other: what is drawn up, flowing upward.
  deepwell: () => ring(colors.deepwell) + glyph([30, 54].map((y) => `M34,${y + 16} L50,${y} L66,${y + 16}`).join(" ")),
  // The Algiz rune, a jet that opens upward, over the ring.
  fountain: () => ring(colors.fountain) + glyph("M50,91 L50,9 M22,22 L50,50 L78,22"),
  cascade: () => ring(colors.cascade) + glyph("M30,13 L66,50 L30,87"),
  liquefy: () => {
    // A drop: its ring runs from Aquifer's color, at the bottom, to Cascade's, at the top.
    const drop = "M50,10 C50,10 20,44 20,62 A30,30 0 0 0 80,62 C80,44 50,10 50,10 Z";
    return `<defs><linearGradient id="liquefy-drop" x1="0" y1="1" x2="0" y2="0">` +
      `<stop offset="0" stop-color="${colors.aquifer}"/><stop offset="0.35" stop-color="${colors.deepwell}"/>` +
      `<stop offset="0.65" stop-color="${colors.fountain}"/><stop offset="1" stop-color="${colors.cascade}"/></linearGradient></defs>` +
      `<path d="${drop}" fill="none" stroke="url(#liquefy-drop)" stroke-width="${STROKE}" stroke-linejoin="round"/>` +
      // The shine: an arc around the centre of the drop's round part, so that it follows the
      // outline at a distance: 60 degrees of it, facing down and to the left.
      glyph("M33.58,66.4 A17,17 0 0 0 45.6,78.42", { width: SHINE_WIDTH, cut: SHINE_CUT });
  },
};

/*------------------------------------------------------------------
 *  Letters: centerlines in a box 10 high, stroked
 *-----------------------------------------------------------------*/

const H = 10;
const S = 2.1; // stroke
const t = S / 2;
const y0 = t, y1 = H - t, ym = H / 2;
const R = (y1 - y0) / 2; // the round of C, D, O and U: a half circle
const r = (ym - y0) / 2 + t / 2; // the round of the bowls of P, R and S

/** Each letter: its width, and its centerlines. */
const letters = {
  A: (w = 12.5) => [w, `M${t},${y1} L${w / 2},${y0} L${w - t},${y1} M${w / 2 - (w / 2 - t) * 0.6},${y0 + (y1 - y0) * 0.6} L${w / 2 + (w / 2 - t) * 0.6},${y0 + (y1 - y0) * 0.6}`],
  C: (w = 12) => [w, `M${w - t},${y0} L${t + R},${y0} A${R},${R} 0 0 0 ${t + R},${y1} L${w - t},${y1}`],
  D: (w = 12) => [w, `M${t},${y0} L${w - t - R},${y0} A${R},${R} 0 0 1 ${w - t - R},${y1} L${t},${y1} Z`],
  E: (w = 10.5) => [w, `M${w - t},${y0} L${t},${y0} L${t},${y1} L${w - t},${y1} M${t},${ym} L${w - t - 1.2},${ym}`],
  F: (w = 10.5) => [w, `M${w - t},${y0} L${t},${y0} L${t},${y1} M${t},${ym} L${w - t - 1.2},${ym}`],
  I: () => [S, `M${t},${y0} L${t},${y1}`],
  L: (w = 10) => [w, `M${t},${y0} L${t},${y1} L${w - t},${y1}`],
  N: (w = 12) => [w, `M${t},${y1} L${t},${y0} L${w - t},${y1} L${w - t},${y0}`],
  O: (w = 13) => [w, `M${t + R},${y0} L${w - t - R},${y0} A${R},${R} 0 0 1 ${w - t - R},${y1} L${t + R},${y1} A${R},${R} 0 0 1 ${t + R},${y0} Z`],
  P: (w = 11) => [w, `M${t},${y1} L${t},${y0} L${w - t - r},${y0} A${r},${r} 0 0 1 ${w - t - r},${ym + t / 2} L${t},${ym + t / 2}`],
  Q: (w = 13) => [w, letters.O(w)[1] + ` M${w - t - R * 0.55},${y1 - R * 0.55} L${w + 0.6},${y1 + 0.9}`],
  R: (w = 11) => [w, letters.P(w)[1] + ` M${w - t - r - 0.6},${ym + t / 2} L${w - t},${y1}`],
  S: (w = 11) => [w, `M${w - t},${y0} L${t + r},${y0} A${r},${r} 0 0 0 ${t + r},${ym} L${w - t - r},${ym} A${r},${r} 0 0 1 ${w - t - r},${y1} L${t},${y1}`],
  T: (w = 11) => [w, `M${t},${y0} L${w - t},${y0} M${w / 2},${y0} L${w / 2},${y1}`],
  U: (w = 12) => [w, `M${t},${y0} L${t},${y1 - R} A${R},${R} 0 0 0 ${t + R},${y1} L${w - t - R},${y1} A${R},${R} 0 0 0 ${w - t},${y1 - R} L${w - t},${y0}`],
  W: (w = 16) => [w, `M${t},${y0} L${w * 0.27},${y1} L${w / 2},${y0 + 1.5} L${w * 0.73},${y1} L${w - t},${y0}`],
  Y: (w = 12) => [w, `M${t},${y0} L${w / 2},${ym} L${w - t},${y0} M${w / 2},${ym} L${w / 2},${y1}`],
};

/** A word: its width, and its paths, from x. Letters are spaced as Cascade's are, widely. */
function word(text, x = 0, gap = 6.5) {
  let d = "";
  for (const char of text) {
    const [w, path] = letters[char]();
    d += `<path transform="translate(${x.toFixed(2)},0)" d="${path}"/>`;
    x += w + gap;
  }
  return { width: x - gap, d };
}

/*------------------------------------------------------------------
 *  Files
 *-----------------------------------------------------------------*/

function svg(width, height, body, title) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${title}"><title>${title}</title>${body}</svg>\n`;
}

const names = { liquefy: "Liquefy", aquifer: "Aquifer", deepwell: "Deepwell", fountain: "Fountain", cascade: "Cascade" };

for (const [key, name] of Object.entries(names)) {
  writeFileSync(join(out, `${key}-icon.svg`), svg(100, 100, icons[key](), name));
  // The lockup: the icon, then the name, in the ring's color (Liquefy's in Cascade's).
  const scale = 4.2; // letters 42 high beside an icon of 100
  const text = word(name.toUpperCase());
  const color = key === "liquefy" ? colors.cascade : colors[key];
  const width = Math.ceil(100 + 28 + text.width * scale + 8);
  const body = icons[key]() +
    `<g transform="translate(128,29) scale(${scale})" fill="none" stroke="${color}" stroke-width="${S}" stroke-linejoin="round" stroke-linecap="butt">${text.d}</g>`;
  writeFileSync(join(out, `${key}-logo.svg`), svg(width, 100, body, name));
}


/*------------------------------------------------------------------
 *  Illustrations: on a dark card of their own, so that they read on any page
 *-----------------------------------------------------------------*/

const FONT = `font-family="system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif"`;
const MONO = `font-family="ui-monospace, 'Cascadia Code', Consolas, monospace"`;
const TEXT = "#e6eef6";
const SOFT = "#a9bccf";
const CARD = "#1c2a38";

function escape(text) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function icon(key, x, y, size) {
  return `<g transform="translate(${x},${y}) scale(${size / 100})">${icons[key]()}</g>`;
}

function text(x, y, content, { size = 16, color = SOFT, weight = 400, anchor = "start", font = FONT, extra = "" } = {}) {
  return `<text x="${x}" y="${y}" ${font} font-size="${size}" font-weight="${weight}" fill="${color}" text-anchor="${anchor}" ${extra}>${escape(content)}</text>`;
}

function illustration(width, height, title, description, body) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-labelledby="title description">` +
    `<title id="title">${escape(title)}</title><desc id="description">${escape(description)}</desc>` +
    `<rect width="${width}" height="${height}" rx="18" fill="${CARD}"/>${body}</svg>\n`;
}

function arrowHead(x, y, direction, color, size = 14) {
  const d = direction === "up" ? `M${x - size},${y + size} L${x},${y} L${x + size},${y + size}`
    : direction === "down" ? `M${x - size},${y - size} L${x},${y} L${x + size},${y - size}`
    : direction === "right" ? `M${x - size},${y - size} L${x},${y} L${x - size},${y + size}`
    : `M${x + size},${y - size} L${x},${y} L${x + size},${y + size}`;
  return `<path d="${d}" fill="none" stroke="${color}" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>`;
}

/** The water cycle: the four layers, objects rising piece by piece, writes falling back. */
function waterCycle() {
  const layers = [
    ["cascade", "Cascade", "in the browser", ["Renders the objects a client holds, and changes only what changed.", "Each object says whether it has arrived, is saved, or is worked on."]],
    ["fountain", "Fountain", "on the server", ["Each client is sent what its subscriptions select, and every change", "to it as it is made. Users, sessions, and who may read and write what."]],
    ["deepwell", "Deepwell", "objects", ["Your own classes, persistent: loaded as they are read, and let go", "when nothing holds them. Indexed, migrated lazily, changed in transactions."]],
    ["aquifer", "Aquifer", "on disk", ["Records on LMDB, in transactions. Nothing is ever deleted: what can", "no longer be reached is collected in the background, files and all."]],
  ];
  const x = 30, w = 690, h = 118, gap = 16, top = 30;
  let body = "";
  layers.forEach(([key, name, where, lines], i) => {
    const y = top + i * (h + gap);
    const color = colors[key];
    body += `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="14" fill="${color}" fill-opacity="0.08" stroke="${color}" stroke-opacity="0.45" stroke-width="1.5"/>`;
    body += icon(key, x + 22, y + 19, 80);
    body += text(x + 128, y + 44, name, { size: 24, weight: 700, color });
    body += text(x + w - 22, y + 44, where.toUpperCase(), { size: 13, weight: 600, extra: `letter-spacing="2"`, anchor: "end" });
    body += text(x + 128, y + 74, lines[0], { size: 15.5 });
    body += text(x + 128, y + 97, lines[1], { size: 15.5 });
  });
  const bottom = top + 4 * h + 3 * gap;
  // Reads rise, through every color; writes fall back, in coral.
  body += `<defs><linearGradient id="rise" gradientUnits="userSpaceOnUse" x1="0" y1="${bottom}" x2="0" y2="${top}"><stop offset="0" stop-color="${colors.aquifer}"/><stop offset="0.4" stop-color="${colors.deepwell}"/><stop offset="0.7" stop-color="${colors.fountain}"/><stop offset="1" stop-color="${colors.cascade}"/></linearGradient></defs>`;
  const up = 790, down = 890;
  body += `<path d="M${up},${bottom - 6} L${up},${top + 6}" stroke="url(#rise)" stroke-width="8" stroke-linecap="round"/>` + arrowHead(up, top + 4, "up", colors.cascade, 16);
  body += `<path d="M${down},${top + 6} L${down},${bottom - 6}" stroke="${colors.coral}" stroke-width="8" stroke-linecap="round"/>` + arrowHead(down, bottom - 4, "down", colors.coral, 16);
  const middle = (top + bottom) / 2;
  body += text(up + 26, middle, "Objects rise, piece by piece, as they are asked for", { size: 15, color: TEXT, anchor: "middle", extra: `transform="rotate(-90 ${up + 26} ${middle})"` });
  body += text(down - 26, middle, "Writes fall back, as small transactions", { size: 15, color: TEXT, anchor: "middle", extra: `transform="rotate(90 ${down - 26} ${middle})"` });
  return illustration(960, bottom + 30, "The water cycle: the four parts of Liquefy",
    "Four layers, from the screen down to the disk. Cascade, in the browser, renders the objects a client holds. Fountain, on the server, sends each client what its subscriptions select, and every change to it. Deepwell makes the application's own classes persistent, loading objects as they are read. Aquifer stores records on LMDB and collects what can no longer be reached. Objects rise through the layers piece by piece, as they are asked for; writes fall back as small transactions.",
    body);
}

/** Objects, not endpoints: the usual round trip, and the shared objects that replace it. */
function objectsNotEndpoints() {
  let body = "";
  // The usual way: down through the layers of an API, and back up through as many.
  const lx = 40;
  body += text(lx, 50, "The usual way", { size: 22, weight: 700, color: TEXT });
  const down = ["component state", "fetch(\"/api/albums/7\")", "route and controller", "query, through the ORM", "the database"];
  const back = ["serialize to JSON", "parse, cache, invalidate", "set state, render again"];
  const box = (x, y, label, mono = false) => `<rect x="${x}" y="${y}" width="190" height="40" rx="8" fill="#253546" stroke="#3a5068"/>` +
    text(x + 95, y + 26, label, { size: mono ? 13 : 14.5, color: TEXT, anchor: "middle", font: mono ? MONO : FONT });
  down.forEach((label, i) => {
    const y = 76 + i * 62;
    body += box(lx, y, label, i === 1);
    if (i < down.length - 1) body += `<path d="M${lx + 95},${y + 42} L${lx + 95},${y + 58}" stroke="${SOFT}" stroke-width="2.5"/>` + arrowHead(lx + 95, y + 60, "down", SOFT, 6);
  });
  back.forEach((label, i) => {
    const y = 76 + 62 + (back.length - 1 - i) * 62 + 31;
    body += box(lx + 230, y, label);
    if (i < back.length - 1) body += `<path d="M${lx + 325},${y - 2} L${lx + 325},${y - 18}" stroke="${SOFT}" stroke-width="2.5"/>` + arrowHead(lx + 325, y - 20, "up", SOFT, 6);
  });
  const lastBack = 76 + 62 + 2 * 62 + 31;
  body += `<path d="M${lx + 192},${76 + 4 * 62 + 20} C${lx + 260},${76 + 4 * 62 + 20} ${lx + 325},${lastBack + 80} ${lx + 325},${lastBack + 44}" fill="none" stroke="${SOFT}" stroke-width="2.5"/>` + arrowHead(lx + 325, lastBack + 42, "up", SOFT, 6);
  body += `<path d="M${lx + 325},${76 + 62 + 29} L${lx + 325},${96 + 4} L${lx + 194},${96 + 4}" fill="none" stroke="${SOFT}" stroke-width="2.5"/>` + arrowHead(lx + 194, 100, "left", SOFT, 6);
  body += text(lx, 430, "And again for every other user who should see it,", { size: 14.5 });
  body += text(lx, 452, "by polling, or a socket of its own.", { size: 14.5 });

  // With Liquefy: the same objects, on both sides.
  const rx = 500;
  body += `<path d="M470,40 L470,450" stroke="#3a5068" stroke-width="1.5" stroke-dasharray="4 6"/>`;
  body += text(rx, 50, "With Liquefy", { size: 22, weight: 700, color: colors.cascade });
  const graph = (cx, cy, label, color) => {
    const nodes = [[0, 0], [-46, 56], [0, 66], [46, 56]];
    let g = nodes.slice(1).map(([nx, ny]) => `<path d="M${cx},${cy} L${cx + nx},${cy + ny}" stroke="${color}" stroke-opacity="0.6" stroke-width="3"/>`).join("");
    g += nodes.map(([nx, ny], i) => `<circle cx="${cx + nx}" cy="${cy + ny}" r="${i === 0 ? 15 : 11}" fill="${CARD}" stroke="${color}" stroke-width="4"/>`).join("");
    return g + text(cx, cy + 108, label, { size: 14.5, color: SOFT, anchor: "middle" });
  };
  body += graph(590, 110, "in the browser", colors.cascade);
  body += graph(830, 110, "on the server", colors.deepwell);
  body += `<path d="M640,132 L780,132" stroke="${colors.coral}" stroke-width="4" stroke-linecap="round"/>` + arrowHead(782, 132, "right", colors.coral, 9) + arrowHead(638, 132, "left", colors.coral, 9);
  body += text(710, 116, "the same objects", { size: 14, color: TEXT, anchor: "middle" });
  body += `<rect x="${rx}" y="268" width="420" height="58" rx="10" fill="#101a24" stroke="#3a5068"/>`;
  body += text(rx + 22, 304, "album.title = \"Summer\";", { size: 19, color: TEXT, font: MONO });
  body += text(rx, 364, "That is the whole round trip. It is answered at once,", { size: 15.5, color: TEXT });
  body += text(rx, 388, "saved on the server, and seen by everyone who holds", { size: 15.5, color: TEXT });
  body += text(rx, 412, "the album: no endpoint, no JSON, no cache, no polling.", { size: 15.5, color: TEXT });
  return illustration(960, 480, "Objects, not endpoints",
    "On the left, the usual way to change something: component state, a fetch to an API, a route and a controller, a query through an ORM, the database, and back through serializing to JSON, parsing, caching and invalidating, and rendering again, repeated for every other user by polling. On the right, Liquefy: the browser and the server hold the same objects, and the whole round trip is one line, album.title = \"Summer\", answered at once, saved on the server, and seen by everyone who holds the album.",
    body);
}

/**
 * Publication and subscription: the server holds every object, each client the part its
 * subscription selects, and a write to an object two clients hold reaches the other.
 */
function publishSubscribe() {
  // The server's objects, and the parts that two subscriptions select. The album is in both.
  const at = { root: [480, 118], p: [420, 196], q: [540, 196], a: [380, 266], album: [480, 266], d: [580, 266], b: [380, 336], e: [580, 336] };
  const edges = [["root", "p"], ["root", "q"], ["p", "a"], ["p", "album"], ["q", "album"], ["q", "d"], ["a", "b"], ["d", "e"]];
  const ann = ["p", "a", "b", "album"], ben = ["q", "album", "d", "e"];
  const graph = (names, dx, color) => {
    let g = "";
    for (const [from, to] of edges) {
      if (!names.includes(from) || !names.includes(to)) continue;
      g += `<path d="M${at[from][0] + dx},${at[from][1]} L${at[to][0] + dx},${at[to][1]}" stroke="${color}" stroke-opacity="0.55" stroke-width="3"/>`;
    }
    for (const name of names) {
      const [x, y] = at[name];
      const album = name === "album";
      g += `<circle cx="${x + dx}" cy="${y}" r="${album ? 14 : 11}" fill="${album ? colors.coral : CARD}" stroke="${album ? colors.coral : color}" stroke-width="4"/>`;
      if (album) g += text(x + dx, y + 36, "album", { size: 13.5, color: TEXT, anchor: "middle", font: MONO });
    }
    return g;
  };
  const panel = (x, w, title, where, color) =>
    `<rect x="${x}" y="40" width="${w}" height="362" rx="14" fill="${color}" fill-opacity="0.07" stroke="${color}" stroke-opacity="0.45" stroke-width="1.5"/>` +
    text(x + w / 2, 70, title, { size: 18, weight: 700, color, anchor: "middle" }) +
    text(x + w / 2, 386, where, { size: 13.5, anchor: "middle" });
  let body = "";
  body += panel(30, 210, "ann's browser", "holds what ann's view shows", colors.cascade);
  body += panel(330, 300, "The server", "stores every object; a subscription selects a part", colors.fountain);
  body += panel(720, 210, "ben's browser", "holds what ben's view shows", colors.cascade);
  // The two subscriptions, as the server sees them: they overlap in the album.
  body += `<rect x="352" y="160" width="156" height="196" rx="12" fill="none" stroke="${colors.cascade}" stroke-width="2" stroke-dasharray="6 5"/>`;
  body += `<rect x="452" y="160" width="156" height="196" rx="12" fill="none" stroke="${colors.cascade}" stroke-width="2" stroke-dasharray="6 5"/>`;
  body += text(360, 154, "ann's subscription", { size: 12.5, color: colors.cascade });
  body += text(600, 154, "ben's", { size: 12.5, color: colors.cascade, anchor: "end" });
  body += graph(Object.keys(at), 0, colors.fountain);
  body += graph(ann, -320, colors.cascade);
  body += graph(ben, 320, colors.cascade);
  // ann writes; the server saves it and publishes it to ben, who holds the album too.
  const flow = (x0, x1, above, below) =>
    `<path d="M${x0},228 L${x1 - 4},228" stroke="${colors.coral}" stroke-width="4" stroke-linecap="round"/>` + arrowHead(x1 - 2, 228, "right", colors.coral, 8) +
    text((x0 + x1) / 2, 214, above, { size: 13, color: TEXT, anchor: "middle" }) +
    text((x0 + x1) / 2, 250, below, { size: 13, color: SOFT, anchor: "middle" });
  body += flow(246, 326, "writes", "the album");
  body += flow(636, 716, "publishes", "the change");
  body += text(480, 440, "ann writes to the album. The server saves the write, and publishes it to every client whose", { size: 15, color: TEXT, anchor: "middle" });
  body += text(480, 464, "subscription holds the album: ben sees it at once. A write from ben takes the same path back.", { size: 15, color: TEXT, anchor: "middle" });
  return illustration(960, 494, "Publication and subscription",
    "Three panels: ann's browser, the server and ben's browser. The server stores every object of a small graph. ann's subscription selects one part of it, and ben's another, and the two overlap in one object, an album. Each browser holds copies of only the objects its subscription selects. ann writes to the album: the write goes to the server, which saves it and publishes the change to ben's browser, which holds the album too. A write from ben takes the same path back.",
    body);
}

/**
 * Worker clients: each copies the part of the input it works on, and writes what it finds into a
 * result on the server, which a browser watches grow.
 */
function workerClients() {
  const found = 6, cells = 10;
  const cell = (x, y, size, filled) => filled
    ? `<rect x="${x}" y="${y}" width="${size}" height="${size}" rx="4" fill="${colors.coral}"/>`
    : `<rect x="${x + 1}" y="${y + 1}" width="${size - 2}" height="${size - 2}" rx="4" fill="none" stroke="${SOFT}" stroke-opacity="0.6" stroke-width="1.5" stroke-dasharray="3 3"/>`;
  const node = (x, y, color, r = 9) => `<circle cx="${x}" cy="${y}" r="${r}" fill="${CARD}" stroke="${color}" stroke-width="3.5"/>`;
  const line = (x0, y0, x1, y1, color) => `<path d="M${x0},${y0} L${x1},${y1}" stroke="${color}" stroke-opacity="0.55" stroke-width="3"/>`;
  const part = (x, y, color) => line(x, y, x - 20, y + 40, color) + line(x, y, x + 20, y + 40, color) + node(x, y, color) + node(x - 20, y + 40, color) + node(x + 20, y + 40, color);
  let body = "";

  // The server: the input, in three parts, and the result, as far as it has grown.
  body += `<rect x="330" y="40" width="300" height="362" rx="14" fill="${colors.fountain}" fill-opacity="0.07" stroke="${colors.fountain}" stroke-opacity="0.45" stroke-width="1.5"/>`;
  body += text(480, 70, "The server", { size: 18, weight: 700, color: colors.fountain, anchor: "middle" });
  body += text(352, 104, "the input", { size: 13, color: SOFT });
  const groups = [400, 480, 560];
  for (const gx of groups) {
    body += line(480, 116, gx, 160, colors.fountain);
    body += `<rect x="${gx - 37}" y="146" width="74" height="76" rx="10" fill="none" stroke="${colors.cascade}" stroke-width="2" stroke-dasharray="5 4"/>`;
  }
  body += node(480, 116, colors.fountain, 10);
  for (const gx of groups) body += part(gx, 162, colors.fountain);
  body += text(352, 262, "the result, as it grows", { size: 13, color: SOFT });
  for (let i = 0; i < cells; i++) body += cell(352 + i * 26, 274, 22, i < found);
  body += text(480, 386, "checks each write, saves it, publishes it", { size: 13.5, anchor: "middle" });

  // The workers: each a client, with a copy of its part, and what it found so far.
  const workers = [["worker 1", "a thread", 3], ["worker 2", "a thread", 2], ["worker 3", "a process", 1]];
  workers.forEach(([name, kind, mine], i) => {
    const y = 40 + i * 126;
    body += `<rect x="30" y="${y}" width="210" height="110" rx="14" fill="${colors.cascade}" fill-opacity="0.07" stroke="${colors.cascade}" stroke-opacity="0.45" stroke-width="1.5"/>`;
    body += text(46, y + 26, name, { size: 15, weight: 700, color: colors.cascade });
    body += text(224, y + 26, kind, { size: 12.5, anchor: "end" });
    body += part(82, y + 50, colors.cascade);
    for (let c = 0; c < 3; c++) body += cell(130 + c * 24, y + 62, 18, c < mine);
    const mid = y + 55;
    body += `<path d="M326,${mid - 12} L250,${mid - 12}" stroke="${SOFT}" stroke-width="2.5" stroke-linecap="round"/>` + arrowHead(248, mid - 12, "left", SOFT, 6);
    body += `<path d="M244,${mid + 12} L320,${mid + 12}" stroke="${colors.coral}" stroke-width="3.5" stroke-linecap="round"/>` + arrowHead(322, mid + 12, "right", colors.coral, 7);
  });
  body += text(285, 74, "its part", { size: 12, color: SOFT, anchor: "middle" });
  body += text(285, 124, "what it finds", { size: 12, color: TEXT, anchor: "middle" });

  // A browser, or any other client, that watches the result.
  body += `<rect x="720" y="40" width="210" height="362" rx="14" fill="${colors.cascade}" fill-opacity="0.07" stroke="${colors.cascade}" stroke-opacity="0.45" stroke-width="1.5"/>`;
  body += text(825, 70, "a browser", { size: 18, weight: 700, color: colors.cascade, anchor: "middle" });
  body += text(825, 176, "the result", { size: 13, color: SOFT, anchor: "middle" });
  for (let i = 0; i < cells; i++) body += cell(732 + i * 19, 188, 16, i < found);
  body += `<rect x="740" y="232" width="170" height="10" rx="5" fill="#101a24" stroke="#3a5068"/><rect x="740" y="232" width="${170 * found / cells}" height="10" rx="5" fill="${colors.coral}"/>`;
  body += text(825, 266, `${found} of ${cells}, live`, { size: 14, color: TEXT, anchor: "middle" });
  body += text(825, 386, "watches it grow, as it is written", { size: 13.5, anchor: "middle" });
  body += `<path d="M636,285 L712,285" stroke="${colors.coral}" stroke-width="3.5" stroke-linecap="round"/>` + arrowHead(714, 285, "right", colors.coral, 7);
  body += text(675, 271, "publishes", { size: 12, color: TEXT, anchor: "middle" });

  body += text(480, 440, "Each worker copies the part it works on, and writes what it finds, in transactions. The server checks", { size: 15, color: TEXT, anchor: "middle" });
  body += text(480, 464, "and saves each one, and publishes it: every client that watches the result sees it grow.", { size: 15, color: TEXT, anchor: "middle" });
  return illustration(960, 494, "Worker clients",
    "Three workers, two threads and a process, on the left; the server in the middle; a browser on the right. The server stores an input in three parts, and each worker holds a copy of one part, which it subscribed to. Each writes what it finds into a result on the server, six of ten cells so far. The server checks and saves each write, and publishes it to the browser, which watches the result grow, six of ten, live.",
    body);
}

/**
 * Indexes are objects: a B-tree of persistent objects that files the application's objects by a
 * key, the top of which a browser holds as a live query; and a tree of the application's own, a
 * quadtree, made of objects the same way.
 */
function indexes() {
  const CELL = 34, HIGH = 28;
  const node = (cx, y, keys) => {
    const w = keys.length * CELL, x = cx - w / 2;
    let g = `<rect x="${x}" y="${y}" width="${w}" height="${HIGH}" rx="6" fill="${CARD}" stroke="${colors.deepwell}" stroke-width="2.5"/>`;
    for (let i = 1; i < keys.length; i++) g += `<path d="M${x + i * CELL},${y} L${x + i * CELL},${y + HIGH}" stroke="${colors.deepwell}" stroke-opacity="0.6" stroke-width="1.5"/>`;
    keys.forEach((key, i) => { g += text(x + i * CELL + CELL / 2, y + 19, key, { size: 13, color: TEXT, anchor: "middle", font: MONO }); });
    return g;
  };
  const line = (x0, y0, x1, y1, color, opacity = 0.55) => `<path d="M${x0},${y0} L${x1},${y1}" stroke="${color}" stroke-opacity="${opacity}" stroke-width="2.5"/>`;
  const panel = (x, w, title, where, color) =>
    `<rect x="${x}" y="40" width="${w}" height="362" rx="14" fill="${color}" fill-opacity="0.07" stroke="${color}" stroke-opacity="0.45" stroke-width="1.5"/>` +
    text(x + w / 2, 70, title, { size: 18, weight: 700, color, anchor: "middle" }) +
    text(x + w / 2, 386, where, { size: 13.5, anchor: "middle" });
  let body = "";

  // The server: an index, a B-tree whose nodes are objects, over the application's objects.
  body += panel(30, 440, "The server", "the index is objects too, stored like the rest", colors.fountain);
  const leaves = [[120, ["12", "25", "31"]], [250, ["47", "58", "66"]], [380, ["84", "90", "97"]]];
  for (const [cx] of leaves) body += line(250, 136, cx, 186, colors.deepwell);
  body += node(250, 108, ["40", "80"]);
  body += text(290, 101, "an index node", { size: 12.5, color: colors.deepwell });
  for (const [cx, keys] of leaves) {
    body += node(cx, 186, keys);
    keys.forEach((key, i) => {
      const x = cx - CELL + i * CELL;
      body += line(x, 214, x, 252, SOFT, 0.45);
      body += `<circle cx="${x}" cy="262" r="10" fill="${CARD}" stroke="${colors.fountain}" stroke-width="3"/>`;
    });
  }
  body += text(250, 300, "your objects, filed by keyOf(p) { return p.score; }", { size: 12.5, color: SOFT, anchor: "middle", font: MONO });
  // The top three: a live query of the index's last leaf.
  body += `<rect x="318" y="176" width="124" height="104" rx="12" fill="none" stroke="${colors.cascade}" stroke-width="2" stroke-dasharray="6 5"/>`;
  body += text(356, 336, "a query: the top three", { size: 13, color: colors.cascade, anchor: "middle" });
  body += text(356, 354, "{ reverse: true, limit: 3 }", { size: 11.5, color: SOFT, anchor: "middle", font: MONO });

  // A browser that holds the top three, and is sent each change to them.
  body += `<path d="M448,228 L512,228" stroke="${colors.coral}" stroke-width="4" stroke-linecap="round"/>` + arrowHead(514, 228, "right", colors.coral, 8);
  body += text(482, 214, "live", { size: 13, color: TEXT, anchor: "middle" });
  body += panel(520, 200, "a browser", "holds the top, not the index", colors.cascade);
  body += text(620, 118, "Top three", { size: 14, color: SOFT, anchor: "middle" });
  [["1", "97"], ["2", "90"], ["3", "84"]].forEach(([place, score], i) => {
    const y = 136 + i * 40;
    body += `<rect x="544" y="${y}" width="152" height="30" rx="8" fill="#101a24" stroke="${i === 0 ? colors.coral : "#3a5068"}" stroke-width="${i === 0 ? 2.5 : 1.5}"/>`;
    body += text(560, y + 20, place, { size: 14, color: SOFT });
    body += `<circle cx="600" cy="${y + 15}" r="7" fill="${CARD}" stroke="${colors.fountain}" stroke-width="2.5"/>`;
    body += text(684, y + 20, score, { size: 14, color: TEXT, anchor: "end", font: MONO });
  });
  body += text(620, 280, "a new score, and the list", { size: 13, color: TEXT, anchor: "middle" });
  body += text(620, 298, "changes where it is shown", { size: 13, color: TEXT, anchor: "middle" });

  // A tree of the application's own: a quadtree, finer where the points are dense.
  body += panel(750, 180, "your own tree", "objects, like the rest", colors.deepwell);
  const square = (x, y, size) => `<rect x="${x}" y="${y}" width="${size}" height="${size}" fill="none" stroke="${colors.deepwell}" stroke-opacity="0.75" stroke-width="2"/>`;
  const split = (x, y, size) => line(x + size / 2, y, x + size / 2, y + size, colors.deepwell, 0.75) + line(x, y + size / 2, x + size, y + size / 2, colors.deepwell, 0.75);
  body += square(770, 100, 140) + split(770, 100, 140) + split(840, 100, 70) + split(840, 135, 35);
  const points = [[790, 205], [815, 125], [878, 215], [895, 118], [850, 112], [882, 150], [848, 142], [852, 158], [866, 162], [870, 141], [900, 170]];
  for (const [x, y] of points) body += `<circle cx="${x}" cy="${y}" r="3.5" fill="${colors.coral}"/>`;
  body += text(840, 272, "a quadtree for a map,", { size: 13, color: TEXT, anchor: "middle" });
  body += text(840, 292, "an octree for a scene,", { size: 13, color: TEXT, anchor: "middle" });
  body += text(840, 312, "a trie for names", { size: 13, color: TEXT, anchor: "middle" });

  body += text(480, 440, "An index is a balanced tree of objects, kept in order as its members change. A browser holds the part it", { size: 15, color: TEXT, anchor: "middle" });
  body += text(480, 464, "shows, such as the top three, and is sent each change to it. A tree of your own is stored, and live, the same way.", { size: 15, color: TEXT, anchor: "middle" });
  return illustration(960, 494, "Indexes are objects",
    "Three panels. The server holds an index: a B-tree whose nodes are objects, a root with the keys 40 and 80 above three leaves, which file the application's objects by their score. The last leaf, the three highest scores, is outlined as a live query. An arrow marked live leads to a browser, which holds only the top three, 97, 90 and 84, and is sent each change to them. The third panel shows a tree of the application's own, a quadtree: a square divided into quarters, and the quarters finer where the points are dense, with the words a quadtree for a map, an octree for a scene, a trie for names.",
    body);
}

/** A node of an object graph: a ring, with a name under it. */
function objectNode(x, y, name, { color = colors.fountain, r = 12, faded = false, fill = CARD, side = null } = {}) {
  const opacity = faded ? 0.35 : 1;
  return `<g opacity="${opacity}"><circle cx="${x}" cy="${y}" r="${r}" fill="${fill}" stroke="${color}" stroke-width="3.5"/>` +
    (!name ? "" : side === null ? text(x, y + r + 18, name, { size: 12.5, color: TEXT, anchor: "middle", font: MONO }) : text(side === "left" ? x - r - 8 : x + r + 8, y + 5, name, { size: 12.5, color: TEXT, anchor: side === "left" ? "end" : "start", font: MONO })) + "</g>";
}

/** A reference between two nodes, ending at the edge of the second: solid for the spanning tree, dashed for any other. */
function reference(x0, y0, x1, y1, { color = colors.fountain, dashed = false, faded = false, r0 = 12, r1 = 12, width = 3 } = {}) {
  const length = Math.hypot(x1 - x0, y1 - y0);
  const ux = (x1 - x0) / length, uy = (y1 - y0) / length;
  const ax = x0 + ux * r0, ay = y0 + uy * r0, bx = x1 - ux * (r1 + 2), by = y1 - uy * (r1 + 2);
  return `<path d="M${ax},${ay} L${bx},${by}" stroke="${color}" stroke-opacity="${faded ? 0.3 : 0.7}" stroke-width="${width}"${dashed ? ` stroke-dasharray="7 6"` : ""}/>`;
}

/**
 * Everything starts at the root: what the root reaches is stored, along a spanning tree of the
 * references, and what it no longer reaches is collected.
 */
function persistentRoot() {
  const at = {
    root: [480, 78], users: [250, 168], library: [480, 168], index: [710, 168],
    ann: [190, 262], ben: [310, 262], summer: [410, 262], winter: [550, 262], node: [710, 262],
    beach: [370, 356], dunes: [450, 356], snow: [550, 356], autumn: [850, 262], leaves: [850, 356],
  };
  const tree = [["root", "users"], ["root", "library"], ["root", "index"], ["users", "ann"], ["users", "ben"],
    ["library", "summer"], ["library", "winter"], ["index", "node"], ["summer", "beach"], ["summer", "dunes"], ["winter", "snow"]];
  const others = [["winter", "dunes"], ["node", "snow"], ["node", "dunes"]];
  let body = "";
  for (const [from, to] of tree) body += reference(...at[from], ...at[to], { r0: from === "root" ? 22 : 12 });
  for (const [from, to] of others) body += reference(...at[from], ...at[to], { dashed: true, color: colors.cascade });
  // The album that was spliced out: the reference to it is gone, and it is collected.
  body += `<path d="M494,176 L836,254" stroke="${colors.coral}" stroke-width="2.5" stroke-dasharray="4 6" stroke-opacity="0.8"/>`;
  body += `<path d="M${659},${207} l12,12 m0,-12 l-12,12" stroke="${colors.coral}" stroke-width="3.5" stroke-linecap="round"/>`;
  body += reference(...at.autumn, ...at.leaves, { faded: true });
  body += `<rect x="764" y="226" width="146" height="166" rx="14" fill="none" stroke="${colors.coral}" stroke-opacity="0.7" stroke-width="2" stroke-dasharray="6 5"/>`;
  body += text(837, 412, "unreachable: collected", { size: 13, color: colors.coral, anchor: "middle" });
  // The root, and everything it reaches.
  body += `<circle cx="480" cy="78" r="22" fill="${colors.coral}" stroke="${colors.coral}" stroke-width="4"/>`;
  body += text(514, 74, "the root", { size: 15, weight: 700, color: TEXT });
  body += text(514, 92, "well.root", { size: 12.5, color: SOFT, font: MONO });
  const sides = { users: "left", library: "right", index: "right", summer: "left", winter: "right" };
  for (const name of ["users", "library", "index", "ann", "ben", "summer", "winter", "beach", "dunes", "snow"]) {
    body += objectNode(...at[name], name, { color: name === "index" ? colors.deepwell : colors.fountain, side: sides[name] ?? null });
  }
  body += objectNode(...at.node, "", { color: colors.deepwell, r: 10 });
  body += objectNode(...at.autumn, "autumn", { faded: true, side: "left" }) + objectNode(...at.leaves, "leaves", { faded: true });
  // The legend.
  const legend = (y, line, label) => line(y) + text(84, y + 5, label, { size: 13.5, color: SOFT });
  body += legend(62, (y) => `<path d="M30,${y} L72,${y}" stroke="${colors.fountain}" stroke-opacity="0.7" stroke-width="3"/>`, "the spanning tree");
  body += text(84, 80, "one path to each object", { size: 12, color: SOFT });
  body += legend(110, (y) => `<path d="M30,${y} L72,${y}" stroke="${colors.cascade}" stroke-opacity="0.7" stroke-width="3" stroke-dasharray="7 6"/>`, "other references");
  body += text(480, 446, "What the root reaches, directly or through other objects, is stored: no table, no save. Take away the last", { size: 15, color: TEXT, anchor: "middle" });
  body += text(480, 470, "reference to an object, and it is collected, with what only it reached. Aquifer keeps one path to each object.", { size: 15, color: TEXT, anchor: "middle" });
  return illustration(960, 494, "Everything starts at the root",
    "An object graph with the root at the top, drawn in coral. The root refers to users, a library and an index. The users refer to ann and ben; the library to two albums, summer and winter; summer to two pictures, beach and dunes; winter to a picture, snow. The index's node refers to snow and dunes. Solid lines are the spanning tree, one path from the root to each object; dashed lines are the other references, such as winter's to dunes. On the right, an album, autumn, with its picture leaves, is faded inside a dashed coral box: the reference from the library to it is crossed out, and it is marked unreachable: collected.",
    body);
}

/** Migrations are per object and lazy: an old record is migrated when it is loaded, and only then. */
function lazyMigrations() {
  const panel = (x, w, title, where, color) =>
    `<rect x="${x}" y="40" width="${w}" height="362" rx="14" fill="${color}" fill-opacity="0.07" stroke="${color}" stroke-opacity="0.45" stroke-width="1.5"/>` +
    text(x + w / 2, 70, title, { size: 18, weight: 700, color, anchor: "middle" }) +
    text(x + w / 2, 386, where, { size: 13.5, anchor: "middle" });
  const record = (x, y, version, { picked = false } = {}) => {
    const current = version === 2;
    const stroke = picked ? colors.coral : current ? colors.deepwell : SOFT;
    return `<rect x="${x}" y="${y}" width="58" height="40" rx="8" fill="${picked ? "#2a2630" : "#101a24"}" stroke="${stroke}" stroke-opacity="${current || picked ? 1 : 0.6}" stroke-width="${picked ? 2.5 : 1.5}"/>` +
      text(x + 29, y + 25, "v" + version, { size: 14, color: current ? colors.deepwell : picked ? colors.coral : SOFT, anchor: "middle", font: MONO });
  };
  let body = "";
  // On disk: books written under three versions of the class, side by side.
  body += panel(30, 300, "On disk", "each keeps the version it was written under", colors.aquifer);
  const versions = [0, 2, 1, 0, 2, 2, 1, 0, 2, 1, 2, 0, 2, 2, 1, 2];
  versions.forEach((version, i) => {
    const x = 50 + (i % 4) * 68, y = 100 + Math.floor(i / 4) * 56;
    body += record(x, y, version, { picked: i === 7 });
  });
  body += text(180, 344, "untouched until they are loaded", { size: 13, color: SOFT, anchor: "middle" });
  // The load of one: its migrations, in order.
  body += `<path d="M330,232 L362,232" stroke="${colors.coral}" stroke-width="3.5" stroke-linecap="round"/>` + arrowHead(364, 232, "right", colors.coral, 7);
  body += text(346, 218, "load", { size: 12.5, color: TEXT, anchor: "middle" });
  const step = (x, y, from, to) =>
    `<rect x="${x}" y="${y}" width="210" height="44" rx="10" fill="${CARD}" stroke="${colors.deepwell}" stroke-width="2"/>` +
    text(x + 105, y + 19, `migrations[${from}](book)`, { size: 13, color: TEXT, anchor: "middle", font: MONO }) +
    text(x + 105, y + 35, `v${from} to v${to}`, { size: 12, color: SOFT, anchor: "middle" });
  body += text(475, 118, "class Book", { size: 14, color: colors.deepwell, anchor: "middle", font: MONO });
  body += text(475, 138, "static version = 2", { size: 12.5, color: SOFT, anchor: "middle", font: MONO });
  body += step(370, 160, 0, 1);
  body += step(370, 252, 1, 2);
  body += `<path d="M475,206 L475,244" stroke="${colors.deepwell}" stroke-width="3" stroke-linecap="round"/>` + arrowHead(475, 246, "down", colors.deepwell, 7);
  body += text(475, 330, "a v1 record starts here", { size: 12.5, color: SOFT, anchor: "middle" });
  body += text(475, 348, "a v2 record needs none", { size: 12.5, color: SOFT, anchor: "middle" });
  // In memory: the object, of the class's version, and written back.
  body += `<path d="M584,274 L612,274" stroke="${colors.coral}" stroke-width="3.5" stroke-linecap="round"/>` + arrowHead(614, 274, "right", colors.coral, 7);
  body += panel(620, 310, "In memory", "before any of your code sees it", colors.fountain);
  body += `<rect x="690" y="150" width="170" height="110" rx="12" fill="${CARD}" stroke="${colors.fountain}" stroke-width="3"/>`;
  body += text(775, 176, "book", { size: 15, weight: 700, color: TEXT, anchor: "middle", font: MONO });
  body += text(706, 204, "language: \"en\"", { size: 12.5, color: TEXT, font: MONO });
  body += text(706, 226, "author: Author", { size: 12.5, color: TEXT, font: MONO });
  body += text(706, 248, "v2", { size: 12.5, color: colors.deepwell, font: MONO });
  body += text(775, 300, "migrated once, and written", { size: 13, color: TEXT, anchor: "middle" });
  body += text(775, 318, "back as v2, in a transaction", { size: 13, color: TEXT, anchor: "middle" });
  body += text(775, 336, "of its own", { size: 13, color: TEXT, anchor: "middle" });
  body += text(480, 440, "A class changes, and the database is not rewritten. An object of an older version is migrated, step by step,", { size: 15, color: TEXT, anchor: "middle" });
  body += text(480, 464, "when it is first loaded, and written back. What is never loaded is never touched, until you finish it in the background.", { size: 15, color: TEXT, anchor: "middle" });
  return illustration(960, 494, "Migrations are per object and lazy",
    "Three panels. On disk, sixteen records of the class Book, each marked with the version it was written under: v0, v1 or v2, mixed. One v0 record is picked and loaded. In the middle, the class Book, at version 2, has two migrations: migrations[0], from v0 to v1, then migrations[1], from v1 to v2; a v1 record starts at the second, and a v2 record needs none. In memory, the book, now version 2, with a language and an author, is written back as v2 before any of the application's code sees it. The other records are untouched until they are loaded.",
    body);
}

/** Security is per object: rules are methods of the classes, asked for every selection and every write. */
const NOLIGATURES = 'style="font-variant-ligatures: none"';

function perObjectSecurity() {
  const panel = (x, w, title, where, color) =>
    `<rect x="${x}" y="40" width="${w}" height="362" rx="14" fill="${color}" fill-opacity="0.07" stroke="${color}" stroke-opacity="0.45" stroke-width="1.5"/>` +
    text(x + w / 2, 70, title, { size: 18, weight: 700, color, anchor: "middle" }) +
    text(x + w / 2, 386, where, { size: 13.5, anchor: "middle" });
  const lock = (x, y, color = colors.coral) =>
    `<rect x="${x - 7}" y="${y - 2}" width="14" height="11" rx="2" fill="${color}"/>` +
    `<path d="M${x - 4},${y - 2} v-4 a4,4 0 0 1 8,0 v4" fill="none" stroke="${color}" stroke-width="2"/>`;
  let body = "";
  // The server: documents, some of which ann may read, one of which she may write.
  body += panel(330, 300, "The server", "asks the class, for every object and write", colors.fountain);
  const at = { shelf: [480, 112], mine: [400, 196], shared: [480, 196], secret: [560, 196], draft: [560, 280], page: [400, 280] };
  const edges = [["shelf", "mine"], ["shelf", "shared"], ["shelf", "secret"], ["secret", "draft"], ["mine", "page"]];
  for (const [from, to] of edges) body += reference(...at[from], ...at[to], { faded: to === "draft" });
  body += objectNode(...at.shelf, "shelf", { side: "right" });
  body += objectNode(...at.mine, "ann's", { side: "left" });
  body += objectNode(...at.page, "page");
  body += objectNode(...at.shared, "shared");
  body += objectNode(...at.secret, "ben's", { color: colors.coral, side: "right" });
  body += lock(560, 196);
  body += objectNode(...at.draft, "draft", { faded: true });
  body += text(480, 336, "canRead(ann) of ben's: false", { size: 12.5, color: colors.coral, anchor: "middle", font: MONO, extra: NOLIGATURES });
  body += text(480, 354, "so ann is sent neither it nor its draft", { size: 12.5, color: SOFT, anchor: "middle" });
  // ann's browser: what she may read, and nothing behind what she may not.
  body += panel(30, 210, "ann's browser", "holds only what she may read", colors.cascade);
  const held = { shelf: [145, 112], mine: [100, 196], shared: [145, 196], page: [100, 280] };
  for (const [from, to] of [["shelf", "mine"], ["shelf", "shared"], ["mine", "page"]]) body += reference(...held[from], ...held[to], { color: colors.cascade });
  for (const name of Object.keys(held)) body += objectNode(...held[name], name === "mine" ? "ann's" : name, { color: colors.cascade, side: name === "shelf" ? "right" : name === "mine" ? "left" : null });
  body += `<circle cx="200" cy="196" r="12" fill="none" stroke="${SOFT}" stroke-opacity="0.5" stroke-width="2" stroke-dasharray="4 4"/>`;
  body += text(200, 226, "ben's:", { size: 12, color: SOFT, anchor: "middle" });
  body += text(200, 242, "a reference", { size: 12, color: SOFT, anchor: "middle" });
  // Two writes: one allowed, one refused.
  const write = (y, label, ok) =>
    `<path d="M246,${y} L322,${y}" stroke="${ok ? colors.deepwell : colors.coral}" stroke-width="3.5" stroke-linecap="round"/>` + arrowHead(324, y, "right", ok ? colors.deepwell : colors.coral, 7) +
    text(285, y - 10, label, { size: 11, color: TEXT, anchor: "middle", font: MONO, extra: NOLIGATURES });
  body += write(150, "ann's.title", true);
  body += write(250, "shared.title", false);
  body += `<path d="M300,262 l10,10 m0,-10 l-10,10" stroke="${colors.coral}" stroke-width="3" stroke-linecap="round"/>`;
  // The class, which holds the rules.
  body += panel(720, 210, "The class", "written once, on both sides", colors.deepwell);
  body += text(736, 112, "class Document {", { size: 12.5, color: TEXT, font: MONO, extra: NOLIGATURES });
  body += text(748, 140, "canRead(user) {", { size: 12.5, color: TEXT, font: MONO, extra: NOLIGATURES });
  body += text(760, 160, "return this.isPublic", { size: 12, color: SOFT, font: MONO, extra: NOLIGATURES });
  body += text(760, 178, "|| this.owner === user;", { size: 12, color: SOFT, font: MONO, extra: NOLIGATURES });
  body += text(748, 196, "}", { size: 12.5, color: TEXT, font: MONO, extra: NOLIGATURES });
  body += text(748, 224, "canWrite(user) {", { size: 12.5, color: TEXT, font: MONO, extra: NOLIGATURES });
  body += text(760, 244, "return this.owner", { size: 12, color: SOFT, font: MONO, extra: NOLIGATURES });
  body += text(760, 262, "=== user;", { size: 12, color: SOFT, font: MONO, extra: NOLIGATURES });
  body += text(748, 280, "}", { size: 12.5, color: TEXT, font: MONO, extra: NOLIGATURES });
  body += text(736, 302, "}", { size: 12.5, color: TEXT, font: MONO, extra: NOLIGATURES });
  body += `<path d="M714,220 L638,220" stroke="${SOFT}" stroke-width="2.5" stroke-linecap="round"/>` + arrowHead(636, 220, "left", SOFT, 6);
  body += text(676, 206, "asked", { size: 12, color: SOFT, anchor: "middle" });
  body += text(480, 440, "Who may read and write an object is a method of its class, asked by the server for every object a subscription", { size: 15, color: TEXT, anchor: "middle" });
  body += text(480, 464, "reaches and every write a client makes. What a user may not read is never sent; a write they may not make is undone.", { size: 15, color: TEXT, anchor: "middle" });
  return illustration(960, 494, "Security is per object",
    "Three panels. In the middle, the server holds a shelf that refers to three documents, ann's, a shared one and ben's, and ann's refers to a page, ben's to a draft. Ben's document is locked: canRead(ann) of it is false, so ann is sent neither it nor its draft. On the left, ann's browser holds the shelf, her document, its page and the shared document, and of ben's only a reference. Two writes go from her browser to the server: one to her own document's title, allowed, and one to the shared document's title, refused and crossed out. On the right, the class Document, written once for both sides, with canRead and canWrite, which the server asks.",
    body);
}

/*------------------------------------------------------------------
 *  What to build with it: three cards, side by side on a wide page, so drawn large and with
 *  few words, to read at a third of the page's width
 *-----------------------------------------------------------------*/

/** A browser window: a frame with three dots, and a name in its title bar. */
function browserWindow(x, y, w, h, name, color = colors.cascade) {
  return `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="12" fill="#101a24" stroke="${color}" stroke-opacity="0.5" stroke-width="1.5"/>` +
    `<path d="M${x},${y + 26} L${x + w},${y + 26}" stroke="${color}" stroke-opacity="0.3" stroke-width="1.5"/>` +
    [0, 1, 2].map((i) => `<circle cx="${x + 14 + i * 12}" cy="${y + 13}" r="3.5" fill="${SOFT}" fill-opacity="0.5"/>`).join("") +
    (name ? text(x + w - 12, y + 19, name, { size: 14, weight: 700, color, anchor: "end" }) : "");
}

/** An online game: the world is shared objects on the server, and every player sees it as it is. */
function gameWorld() {
  // Grass, water (1) and trees (2); three players, the coral one just moved one step right.
  const map = ["000120", "021100", "000010", "200002", "002000"];
  const players = [[2, 3, colors.coral], [4, 0, colors.cascade], [3, 4, colors.deepwell]];
  const world = (x0, y0, size, big) => {
    let g = "";
    map.forEach((row, r) => [...row].forEach((tile, k) => {
      const x = x0 + k * size, y = y0 + r * size;
      g += `<rect x="${x + 1}" y="${y + 1}" width="${size - 2}" height="${size - 2}" rx="${size * 0.14}" fill="${tile === "1" ? colors.aquifer : "#2a3d4f"}" fill-opacity="${tile === "1" ? 0.4 : 1}"/>`;
      if (tile === "2") g += `<path d="M${x + size / 2},${y + size * 0.2} L${x + size * 0.78},${y + size * 0.76} L${x + size * 0.22},${y + size * 0.76} Z" fill="#4d7a68" stroke="#4d7a68" stroke-width="${size * 0.06}" stroke-linejoin="round"/>`;
    }));
    const at = (k, r) => [x0 + k * size + size / 2, y0 + r * size + size / 2];
    const [fx, fy] = at(1, 3);
    g += `<circle cx="${fx}" cy="${fy}" r="${size * 0.26}" fill="none" stroke="${colors.coral}" stroke-opacity="0.6" stroke-width="${Math.max(1, size * 0.06)}" stroke-dasharray="${size * 0.1} ${size * 0.09}"/>`;
    if (big) g += `<path d="M${fx + size * 0.32},${fy} L${fx + size * 0.62},${fy}" stroke="${colors.coral}" stroke-width="2.5" stroke-linecap="round"/>` + arrowHead(fx + size * 0.66, fy, "right", colors.coral, 4);
    for (const [k, r, color] of players) {
      const [px, py] = at(k, r);
      g += `<circle cx="${px}" cy="${py}" r="${size * 0.3}" fill="${color}" stroke="${CARD}" stroke-width="${Math.max(1.5, size * 0.07)}"/>`;
    }
    return g;
  };
  let body = "";
  // The world, on the server.
  body += `<rect x="20" y="20" width="236" height="222" rx="14" fill="${colors.fountain}" fill-opacity="0.07" stroke="${colors.fountain}" stroke-opacity="0.45" stroke-width="1.5"/>`;
  body += text(138, 44, "the world, on the server", { size: 15, weight: 700, color: colors.fountain, anchor: "middle" });
  body += world(36, 58, 34, true);
  // What the move is, in code.
  body += `<rect x="20" y="258" width="236" height="48" rx="10" fill="#101a24" stroke="#3a5068"/>`;
  body += text(138, 289, "knight.x += 1;", { size: 19, color: TEXT, font: MONO, anchor: "middle" });
  body += text(138, 328, "the whole of the network code", { size: 13.5, anchor: "middle" });
  // Three players, each seeing the same world.
  const names = [["ann", colors.coral], ["ben", colors.cascade], ["cy", colors.deepwell]];
  names.forEach(([name, color], i) => {
    const y = 20 + i * 104;
    body += browserWindow(292, y, 168, 92, name, color);
    body += world(306, y + 34, 9.6, false);
    body += text(434, y + 66, "sees it", { size: 13, color: SOFT, anchor: "end" });
    body += `<path d="M260,131 C276,131 270,${y + 58} 286,${y + 58}" fill="none" stroke="${colors.coral}" stroke-width="2.5" stroke-linecap="round"/>` + arrowHead(288, y + 58, "right", colors.coral, 5);
  });
  return illustration(480, 340, "An online game",
    "The world of a game, a map of grass, water and trees with three players on it, round tokens, is held on the server as shared objects. One player, the knight, has just moved one step right: in code, knight.x += 1, which is the whole of the network code. Three players, ann, ben and cy, each have a browser that shows the same world, the move included.",
    body);
}

/** A document edited by several people at once: each sees the others' writes and cursors. */
function sharedDocument() {
  const lines = [150, 172, 112, 164, 142, 96, 158];
  const doc = (x0, y0) => {
    let g = `<rect x="${x0}" y="${y0}" width="118" height="11" rx="5.5" fill="${TEXT}" fill-opacity="0.75"/>`;
    lines.forEach((w, i) => {
      g += `<rect x="${x0}" y="${y0 + 30 + i * 22}" width="${w}" height="7" rx="3.5" fill="${SOFT}" fill-opacity="0.45"/>`;
    });
    // What ann is typing, at the end of the third line, and the two cursors.
    const typedY = y0 + 30 + 2 * 22;
    g += `<rect x="${x0 + lines[2] + 4}" y="${typedY}" width="38" height="7" rx="3.5" fill="${colors.coral}"/>`;
    const caret = (cx, cy, name, color) => `<path d="M${cx},${cy - 7} L${cx},${cy + 13}" stroke="${color}" stroke-width="2.5"/>` +
      `<rect x="${cx}" y="${cy - 23}" width="${name.length * 8 + 12}" height="17" rx="4" fill="${color}"/>` +
      text(cx + 6, cy - 10, name, { size: 12.5, weight: 700, color: colors.ink });
    g += caret(x0 + lines[2] + 46, typedY, "ann", colors.coral);
    g += caret(x0 + lines[5] + 4, y0 + 30 + 5 * 22, "ben", colors.cascade);
    return g;
  };
  let body = "";
  body += browserWindow(20, 20, 210, 236, "ann", colors.coral);
  body += browserWindow(250, 20, 210, 236, "ben", colors.cascade);
  body += doc(36, 64);
  body += doc(266, 64);
  // Through the server, both ways.
  body += icon("fountain", 216, 268, 48);
  body += `<path d="M125,262 C125,292 170,292 206,292" fill="none" stroke="${colors.coral}" stroke-width="3" stroke-linecap="round"/>` + arrowHead(208, 292, "right", colors.coral, 6);
  body += `<path d="M274,292 C310,292 355,292 355,264" fill="none" stroke="${colors.coral}" stroke-width="3" stroke-linecap="round"/>` + arrowHead(355, 262, "up", colors.coral, 6);
  body += text(24, 322, "ann types", { size: 15, color: TEXT });
  body += text(456, 322, "ben sees it, at once", { size: 15, color: TEXT, anchor: "end" });
  return illustration(480, 340, "A document edited together",
    "Two browser windows, ann's and ben's, show the same document. Ann is typing at the end of the third line; what she types, and her cursor, labelled ann, appear in both windows, as does ben's cursor, further down. Below, the write goes from ann's window through the server, Fountain, to ben's, at once.",
    body);
}

/** A web application: one model in JavaScript, on both sides, and none of the layers between them. */
function webApplication() {
  let body = "";
  // The class, written once.
  body += `<rect x="124" y="20" width="232" height="122" rx="10" fill="#101a24" stroke="#3a5068"/>`;
  body += text(138, 42, "shared/classes.js", { size: 13, color: SOFT, font: MONO });
  const code = [["class Order", TEXT], ["  extends Synchronized {", TEXT], ["  canWrite(user) { … }", SOFT], ["}", TEXT]];
  code.forEach(([line, color], i) => { body += text(138, 70 + i * 20, line, { size: 14, color, font: MONO, extra: NOLIGATURES + ' xml:space="preserve"' }); });
  // Used by the browser and the server alike.
  body += icon("cascade", 30, 34, 64) + text(62, 122, "browser", { size: 15, weight: 700, color: colors.cascade, anchor: "middle" });
  body += icon("fountain", 386, 34, 64) + text(418, 122, "server", { size: 15, weight: 700, color: colors.fountain, anchor: "middle" });
  body += `<path d="M120,66 L100,66" stroke="${SOFT}" stroke-width="2.5" stroke-linecap="round"/>` + arrowHead(98, 66, "left", SOFT, 6);
  body += `<path d="M360,66 L380,66" stroke="${SOFT}" stroke-width="2.5" stroke-linecap="round"/>` + arrowHead(382, 66, "right", SOFT, 6);
  // What is not written.
  const gone = ["REST API", "SQL schema", "JSON", "cache"];
  gone.forEach((label, i) => {
    const x = 20 + i * 112, w = 104;
    body += `<rect x="${x}" y="164" width="${w}" height="36" rx="8" fill="#253546" stroke="#3a5068"/>`;
    body += text(x + w / 2, 188, label, { size: 14.5, color: SOFT, anchor: "middle" });
    body += `<path d="M${x + 12},182 L${x + w - 12},182" stroke="${colors.coral}" stroke-width="3" stroke-linecap="round"/>`;
  });
  // Long work in parallel, in workers.
  body += text(20, 238, "long work, in parallel, in workers", { size: 14.5, color: TEXT });
  const filled = [8, 5, 6];
  filled.forEach((n, row) => {
    const y = 252 + row * 26;
    body += text(20, y + 15, "worker " + (row + 1), { size: 13, color: SOFT });
    for (let c = 0; c < 12; c++) {
      const x = 96 + c * 30;
      body += c < n
        ? `<rect x="${x}" y="${y}" width="24" height="20" rx="4" fill="${colors.coral}"/>`
        : `<rect x="${x + 1}" y="${y + 1}" width="22" height="18" rx="4" fill="none" stroke="${SOFT}" stroke-opacity="0.6" stroke-width="1.5" stroke-dasharray="3 3"/>`;
    }
  });
  return illustration(480, 340, "A web application",
    "A class, Order, in a file shared/classes.js, written once and used by the browser, Cascade, and the server, Fountain. Below it, four layers that are not written, crossed out: a REST API, a SQL schema, JSON and a cache. At the bottom, three workers doing long work in parallel, each part way through.",
    body);
}

writeFileSync(join(out, "use-game.svg"), gameWorld());
writeFileSync(join(out, "use-document.svg"), sharedDocument());
writeFileSync(join(out, "use-web-application.svg"), webApplication());
writeFileSync(join(out, "worker-clients.svg"), workerClients());
writeFileSync(join(out, "persistent-root.svg"), persistentRoot());
writeFileSync(join(out, "migrations.svg"), lazyMigrations());
writeFileSync(join(out, "security.svg"), perObjectSecurity());
writeFileSync(join(out, "indexes.svg"), indexes());
writeFileSync(join(out, "the-water-cycle.svg"), waterCycle());
writeFileSync(join(out, "publish-subscribe.svg"), publishSubscribe());
writeFileSync(join(out, "objects-not-endpoints.svg"), objectsNotEndpoints());
console.log("Logos and illustrations written to", out);
