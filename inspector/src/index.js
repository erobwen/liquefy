/**
 * The inspector in the browser: components onto an application's client store. Its server side
 * is `@liquefy/inspector/server`.
 */

export { objectExplorer, ObjectExplorer } from "./Explorer.js";
export { objectEditor, ObjectEditor } from "./Editor.js";
export { inspectionOf, Inspection, ExplorerTree, isLoaded, describeWhy } from "./inspection.js";
export { loading, placeholder, labelOf } from "./parts.js";
export { display, literal, deepFreeze } from "./values.js";
export { INSPECT } from "./names.js";
