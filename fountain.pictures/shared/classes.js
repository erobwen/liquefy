/**
 * The picture library's model: the same classes on the server and in the browser. Each side
 * gives its own base classes, and registers what this returns under these names.
 *
 *   server:  registerClasses(defineClasses({ Synchronized, synchronized }))
 *   browser: store.registerClasses(defineClasses(store))
 *
 * A library's pictures are kept by two indexes on the server, in the order of their originals'
 * names and by name, which no client holds: a client sees them through live queries, a hundred
 * at a time (Fountain's queries.md), and holds what it shows. A picture and a conversion are both nodes: each owns a work directory, may have
 * a thumbnail, and may be converted further. A conversion's work directory is inside its
 * source's, and keeps it alive (Deepwell's design, section 9.5).
 *
 * Clients change nothing here but a picture's name: everything else is done by the session's
 * methods and by jobs on the server. And by the verifier: a worker client, signed in as the
 * library's verifier user, which may write what it finds out about the originals (VERIFIED).
 */

/** The code version: a deploy that changes the browser's code changes it. */
export const CODE = "7";

export const FORMATS = ["bmp", "ppm", "pgm"];
export const OPERATIONS = ["none", "gray", "invert", "sepia", "half"];
/** How many pictures a page of the library, or of a search, shows. */
export const PAGE_SIZE = 100;
/** How many tags a client is shown, in order of their names. */
export const TAG_LIMIT = 500;

/**
 * The tags an original has, from where it was found and what it is called: the directories of
 * its path, the words of its file's name (not its numbers), and its file's extension. In lower
 * case, each once, in that order. `original` is its path among the originals, with "/" between.
 */
export function tagsOf(original) {
  const parts = original.toLowerCase().split("/");
  const file = parts.pop();
  const dot = file.lastIndexOf(".");
  const words = (dot > 0 ? file.slice(0, dot) : file).split(/[^\p{L}]+/u).filter((word) => word.length > 1);
  const extension = dot > 0 ? [file.slice(dot + 1)] : [];
  return [...new Set([...parts, ...words, ...extension].filter((tag) => tag !== ""))];
}

