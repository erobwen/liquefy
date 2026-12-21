import { Component, callback, frozen } from "@liquefy/cascade.component";
import { a, button, div, img, span, text, providingElement, elementBoundsProvider, portal, animationContainer } from "@liquefy/cascade.dom";
import { overlayFrame, iconButton, currentColorScheme, themeColor } from "@liquefy/cascade.ui";
import menuBarLogo from "../../../cascade/images/menu-bar-logo.svg";
import liquefyIcon from "../../../landing/images/liquefy-icon.svg";
import { versionNotice, showVersionNotice } from "./versionNotice.js";
import { indicatedScroll } from "./components/scrollIndicator.js";

const MENU_WIDTH = 220;
const TOP_BAR_HEIGHT = 48;

/**
 * ApplicationMenuFrame - replaces the demo's previous Toolbar/MenuFrame/
 * MainFrame/HamburgerButton split (see this file's own git history) with
 * a single component, faithfully replicating flow.application/demo's own
 * ApplicationMenuFrame layout: a left drawer (docked, or - below
 * MENU_WIDTH*3 wide - a modal overlay) beside a column of [top bar
 * (hamburger + toolbar content, one row), work area]. The hamburger now
 * lives *inside* the top bar row, not absolutely positioned below it -
 * that was the actual visual bug this restructuring fixes.
 *
 * Built with cascade.ui's overlayFrame() (see cascade.ui/src/OverlayFrame.js),
 * using its `overlayContent` property directly rather than the separate
 * Overlay/inherit("overlayFrame") path - matching flow's own
 * `overlayContent: this.menuOpen && menuIsModal ? this.buildModalMenuDrawer() : null`.
 * There's no cross-component lookup to do here: the component that owns
 * `menuOpen` (this one) is the same one that owns the OverlayFrame.
 *
 * This component only implements build() (see cascade.component/README.md's
 * "most components should only implement build()" - render() is meant to
 * stay the exception, mostly implemented by cascade.DOM-level components,
 * not application code like this one): the real, imperative measurement
 * that used to force a custom render() here - getBoundingClientRect(),
 * deciding menuIsModal and how much space the work area has - now lives in
 * DOMElementBoundsProvider (cascade.dom), which watches its element with a
 * ResizeObserver (a window resize listener only where there's none). build() below wraps this frame's
 * actual layout in one of those, as ApplicationMenuFrameLayout - the direct
 * child, placed on its measured element, which reads the size from build()
 * with this.fromTarget(). The work area is a measured element of its own:
 * a page placed on it reads its own room the same way, this.fromTarget()
 * (see components/layout.js's pageRoom()) - measured sizes are the
 * target's, never the context's, where anything deep down would read them.
 *
 * This is the frame's own root, rendered directly by index.js, which hands
 * it a DOMElementTarget to begin with - so DOMElementBoundsProvider's
 * own div ends up as a *direct* child of #application, no unstyled
 * intermediate div for a percentage height to get lost in (see this file's
 * own git history for the bug that came from exactly that, when this frame
 * still routed through an intermediate bridging div here).
 *
 * The page is reached via providingElement() (see
 * cascade.DOM/src/DOMProvidingElement.js), which owns `workArea`'s own
 * styled div and hands the page a context providing its part of the URL -
 * with an elementBoundsProvider() inside it, the element the page is
 * placed on and measures.
 */
