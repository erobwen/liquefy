/**
 * What the page's tabs share: a count, a job's state, a thumbnail, and the box a node's picture
 * is shown in.
 */

import { div, span, img, text } from "@liquefy/cascade.dom";
import { store } from "./state.js";
import { loading, isLoaded, spinner } from "./loading.js";

export const idOf = (object) => store.model.localIdOf(object);
export const colours = { queued: "#868e96", running: "#1971c2", done: "#2f9e44", failed: "#c92a2a", cancelled: "#868e96" };

export function chip(label, value, colour = "#495057") {
  return span(
    { style: { display: "inline-flex", alignItems: "baseline", gap: "4px", fontSize: "12px", color: "#555" } },
    span({ style: { fontWeight: 700, color: colour, fontSize: "14px", fontVariantNumeric: "tabular-nums" } }, text(String(value))),
    text(label),
  );
}

/** A job's state, with a bar while it runs. Nothing once it is done. */
export function jobBadge(job) {
  return loading(job, () => {
    if (job.state === "done") return null;
    return span(
      { title: job.error || job.state, style: { display: "inline-flex", alignItems: "center", gap: "4px", fontSize: "11px", color: colours[job.state] } },
      job.state === "running" ? spinner(10) : null,
      text(job.state === "failed" ? "failed" : job.state),
      job.state === "running"
        ? span({ style: { display: "inline-block", width: "36px", height: "4px", background: "#dee2e6", borderRadius: "2px", overflow: "hidden" } },
          span({ style: { display: "block", height: "100%", width: Math.round((job.progress || 0) * 100) + "%", background: colours.running } }))
        : null,
    );
  }, { width: 40, height: 12 });
}

/** A thumbnail, as an image: its BMP bytes as a data URL, made once for each thumbnail. */
export function thumbnailImage(thumbnail, size) {
  return loading(thumbnail, () => {
    const untracked = store.world.untrackedMeta(thumbnail);
    if (untracked.url === undefined) {
      let binary = "";
      for (const byte of thumbnail.data) binary += String.fromCharCode(byte);
      untracked.url = "data:image/bmp;base64," + btoa(binary);
    }
    const scale = size / Math.max(thumbnail.width, thumbnail.height);
    return img({ src: untracked.url, width: Math.round(thumbnail.width * scale), height: Math.round(thumbnail.height * scale), style: { imageRendering: "pixelated", display: "block" } });
  }, { width: size, height: size });
}

/** Where a node's picture is shown: its thumbnail, or why there is none. */
export function pictureBox(node, size) {
  const working = node.job && isLoaded(node.job) && (node.job.state === "queued" || node.job.state === "running");
  return div(
    { style: { width: size + "px", height: size + "px", display: "flex", alignItems: "center", justifyContent: "center", background: "#f1f3f5", borderRadius: "4px", flex: "none" } },
    node.thumbnail ? thumbnailImage(node.thumbnail, size) : working ? spinner() : span({ style: { fontSize: "10px", color: "#adb5bd" } }, text(node.broken ? "broken" : "no thumbnail")),
  );
}
