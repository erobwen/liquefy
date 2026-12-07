![Liquefy](landing/images/liquefy-logo.svg "Liquefy")

# Liquefy

**Full stack reactivity for JavaScript: live objects, from disk to DOM.** The
browser and the server share the same objects, of the application's own
classes, and every change flows to wherever it is shown, piece by piece - not
through API calls. No API layer, no serialization code, no deletion code, no
cache to invalidate, and no polling.

Four parts, named for the path water takes from under ground to the user:

- **[Aquifer](#aquifer)** - a garbage collected object database, on LMDB. A prototype.
- **[Deepwell](#deepwell)** - persistent JavaScript objects of your own classes, on Aquifer. A prototype.
- **[Fountain](#fountain)** - the server: users, sessions, rules, and the protocol that keeps every client's objects current. A prototype.
- **[Cascade](#cascade)** - the front end framework, on temporal signals. Released, and usable on its own.

**[erobwen.github.io/liquefy](https://erobwen.github.io/liquefy/)** - what it
is, in pictures; **[the guide](https://erobwen.github.io/liquefy/guide/)** - how
to run the examples and build on the whole stack; and
**[the Cascade demo](https://erobwen.github.io/liquefy/cascade/)** - every page
has a button showing its own code.

A coding agent building an application on the stack should start with
**[AGENTS.md](AGENTS.md)**: what to read, where to start from, and what not to do.

## Cascade

A reactive front end framework with an integrated state management system,
built on the world's first **temporal signals**.

Signals usually give you one value per object and property, so every
intermediate result needs a signal of its own. But rendering is a sequence
of steps transforming the same objects. With temporal signals, readers and
writers of the same data are ordered in time: a reader sees the value as of
its place in the pipeline, and a change invalidates only what comes after
it. So Cascade renders directly onto the live DOM in one pass, in tree order
- a parent can render, measure the room it has, and hand that down to its
children, in the same pass - while a rebuild still touches only the nodes
that actually changed. Only what a render pass threads through - its render
targets - is temporal; your models and components are ordinary, timeless
observables, nearly as cheap as plain objects.

- **Programmatic, reactive layout** driven by real DOM measurement, not CSS
  media queries.
- **Transition animations** - elements moving, resizing, appearing and
  leaving - with no changes to the components animated.
- **Stable identity and state** across rebuilds, and components that keep
  their state and elements while they aren't shown.
- **Service locators throughout**: themes that replace whole components at
  runtime - and are their colors too, all made from a base and an accent.
- **Portals, routing, hydration** (a UI written as plain data), and
  **JavaScript first** - no CSS files, no compile step required - and **JSX**
  for those who prefer it.

| Package | |
|---|---|
| [@liquefy/reactive](reactive#readme) | Temporal signals - the reactive core, under Deepwell and Fountain too, and usable on its own |
| [@liquefy/cascade.component](cascade.component#readme) | The component model |
| [@liquefy/cascade.dom](cascade.DOM#readme) | Rendering in the browser, measurement, animation, routing |
| [@liquefy/cascade.ui](cascade.ui#readme) | Themed widgets, layout, overlays, color schemes - and the basic theme |
| [@liquefy/cascade.ui.material](cascade.ui.material#readme) | A Material Design theme, on mdui 2 |
| [@liquefy/cascade.print](cascade.print#readme) | Text laid out onto papers in micrometers - shown, edited at a caret, and printed; for any document model |
| [@liquefy/cascade.prerender](cascade.prerender#readme) | Every page of a built app prerendered in a real browser - for search engines, link previews and AI; a Vite plugin and a CLI |

```console
npm install @liquefy/cascade.ui @liquefy/cascade.dom @liquefy/cascade.component @liquefy/reactive
```

And, for documents on paper:

```console
npm install @liquefy/cascade.print
```

And, for pages that can be read without running them - a web shop's, say:

```console
npm install @liquefy/cascade.prerender
```

```js
import { Component, RenderContext } from "@liquefy/cascade.component";
import { DOMElementTarget, div, h1, p, text } from "@liquefy/cascade.dom";
import { button, basicTheme } from "@liquefy/cascade.ui";

class Hello extends Component {
  setProperties({ to }) {
    this.to = to;
  }

  initialState() {
    return { count: 0 };
  }

  build() {
    return div(
      { style: { padding: "20px" } },
      h1(text("Hello " + this.to)),
      p(text("Clicked " + this.count + " times")),
      button(text("Click me!"), () => { this.count++; }),
    );
  }
}

// The render target: where it all goes. The service locator - the basic
// theme - provides the themed widgets (button(), ...); HTML elements are
// real DOM elements unless a locator says otherwise.
const target = DOMElementTarget.forElement(document.getElementById("app"));
new Hello({ to: "World" }).establish().renderOnto(target, new RenderContext({ serviceLocator: basicTheme }));
```

Before building anything real with Cascade, read the
[reference manual](cascade/docs/manual/README.md): every package, chapter by
chapter, the rules to follow and why, and an API reference. It's also in the
demo app, under Reference Manual, with a search through all of it. Coming
from 3.x? See [Upgrading to Cascade 4.0](cascade/docs/upgrading-to-4.md).

## Aquifer

A JavaScript-first persistent object database with change-driven garbage
collection: records and references in transactions, on LMDB. Nothing is
deleted; whatever can no longer be reached is found and reclaimed
incrementally, as references change, without ever scanning the whole
database. A database is backed up while it runs. See [aquifer](aquifer#readme), and
[aquifer.visualizer](aquifer.visualizer#readme), which shows its collector at
work step by step.

```console
npm install @liquefy/aquifer
```

## Deepwell

The layer on top of Aquifer: persistent JavaScript objects of the
application's own classes, which server code loads, reads and writes like any
others - loaded as they are read, let go when nothing holds them, with
indexes, lazy migrations and transactions. Usable on its own, without
clients. See [deepwell](deepwell#readme), and
[the data model](deepwell/documents/data-model.md).

```console
npm install @liquefy/deepwell @liquefy/aquifer @liquefy/reactive
```

## Fountain

The server on top of Deepwell: clients subscribe to the objects they show,
over WebSockets, and stay in step as they change, with users and
authorization per object built in. It has the client store for Cascade, live
queries, presence, jobs and worker processes for long work that everyone
follows, gated and locked subscriptions for writes that must not cross, code
versions that reload old clients, and clients that start over when the
database is restored from a backup. See [fountain](fountain#readme),
the design in [the whitepaper](fountain/whitepaper.md), and two applications:
[a board](fountain.demo#readme) edited live from several tabs
(`npm run fountain:demo`) and [a picture library](fountain.pictures#readme)
with batch conversions (`npm run fountain:pictures`). Start with
[the guide](documents/getting-started.md).

```console
npm install @liquefy/fountain @liquefy/deepwell @liquefy/aquifer @liquefy/reactive
```

## Development

This is a monorepo of npm workspaces, one for each package - one install, at
the root, links every package to the others:

```console
npm install
npm test                  # every package's tests
npm start                 # the landing page and the guide, at http://localhost:5180, rebuilt as you edit
npm run demo              # the Cascade demo, at http://localhost:5173
npm run fountain:demo      # the full stack's demo, at http://localhost:5190
npm run build:guide       # the landing page and the guide, into site/
npm run build:site        # the whole site, as deployed to GitHub Pages - see .github/workflows
```

A release: bump the versions of the packages that changed (`npm run release:check`
lists what would be published), commit, and push a release tag - `git tag release-2026-12-07`,
`git push origin main release-2026-12-07` (a second release that day: `release-2026-12-07-2`). GitHub Actions tests and publishes them (see
`.github/workflows/release.yml`).

## History

Cascade has a predecessor. Its reactive core began as a standalone library,
`causalityjs`, came here as [causality](causality#readme), and was followed by
[@liquefy/reactive](reactive#readme) (published as `@liquefy/cascade.reactive` until 4.1.1). On causality stood **Flow**, the framework before Cascade,
kept here for its history (`flow.*`, and [its demo](https://erobwen.github.io/liquefy/flow/),
`npm run flow:demo`); it is not developed further. And before this repository
came the experiments in [reactive-flow](https://github.com/erobwen/reactive-flow).

## License

ISC - see [LICENSE](LICENSE).
