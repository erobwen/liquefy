/**
 * The inspector's look: water. Light on dark blue, as Liquefy's own page is, so that it is told
 * apart from the application it is shown in; the logotypes, drawn here as SVG so that the
 * package needs no file beside its modules; and the scope that gives Cascade's themed widgets -
 * the buttons, the tab bar - the same colours where the inspector is.
 */

/** The palette of Liquefy's page: navy, and the colour of each layer. */
export const water = {
  navy: "#1f2d3b", deep: "#16212c", abyss: "#101a24", card: "#22313f", cardBorder: "#3a5068",
  text: "#e6eef6", soft: "#b4c5d6", faint: "#7f95ab",
  cascade: "#95d8f8", fountain: "#7ee0f0", deepwell: "#5fd4c4", aquifer: "#8b93ff", coral: "#ff9595",
};

/** The colours of the layers from the bottom up, as the drop is drawn: for a line across a bar. */
export const waterLine = "linear-gradient(90deg, " + [water.aquifer, water.deepwell, water.fountain, water.cascade].join(", ") + ")";

/*------------------------------------------------------------------
 *  The logotypes
 *-----------------------------------------------------------------*/

const DROP = "M50,10 C50,10 20,44 20,62 A30,30 0 0 0 80,62 C80,44 50,10 50,10 Z";
const RING = "M50,19 A31,31 0 1 0 50,81 A31,31 0 1 0 50,19 Z";

/** Each logotype: its outline, the mark drawn across it, and the colour of its outline. */
const MARKS = {
  liquefy: { outline: DROP, mark: "M33.58,66.4 A17,17 0 0 0 45.6,78.42", colour: null, width: 8, cut: 2.15 }, // the shine: 60 degrees around the drop's centre, facing down left; the coral 65% of its edge
  aquifer: { outline: RING, mark: "M4,54 q11.5,-9 23,0 q11.5,9 23,0 q11.5,-9 23,0 q11.5,9 23,0", colour: water.aquifer },
  deepwell: { outline: RING, mark: "M34,46 L50,30 L66,46 M34,70 L50,54 L66,70", colour: water.deepwell },
  fountain: { outline: RING, mark: "M50,91 L50,9 M22,22 L50,50 L78,22", colour: water.fountain },
  cascade: { outline: RING, mark: "M30,13 L66,50 L30,87", colour: water.cascade },
};

const stroke = (d, colour, width) => "<path d=\"" + d + "\" fill=\"none\" stroke=\"" + colour + "\" stroke-width=\"" + width + "\" stroke-linecap=\"round\" stroke-linejoin=\"round\"/>";
const svg = (content, box = "0 0 100 100") => "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"" + box + "\">" + content + "</svg>";
const asUrl = (source) => "data:image/svg+xml," + encodeURIComponent(source);

const GRADIENT = "<defs><linearGradient id=\"drop\" x1=\"0\" y1=\"1\" x2=\"0\" y2=\"0\">"
  + "<stop offset=\"0\" stop-color=\"" + water.aquifer + "\"/><stop offset=\"0.35\" stop-color=\"" + water.deepwell + "\"/>"
  + "<stop offset=\"0.65\" stop-color=\"" + water.fountain + "\"/><stop offset=\"1\" stop-color=\"" + water.cascade + "\"/></linearGradient></defs>";

/**
 * A logotype in its colours, as the address of an image: "liquefy", the drop, or a layer's -
 * "aquifer", "deepwell", "fountain" or "cascade". The mark is cut out of the outline where they
 * cross, in the colour of what it lies on.
 */
export function logotype(name = "liquefy", on = water.deep) {
  const { outline, mark, colour, width = 10.5, cut = 3.2 } = MARKS[name] || MARKS.liquefy;
  return asUrl(svg((colour === null ? GRADIENT : "") + stroke(outline, colour === null ? "url(#drop)" : colour, 10.5) + stroke(mark, on, width + 2 * cut) + stroke(mark, water.coral, width)));
}

const LETTERS = ["M1.05,1.05 L1.05,8.95 L8.95,8.95", "M1.05,1.05 L1.05,8.95", "M5,1.05 L8,1.05 A3.95,3.95 0 0 1 8,8.95 L5,8.95 A3.95,3.95 0 0 1 5,1.05 Z M9.7775,6.7775 L13.6,9.85",
  "M1.05,1.05 L1.05,5 A3.95,3.95 0 0 0 5,8.95 L7,8.95 A3.95,3.95 0 0 0 10.95,5 L10.95,1.05", "M9.45,1.05 L1.05,1.05 L1.05,8.95 L9.45,8.95 M1.05,5 L8.25,5", "M9.45,1.05 L1.05,1.05 L1.05,8.95 M1.05,5 L8.25,5", "M1.05,1.05 L6,5 L10.95,1.05 M6,5 L6,8.95"];
