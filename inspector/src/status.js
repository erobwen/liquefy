/**
 * The inspector's own classes, which the server and its clients both have: the status object
 * the system page subscribes to, and the report of a validation. Defined from the side's own
 * `Synchronized`:
 *
 *   server:  registered by importing "@liquefy/inspector/server"
 *   browser: registerInspector(store), before the store connects
 */

export const STATUS = "Inspector.Status";
export const VALIDATION = "Inspector.Validation";

export function defineInspectorClasses({ Synchronized }) {
  /**
   * What the layers of the server say of themselves, as frozen plain data, one field for each
   * layer: written by the server a few times a second while a client holds it, and by no one
   * else. Volatile: never stored, and given to the sessions that ask for it.
   */
  class InspectorStatus extends Synchronized {
    static volatile = true;
    static clients = true; // a volatile class that clients have, and hold (protocol section 4.1)

    constructor() {
      super();
      this.at = null; // when it was measured, in milliseconds since 1970
      this.every = null; // milliseconds between measures while it is held
      this.aquifer = null;
      this.deepwell = null;
      this.fountain = null;
      this.error = null; // what the last measure threw, if it did
    }

    /** No client writes it: it is the server's measure. */
    canWrite() {
      return false;
    }
  }

  /**
   * A validation of the server (`fountain.validate()`), as it runs and when it is done: written
   * by the server only. Volatile: the last one is kept in the server's memory, and given to the
   * sessions that ask.
   */
  class InspectorValidation extends Synchronized {
    static volatile = true;
    static clients = true;

    constructor() {
      super();
      this.state = "running"; // "running", "done" or "failed"
      this.phase = null; // what it is doing now: "winding down jobs", "settling", "store", "fountain", "selections"
      this.by = null; // the name of who started it
      this.settle = false; // whether the collector was brought to idle first
      this.full = false; // whether it ran in maintenance, with clients' messages held
      this.stopped = false; // whether whoever started it stopped it before its end
      this.at = null; // when it started, in milliseconds since 1970
      this.took = null; // how many milliseconds it took
      this.settled = false; // whether the collector became idle
      this.ok = null; // whether no finding is an error
      this.counts = null; // how much it looked at, frozen
      this.findings = null; // the findings, frozen: { layer, rule, severity, message, ids }
      this.more = 0; // findings left out of `findings`, past the most it holds
      this.error = null; // what stopped it, if it failed
    }

    canWrite() {
      return false;
    }
  }

  return { [STATUS]: InspectorStatus, [VALIDATION]: InspectorValidation };
}
