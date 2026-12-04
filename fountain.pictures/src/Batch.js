/**
 * The Batch convert tab. Above, a smaller explorer, of the same path as the Explore tab's, and
 * beside it the format and the operation to convert every original of that path to: thousands,
 * perhaps. Below, the batches that were asked for, the last first, and beside them the one
 * picked: what it converts, how far it has come, and what can be done with it.
 *
 * Batches run one at a time, in the order they were asked for. A batch makes the conversions
 * that are not there, and shares those that are: two batches that overlap convert an original
 * once. One whose conversions were removed since is incomplete, and can be run again.
 */

import { div, span, select, option, text } from "@liquefy/cascade.dom";
import { button, listItem, themeColor } from "@liquefy/cascade.ui";
import { store, ui } from "./state.js";
import { loading, isLoaded, placeholder } from "./loading.js";
import { idOf, colours } from "./parts.js";
import { explorerPanes } from "./Explore.js";
import { FORMATS, OPERATIONS } from "../shared/classes.js";

const border = "1px solid " + themeColor.border;
const soft = { color: themeColor.textSoft };
const panel = { background: themeColor.surface, borderRadius: "8px", boxShadow: "0 1px 3px rgba(0,0,0,0.18)", overflow: "hidden" };

const pathOf = (batch) => (batch.tags.length === 0 ? "all originals" : batch.tags.join(" + ")) + (batch.text === "" ? "" : ", named “" + batch.text + "…”");

/** What a batch has come to, in a word, and its colour. */
function statusOf(batch) {
  if (batch.state === "queued") return { label: "waiting", colour: colours.queued };
  if (batch.state === "running") return { label: batch.found ? "converting" : "finding originals", colour: colours.running };
  if (batch.state === "scrubbing") return { label: "scrubbing", colour: colours.running };
  if (batch.state === "cancelled") return { label: "cancelled", colour: colours.cancelled };
  if (batch.missing > 0) return { label: "incomplete", colour: "#e67700" };
  if (batch.failed > 0) return { label: "done, " + batch.failed + " failed", colour: colours.failed };
  return { label: "complete", colour: colours.done };
}

/** How much of a batch is converted: a bar, while it runs. */
function progressBar(batch) {
  const part = batch.total === 0 ? 0 : (batch.total - batch.pending) / batch.total;
  return span(
    { style: { display: "block", height: "6px", background: themeColor.filled, borderRadius: "3px", overflow: "hidden" } },
    span({ style: { display: "block", height: "100%", width: Math.round(part * 100) + "%", background: colours.running } }),
  );
}

/** The format and operation to convert to, and the button that asks for the batch. */
function convertPanel() {
  const choice = (values, current, set) => select(
    { onchange: (event) => set(event.target.value), style: { font: "inherit" } },
    ...values.map((value) => option({ key: value, value, selected: value === current }, text(value))),
  );
  const tags = [...ui.path];
  const search = ui.searchText.trim();
  return div(
    { style: { width: "290px", flex: "none", borderLeft: border, padding: "16px", boxSizing: "border-box", display: "flex", flexDirection: "column", gap: "10px", fontSize: "13px", overflowY: "auto" } },
    div({ style: { fontSize: "16px", fontWeight: "bold" } }, text("Batch convert")),
    div({ style: soft }, text("Every original of the path shown: " + (tags.length === 0 ? "all originals" : tags.join(" + ")) + (search === "" ? "" : ", named “" + search + "…”") + ". Not only the page.")),
    div({ style: { display: "flex", gap: "8px", alignItems: "center" } }, text("to"), choice(FORMATS, ui.format, (value) => { ui.format = value; })),
    div({ style: { display: "flex", gap: "8px", alignItems: "center" } }, text("with"), choice(OPERATIONS, ui.operation, (value) => { ui.operation = value; })),
    div(button(text("Convert all"), async () => {
      ui.batch = await store.session.batchConvert(Object.freeze(tags), search, ui.format, ui.operation);
    })),
    div({ style: { ...soft, fontSize: "12px" } }, text("Batches run one at a time. An original that already has this conversion is not converted again.")),
  );
}

