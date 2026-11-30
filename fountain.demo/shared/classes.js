/**
 * The demo's classes, the same code on the server and in the browser (whitepaper section 2.2):
 * each side gives its own base classes, and registers what this returns under these names.
 *
 *   server:  registerClasses(defineClasses({ Synchronized, synchronized, Presence }))
 *   browser: store.registerClasses(defineClasses(store))
 */

/** The application's code version. A deploy that changes the browser's code changes it. */
export const CODE = "1";

export function defineClasses({ Synchronized, synchronized, Presence }) {
  /** A board: a title, its cards, and the users who have been on it. */
  class Board extends Synchronized {
    constructor(title = "Board") {
      super();
      this.title = title;
      this.cards = synchronized([]);
      this.members = synchronized([]);
    }
    canWrite(user) { return user !== null; }
  }

  /** A card on a board, which anyone signed in may edit. */
  class Card extends Synchronized {
    constructor(text = "", color = "#fff6a8", author = null) {
      super();
      this.text = text;
      this.color = color;
      this.author = author;
    }
    canWrite(user) { return user !== null; }
  }

  /** Where a user is: the card they are on, if any, and whether they are typing (presence.md). */
  class Cursor extends Presence {
    constructor(at = null) {
      super(at);
      this.typing = false;
    }
  }

  return { DemoBoard: Board, DemoCard: Card, DemoCursor: Cursor };
}
