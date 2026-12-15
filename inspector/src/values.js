/**
 * Values that are not references, as the explorer shows and edits them: what a field may hold
 * (Deepwell's data model): a primitive, a date, or a frozen plain value; and a map, a set or
 * binary data, which are shown and not edited.
 */

/** A value as text, to show or edit. */
export function display(value) {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (typeof(value) === "string") return value;
  if (typeof(value) === "number" || typeof(value) === "boolean" || typeof(value) === "bigint") return String(value);
  if (value instanceof Date) return isNaN(value.getTime()) ? "Invalid Date" : value.toISOString();
  if (value instanceof Map) return "Map(" + value.size + ")";
  if (value instanceof Set) return "Set(" + value.size + ")";
  if (ArrayBuffer.isView(value)) return value.byteLength + " bytes";
  try {
    return JSON.stringify(value);
  } catch (error) {
    return String(value);
  }
}

/** A short name of a value's kind. */
export function typeOf(value) {
  if (value === null) return "null";
  if (value instanceof Date) return "date";
  if (value instanceof Map) return "map";
  if (value instanceof Set) return "set";
  if (ArrayBuffer.isView(value)) return "binary";
  if (Array.isArray(value)) return "frozen array";
  if (typeof(value) === "object") return "frozen object";
  return typeof(value);
}

/** Whether a value is edited as text. */
export function isEditable(value) {
  if (value === null || value === undefined) return true;
  if (typeof(value) === "string" || typeof(value) === "number") return true;
  if (value instanceof Date) return true;
  if (value instanceof Map || value instanceof Set || ArrayBuffer.isView(value)) return false;
  return typeof(value) === "object"; // a frozen plain value, edited as JSON
}

/** What was typed over a value, as a new value: a string stays a string, a date a date. */
export function parseEdit(typed, previous) {
  if (typeof(previous) === "string") return typed;
  if (previous instanceof Date) {
    const date = new Date(typed);
    return isNaN(date.getTime()) ? previous : date;
  }
  return literal(typed);
}

/** What was typed, as a literal: JSON, frozen, or else the text itself. */
export function literal(typed) {
  const trimmed = typed.trim();
  if (trimmed === "") return "";
  try {
    return deepFreeze(JSON.parse(trimmed));
  } catch (error) {
    return typed;
  }
}

/** A plain value frozen all the way down, as a field holds it (data model V2). */
export function deepFreeze(value) {
  if (value !== null && typeof(value) === "object" && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}
