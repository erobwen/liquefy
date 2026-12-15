# TODO (internal):

* Make the cascade demo a progressive web app (installable on a phone, working offline): a web app manifest (name, icons from cascade/images/favicon.png and favicon.svg, display: standalone, theme color #2c3e50) and a small service worker caching the built app. The routes (browserLocation) and the full-screen dialog mode are already in place.

* The inspector (`@liquefy/inspector`): a user interface onto a running stack, with the objects as an explorer and a graph, the state of Aquifer, Deepwell and Fountain, user management, and a system validation. Planned in [documents/plan-inspector.md](documents/plan-inspector.md).

* A word processor of its own, as a separate app built on cascade.print (the demo's Word Processor page is only a teaser). Still open there: undo, tab stops, keep-with-next for headings, page numbers ("page 3 of 7").
