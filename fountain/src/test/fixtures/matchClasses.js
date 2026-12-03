// The classes of the worker client example (whitepaper section 8.21): two tables of rows, and a
// result that a worker fills with the pairs of rows that have the same key. Defined once, for the
// server's data model and for a client store's, as the picture library's are.

export function defineMatchClasses({ Synchronized, synchronized }) {
  class MatchTable extends Synchronized {
    constructor(name) {
      super();
      this.name = name;
      this.rows = synchronized([]);
    }
  }
  class MatchRow extends Synchronized {
    constructor(key, text) {
      super();
      this.key = key;
      this.text = text;
    }
  }
  class MatchResult extends Synchronized {
    constructor() {
      super();
      this.matches = synchronized([]); // classless objects { left, right }: parts of the result
      this.compared = 0;
      this.done = false;
    }
  }
  return { MatchTable, MatchRow, MatchResult };
}

export const matchSelectors = {
  table: { MatchTable: (table, selection) => selection.add(...table.rows) },
  result: { MatchResult: () => {} }, // its matches come along as its parts
};