const LETTER_AT = [0, 16.5, 25.1, 44.6, 63.1, 80.1, 97.1];

/** Liquefy's logotype whole, the drop and its name beside it, as the address of an image: 595 wide to 100 high. */
export function wordmark(on = water.deep) {
  const { outline, mark, width, cut } = MARKS.liquefy;
  const letters = LETTERS.map((d, index) => "<path transform=\"translate(" + LETTER_AT[index] + ",0)\" d=\"" + d + "\"/>").join("");
  return asUrl(svg(GRADIENT + stroke(outline, "url(#drop)", 10.5) + stroke(mark, on, width + 2 * cut) + stroke(mark, water.coral, width)
    + "<g transform=\"translate(128,29) scale(4.2)\" fill=\"none\" stroke=\"" + water.cascade + "\" stroke-width=\"2.1\" stroke-linejoin=\"round\">" + letters + "</g>", "0 0 595 100"));
}

/** A logotype as a silhouette: one colour, to lie faintly behind what is read. */
export function silhouette(name = "liquefy", colour = water.cascade) {
  const { outline, mark } = MARKS[name] || MARKS.liquefy;
  return asUrl(svg(stroke(outline, colour, 10.5) + stroke(mark, colour, 10.5)));
}

/** What a place has behind it: a logotype's silhouette in its lower right corner, faint. */
export function backdrop(name = "liquefy", { size = 360, opacity = 0.05, inset = -40 } = {}) {
  const { outline, mark } = MARKS[name] || MARKS.liquefy;
  const image = asUrl(svg("<g opacity=\"" + opacity + "\">" + stroke(outline, water.cascade, 10.5) + stroke(mark, water.cascade, 10.5) + "</g>"));
  return "url(\"" + image + "\") right " + inset + "px bottom " + inset + "px / " + size + "px " + size + "px no-repeat";
}

/** The inspector's ground: the dark water of Liquefy's page, with the drop in its corner. */
export const ground = backdrop("liquefy") + ", radial-gradient(ellipse at top, #2c3e50 0%, " + water.navy + " 40%, " + water.deep + " 100%) " + water.deep;

/*------------------------------------------------------------------
 *  Symbols of a window's bar
 *-----------------------------------------------------------------*/

const SYMBOLS = {
  close: "M6,6 L18,18 M18,6 L6,18",
  maximize: "M4,9 L4,4 L9,4 M15,4 L20,4 L20,9 M20,15 L20,20 L15,20 M9,20 L4,20 L4,15",
  minimize: "M9,4 L9,9 L4,9 M15,4 L15,9 L20,9 M20,15 L15,15 L15,20 M9,20 L9,15 L4,15",
};

/** A symbol for a button of a bar - "close", "maximize" or "minimize" - as the address of an image. */
export function symbol(name, colour = water.text) {
  return asUrl(svg(stroke(SYMBOLS[name] || SYMBOLS.close, colour, 2), "0 0 24 24"));
}

/*------------------------------------------------------------------
 *  The scope
 *-----------------------------------------------------------------*/

const translucent = (alpha) => "rgba(149, 216, 248, " + alpha + ")";

/**
 * The style of an element that has the inspector in it: the colours of Cascade's basic theme
 * (cascade.ui's colorScheme.js: each a CSS variable) set to water, so that the buttons and tabs
 * inside are light on dark too, and the browser's own controls drawn dark. On every root the
 * package has, for a component is shown on its own as well as in the whole inspector.
 */
export const waterScope = {
  "--cascade-base": water.navy, "--cascade-chrome": water.cascade, "--cascade-chrome-dark": "#6fc3ea", "--cascade-chrome-light": "#b9e6fb", "--cascade-on-chrome": water.deep,
  "--cascade-text": water.text, "--cascade-text-soft": water.soft, "--cascade-page": water.navy,
  "--cascade-surface": "#2a3d50", "--cascade-surface-hover": "#34495e", "--cascade-filled": "#1b2a38",
  "--cascade-border": water.cardBorder, "--cascade-border-strong": "#5b7896",
  "--cascade-accent": water.cascade, "--cascade-accent-dark": "#6fc3ea", "--cascade-accent-light": "#2c4a5e",
  "--cascade-accent-faint": translucent(0.08), "--cascade-accent-soft": translucent(0.16), "--cascade-accent-ring": translucent(0.3),
  color: water.text, colorScheme: "dark",
};
