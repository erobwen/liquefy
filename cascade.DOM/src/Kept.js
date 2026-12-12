import { extractProperty, holdRepeater, releaseRepeater, renderingAs, repeat, retractRepeater, toPropertiesWithChildren } from "@liquefy/cascade.component";
import { DOMElementComponent } from "./DOMElementComponent.js";
import { DOMElementTarget } from "./DOMElementTarget.js";
import { DOMTextComponent } from "./DOMTextComponent.js";

/**
 * kept({ shown, ...attributes }, ...children) - an element whose children
 * stay built and rendered while it is hidden: a page of an app kept while
 * another page is shown. Hidden (`shown` false), its element is out of the
 * document and what it shows does nothing - its work held, not undone: what
 * changes meanwhile waits, still followed. Shown again, only what changed
 * while it was hidden runs, and the element is put back as it is.
 *
 *   kept({ key: "batch", shown: app.page === "batch" }, batchPage())
 *
 * Compared with `.showIf()`: a child hidden with showIf(false) is retracted
 * - unsubscribed from what it read, what it wrote taken back - so shown
 * again, every component of it renders again, changed or not (on a page of
 * thousands of them, a noticeable pause). Kept, nothing that didn't change
 * runs.
 *
 * How: what it shows is rendered onto its element in a pipeline of its own
 * (an {independent: true} repeater, see @liquefy/reactive), held while it
 * is hidden (holdRepeater()) and released as it is shown (releaseRepeater(),
 * which runs what waited right there - the element is put back up to date,
 * nothing moving after it's in the document). Its children and the context
 * they're rendered with are handed over untracked, the pipeline told when
 * they change: read from there, they'd be another pipeline's writings - its
 * creator's build's - retracted whenever that build is about to run again.
 *
 * A plain `div` unless given a `tagName`; its attributes are its element's,
 * as any element's (`style: { display: "contents" }` for an element that
 * takes no part in the layout).
 */
export class Kept extends DOMElementComponent {
  setProperties(properties) {
    this.shown = !!extractProperty(properties, "shown");
    if (!properties.tagName) properties.tagName = "div";
    super.setProperties(properties);
  }

  render(target, context) {
    // Its element, up to date, and what it shows handed over
    const u = this.untracked;
    const element = this.ensureNode();
    if (!u.childTarget) u.childTarget = DOMElementTarget.forElement(element);
    this.handOver(this.children, context);
    // Hidden: out of the document, what it shows held
    if (!this.shown) {
      if (u.content) holdRepeater(u.content);
      element.remove();
      return;
    }
    // Shown: what it shows up to date - first rendered, or what changed while hidden - then put in place
    if (!u.content) this.startContent();
    else releaseRepeater(u.content);
    target.reattachElement(element);
  }

  // What its pipeline renders - its children, with the context it was given - told it as they change
  handOver(children, context) {
    const u = this.untracked;
    if (u.keptChildren === children && u.keptContext === context) return;
    u.keptChildren = children;
    u.keptContext = context;
    if (u.content) u.content.restart();
  }

  // Its pipeline: what it shows, rendered onto its element - as this component's render would
  startContent() {
    const u = this.untracked;
    u.content = repeat(() => renderingAs(this, () => {
      for (const child of u.keptChildren || []) {
        if (child === null || typeof(child) === "undefined" || child === false) continue;
        const component = (typeof(child) === "string" || typeof(child) === "number") ? new DOMTextComponent({ text: child }) : child;
        component.renderOnto(u.childTarget, u.keptContext);
      }
    }), { independent: true, description: "kept: " + this.constructor.name });
  }

  // Retracted - its parent no longer rendering it (hidden higher up, say): its element goes, and what it shows is held
  onRetract() {
    if (this.untracked.content) holdRepeater(this.untracked.content);
    super.onRetract();
  }

  // Gone for good: what it shows too
  onDispose() {
    const u = this.untracked;
    if (u.content) retractRepeater(u.content);
    u.content = null;
    super.onDispose();
  }
}

export const kept = (...parameters) => new Kept(toPropertiesWithChildren(parameters));
