/**
 * A canvas: a drawing larger than its place, without scroll bars, moved and zoomed as in a
 * drawing program.
 *
 *   canvas({ width, height, of, onBackground, hint }, ...content)
 *
 * - `width` and `height` are the drawing's own, in pixels. It starts whole, zoomed out as far as
 *   it takes (never in), and stays so as its place changes size, until it is moved or zoomed.
 * - The wheel zooms, and so does a pinch on a touchpad: what is under the pointer stays there.
 *   Zoom out, point, and zoom in, to go anywhere.
 * - Dragging moves it: from anywhere, with the left or the middle button. With the space bar
 *   held, the pointer is a hand, which takes hold of the drawing and nothing in it.
 * - `of` says what is drawn: when it changes, the drawing starts whole again.
 * - `onBackground` is called when it is clicked beside what is drawn. `hint` is said beside the
 *   buttons.
 *
 * It fills its place, which has to have a size of its own.
 */

import { Component, frozen } from "@liquefy/cascade.component";
import { div, span, text, elementBoundsProvider } from "@liquefy/cascade.dom";
import { colours, mono, small } from "./parts.js";

/** Around the whole drawing, when all of it is shown. */
const MARGIN = 16;
/** Below it, when all of it is shown: the buttons, which lie over the canvas. */
const BUTTONS = 32;
const LARGEST = 4;
const SMALLEST = 0.1;
/** How far the pointer moves before a press is a drag, and not a click. */
const DRAG = 4;
/** Where the space bar is for typing: an input, but for those that only are clicked. */
const TYPING = "input:not([type=checkbox]):not([type=radio]):not([type=button]), textarea, select, [contenteditable]";

const fill = { position: "absolute", top: 0, left: 0, width: "100%", height: "100%" };

/** Where a drawing lies when all of it is shown in a place: in the middle, at most at its own size. */
export function wholeView(width, height, place) {
  if (!(place.width > 0) || !(place.height > 0)) return { x: MARGIN, y: MARGIN, scale: 1 };
  const above = place.height - BUTTONS;
  const room = (length) => Math.max(1, length - 2 * MARGIN);
  const scale = Math.min(1, room(place.width) / width, room(above) / height);
  return { x: (place.width - width * scale) / 2, y: (above - height * scale) / 2, scale };
}

/** A view zoomed by a factor about a point of its place, which shows the same spot of the drawing after. */
export function zoomedView(view, factor, x, y, smallest = SMALLEST) {
  const scale = Math.max(Math.min(smallest, view.scale), Math.min(LARGEST, view.scale * factor));
  const by = scale / view.scale;
  return { x: x - (x - view.x) * by, y: y - (y - view.y) * by, scale };
}

/** How much a turn of the wheel, or a pinch, zooms. */
export function wheelFactor(event) {
  const pixels = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1);
  // A pinch comes as a wheel with the control key, in small steps.
  return Math.exp(-Math.max(-240, Math.min(240, pixels)) * (event.ctrlKey ? 0.01 : 0.002));
}

export function canvas(properties, ...content) {
  return new Canvas({ ...properties, content });
}

export class Canvas extends Component {
  setProperties({ width, height, of = null, onBackground = null, hint = null, content = [] }) {
    this.width = width;
    this.height = height;
    this.of = of;
    this.onBackground = onBackground;
    this.hint = hint;
    this.content = frozen(content);
  }

  build() {
    return div(
      { style: { position: "relative", width: "100%", height: "100%" } },
      elementBoundsProvider({
        style: { ...fill, overflow: "hidden" },
        child: new Surface({ key: "surface", width: this.width, height: this.height, of: this.of, onBackground: this.onBackground, hint: this.hint, content: this.content }),
      }),
    );
  }
}

/** The canvas itself, in an element that is measured. */
class Surface extends Component {
  setProperties({ width, height, of, onBackground, hint, content }) {
    this.width = width;
    this.height = height;
    this.of = of;
    this.onBackground = onBackground;
    this.hint = hint;
    this.content = frozen(content);
  }

  initialState() {
    return {
      moved: null, // where it has been moved or zoomed to, { of, x, y, scale }; null, or of something drawn before: whole
      space: false, // whether the space bar is held, with the pointer over the canvas
      dragging: false,
    };
  }

  initialUntracked() {
    return { shown: null, whole: null, place: null, drag: null, dragged: false, stop: null };
  }

  onDispose() {
    this.leave();
    super.onDispose();
  }

  place(view) {
    this.moved = frozen({ of: this.of, x: view.x, y: view.y, scale: view.scale });
  }

  zoom(factor, x, y) {
    const { shown, whole } = this.untracked;
    this.place(zoomedView(shown, factor, x, y, Math.min(SMALLEST, whole.scale / 2)));
  }

