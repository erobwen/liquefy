/**
 * The picture library's page: rendered by Cascade on #application, kept in step with the
 * server by Fountain's client store.
 */

import { RenderContext, CompoundServiceLocator } from "@liquefy/cascade.component";
import { DOMElementTarget, DOMServiceLocator, DOMDebugServiceLocator } from "@liquefy/cascade.dom";
import { basicTheme } from "@liquefy/cascade.ui";
import { App } from "./App.js";

const services = new CompoundServiceLocator(new DOMServiceLocator(), basicTheme, new DOMDebugServiceLocator());
const target = DOMElementTarget.forElement(document.getElementById("application"));
new App().establish().renderOnto(target, new RenderContext({ serviceLocator: services }));
