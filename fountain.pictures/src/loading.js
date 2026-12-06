/**
 * The loading wrapper (guide, section 2.3). Any shared object may not have arrived yet: it is
 * known by its identity, and its fields come later. Every view that reads an object's fields is
 * built through `loading(object, build)`, which builds the view when the object is loaded and
 * a placeholder until then. The placeholder is where the view will be, so that what is loading
 * shows where it is.
 */

import { meta } from "@liquefy/cascade.component";
import { div, span } from "@liquefy/cascade.dom";

/** Whether a shared object's fields are here. An object made on this side, not shared yet, is. */
export function isLoaded(object) {
  if (object === null || object === undefined) return false;
  const sync = meta(object).sync;
  return sync === undefined || sync.loaded === "loaded";
}

/** A small turning circle: something is on its way, here. */
export function spinner(size = 14) {
  return span({
    style: {
      display: "inline-block", width: size + "px", height: size + "px", boxSizing: "border-box", flex: "none",
      border: "2px solid #c5cbd3", borderTopColor: "#1971c2", borderRadius: "50%", animation: "spin 0.8s linear infinite",
    },
  });
}

/** A grey block of a size, with a spinner: what a view will fill when its object arrives. */
export function placeholder({ width = "100%", height = 18 } = {}) {
  return div(
    { style: { width: typeof(width) === "number" ? width + "px" : width, height: height + "px", background: "#eef1f5", borderRadius: "4px", display: "flex", alignItems: "center", justifyContent: "center" } },
    spinner(Math.min(14, height - 4)),
  );
}

/** Builds `build(object)` when the object is loaded, and a placeholder of that size until then. Nothing for no object. */
export function loading(object, build, size = {}) {
  if (object === null || object === undefined) return null;
  return isLoaded(object) ? build(object) : placeholder(size);
}