  /** Zoomed by a button: about the middle. */
  step(factor) {
    const { width = 0, height = 0 } = this.untracked.place;
    this.zoom(factor, width / 2, height / 2);
  }

  /** The space bar is followed while the pointer is over the canvas, wherever the focus is. */
  enter() {
    const untracked = this.untracked;
    if (untracked.stop !== null) return;
    const key = (event) => {
      if (event.code !== "Space") return;
      const down = event.type === "keydown";
      if (down && event.target && event.target.matches && event.target.matches(TYPING)) return;
      if (!down && !this.space) return;
      event.preventDefault(); // nor does it scroll the page, or press what has the focus
      if (this.space !== down) this.space = down;
    };
    const away = () => { if (this.space) this.space = false; };
    window.addEventListener("keydown", key, true);
    window.addEventListener("keyup", key, true);
    window.addEventListener("blur", away);
    untracked.stop = () => {
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("keyup", key, true);
      window.removeEventListener("blur", away);
    };
  }

  leave() {
    const untracked = this.untracked;
    if (untracked.stop !== null) untracked.stop();
    untracked.stop = null;
  }

  press(event) {
    if (event.button !== 0 && event.button !== 1) return;
    const untracked = this.untracked;
    untracked.dragged = false;
    untracked.drag = { pointer: event.pointerId, x: event.clientX, y: event.clientY, from: untracked.shown };
  }

  drag(event) {
    const untracked = this.untracked;
    const drag = untracked.drag;
    if (drag === null || drag.pointer !== event.pointerId) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (!untracked.dragged) {
      if (Math.hypot(dx, dy) < DRAG) return;
      untracked.dragged = true;
      this.dragging = true;
      // From here the pointer is the canvas's, outside of it too, and what was pressed is not clicked.
      if (event.currentTarget.setPointerCapture) event.currentTarget.setPointerCapture(event.pointerId);
    }
    this.place({ x: drag.from.x + dx, y: drag.from.y + dy, scale: drag.from.scale });
  }

  release(event) {
    const untracked = this.untracked;
    if (untracked.drag === null || untracked.drag.pointer !== event.pointerId) return;
    untracked.drag = null;
    if (this.dragging) this.dragging = false;
  }

  build() {
    const untracked = this.untracked;
    const place = { width: this.fromTarget("width"), height: this.fromTarget("height") };
    const whole = wholeView(this.width, this.height, place);
    const view = this.moved !== null && this.moved.of === this.of ? this.moved : whole;
    untracked.place = place;
    untracked.whole = whole;
    untracked.shown = view;
    const hand = this.space || this.dragging;
    const surface = div(
      {
        key: "surface",
        "data-canvas": "",
        onwheel: (event) => {
          event.preventDefault();
          const bounds = event.currentTarget.getBoundingClientRect();
          this.zoom(wheelFactor(event), event.clientX - bounds.left, event.clientY - bounds.top);
        },
        onpointerenter: () => this.enter(),
        onpointerleave: () => {
          this.leave();
          if (this.space) this.space = false;
        },
        onpointerdown: (event) => this.press(event),
        onpointermove: (event) => this.drag(event),
        onpointerup: (event) => this.release(event),
        onpointercancel: (event) => this.release(event),
        onmousedown: (event) => { if (event.button === 1) event.preventDefault(); }, // not the browser's own scrolling
        onclick: (event) => {
          const beside = event.target === event.currentTarget || event.target.parentNode === event.currentTarget;
          if (beside && !this.space && !untracked.dragged && this.onBackground !== null) this.onBackground();
        },
        style: { ...fill, overflow: "hidden", touchAction: "none", userSelect: "none", cursor: this.dragging ? "grabbing" : this.space ? "grab" : "default" },
      },
      div({
        key: "drawing",
        style: {
          position: "absolute", left: 0, top: 0, width: this.width + "px", height: this.height + "px", transformOrigin: "0 0",
          transform: "translate(" + view.x + "px, " + view.y + "px) scale(" + view.scale + ")",
          pointerEvents: hand ? "none" : "auto",
        },
      }, this.content),
    );
    return [surface, div(
      { key: "buttons", style: { position: "absolute", left: "8px", bottom: "8px", display: "flex", gap: "4px", alignItems: "center", ...mono, color: colours.muted, background: "rgba(255, 255, 255, 0.85)", borderRadius: "4px", padding: "2px 4px" } },
      small("−", () => this.step(1 / 1.4), "Zoom out"),
      span({ style: { minWidth: "38px", textAlign: "center" } }, text(Math.round(view.scale * 100) + "%")),
      small("+", () => this.step(1.4), "Zoom in"),
      small("show all", () => { this.moved = null; }, "The whole drawing"),
      span({ style: { marginLeft: "6px" } }, text("Scroll to zoom where you point; drag, or hold space and drag, to move." + (this.hint === null ? "" : " " + this.hint))),
    )];
  }
}
