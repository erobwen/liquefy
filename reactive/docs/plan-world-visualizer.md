# Plan: a visualizer for a Cascade world

Status: **idea**. Nothing of the visualizer itself is built. The layout it
depends on, a strict tree inside a graph, is tried out in the Aquifer
visualizer (`aquifer.visualizer`, "Tree layout").

## What it is

A debugging tool that draws a running Cascade world as a graph: its
components, its observable objects and its repeaters, and what reads and
invalidates what. In the end a panel in Chrome's developer tools; to begin
with, a panel in the page.

The questions it should answer are the ones that are hard to answer from
code:

- Why did this component build again? What did it read, and who wrote it?
- What does a write to this object set off?
- Which repeaters are alive, and what keeps each one alive?
- What is this component's state, and where did its properties come from?

## What is drawn

Three kinds of node:

- **Components**, which form a strict tree: each has one parent.
- **Observable objects**, the state: models, component state, a store's
  objects.
- **Repeaters**: each component's build, and those the application makes
  with `ensure()`.

And the edges between them:

- parent to child, in the component tree;
- a repeater **reads** an object (or one of its fields);
- a write **invalidates** a repeater;
- a component **owns** its build repeater and its state.

## A strict tree inside a graph

Drawn entirely by force, such a graph is a hairball: nothing says which way
is up. The component tree is its natural spine. It should be drawn as a
proper tree, top to bottom, with everything else placed around it and
attached to it by lighter edges.

Cytoscape's fCoSE layout, which the Aquifer visualizer already uses, takes
constraints, and that is enough:

1. The tree is laid out by a function of our own: a leaf takes the next
   free column, a parent is centred over its children, each level is one
   step down.
2. Those positions are given to fCoSE as fixed. It places only the rest,
   which is pulled towards what it is connected to and pushed off what it
   is not.
3. A tree that has no fixed place, because it hangs from nothing, is given
   relative constraints instead: each child below its parent, siblings on
   one line in order. It keeps its shape and floats as a whole.

This is implemented for the Aquifer visualizer, where the tree is the
collector's spanning tree, in `aquifer.visualizer/src/view/treeLayout.js`
and `GraphView.js`. What was learnt there:

- Fixed positions give a rigid, readable tree, and stepping through time
  moves only what changed. A change of parent shows as a move in the tree.
- A tree that floats under relative constraints is recognisably a tree,
  but its parents are not centred, and its levels stretch. If floating
  trees matter, lay each out as the main tree is, and give fCoSE the whole
  of it as one rigid group.
- Boxes around groups of nodes (the collector's regions) overlap when a
  group holds a parent and only some of its subtrees. Ordering children so
  that a group's members are adjacent reduces it, and does not remove it.

WebCola has constraints of the same kind. ELK draws layered graphs well,
but layers everything: nothing floats.

## What is there, and what is missing

There already:

- `onEvent(listener)` gives every set, delete and array change of a world,
  as it happens (4.1.0).
- `hasObservers()` and `sourcesOf()` give the edges between repeaters and
  what they read.
- The Aquifer visualizer has the graph view: diffing a new state into
  Cytoscape, rerunning the layout only when the structure changed,
  selection, a side panel, a timeline.

Missing:

- **A list of what is in a world.** A world does not know its objects and
  its repeaters; it only connects them. A debug mode needs a registry,
  held weakly, turned on by the tool, and free when it is off.
- **A way to choose what to look at.** A real page has thousands of
  objects. The tool starts from one component, picked in the page or in
  the tree, and shows its subtree, what its build reads, and who writes
  that. Widening from there is a click on a node. This is most of the
  design.
- **Names.** A node needs a label: a component's class and key, an
  object's class, a repeater's description. Repeaters can be required to
  have names already (`requireRepeaterName`).
- **Time.** The Aquifer visualizer records and replays. For a live page it
  is enough, to begin with, to show the present, and to flash what the
  last transaction touched.

## In the page first, in Chrome second

A developer tools panel cannot reach the page's objects. A script in the
page has to send descriptions of them, by id, and take commands back.
That boundary shapes everything, and is not where the difficulty is.

So the order is:

1. The registry and the introspection it needs, in @liquefy/reactive, with
   tests.
2. A description of a world as plain data: nodes and edges, by id, for a
   chosen focus. A pure function, tested without a browser, as
   `describe()` is in the Aquifer visualizer.
3. A panel in the page, written in Cascade, in a drawer: the graph view,
   fed by that description. It runs in a world of its own, so that it does
   not draw itself.
4. The Chrome extension: the same panel, in developer tools, fed over a
   message channel by a small script in the page.

Steps 1 to 3 give a tool that is already useful, and settle the open
questions before any of the extension is written.

## Open

- How the registry keeps its cost off when nobody is looking, and what it
  costs when somebody is.
- Whether fields or whole objects are the nodes. Fields are what repeaters
  read; objects are what a person thinks in.
- How to show timelines: a value that a repeater has read lives on that
  repeater's timeline, which is the heart of the engine, and the hardest
  thing to draw.
- Whether the same view can show a client store's objects with their
  synchronization state, saving, saved and stub, as a first tool for
  Fountain.
