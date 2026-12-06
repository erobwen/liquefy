/**
 * The Explore tab: a file system of tags, laid out as Cascade's file-system page is. A path is a
 * set of tags, and shows the originals that have every one of them. On the left the tags, each
 * with how many originals have it; in the middle the path, and the originals of it, a hundred a
 * page; on the right those selected, with their tags, and what can be done with them.
 *
 * The originals are a list of files, held without their thumbnails. "View thumbnails" shows them
 * as a grid, subscribes to the page with its thumbnails, and has the thumbnailer, a worker client
 * on the server, make those that are missing: they appear as it makes them.
 *
 * The originals shown are a live query on the server (Fountain's queries.md), and so are the
 * tags: an original tagged, renamed, imported or removed in another tab comes and goes as it
 * happens.
 */

import { Component } from "@liquefy/cascade.component";
import { div, span, input, text } from "@liquefy/cascade.dom";
import { button, icon, iconButton, listItem, themeColor } from "@liquefy/cascade.ui";
import { store, ui, openConvert, toggleSelected, selectOnly, selectedNodes, clearSelection, withSelected, setPath, viewThumbnails, typeSearch, pageTurns, turnPage } from "./state.js";
import { loading, isLoaded, spinner, placeholder } from "./loading.js";
import { idOf, colours, jobBadge, pictureBox } from "./parts.js";
import { PAGE_SIZE } from "../shared/classes.js";

const border = "1px solid " + themeColor.border;
const soft = { color: themeColor.textSoft };

/** A tag as a chip, with a cross that removes it if there is `onRemove`. Faded: only some have it. */
function tagChip({ key, label, onRemove, faded, title }) {
  return span(
    {
      key, title,
      style: {
        display: "inline-flex", alignItems: "center", gap: "2px", flex: "none", height: "28px", boxSizing: "border-box",
        padding: onRemove ? "0 2px 0 10px" : "0 10px", borderRadius: "14px", fontSize: "13px", whiteSpace: "nowrap",
        background: themeColor.accentFaint, border: "1px solid " + themeColor.accentSoft, opacity: faded ? 0.5 : 1,
      },
    },
    text(label),
    onRemove ? iconButton({ icon: "close", title: "Remove " + label, onClick: onRemove, style: { flex: "none", width: "24px", height: "24px", padding: 0, fontSize: "16px" } }) : null,
  );
}

/**
 * The last verification: its counts as the verifier writes them, and a button to stop it while
 * it runs. The verifier is a worker client: a process of its own, which the server is not.
 */
function verificationBadge(verification) {
  return loading(verification, () => {
    const job = verification.job;
    const running = job && isLoaded(job) && (job.state === "queued" || job.state === "running");
    return span(
      { style: { display: "inline-flex", alignItems: "center", gap: "8px", fontSize: "12px", color: "#555" } },
      job ? jobBadge(job) : null,
      text(verification.checked + " / " + verification.total + " checked"),
      verification.problems > 0 ? span({ style: { color: colours.failed } }, text(verification.problems + " problem" + (verification.problems === 1 ? "" : "s"))) : null,
      verification.fixed > 0 ? span({ style: { color: colours.done } }, text(verification.fixed + " put right")) : null,
      running ? button(text("Stop"), () => store.session.cancel(verification)) : null,
    );
  }, { width: 160, height: 14 });
}

/** The last making of thumbnails: its counts as the thumbnailer writes them, and a button to stop it while it runs. */
function thumbnailingBadge(thumbnailing) {
  return loading(thumbnailing, () => {
    const job = thumbnailing.job;
    const running = job && isLoaded(job) && (job.state === "queued" || job.state === "running");
    if (!running && thumbnailing.failed === 0) return null;
    return span(
      { style: { display: "inline-flex", alignItems: "center", gap: "8px", fontSize: "12px", color: "#555" } },
      running ? jobBadge(job) : null,
      running ? text(thumbnailing.checked + " / " + thumbnailing.total + " thumbnails") : null,
      thumbnailing.failed > 0 ? span({ style: { color: colours.failed } }, text(thumbnailing.failed + " could not be made")) : null,
      running ? button(text("Stop"), () => store.session.cancel(thumbnailing)) : null,
    );
  }, { width: 120, height: 14 });
}