/** What the verifier may write of a picture: what it finds out about its original. */
export const VERIFIED = ["checksum", "problem", "broken", "format", "width", "height"];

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
      this.stats = new Stats();
      this.imported = 0; // how many of the originals, in order of their names, have been imported
      this.importJob = null;
      this.verification = null; // the last Verification
      this.verifier = null; // the user that verifications are done as, given by the server
      this.thumbnailing = null; // the last Thumbnailing
      this.thumbnailer = null; // the user that thumbnails are made as, given by the server
      this.batch = null; // the Batch that is running: one at a time
      this.waiting = synchronized([]); // the batches queued behind it, in order
      this.batches = 0; // how many batches there have been: the next one's number
    }
    canWrite() { return false; }
  }

  /** Whether `user` is the verifier of the library. */
  const isVerifier = (user, library) => user !== null && user !== undefined && library !== null && library !== undefined && user === library.verifier;

  /**
   * A pass over the originals by the verifier, a worker client: each picture's original is read
   * and decoded, and its checksum compared with the one the last pass found. It counts as it goes,
   * for every client to see; its job says whether it is under way.
   */
  class Verification extends Synchronized {
    constructor(library, total) {
      super();
      this.library = library;
      this.job = null;
      this.total = total;
      this.checked = 0;
      this.problems = 0; // pictures whose original is missing, unreadable or changed
      this.fixed = 0; // pictures whose format, size or brokenness was put right
    }
    canWrite(user, field) { return isVerifier(user, this.library) && ["total", "checked", "problems", "fixed"].includes(field); }
  }

  /** Whether `user` is the thumbnailer of the library. */
  const isThumbnailer = (user, library) => user !== null && user !== undefined && library !== null && library !== undefined && user === library.thumbnailer;

  /**
   * A pass over the pictures by the thumbnailer, a worker client: each picture without a
   * thumbnail is given one, made from its original. It counts as it goes, for every client to
   * see; its job says whether it is under way.
   */
  class Thumbnailing extends Synchronized {
    constructor(library, total) {
      super();
      this.library = library;
      this.job = null;
      this.total = total;
      this.checked = 0;
      this.made = 0;
      this.failed = 0; // pictures whose original is missing or unreadable
    }
    canWrite(user, field) { return isThumbnailer(user, this.library) && ["checked", "made", "failed"].includes(field); }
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
    constructor(name, original, library, format) {
      super(format);
      this.name = name;
      this.original = original; // the file's name in the originals directory
      this.library = library;
      this.tags = synchronized([]); // the names of its tags (tagsOf): a path in the explorer is a set of them
      this.preview = null; // a Directory inside the work directory, with the picture decoded and its thumbnail
      this.broken = false;
      this.checksum = null; // of the original, as the last verification found it
      this.problem = null; // what the last verification found wrong: "missing", "unreadable" or "changed"
    }
    /** A signed-in user may rename a picture; the verifier may write what it finds out; the thumbnailer may give it a thumbnail. */
    canWrite(user, field) {
      if (field === "name") return user !== null;
      if (field === "thumbnail") return isThumbnailer(user, this.library);
      return VERIFIED.includes(field) && isVerifier(user, this.library);
    }
  }

  /** A picture converted to a format, with an operation, from a picture or another conversion. */
  class Conversion extends Node {
    constructor(source, format, operation) {
      super(format);
      this.source = source;
      this.operation = operation;
      this.file = null; // the result's name in the work directory, once there is one
      this.madeBy = null; // the Batch that made it, if one did
      this.batches = synchronized([]); // the batches that expect it: the one that made it, and those that found it there
    }
  }

  /**
   * A batch conversion: every original of a path (a set of tags, and how their names begin)
   * converted to a format, with an operation. Batches run one at a time, in the order they were
   * asked for. A batch expects one conversion of each original: it makes those that are not
   * there, and shares those that are, with a batch before it or with someone who converted the
   * original alone. On the server it has the set of the conversions it expects, which a client
   * is not given.
   *
   * `state` is "queued", "running", "done", "cancelled" or "scrubbing". The counts are of its
   * last run: how many originals it found, how many conversions it made, how many are still to
   * be converted, how many failed, and how many were removed since. A batch that is done with
   * none failed and none missing is complete.
   */
  class Batch extends Synchronized {
    constructor(library, number, tags, text, format, operation, by) {
      super();
      this.library = library;
      this.number = number;
      this.tags = Object.freeze([...tags]);
      this.text = text;
      this.format = format;
      this.operation = operation;
      this.by = by; // the name of the user who asked for it
      this.state = "queued";
      this.job = null; // the job that finds its originals, or scrubs it
      this.found = false; // whether every original of the path has been found
      this.total = 0;
      this.made = 0;
      this.pending = 0;
      this.failed = 0;
      this.missing = 0;
    }
    canWrite() { return false; }
  }

  /**
   * A tag, and how many pictures have it. On the server it has the index of those pictures too,
   * which a client is not given.
   */
  class Tag extends Synchronized {
    constructor(name) {
      super();
      this.name = name;
      this.count = 0;
    }
    canWrite() { return false; }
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
    /** Made by a client, the thumbnailer: it is given to a picture by a write that only the thumbnailer may make (Picture.canWrite). */
    canCreate(user) { return user !== null; }
  }

  return {
    PicturesStats: Stats, PicturesLibrary: Library,
    PicturesPicture: Picture, PicturesConversion: Conversion, PicturesThumbnail: Thumbnail,
    PicturesVerification: Verification, PicturesThumbnailing: Thumbnailing, PicturesTag: Tag, PicturesBatch: Batch,
  };
}

/** The selectors, by name: what a client can subscribe to (guide, section 2.4). */
export const selectors = {
  // The library: its counts, its import, its last verification and its last making of thumbnails. Not its pictures: those come in pages, by "list" or "pictures".
  library: {
    PicturesLibrary: (library, selection) => selection.add(...[library.stats, library.importJob, library.verification, library.thumbnailing].filter(Boolean)),
    PicturesVerification: (verification, selection) => { if (verification.job) selection.add(verification.job); },
    PicturesThumbnailing: (thumbnailing, selection) => { if (thumbnailing.job) selection.add(thumbnailing.job); },
  },
  // A page of pictures as a list: a live query's items, with the job of each, and no thumbnails.
  list: {
    "Fountain.Query": (query, selection) => selection.add(...query.items),
    PicturesPicture: (picture, selection) => { if (picture.job) selection.add(picture.job); },
  },
  // A page of pictures with their thumbnails: what a page that shows thumbnails subscribes to instead.
  pictures: {
    "Fountain.Query": (query, selection) => selection.add(...query.items),
    PicturesPicture: (picture, selection) => selection.add(...[picture.job, picture.thumbnail].filter(Boolean)),
  },
  // The tags: a live query's items, each a tag with its count.
  tags: {
    "Fountain.Query": (query, selection) => selection.add(...query.items),
  },
  // The batches: a live query's items, each with its job.
  batches: {
    "Fountain.Query": (query, selection) => selection.add(...query.items),
    PicturesBatch: (batch, selection) => { if (batch.job) selection.add(batch.job); },
  },
  // One node and everything converted from it, with thumbnails and jobs.
  node: {
    PicturesPicture: (node, selection) => selection.add(...[node.thumbnail, node.job, ...node.conversions].filter(Boolean)),
    PicturesConversion: (node, selection) => selection.add(...[node.thumbnail, node.job, ...node.conversions].filter(Boolean)),
  },
};
