/**
 * The inspector in the browser: components onto an application's client store. Its server side
 * is `@liquefy/inspector/server`.
 */

export { objectExplorer, ObjectExplorer } from "./Explorer.js";
export { objectEditor, ObjectEditor } from "./Editor.js";
export { systemPage, SystemPage } from "./System.js";
export { canvas, Canvas } from "./Canvas.js";
export { classInspector, ClassInspector } from "./ClassInspector.js";
export { usersPage, UsersPage } from "./Users.js";
export { validationPage, ValidationPage } from "./Validation.js";
export { maintenanceNotice, MaintenanceNotice } from "./MaintenanceNotice.js";
export { inspector, Inspector, PAGES } from "./Inspector.js";
export { inspectorWindow, InspectorWindow, inspectorModal, InspectorModal } from "./Window.js";
export { water, waterLine, waterScope, ground, logotype, wordmark, silhouette, backdrop } from "./brand.js";
export { inspectionOf, registerInspector, Inspection, ExplorerTree, isLoaded, describeWhy } from "./inspection.js";
export { loading, placeholder, labelOf } from "./parts.js";
export { display, literal, deepFreeze } from "./values.js";
export { INSPECT } from "./names.js";
export { STATUS, VALIDATION, defineInspectorClasses } from "./status.js";
