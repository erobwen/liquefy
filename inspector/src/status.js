/**
 * The inspector's own classes, which the server and its clients both have: the status object
 * the system page subscribes to. Defined from the side's own `Synchronized`:
 *
 *   server:  registered by importing "@liquefy/inspector/server"
 *   browser: registerInspector(store), before the store connects
 */

export const STATUS = "Inspector.Status";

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

  return { [STATUS]: InspectorStatus };
}