export class ApplicationMenuFrame extends Component {
  // rootServiceLocator: provided to the whole app from here (see provide())
  // - the one way a component can change the app's services, by
  // inherit("rootServiceLocator"). See src/services.js.
  //
  // location: the browser's location (cascade.dom's browserLocation()) -
  // which page is shown is the URL's: its first path segment is the page's
  // key, none at all the first page. So back and forward, a reload or a
  // link to a page all just work, as in Flow's demo. What's left of the
  // path is the page's own business: it's handed down in the page's render
  // context (see ApplicationMenuFrameLayout's workArea), and the location
  // itself is found by inherit("location").
  //
  // A page with `fullScreen` is shown over everything - the menu and the
  // top bar too - with the first page under it (see
  // ApplicationMenuFrameLayout). One with `inMenu: false` has no link in
  // the menu - it's reached some other way (the logotype, say); with a
  // `menuParent` (a page's key), the menu shows that page's link as the
  // one you're at, while it's shown. `logoPage`:
  // the key of the page the logotype at the top of the menu leads to, if
  // any. `collapsibleGroups`: the names of the groups (see `group`) whose
  // header opens and closes them in the menu (see groupIsOpen()).
  setProperties({ pages, rootServiceLocator, location, logoPage, collapsibleGroups }) {
    this.pages = pages;
    this.logoPage = logoPage || null;
    this.rootServiceLocator = rootServiceLocator || null;
    this.location = location;
    this.collapsibleGroups = frozen(collapsibleGroups || []);
  }

  // Whether the modal menu is open is *state* (see
  // cascade.component/README.md): established once here, changed only by the
  // user - the hamburger and the backdrop (see ApplicationMenuFrameLayout
  // below) are event handlers, outside any repeater - and never reset by a
  // rebuild. So is which collapsible groups the user opened or closed -
  // kept here, not in the menu: the menu is built anew wherever it's shown.
  initialState() {
    return { menuOpen: false, groupsToggled: {} };
  }

  // Whether a group shows its pages in the menu: a group that can't be
  // collapsed always does. One that can is as the user last left it - or,
  // until they've opened or closed it, open while one of its pages is shown.
  groupIsOpen(group) {
    if (!this.collapsibleGroups.includes(group)) return true;
    if (group in this.groupsToggled) return this.groupsToggled[group];
    return this.currentPage().group === group;
  }

  toggleGroup(group) {
    this.groupsToggled = { ...this.groupsToggled, [group]: !this.groupIsOpen(group) };
  }

  // The top bar's portals, where the page shown puts its own buttons (see
  // src/components/pageActions.js) - before its title - and its own tools
  // - at the bar's far end (an animation speed slider, say: see
  // src/components/animationControls.js). Created here, once, and owned by this
  // frame - not built in a build() and referenced as well (see
  // cascade.component/README.md) - and placed by ApplicationMenuFrameLayout
  // as a plain child reference. Owned, so established here and disposed of
  // with the frame (see Component.establish()).
  initialUntracked() {
    return {
      ...super.initialUntracked(),
      topBarPortal: portal({ key: "topBarPortal", style: { display: "flex", alignItems: "center", gap: "4px", flex: "none" } }).establish(),
      topBarEndPortal: portal({ key: "topBarEndPortal", style: { display: "flex", alignItems: "center", gap: "8px", flex: "none", marginLeft: "auto" } }).establish(),
    };
  }

  onDispose() {
    this.untracked.topBarPortal.dispose();
    this.untracked.topBarEndPortal.dispose();
    super.onDispose();
  }

  get topBarPortal() {
    return this.untracked.topBarPortal;
  }

  get topBarEndPortal() {
    return this.untracked.topBarEndPortal;
  }

  // What the whole app inherits from here - its root services, the
  // location, and the top bar's portals. Getters: they follow the frame.
  provide() {
    const frame = this;
    return {
      get rootServiceLocator() { return frame.rootServiceLocator; },
      get location() { return frame.location; },
      get topBarPortal() { return frame.topBarPortal; },
      get topBarEndPortal() { return frame.topBarEndPortal; },
    };
  }

  // A page's path: the first page is the app's own root.
  pathOf(page) {
    return page === this.pages[0] ? [] : [page.key];
  }

  choose(key) {
    this.location.navigate(this.pathOf(this.pages.find((page) => page.key === key)));
    this.menuOpen = false;
  }