/** One original in the grid, with its thumbnail: selected and opened as a row of the list is. */
class FileTile extends Component {
  setProperties({ picture }) {
    this.picture = picture;
  }

  build() {
    const picture = this.picture;
    return loading(picture, () => {
      const selected = !!ui.selected[idOf(picture)];
      return div(
        {
          title: picture.original,
          onclick: (event) => (event.ctrlKey || event.metaKey ? toggleSelected(picture) : selectOnly(picture)),
          ondblclick: () => openConvert(picture),
          style: {
            width: "128px", padding: "8px", boxSizing: "border-box", borderRadius: "6px", cursor: "pointer", userSelect: "none",
            display: "flex", flexDirection: "column", alignItems: "center", gap: "6px", background: selected ? themeColor.accentSoft : "transparent",
          },
        },
        pictureBox(picture, 96),
        span({ style: { maxWidth: "100%", fontSize: "12px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, text(picture.name)),
        picture.problem ? span({ style: { fontSize: "11px", color: colours.failed, fontWeight: 600 } }, text("original " + picture.problem)) : null,
      );
    }, { width: 128, height: 140 });
  }
}

/** What is done with the library as a whole: importing and verifying its originals. */
function libraryBar(library) {
  return div(
    { style: { display: "flex", alignItems: "center", gap: "10px", padding: "8px 20px 0 20px", flexWrap: "wrap" } },
    button(text("Import originals"), () => store.session.importOriginals()),
    library.importJob ? jobBadge(library.importJob) : null,
    button(text("Verify originals"), () => store.session.verify()),
    library.verification ? verificationBadge(library.verification) : null,
  );
}

/** The tags that match what is typed in the path bar: all of them, when nothing is. */
function tagsShown() {
  const query = ui.tags;
  if (query === null || !isLoaded(query)) return [];
  const typed = ui.tagText.trim().toLowerCase();
  return [...query.items].filter((tag) => isLoaded(tag) && tag.name.includes(typed));
}

/** The tags, on the left: a click adds one to the path, or takes it out. */
function tagList(library) {
  const row = (key, name, label, count, active, onClick) => listItem(
    { key, active, style: { padding: "6px 12px" } },
    div(
      { style: { display: "flex", alignItems: "center", gap: "8px", width: "100%" } },
      icon({ name, style: { flex: "none", fontSize: "20px", color: themeColor.textSoft } }),
      span({ style: { flex: "1 1 auto", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, text(label)),
      span({ style: { flex: "none", fontSize: "12px", ...soft, fontVariantNumeric: "tabular-nums", fontWeight: 400 } }, text(String(count))),
    ),
    onClick,
  );
  const stats = isLoaded(library.stats) ? library.stats : null;
  const tags = tagsShown();
  return div(
    { key: "tags", style: { width: "230px", flex: "none", borderRight: border, overflowY: "auto", padding: "6px", boxSizing: "border-box", display: "flex", flexDirection: "column" } },
    row("all", "photo_library", "All originals", stats ? stats.pictures : "", ui.path.length === 0, () => setPath([])),
    ui.tags === null ? placeholder({ width: 160 }) : null,
    ...tags.map((tag) => {
      const inPath = ui.path.includes(tag.name);
      return row("tag-" + tag.name, "sell", tag.name, tag.count, inPath, () => setPath(inPath ? ui.path.filter((each) => each !== tag.name) : [...ui.path, tag.name]));
    }),
    ui.tags !== null && tags.length === 0 ? div({ style: { padding: "8px 12px", fontSize: "13px", ...soft } }, text(ui.tagText.trim() === "" ? "No tags yet" : "No tag matches")) : null,
  );
}

/**
 * The path bar: the tags of the path, each with a cross, and a field to add one. Typing narrows
 * the tags on the left; Enter adds the first of them; Backspace, in an empty field, takes the
 * last tag out. At its end, the search by name within the path.
 */
function pathBar() {
  const field = { height: "32px", boxSizing: "border-box", border, borderRadius: "6px", padding: "0 10px", font: "inherit", background: themeColor.surface, color: themeColor.text, minWidth: 0 };
  return div(
    { style: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "6px", padding: "8px 12px", minHeight: "52px", boxSizing: "border-box", borderBottom: border, flex: "none" } },
    icon({ name: "filter_alt", style: { flex: "none", color: themeColor.accent } }),
    ...(ui.path.length === 0
      ? [div({ key: "everything", style: { flex: "none", ...soft } }, text("All originals"))]
      : ui.path.map((tag) => tagChip({ key: "path-" + tag, label: tag, onRemove: () => setPath(ui.path.filter((each) => each !== tag)) }))),
    input({
      key: "addTag", type: "text", placeholder: ui.path.length === 0 ? "Search by tag" : "Add a tag", value: ui.tagText,
      oninput: (event) => { ui.tagText = event.target.value; },
      onkeydown: (event) => {
        if (event.key === "Enter") {
          const first = tagsShown().find((tag) => !ui.path.includes(tag.name));
          if (first) setPath([...ui.path, first.name]);
        } else if (event.key === "Escape") ui.tagText = "";
        else if (event.key === "Backspace" && ui.tagText === "" && ui.path.length > 0) setPath(ui.path.slice(0, -1));
      },
      style: { ...field, flex: "1 1 130px", maxWidth: "200px" },
    }),
    div({ style: { flex: "1 1 0", minWidth: 0 } }),
    input({
      key: "search", type: "search", placeholder: "Search by name", value: ui.searchText,
      oninput: (event) => typeSearch(event.target.value),
      style: { ...field, width: "170px" },
    }),
  );
}

/** One original in the list: click to select it, with Ctrl to select it too; double-click to convert it. */
class FileRow extends Component {
  setProperties({ picture }) {
    this.picture = picture;
  }

  build() {
    const picture = this.picture;
    return loading(picture, () => {
      const selected = !!ui.selected[idOf(picture)];
      const conversions = picture.conversions.length;
      const cell = (width, ...children) => span({ style: { flex: "none", width, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", ...soft } }, ...children);
      return div(
        {
          title: picture.original,
          onclick: (event) => (event.ctrlKey || event.metaKey ? toggleSelected(picture) : selectOnly(picture)),
          ondblclick: () => openConvert(picture),
          style: {
            display: "flex", alignItems: "center", gap: "10px", height: "34px", padding: "0 12px", cursor: "pointer", fontSize: "13px", userSelect: "none",
            borderBottom: "1px solid " + themeColor.accentFaint, background: selected ? themeColor.accentSoft : "transparent",
          },
        },
        span(
          { style: { flex: "none", width: "28px", height: "28px", display: "flex", alignItems: "center", justifyContent: "center" } },
          // A list holds no thumbnails: an icon, whether or not the original has one.
          icon({ name: picture.broken ? "broken_image" : "image", style: { fontSize: "20px", color: themeColor.textSoft } }),
        ),
        span({ style: { flex: "1 1 160px", minWidth: "80px", fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, text(picture.name)),
        picture.problem ? span({ title: "Found by the last verification", style: { flex: "none", color: colours.failed, fontWeight: 600 } }, text("original " + picture.problem)) : null,
        picture.job ? jobBadge(picture.job) : null,
        conversions > 0 ? span({ style: { flex: "none", ...soft } }, text(conversions + " conversion" + (conversions === 1 ? "" : "s"))) : null,
        cell("220px", text([...picture.tags].join(" · "))),
        cell("40px", text(picture.format || "")),
        cell("70px", text(picture.width ? picture.width + "×" + picture.height : "")),
      );
    }, { height: 34 });
  }
}

/** The originals of the path, a hundred a page: a live query's items. */
function fileArea(query, library) {
  return loading(query, () => {
    const turns = pageTurns(query);
    const items = [...query.items];
    const filtered = ui.path.length > 0 || ui.searchText.trim() !== "";
    const running = items.filter((picture) => picture.job && isLoaded(picture.job) && picture.job.state === "running").length;
    return div(
      { style: { display: "flex", flexDirection: "column", flex: "1 1 auto", minHeight: 0 } },
      div(
        { style: { display: "flex", alignItems: "center", gap: "10px", fontSize: "13px", padding: "6px 12px", minHeight: "40px", boxSizing: "border-box", borderBottom: border, flex: "none" } },
        span({ style: soft }, text(
          items.length === 0 ? (filtered ? "Nothing here" : "No originals yet: import them")
            : (turns.next || turns.previous ? "page " + ui.page + ", " : "") + items.length + " original" + (items.length === 1 ? "" : "s") + (turns.next ? ", and more" : ""))),
        turns.previous ? button(text("‹ Previous"), () => turnPage(false)) : null,
        turns.next ? button(text("Next ›"), () => turnPage(true)) : null,
        items.length > 0 ? button(text("Select all"), () => { for (const picture of items) if (!ui.selected[idOf(picture)]) toggleSelected(picture); }) : null,
        div({ style: { flex: "1 1 0" } }),
        ui.thumbnails && library.thumbnailing ? thumbnailingBadge(library.thumbnailing) : null,
        button({ key: "view" }, text(ui.thumbnails ? "View list" : "View thumbnails"), () => viewThumbnails(!ui.thumbnails)),
        running > 0 ? span({ style: { color: colours.running, display: "inline-flex", gap: "4px", alignItems: "center" } }, spinner(10), text(running + " running")) : null,
        query.error ? span({ style: { color: colours.failed } }, text(query.error)) : null,
      ),
      ui.thumbnails
        ? div(
          { key: "grid", style: { flex: "1 1 auto", overflowY: "auto", display: "flex", flexWrap: "wrap", alignContent: "flex-start", gap: "4px", padding: "10px" }, onclick: (event) => { if (event.target === event.currentTarget) clearSelection(); } },
          ...items.map((picture) => new FileTile({ key: "tile-" + idOf(picture), picture })),
        )
        : div(
          { key: "list", style: { flex: "1 1 auto", overflowY: "auto" }, onclick: (event) => { if (event.target === event.currentTarget) clearSelection(); } },
          ...items.map((picture) => new FileRow({ key: "picture-" + idOf(picture), picture })),
        ),
    );
  }, { height: 64 });
}

/**
 * The originals selected, on the right: one, with its picture and what is known of it, or
 * several; their tags, which can be taken from them, and a field that gives them one; and what
 * can be done with them.
 */
class Details extends Component {
  initialState() {
    return { newTag: "" };
  }

  build() {
    const pictures = selectedNodes().filter((picture) => isLoaded(picture));
    if (pictures.length === 0) {
      return div({ style: { padding: "24px 16px", textAlign: "center", fontSize: "14px", ...soft } }, text("Select an original to see it here, with its tags. Double-click one to convert it."));
    }
    const single = pictures.length === 1 ? pictures[0] : null;
    const tags = [...new Set(pictures.flatMap((picture) => [...picture.tags]))];
    const onAll = (tag) => pictures.every((picture) => picture.tags.includes(tag));
    const give = () => {
      const name = this.newTag.trim();
      this.newTag = "";
      if (name !== "") store.session.tag(name, ...pictures);
    };
    return div(
      { style: { display: "flex", flexDirection: "column", gap: "12px", padding: "16px" } },
      single
        ? div(
          { key: "one", style: { display: "flex", flexDirection: "column", gap: "6px" } },
          // Its thumbnail, where thumbnails are shown: a list holds none.
          ui.thumbnails ? div({ style: { display: "flex", justifyContent: "center", background: themeColor.filled, borderRadius: "6px", padding: "8px" } }, pictureBox(single, 140)) : null,
          div({ style: { fontSize: "18px", fontWeight: "bold", overflowWrap: "anywhere" } }, text(single.name)),
          div({ style: { fontSize: "13px", ...soft, overflowWrap: "anywhere" } }, text(single.original)),
          div({ style: { fontSize: "13px", ...soft } }, text([single.format, single.width ? single.width + "×" + single.height : null, single.broken ? "broken" : null].filter(Boolean).join(" · "))),
          single.problem ? div({ style: { fontSize: "13px", color: colours.failed, fontWeight: 600 } }, text("original " + single.problem)) : null,
          single.job ? jobBadge(single.job) : null,
        )
        : div({ key: "several", style: { fontSize: "18px", fontWeight: "bold" } }, text(pictures.length + " originals selected")),
      div(
        { key: "tags", style: { display: "flex", flexDirection: "column", gap: "8px", paddingTop: "12px", borderTop: border } },
        div({ style: { fontSize: "13px", fontWeight: "bold" } }, text("Tags")),
        div(
          { style: { display: "flex", flexWrap: "wrap", gap: "6px", alignItems: "center" } },
          ...tags.map((tag) => tagChip({
            key: "tag-" + tag, label: tag, faded: !onAll(tag), title: onAll(tag) ? undefined : "Only some of them",
            onRemove: () => store.session.untag(tag, ...pictures),
          })),
          tags.length === 0 ? span({ style: { fontSize: "13px", ...soft } }, text("None yet")) : null,
        ),
        input({
          type: "text", placeholder: single ? "Give it a tag" : "Give them all a tag", value: this.newTag,
          oninput: (event) => { this.newTag = event.target.value; },
          onkeydown: (event) => { if (event.key === "Enter") give(); },
          style: { height: "32px", boxSizing: "border-box", border, borderRadius: "6px", padding: "0 10px", font: "inherit", background: themeColor.surface, color: themeColor.text },
        }),
      ),
      div(
        { key: "actions", style: { display: "flex", flexWrap: "wrap", gap: "6px", paddingTop: "12px", borderTop: border } },
        // One original: Convert opens it in the Convert tab, as the root of its tree.
        single ? button(text("Convert"), () => { clearSelection(); openConvert(single); }) : null,
        button(text("Cancel jobs"), () => store.session.cancel(...pictures)),
        button(text("Remove"), () => {
          if (ui.root !== null && pictures.includes(ui.root)) openConvert(null);
          withSelected("remove");
        }),
        single ? null : button(text("Clear"), () => clearSelection()),
      ),
    );
  }
}

/** The tags, and beside them the path with its originals: the explorer, which the Batch convert tab shows too, smaller. */
export function explorerPanes(library) {
  return [
    tagList(library),
    div(
      { key: "files", style: { display: "flex", flexDirection: "column", flex: "1 1 auto", minWidth: 0 } },
      pathBar(),
      ui.query !== null ? fileArea(ui.query, library) : div({ style: { padding: "16px" } }, placeholder({ width: 300 })),
    ),
  ];
}

export function explore(library) {
  return div(
    { key: "explore", style: { display: "flex", flexDirection: "column", flex: "1 1 auto", minHeight: 0 } },
    libraryBar(library),
    div(
      { style: { display: "flex", flex: "1 1 auto", minHeight: 0, margin: "10px 16px 16px 16px", background: themeColor.surface, borderRadius: "8px", boxShadow: "0 1px 3px rgba(0,0,0,0.18)", overflow: "hidden" } },
      ...explorerPanes(library),
      div({ style: { width: "290px", flex: "none", borderLeft: border, overflowY: "auto" } }, new Details({ key: "details" })),
    ),
  );
}
