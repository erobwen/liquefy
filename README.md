![Cascade](cascade/images/menu-bar-logo.svg "Cascade")

# Liquefy

Reactive, JavaScript-first components, one repository for all of them -
heading for **full stack reactivity**: the same live JavaScript objects, from
the database to the screen.

- **[Cascade](#cascade)** - the front end framework, on
  [cascade.reactive](cascade.reactive#readme), the reactive core.
- **[Aquifer](#aquifer)** - a garbage collected JavaScript object database, the
  first piece of the full stack. A prototype.
- **[Deepwell](#deepwell)** - persistent JavaScript objects on top of Aquifer. In progress.
- **[Fountain](#fountain)** - the server on top of that. In progress.
- **[Flow](#flow)** - the generation before Cascade, kept for its history.

**[Try the demo](https://erobwen.github.io/liquefy/cascade/)** - every page has a
button showing its own code. (And [Flow's demo](https://erobwen.github.io/liquefy/flow/) - both
from [erobwen.github.io/liquefy](https://erobwen.github.io/liquefy/).)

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
| [@liquefy/cascade.reactive](cascade.reactive#readme) | Temporal signals - the reactive engine |
| [@liquefy/cascade.component](cascade.component#readme) | The component model |
| [@liquefy/cascade.dom](cascade.DOM#readme) | Rendering in the browser, measurement, animation, routing |
| [@liquefy/cascade.ui](cascade.ui#readme) | Themed widgets, layout, overlays, color schemes - and the basic theme |
| [@liquefy/cascade.ui.material](cascade.ui.material#readme) | A Material Design theme, on mdui 2 |
| [@liquefy/cascade.print](cascade.print#readme) | Text laid out onto papers in micrometers - shown, edited at a caret, and printed; for any document model |
| [@liquefy/cascade.prerender](cascade.prerender#readme) | Every page of a built app prerendered in a real browser - for search engines, link previews and AI; a Vite plugin and a CLI |

```console
npm install @liquefy/cascade.ui @liquefy/cascade.dom @liquefy/cascade.component @liquefy/cascade.reactive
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
collection: objects stay plain JavaScript objects, and whatever can no longer
be reached is found and reclaimed incrementally, as references change, without
ever scanning the whole database. It is a prototype, not yet published - see
[aquifer](aquifer#readme), and [aquifer.visualizer](aquifer.visualizer#readme),
which shows its collector at work step by step.

## Deepwell

The layer on top of Aquifer: it turns Aquifer's records into persistent
JavaScript objects that server code loads, reads and writes like any others.
Usable on its own, without clients. In progress, not yet published: objects
over records, loading and unloading, selectors, checks before writes, volatile
objects, migrations and indexes run and are tested - see
[deepwell](deepwell#readme) for its design and the specification of its
data model.

## Fountain

The server on top of Deepwell, for full stack reactivity: clients
subscribe to persistent objects over WebSockets and stay in sync as they
change, with users and authorization per object built in from the start.
In progress, not yet published: the user model (users, sessions, signing in,
the session's remote methods, authorization) observation (what each
session is to be sent after each commit), selections, the protocol
with writes from clients, the client store in Cascade, presence, code versions,
and a WebSocket transport run and are tested, with [a demo](fountain.demo#readme)
of a board edited live from several tabs (`npm run fountain:demo`) - see [fountain](fountain#readme), and the design in
[the whitepaper](fountain/whitepaper.md).

## Flow

The generation before Cascade. Flow is what you get if you take all the
capabilities of MobX + React and integrate them into one unit: components
that build reactively, auto-observed state, minimal DOM updates and
transition animations. Cascade now does all of that too, and its models and
components are plain timeless observables, nearly as cheap as Flow's - so
Flow is kept mainly for its history: the ideas in Cascade go back a long way.
[Try its demo](https://erobwen.github.io/liquefy/flow/).

Flow's reactive engine is causality, which began as a standalone library
(published as `causalityjs`, now historical), was moved here as
`@liquefy/causality`, and is succeeded by cascade.reactive.

| Package | |
|---|---|
| [@liquefy/causality](causality#readme) | The reactive engine (ES6 proxies, like MobX) |
| [@liquefy/flow.core](flow.core#readme) | The component model |
| [@liquefy/flow.dom](flow.DOM#readme) | Rendering in the browser, and animations |
| [@liquefy/basic-ui](flow.ui/basic#readme) | Basic widgets and layout |
| [@liquefy/themed-ui](flow.ui/themed#readme) | Themed widgets |
| [@liquefy/ui-material](flow.ui/material#readme) | A Material Design theme, on mdui 2 |

## Development

This is a monorepo of npm workspaces, one for each package - one install, at
the root, links every package to the others:

```console
npm install
npm test            # every package's tests
npm run demo        # the Cascade demo, at http://localhost:5173
npm run flow:demo   # the Flow demo
npm run build:site  # both demos, as deployed to GitHub Pages - see .github/workflows
```

A release: bump the versions of the packages that changed (`npm run release:check`
lists what would be published), commit, and push a version tag - `git tag v1.0.1`,
`git push origin main v1.0.1`. GitHub Actions tests and publishes them (see
`.github/workflows/release.yml`).

This repository is a more mature version of the experiments in
[reactive-flow](https://github.com/erobwen/reactive-flow).

## License

ISC - see [LICENSE](LICENSE).