  // The page the URL names - or, for a path that names none, the first
  // page, with the URL corrected to match (replacing it, not adding to the
  // history). That's a navigation, not something a build may do while it
  // runs - so, as in Flow's demo, it's done right after.
  currentPage() {
    const key = this.location.path[0];
    const page = key === undefined ? this.pages[0] : this.pages.find((each) => each.key === key);
    if (page) return page;
    const u = this.untracked;
    if (!u.correctingPath) {
      u.correctingPath = true;
      setTimeout(() => {
        u.correctingPath = false;
        this.location.navigate([], { replace: true });
      });
    }
    return this.pages[0];
  }

  // The app's colors: its theme's color scheme, as CSS variables on its
  // outermost element - everything in the app uses them (see cascade.ui's
  // colorScheme.js). Picking another color rewrites these, and nothing
  // else is built again.
  build() {
    const scheme = currentColorScheme();
    return elementBoundsProvider({
      className: "application-menu-frame",
      style: { ...(scheme ? scheme.variables() : {}), position: "relative", boxSizing: "border-box", height: "100%", overflow: "hidden" },
      child: new ApplicationMenuFrameLayout({ frame: this }),
    });
  }
}

// The direct child of the DOMElementBoundsProvider ApplicationMenuFrame
// builds above - placed on its measured element, whose size it reads (see
// ApplicationMenuFrame's own class doc).
// Everything state-related (chosen page, menu open/closed) still belongs to
// `frame`, reached the same way MenuList already reaches it below.
class ApplicationMenuFrameLayout extends Component {
  setProperties({ frame }) {
    this.frame = frame;
  }

  build() {
    const { frame } = this;
    const bounds = { width: this.fromTarget("width"), height: this.fromTarget("height") };
    // Not measured - its element not in the page (yet): nothing to lay
    // out.
    if (typeof(bounds.width) !== "number") return null;

    const menuIsModal = bounds.width < MENU_WIDTH * 3;

    // Wide, the drawer is docked, and `menuOpen` means nothing - so it's
    // only ever read together with menuIsModal, never reset from here:
    // state is changed by the user, not by a build.
    // A full-screen page is shown over it all, on the overlay - with the
    // first page under it, as if just left for it.
    const chosen = frame.currentPage();
    const page = chosen.fullScreen ? frame.pages[0] : chosen;

    const topBar = div(
      { style: {
        height: TOP_BAR_HEIGHT + "px", boxSizing: "border-box", display: "flex", alignItems: "center",
        gap: "12px", padding: "0 16px", background: themeColor.chromeDark, color: themeColor.onChrome, flex: "none",
      } },
      iconButton({
        key: "hamburger",
        icon: "menu",
        title: "Menu",
        onClick: callback("toggleMenu", () => { frame.menuOpen = !frame.menuOpen; }),
        style: { color: "white" },
      }).showIf(menuIsModal && !frame.menuOpen),
      // The shown page's own buttons - information, code - just before its
      // title (see src/components/pageActions.js).
      frame.topBarPortal,
      div({ style: { fontWeight: "bold" } }, text(page.title)),
      // The shown page's own tools, at the far end.
      frame.topBarEndPortal,
      versionNoticeButton(),
    );

    const workArea = providingElement({
      // The page on a measured element: its own room is what it reads (see
      // components/layout.js's pageRoom()).
      child: elementBoundsProvider({ style: { width: "100%", height: "100%" }, child: page.component }),
      style: {
        // Never scrolls: each page owns its scrolling, and its margins (see
        // components/layout.js).
        flex: "1 1 auto", minHeight: 0, boxSizing: "border-box",
        background: themeColor.page, color: themeColor.text, overflow: "hidden",
      },
      // The page's part of the URL: `path`, what's left after the page's
      // own segment - for whatever in the page picks it up, as the next
      // segment down - and `basePath`, the page's own, to navigate
      // relative to. Both strings, so they only count as changed when they
      // are.
      context: {
        basePath: frame.pathOf(page).join("/"),
        path: chosen.fullScreen ? "" : frame.location.path.slice(frame.pathOf(page).length).join("/"),
      },
    });

    const column = div(
      { style: { display: "flex", flexDirection: "column", flex: "1 1 auto", minWidth: 0, height: "100%" } },
      topBar,
      workArea,
    );

    const drawer = menuIsModal ? null : new MenuList({
      key: "menu", frame,
      style: { width: MENU_WIDTH + "px", flex: "none", height: "100%" },
    });

    return overlayFrame(
      drawer,
      column,
      {
        style: { display: "flex", flexDirection: "row", width: "100%", height: "100%", boxSizing: "border-box", overflow: "hidden" },
        // A full-screen page right on the overlay: placed on its measured
        // element, it reads its room from there, as a page in the work
        // area does.
        overlayContent: chosen.fullScreen ? chosen.component
          : frame.menuOpen && menuIsModal ? buildModalMenuDrawer(frame) : null,
      },
    );
  }
}

