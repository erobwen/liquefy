# Inspector

*Step 1 of [the plan](../documents/plan-inspector.md): the explorer. Not published yet.*

The inspector of a Liquefy stack: browse and edit the shared objects of a running application,
from the persistent root, in the application's own page. It is an ordinary Fountain client. It
adds no route and no message type, and what a user sees and changes in it is what `canRead` and
`canWrite` allow them, enforced by the server.

## Mounting it

On the server, the session class is made inspectable, and the inspector's selector is registered:

```javascript
import { inspectable, mountInspector } from "@liquefy/inspector/server";

class AppSession extends inspectable(Session) {
    mayInspect() { return this.user === this.fountain.superUser; }   // the default: override to allow others
}
const fountain = createFountain({ well, Session: AppSession, superUser, ... });
mountInspector(fountain);
```

In the browser, on the application's client store:

```javascript
import { objectExplorer, inspectionOf } from "@liquefy/inspector";

export const inspection = inspectionOf(store);   // once, at the top of a module
inspection.state.inspecting;                      // whether to show the inspector: observable
objectExplorer(store)                             // the explorer, as a component
```

Make the inspection once at the top of a module, as [the picture library](../fountain.pictures/src/state.js)
does, rather than in a component's build: it follows the store's session with a repeater of its
own.

## What it does

- **Where it starts.** A session that may inspect starts from the persistent root. Anyone else
  starts from their own session, and sees what the application gives them.
- **A node is a place in the tree.** Closed, a reference is a stub. Opening it subscribes from it
  with the selector `"inspect"`, which selects the object and its parts and nothing more. Closing
  it releases that subscription, and those of the nodes opened under it. The same object open at
  two places costs one copy: overlapping subscriptions share their objects.
- **Editing** a field in place, **adding** a field or an element (a JSON literal, or else text;
  an empty object or array; the reference held in the hand), and **removing** one. Each is a
  plain write, which the server checks as any client's. A refusal shows on the field.
- **Nothing is deleted.** Removing takes a reference out. After removing a reference, the
  explorer asks the server what still keeps the object (`well.whyAlive`): another field, an index,
  only a subscription, or nothing, in which case the collector reclaims it.
- **Holding a reference** ("hold"), to put it in another field: an object referred to from two
  places.
- **Indexes** are listed through a live query, a page at a time, with their keys.
- **Classes the page does not have**, such as the server's indexes, are shown by the name the
  server gives them (`store.classNameOf`). Server-only objects are shown as stubs that cannot be
  opened.

The super user's writes are not asked about (Fountain's user model, U4). In the super user's
hands, the inspector can break what the application's `canWrite` and session methods keep true.

## The remote methods

`inspectable` adds these to the session class. Each but `mayInspect` refuses a session that may
not inspect.

| Method | Gives |
|---|---|
| `mayInspect()` | whether this session may inspect |
| `inspectRoot()` | the persistent root |
| `inspectClasses()` | the server's classes: name, version, and whether each is an index, server only or volatile |
| `inspectIndex(index, limit)` | a live query over an index, with its keys |
| `inspectWhyAlive(id)` | the path of references from the root that keeps an object, or null |

`inspectWhyAlive` takes an identity, not a reference: a reference to an object that was just
taken out of what the session holds would be refused as an argument.

## Tests

```console
npm test -w @liquefy/inspector
```

A server in the same process, over WebSockets, as the examples test theirs. The tests cover
opening and closing nodes and what that holds, editing, adding and removing, what keeps what is
removed, listing an index whose class the client does not have, a user who may not inspect and
a write the server refuses, and the explorer rendered in jsdom.

## Not done yet

- A node opened under a reference that someone else then removes keeps its subscription until it
  is closed, or until the explorer starts again.
- Making an object of a class (only parts: `{ }` and `[ ]`), calling methods, the console, the
  graph view, and every other page of the plan.
- Whether a field may be written is not known beforehand: every field can be edited, and a
  refusal shows afterwards.
