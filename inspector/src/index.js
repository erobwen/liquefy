/**
 * The inspector in the browser: components onto an application's client store. Its server side
 * is `@liquefy/inspector/server`.
 */

export { objectExplorer, ObjectExplorer } from "./Explorer.js";
export { inspectionOf, Inspection, describeWhy } from "./inspection.js";
export { display, literal, deepFreeze } from "./values.js";
export { INSPECT } from "./names.js";