// pointerEvents: "auto" on the backdrop and the drawer itself - OverlayFrame's
// own modalSubFrame wrapper (see cascade.ui/src/OverlayFrame.js) sets
// pointerEvents: "none" on *itself*, deliberately, so clicks pass through
// whatever part of its own area nothing here is using - but that's
// inherited by everything nested inside it too, including the parts that
// *are* in use, unless explicitly opted back in here. A real bug found via
// this exact demo: without this, neither the backdrop nor the menu items
// inside the drawer ever receive clicks at all - matches flow.application's
// own ApplicationMenuFrame, which sets this on both for the same reason.
function buildModalMenuDrawer(frame) {
  return div(
    { class: "modal-drawer", style: { position: "absolute", top: 0, left: 0, width: "100%", height: "100%", pointerEvents: "auto" } },
    div({
      className: "backdrop",
      onclick: callback("closeMenu", () => { frame.menuOpen = false; }),
      style: { position: "absolute", top: 0, left: 0, width: "100%", height: "100%", background: "rgba(0,0,0,0.3)" },
    }),
    new MenuList({
      frame,
      style: { position: "relative", width: MENU_WIDTH + "px", height: "100%", boxShadow: "2px 0 8px rgba(0,0,0,0.3)" },
    }),
  );
}

// The menu's own list of pages - build()-based (unlike the old,
// DOMTargetElement-based Menu it replaces), so it can be composed fresh in
// either of two structurally distinct places (the docked drawer or the
// modal drawer) - matching flow's own declarative menuDrawer(), rebuilt
// wherever it's needed rather than reparented between them. It carries no
// state worth preserving across such a move (no scroll position, no
// focus), so recreating it is harmless - unlike the page components in
// the work area, which is why those go through providingElement() instead,
// keeping the same component (and its own state) across such a move.
class MenuList extends Component {
  // Both plain properties, passed in fresh on every rebuild. (A dropped
  // MenuList's stale, still-queued rerun once read `frame` back as
  // undefined here - now prevented by Component.onDispose() retracting a
  // dropped component the moment its build identity vanishes, rather than
  // by repositioning this write.)
  setProperties({ frame, style }) {
    this.frame = frame;
    this.style = style || null;
  }