/** The batches, the last first: a click picks one. */
function batchList(query) {
  return loading(query, () => {
    const batches = [...query.items].filter((batch) => isLoaded(batch));
    if (batches.length === 0) return div({ style: { padding: "16px", fontSize: "13px", ...soft } }, text("No batches yet."));
    return div(
      { style: { display: "flex", flexDirection: "column", padding: "6px" } },
      ...batches.map((batch) => {
        const status = statusOf(batch);
        return listItem(
          { key: "batch-" + idOf(batch), active: ui.batch === batch, style: { padding: "6px 12px" } },
          div(
            { style: { display: "flex", flexDirection: "column", gap: "2px", width: "100%", fontSize: "13px" } },
            div(
              { style: { display: "flex", gap: "8px", alignItems: "baseline" } },
              span({ style: { flex: "1 1 auto", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, text("#" + batch.number + " " + pathOf(batch))),
              span({ style: { flex: "none", fontSize: "12px", fontWeight: 600, color: status.colour } }, text(status.label)),
            ),
            span({ style: { fontSize: "12px", fontWeight: 400, ...soft } }, text("to " + batch.format + " · " + batch.operation + (batch.total > 0 ? " · " + batch.total + " originals" : ""))),
            batch.state === "running" ? progressBar(batch) : null,
          ),
          () => { ui.batch = batch; },
        );
      }),
    );
  }, { height: 60 });
}

/** The batch picked: what it converts, its counts, and what can be done with it. */
function batchDetails(batch) {
  return loading(batch, () => {
    const status = statusOf(batch);
    const fact = (label, value, colour) => div(
      { style: { display: "flex", flexDirection: "column", minWidth: "90px" } },
      span({ style: { fontSize: "20px", fontWeight: 700, fontVariantNumeric: "tabular-nums", color: colour || themeColor.text } }, text(String(value))),
      span({ style: { fontSize: "12px", ...soft } }, text(label)),
    );
    const settled = batch.state === "done" || batch.state === "cancelled";
    const converted = Math.max(0, batch.total - batch.pending - batch.failed);
    return div(
      { style: { display: "flex", flexDirection: "column", gap: "14px", padding: "16px 20px", fontSize: "13px" } },
      div(
        { style: { display: "flex", alignItems: "baseline", gap: "12px", flexWrap: "wrap" } },
        span({ style: { fontSize: "18px", fontWeight: "bold" } }, text("Batch #" + batch.number)),
        span({ style: { fontWeight: 600, color: status.colour } }, text(status.label)),
        span({ style: soft }, text("asked for by " + batch.by)),
      ),
      div(text("Every original of "), span({ style: { fontWeight: 600 } }, text(pathOf(batch))), text(", converted to "), span({ style: { fontWeight: 600 } }, text(batch.format + " · " + batch.operation)), text(".")),
      batch.state === "running" ? progressBar(batch) : null,
      div(
        { style: { display: "flex", gap: "16px", flexWrap: "wrap" } },
        fact("originals found", batch.total),
        fact("converted", converted, colours.done),
        fact("to convert", batch.pending, batch.pending > 0 ? colours.running : undefined),
        fact("made by this batch", batch.made),
        fact("there already", Math.max(0, batch.total - batch.made)),
        fact("failed", batch.failed, batch.failed > 0 ? colours.failed : undefined),
        fact("removed since", batch.missing, batch.missing > 0 ? "#e67700" : undefined),
      ),
      batch.state === "done" && batch.missing > 0
        ? div({ style: { color: "#e67700" } }, text(batch.missing + " of the conversions this batch expected " + (batch.missing === 1 ? "was" : "were") + " removed since it ran. Run it again to make them."))
        : null,
      batch.state === "cancelled" ? div({ style: soft }, text("Cancelled: what it had made and not yet converted fails when its turn comes. Run it again to go on.")) : null,
      div(
        { style: { display: "flex", gap: "6px", flexWrap: "wrap" } },
        batch.state === "queued" || batch.state === "running" ? button(text("Cancel"), () => store.session.cancel(batch)) : null,
        settled ? button(text("Run again"), () => store.session.redo(batch)) : null,
        settled ? button({ title: "Removes every conversion this batch made. The originals stay." }, text("Scrub"), () => store.session.scrub(batch)) : null,
      ),
    );
  }, { height: 120 });
}

export function batch(library) {
  const query = ui.batches;
  const picked = ui.batch !== null && query !== null && isLoaded(query) && [...query.items].includes(ui.batch) ? ui.batch : null;
  return div(
    { key: "batch", style: { display: "flex", flexDirection: "column", flex: "1 1 auto", minHeight: 0, gap: "12px", padding: "12px 16px 16px 16px" } },
    div({ style: { display: "flex", flex: "1 1 0", minHeight: 0, ...panel } }, ...explorerPanes(library), convertPanel()),
    div(
      { style: { display: "flex", flex: "1 1 0", minHeight: 0, ...panel } },
      div({ style: { width: "380px", flex: "none", borderRight: border, overflowY: "auto" } }, query === null ? div({ style: { padding: "16px" } }, placeholder({ width: 200 })) : batchList(query)),
      div(
        { style: { flex: "1 1 auto", minWidth: 0, overflowY: "auto" } },
        picked !== null ? batchDetails(picked) : div({ style: { padding: "24px 20px", fontSize: "14px", ...soft } }, text("Pick a batch to see what it converted, and how far it has come.")),
      ),
    ),
  );
}
