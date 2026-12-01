/**
 * The picture library's model: the same classes on the server and in the browser. Each side
 * gives its own base classes, and registers what this returns under these names.
 *
 *   server:  registerClasses(defineClasses({ Synchronized, synchronized }))
 *   browser: store.registerClasses(defineClasses(store))
 *
 * A library holds pages of up to a hundred pictures each, so that no array is long (guide,
 * section 2.4). A picture and a conversion are both nodes: each owns a work directory, may have
 * a thumbnail, and may be converted further. A conversion's work directory is inside its
 * source's, and keeps it alive (Deepwell's design, section 9.5).
 *
 * Clients change nothing here but a picture's name: everything else is done by the session's
 * methods and by jobs on the server.
 */

/** The code version: a deploy that changes the browser's code changes it. */
export const CODE = "1";

export const FORMATS = ["bmp", "ppm", "pgm"];
export const OPERATIONS = ["none", "gray", "invert", "sepia", "half"];
export const PAGE_SIZE = 100;

export function defineClasses({ Synchronized, synchronized }) {
  /** Counts that every client shows: kept up to date by the server as pictures and jobs come and go. */
  class Stats extends Synchronized {
    constructor() {
      super();
      this.pictures = 0;
      this.queued = 0;
      this.running = 0;
      this.done = 0;
      this.failed = 0;
    }
    canWrite() { return false; }
  }

  class Library extends Synchronized {
    constructor(name) {
      super();
      this.name = name;
      this.pages = synchronized([]);
      this.stats = new Stats();
      this.imported = 0; // how many of the originals, in order of their names, have been imported
      this.importJob = null;
    }
    canWrite() { return false; }
  }

  class Page extends Synchronized {
    constructor(number) {
      super();
      this.number = number;
      this.pictures = synchronized([]);
    }
    canWrite() { return false; }
  }

  /** What pictures and conversions have in common. */
  class Node extends Synchronized {
    constructor(format = null) {
      super();
      this.format = format;
      this.width = null;
      this.height = null;
      this.bytes = null;
      this.work = null; // the Directory this node owns
      this.thumbnail = null;
      this.conversions = synchronized([]);
      this.job = null; // the last job that worked on it
    }
    canWrite() { return false; }
  }

  /** An original picture. It refers to its file among the originals, which it does not own. */
  class Picture extends Node {
    constructor(name, original, page, format) {
      super(format);
      this.name = name;
      this.original = original; // the file's name in the originals directory
      this.page = page;
      this.preview = null; // a Directory inside the work directory, with the picture decoded and its thumbnail
      this.broken = false;
    }
    /** A signed-in user may rename a picture; nothing else of it. */
    canWrite(user, field) { return user !== null && field === "name"; }
  }

  /** A picture converted to a format, with an operation, from a picture or another conversion. */
  class Conversion extends Node {
    constructor(source, format, operation) {
      super(format);
      this.source = source;
      this.operation = operation;
      this.file = null; // the result's name in the work directory, once there is one
    }
  }

  /** A small picture, in BMP, for a list: an object of its own, loaded only where it is shown. */
  class Thumbnail extends Synchronized {
    constructor(data, width, height) {
      super();
      this.data = data;
      this.width = width;
      this.height = height;
    }
    canWrite() { return false; }
  }

  return {
    PicturesStats: Stats, PicturesLibrary: Library, PicturesPage: Page,
    PicturesPicture: Picture, PicturesConversion: Conversion, PicturesThumbnail: Thumbnail,
  };
}

/** The selectors, by name: what a client can subscribe to (guide, section 2.4). */
export const selectors = {
  // The library: its counts, its pages, their pictures, and the job each picture has.
  library: {
    PicturesLibrary: (library, selection) => selection.add(...[library.stats, library.importJob, ...library.pages].filter(Boolean)),
    PicturesPage: (page, selection) => selection.add(...page.pictures),
    PicturesPicture: (picture, selection) => { if (picture.job) selection.add(picture.job); },
  },
  // The thumbnails of one page, subscribed to while the page is open.
  thumbnails: {
    PicturesPage: (page, selection) => selection.add(...page.pictures),
    PicturesPicture: (picture, selection) => { if (picture.thumbnail) selection.add(picture.thumbnail); },
  },
  // One node and everything converted from it, with thumbnails and jobs.
  node: {
    PicturesPicture: (node, selection) => selection.add(...[node.thumbnail, node.job, ...node.conversions].filter(Boolean)),
    PicturesConversion: (node, selection) => selection.add(...[node.thumbnail, node.job, ...node.conversions].filter(Boolean)),
  },
};