  build() {
    const { frame } = this;
    // The pages in the menu, in runs: each page on its own, or a group's.
    const runs = [];
    for (const page of frame.pages) {
      if (page.inMenu === false) continue;
      const group = page.group || null;
      const last = runs[runs.length - 1];
      if (group !== null && last && last.group === group) last.pages.push(page);
      else runs.push({ group, pages: [page] });
    }
    // A group gets a header above its pages, and a gap after them, before
    // the next page on its own (see index.js - `group`). Its pages are
    // items of the menu like any other - opened, they fade in where they
    // lie, and closed, fade out where they were, as what's after them
    // makes room or closes the gap (see below).
    const items = [];
    runs.forEach(({ group, pages }, index) => {
      if (group === null) {
        const afterGroup = index > 0 && runs[index - 1].group !== null;
        items.push(this.pageLink(pages[0], afterGroup, false));
        return;
      }
      items.push(this.groupHeader(group));
      if (frame.groupIsOpen(group)) items.push(...pages.map((page) => this.pageLink(page, false, true)));
    });
    // The menu: its links, scrolling when they're taller than the window -
    // with an indicator of where they are, rather than a scroll bar (see
    // indicatedScroll()) - and, at the bottom, always in view, that Cascade
    // is a part of Liquefy (see partOfLiquefy()).
    return div(
      { style: {
        display: "flex", flexDirection: "column", boxSizing: "border-box",
        background: themeColor.chrome, color: themeColor.onChrome, ...this.style,
      } },
      indicatedScroll({
        style: { flex: "1 1 auto", minHeight: 0 },
        child: div(
          // Room at the end for the fade above the bottom (see
          // partOfLiquefy()): scrolled all the way, nothing is faded.
          { style: { boxSizing: "border-box", padding: "16px 16px " + (16 + FADE_HEIGHT) + "px 16px" } },
          logo(frame),
          // Animated: a group opening, the rest of the menu makes room for
          // its pages, and closing, closes the gap after them. The menu's
          // height changes at once, as laid out - so the scroll indicator
          // (see indicatedScroll()) follows it, measuring that.
          animationContainer(...items),
        ),
      }),
      partOfLiquefy(),
    );
  }

  // A group's header in the menu: small, and quieter than the pages under
  // it. One that can be collapsed (see ApplicationMenuFrame's groupIsOpen())
  // opens and closes it, with a chevron showing which.
  groupHeader(name) {
    const { frame } = this;
    const style = {
      display: "flex", alignItems: "center", padding: "0 12px", margin: "16px 0 6px 0", fontSize: "12px", fontWeight: "bold",
      letterSpacing: "0.12em", textTransform: "uppercase", opacity: 0.6,
    };
    if (!frame.collapsibleGroups.includes(name)) return div({ key: "group" + name, style }, text(name));
    const open = frame.groupIsOpen(name);
    return div(
      {
        key: "group" + name,
        role: "button",
        tabindex: 0,
        "aria-expanded": String(open),
        title: open ? "Hide " + name : "Show " + name,
        onclick: callback("toggle" + name, () => frame.toggleGroup(name)),
        onkeydown: callback("toggleKey" + name, (event) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          frame.toggleGroup(name);
        }),
        style: { ...style, cursor: "pointer", userSelect: "none", borderRadius: "4px" },
      },
      span({ style: { flex: "1 1 auto" } }, text(name)),
      span({ class: "material-symbols-outlined", style: { fontSize: "18px", lineHeight: "1", flex: "none" } }, text(open ? "expand_less" : "expand_more")),
    );
  }

  // A page's link in the menu - in a group, indented under its header; after
  // a group, set apart from it.
  pageLink(page, afterGroup, inGroup) {
    const { frame } = this;
    // The page shown - or, for one not in the menu, the one it's reached
    // from (its `menuParent` - see index.js).
    const current = frame.currentPage();
    const active = page === current || page.key === current.menuParent;
    // A real link, to the page's URL - opening it in a new tab, or
    // copying it, works as for any link. A plain click navigates here
    // instead of loading the page anew.
    return a({
      key: page.key,
      href: frame.location.href(frame.pathOf(page)),
      onclick: callback(page.key + "Choose", (event) => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        frame.choose(page.key);
      }),
      style: {
        display: "flex", alignItems: "center", gap: "8px", padding: "10px 12px", marginBottom: "4px", borderRadius: "4px", cursor: "pointer",
        ...(afterGroup ? { marginTop: "16px" } : {}),
        ...(inGroup ? { marginLeft: "16px" } : {}),
        color: "inherit", textDecoration: "none",
        background: active ? "rgba(255,255,255,0.2)" : "transparent",
        // Emphasized by an outline around its letters, not a bolder font:
        // bold letters are wider, and a title that just fits would break
        // onto a second line as it's chosen - the menu changing shape.
        // Outlined, every letter stays as wide as it was.
        webkitTextStroke: active ? "0.6px currentColor" : "",
      },
    },
    span({ style: { flex: "1 1 auto" } }, text(page.title)),
    // A page's own icon, if it has one (see index.js), to the right - in
    // the menu's own text color, and the same whatever the theme: the
    // icon font's glyph itself, not the theme's icon widget.
    page.icon ? span({ key: page.key + "Icon", class: "material-symbols-outlined", style: { fontSize: "20px", lineHeight: "1", flex: "none", userSelect: "none" } }, text(page.icon)) : null);
  }
}

