/**
 * The inspector's side of the server: remote methods for the application's session class, and
 * the selector the explorer subscribes with. The inspector adds no route and no message: it is a
 * client like any other, and reads and writes as its user may (documents/plan-inspector.md).
 *
 *   class AppSession extends inspectable(Session) { ... }
 *   const fountain = createFountain({ well, Session: AppSession, ... });
 *   mountInspector(fountain);
 */

import { model, Index } from "@liquefy/deepwell";
import { RemoteError } from "@liquefy/fountain";
import { INSPECT } from "./names.js";

export { INSPECT };

/** The most members of an index a page of its list shows. */
const MAX_LIMIT = 200;

/**
 * The inspector's remote methods, added to a session class: `inspectable(Session)`, or
 * `inspectable(AppSessionBase)`. Each asks `mayInspect()` first, which allows the super user by
 * default; an application's session class overrides it to allow others. Like every method of a
 * session class, `mayInspect` is a remote method too: a page asks it whether to show the
 * inspector at all.
 */
export function inspectable(Base) {
  class InspectableSession extends Base {
    /** Whether this session may inspect: by default, when it is signed in as the super user. */
    mayInspect() {
      return this.user !== null && this.user !== undefined && this.user === this.fountain.superUser;
    }

    /** The persistent root, which the explorer starts from. */
    inspectRoot() {
      allowed(this);
      return this.fountain.well.root;
    }

    /**
     * What the server knows of the classes it has registered, by name: whether each is an index,
     * server only (never read by a client) or volatile (never stored). A client that inspects may
     * not have all of them itself.
     */
    inspectClasses() {
      allowed(this);
      return describeClasses();
    }

    /**
     * A live query over an index, for the explorer to list its members, `limit` at a time, with
     * their keys. The client subscribes to it with the selector "query", and pages by writing
     * its cursors (Fountain's queries.md).
     */
    inspectIndex(index, limit = 50) {
      allowed(this);
      if (!(index instanceof Index)) throw new RemoteError("That is not an index.");
      const size = Number.isInteger(limit) ? Math.max(1, Math.min(MAX_LIMIT, limit)) : 50;
      return this.fountain.query(this, index, { limit: size }, { keys: true, maxLimit: MAX_LIMIT });
    }

    /**
     * What keeps an object alive: the path of references from the root to it, as
     * `[{ id, class, field }, ..., { id, class }]`, or null if nothing does and the collector will
     * reclaim it. A path whose first field is `$pins` means that only a load holds it, such as a
     * subscription (Deepwell's `whyAlive`). It reads every record it has to: for an inspector.
     *
     * The object is named by its identity, a string: an object just taken out of what the client
     * holds is one the session may no longer know of, and a reference to it in a call's
     * arguments would be refused (protocol F1).
     */
    inspectWhyAlive(id) {
      allowed(this);
      if (typeof(id) !== "string") throw new RemoteError("An object is named by its identity.");
      const well = this.fountain.well;
      const object = well.objectFor(id);
      if (object === null || object === undefined) return null;
      const path = well.whyAlive(object);
      if (path === null) return null;
      return Object.freeze(path.map((step) => {
        const copy = { id: step.id, class: step.class };
        if (step.field !== undefined) copy.field = step.field;
        return Object.freeze(copy);
      }));
    }
  }
  return InspectableSession;
}

/** Throws unless the session may inspect. */
function allowed(session) {
  if (!session.mayInspect()) throw new RemoteError("This session may not inspect.");
}

/** The registered classes as plain data, sorted by name. */
export function describeClasses() {
  const names = model.classesSignature().split(",").filter((entry) => entry !== "").map((entry) => entry.slice(0, entry.lastIndexOf(":")));
  return Object.freeze(names.map((name) => {
    const { Class, version } = model.findClass(name);
    return Object.freeze({
      name,
      version,
      index: Class.prototype instanceof Index,
      serverOnly: Class.serverOnly === true,
      volatile: Class.volatile === true,
    });
  }));
}

/**
 * Makes a Fountain ready for the inspector: registers its selector. The Fountain's session class
 * must be made with `inspectable`, so that the inspector's methods are remote methods.
 */
export function mountInspector(fountain) {
  if (!fountain.remoteMethods().includes("inspectRoot")) {
    throw new Error("The Fountain's session class is not inspectable: make it with `class AppSession extends inspectable(Session)`.");
  }
  fountain.registerSelector(INSPECT, {});
  return fountain;
}