// A small warning sign, at the top bar's right end, showing the version notice
// again (see versionNotice.js) - while it's dismissed, where there is one.
function versionNoticeButton(style) {
  if (!versionNotice.available || versionNotice.shown) return null;
  return button(
    {
      type: "button",
      title: "This demo may not match your installed version",
      onclick: callback("showVersionNotice", () => showVersionNotice()),
      style: {
        display: "flex", alignItems: "center", justifyContent: "center", width: "24px", height: "24px", padding: 0, flex: "none",
        border: "none", borderRadius: "4px", background: "transparent", color: "#ffc940", cursor: "pointer",
        ...style,
      },
    },
    span({ class: "material-symbols-outlined", style: { fontSize: "20px", lineHeight: "1", userSelect: "none" } },
      text("warning")),
  );
}

// The Cascade logotype, at the top of the menu - a vector drawing with a
// snug bounding box, on a transparent background: it sits on the menu as it
// is, with room around it given here. A link to the frame's `logoPage`,
// where there is one - a plain click going there as the menu's links do.
function logo(frame) {
  const page = frame.logoPage && frame.pages.find((each) => each.key === frame.logoPage);
  const image = logoImage();
  if (!page) return image;
  return a(
    {
      key: "logo",
      href: frame.location.href(frame.pathOf(page)),
      title: page.title,
      style: { display: "block" },
      onclick: callback("logo", (event) => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        frame.choose(page.key);
      }),
    },
    image,
  );
}

// Cascade is a part of Liquefy: a link to Liquefy's own page, with its drop,
// at the bottom of the menu. Its public address, so that it leads there
// wherever the demo is served from.
const LIQUEFY_PAGE = "https://erobwen.github.io/liquefy/";
const FADE_HEIGHT = 24;

// Below the menu's links, never scrolled away: where they're taller than the
// window, they scroll out under it, through a fade into the menu's color
// rather than cut off at an edge.
function partOfLiquefy() {
  return div(
    { key: "partOfLiquefy", style: { position: "relative", flex: "none", padding: "6px 16px 14px 16px", background: themeColor.chrome } },
    div({ style: {
      position: "absolute", left: 0, right: 0, bottom: "100%", height: FADE_HEIGHT + "px", pointerEvents: "none",
      background: `linear-gradient(to bottom, color-mix(in srgb, ${themeColor.chrome} 0%, transparent), ${themeColor.chrome})`,
    } }),
    a(
      {
        href: LIQUEFY_PAGE,
        title: "Liquefy, the stack Cascade is a part of",
        style: {
          display: "flex", alignItems: "center", gap: "8px", padding: "4px 12px",
          fontSize: "13px", color: "inherit", textDecoration: "none", opacity: 0.75,
        },
      },
      img({ src: liquefyIcon, alt: "", style: { display: "block", width: "22px", height: "22px", flex: "none" } }),
      span(text("A part of Liquefy")),
    ),
  );
}

function logoImage() {
  return img({
    src: menuBarLogo,
    alt: "Cascade",
    style: { display: "block", width: "100%", boxSizing: "border-box", padding: "10px 8px", margin: "0 0 12px 0", flex: "none" },
  });
}
