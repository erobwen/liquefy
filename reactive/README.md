# @liquefy/reactive

**Temporal signals** - reactive programming with ES6 proxies, where the
readers and writers of the same data are ordered in time. The reactive
core of [Liquefy](https://github.com/erobwen/liquefy#readme): under Cascade in the browser, and Deepwell
and Fountain on the server - and usable on its own, as the core of a
framework of your own.

Signals usually give you one value per object and property, so every
intermediate result needs a signal of its own, and an explicit dependency
graph between them. But rendering, like any document transformation, is a
sequence of steps transforming the *same* objects. With temporal signals,
each reader and writer operates within its own time frame: a reader sees the
value as of its place in the pipeline, and a change invalidates only the
readers downstream of it.

Both kinds are here: `observable()` makes ordinary, *timeless* signals - one
value per property, for models and everything else - and `temporal()` makes
temporal ones, for what a pipeline threads through, like a render target.

```console
npm install @liquefy/reactive
```

Until version 4.1.1 it was published as `@liquefy/cascade.reactive`. The
code is the same; only the name changed, and the versions go on from there.

## Temporal signals in one example

```js
import getWorld from "@liquefy/reactive";
const { temporal, ensure } = getWorld({ name: "example" });

// The same object, read and written along a pipeline of repeaters.
const layout = temporal({ width: 1000 });

ensure(() => {
  ensure(() => console.log("Header sees width", layout.width));  // before the write
  ensure(() => { layout.width = layout.width - 200; });          // the sidebar takes 200
  ensure(() => console.log("Content sees width", layout.width)); // after it
});
// Header sees width 1000
// Content sees width 800

layout.width = 1200;
// Header sees width 1200
// Content sees width 1000
```

This is what lets a Cascade component render before its children, measure
the room it has, and hand that down to them - in the same pass.

@liquefy/reactive is Liquefy's reactive core, and the successor of
[causality](https://github.com/erobwen/liquefy/tree/main/causality#readme), the reactive engine of Flow (itself
once the standalone `causalityjs`). It keeps causality's API.

# Usage

It is possible to create several instances of @liquefy/reactive, called worlds, each with its separate config and dependencies. As the name implies, you typically just create one single world for your app to use. But you can sometimes benefit from creating several isolated worlds, where observation and event propagation are isolated within each world.

    import getWorld from "@liquefy/reactive";
    let myWorld = getWorld({name: "myWorld", ...moreOptions}); // Create an instance with possibility to configure it.
    let { observable, ensure } = myWorld;

Calling getWorld multiple times with the same unique name given in the configuration, will return the same world object. Only the options given the first time will be considered. For consequtive calls with the same world name, the options will be ignored.

getWorld keeps every world it has made for as long as the program runs. For a world that lives shorter than the program, one for each of many stores or for each test, use newWorld, which gives a world of your own that is gone when nothing refers to it any longer:

    import { newWorld } from "@liquefy/reactive";
    let mine = newWorld({ name: "mine" }); // never the same world twice, and not kept


# Quick Example

This is just to show a simple example of what reactive programming with timeless observables is all about, using the simple ensure primitive.

    import getWorld from "@liquefy/reactive";
    let { observable, ensure } = getWorld();

    let x = observable({propA: 11});
    let y = observable({propB: 11, propC: 100});
    let z;

    ensure(function(){
        z = x.propA + y.propB;  // Sets up a reactive setting of variable z
    });
    // z is now 22

    y.propB = 2;      // Setting of propB will cause reevaluation of z
    // z is now 13

    x.propA = 2;
    // z is now 4

However, there are a lot more interesting features to try out. 


# Features

## observable

With observable you simply create an observable object. The observable function takes any other Javascript object as input. Example usage:

    observable({a: 1, b: 2, c: 3});
    observable([1, 2, 3]);
    observable(new MyClass());

Changes to an observable object are detected automatically. While it is possible to mix observable objects and plain Javascript objects, it is not recommended to do so, as changes in plain Javascript objects will go undetected.

In every other aspect, an observable object behaves just as an ordinary Javascript object would. So you could for example write:

    var x = observable({a: 1, b: 2});
    var y = x.a + x.b; // 3

    var l = observable([]);
    l.push("item1");
    l.push("item2");
    l.pop();
    console.log(l); // should print out ["item1"];

If you find it too cumbersome to write "observable" upon every object creation, you can create an alias "o":

    o({a: 1, b: 2});

## temporal

observable() creates a *timeless* object: it has one value per property, whoever writes it and whenever. A write from inside a repeater reaches every reader of the property, wherever that reader is in the pipeline, and stays when the repeater reruns or is retracted. This is what an application's models are - and Cascade's components and render contexts - and it is the cheap kind: its data is kept as plain properties until a repeater reads them.

temporal() creates a *temporal signal* - the kind in the example at the top:

    temporal({ width: 1000 });
    temporal([]);
    temporal(new MyRenderTarget());

A write to it from inside a repeater is a writing of its own, at that repeater's position in the pipeline: seen only by the readers after it, replaced when the repeater reruns, and gone when it is retracted. Use it for what a pipeline threads its state through as it goes along - a render target, the pages of a document being laid out. isTemporal(object) tells the two apart; isObservable(object) is true for both.

A repeater that reads a property of a timeless object and then writes another value to it reruns - until it writes the same value again. So `model.count = model.count + 1` in a repeater never settles on a timeless object; on a temporal one it reads what came before it and writes its own.

## meta

Metadata is what is known about an object, or about one of its properties, beyond its value - the value last saved, whether it is being saved, an error, whether it is loaded. It is kept beside the object, so that the object keeps the shape it would have without it, and it is shared by everything that shows the object. There are two kinds of record, each for the object as a whole or for one of its properties:

    meta(object)                      // observable record about the object
    meta(object, property)            // observable record about one property
    untrackedMeta(object)             // untracked record about the object
    untrackedMeta(object, property)   // untracked record about one property

Each is empty until something is put in it, made the first time it is asked for, and the same ever after. meta() is for what the user interface reads, and is observed like any observable; untrackedMeta() is a plain object, never observed - not meta() read without tracking, but a record of its own - for bookkeeping that must not be observed (cascade.component keeps a component's untracked fields, this.untracked, there - so on a component, the names Component keeps there itself, such as repeater and renderTarget, are taken). @liquefy/reactive decides no field of either: put values, plain objects or observables in them. A layer that wants a corner of its own keeps one object under a name of its own.

    Object.assign(meta(contact, "email"), { saved: contact.email, saving: 0 });
    meta(document).sync = observable({ loaded: "unloaded" });

    ensure(() => {
      field.unsaved = contact.email !== meta(contact, "email").saved;
    });

A record is made at the baseline, whoever asks for it first: one first asked for inside a repeater is not that repeater's, and stays when it reruns or is retracted.

innerMeta(object) is @liquefy/reactive's own bookkeeping about the object, such as innerMeta(object).id, a system wide unique id for that particular object - useful for keys. Read it; only @liquefy/reactive writes it (save for checkWrite and rebuildTwin, below). Underneath, it is the one property an observable answers itself instead of passing on to its target. Its name is configurable (objectMetaProperty): by default `cascadeMetadataObject`, a long name that no application data is likely to use (until 4.0.0 it was `causality`, after the library this one grew from). Use innerMeta(object), and it does not matter.

## ensure (MobX autorun)

ensure() makes a *repeater*: it runs its action now, and again whenever what that read changes. The name says what it is for - ensure that x is the sum of y and z: it is so now, and stays so. repeat() is the same function by its original name, and stays: use whichever reads better.

Repeat is typically used to enforce some certain data constraint. Such as reactive validation of a form, or calculation of some. In its basic form, it is simply a function that is reevaluated every time any of the data it read changes. For example:

    ensure(function() {  x.value = y.value + z.value; });

This will cause x.value to be assigned to y.value + z.value any time either y.value or z.value changes. The good part is that you can write any kind of code inside the function. There can be loops, function calls, recursive functions. Anything. And no matter what code is there, @liquefy/reactive will always keep track of what data has been read by the repeater function at any given moment.

It will however not detect changes in local variables, so for example if local or global variable y is assigned in this example, there will be no reevaluation of x.value. In practice however, this is in general not a limitation as application code typically reacts to changes to a specific model, rather than changes in local variables.

### Using ensure with rebuilding keys
ensure is equipped with some special features when it comes to creating data structures. Assume that you have an algorithm that constructs a data structure. For example a balanced index structure of some sort. However, when the input data is changed and the algorithm needs to repeat once more, you do not want a completely new output data structure.  Instead, you want to execute the algorithm once more, and at the end of it, compare the difference to the result of the last run, and update the previous result in a minimal way. This is something that is supported with @liquefy/reactive! 

React users might notice that this is actually a generalization of how React works with the synthetic dom. But instead of being limited to just dom structures, @liquefy/reactive can do this trick for any data structure!

For example: 

    ensure(() => {
        for(let input of inputArray) {
            addToIndex(observable({value: input.value},"buildId" + input.id))
        }
    })
    
Note that the only difference is that we added a unique build id for each created object in the data structure. This way @liquefy/reactive will know what previously created object correspond to the objects created at each repetition.

### Using ensure with time

When building a framework, such as a front end framework, it becomes apparent that some repeats should run at a later time than others. For example, if we have a rendering pipeline, that starts with model, view model and then ends with view. It would be highly innefficient if for every change in the model, we would update the view. Because say perhaps that there are 3 changes on the model level, that causes 9 changes in the view model level, that again causes 18 changes on the view itself. We want to finish all changes on the model level, before we start to work on the view model level, and we want to finish all changes on the view model, before we start to update the view. To do this, we need to stage repeaters into different times. 

You want the update to propagate through your dependency network breadth first for minimal re-work.

For example: 

    ensure(() => updateViewModel(), {
        time: 1
    })

To do this, @liquefy/reactive has a limited number of time levels to divide repeaters into. When you execute an ensure operation, you can set the time of it: an integer from 0 up to, but not including, the world's `timeLevels` (4 by default - `getWorld({ timeLevels })` sets another). A time outside that range is an error. A repeater created inside another's run is part of that one's pipeline, and its own `time` is ignored - it runs where its creator places it.

Also, in addition to using time levels, @liquefy/reactive internally uses a queue for repeater updates, and this by itself is a heuristic that makes it more likley for changes to propagate breadth first. But depending on your dependencies, reevaluation at some stage could potentially occur, so time levels helps to enforce some degree of breadth first.  

### Separate cause and effect (MobX reaction)
A repeater can mix cause and effect, and there are some preventive measures in place to prevent a repeater from activating itself. So, in many cases it is safe to use a repeater with a single action (comparable to autorun in MobX). However, there could be situations where you would like to distinguish more between cause and effect. To do that, a second argument for the repeater is an action that is not recorded. 

    ensure([description for debug], recordedAction, nonRecordedAction, options)

The options object contains further configurations for the repeater (`time`, `independent`, ...).

The return value of the recorded action will be sent as an argument to the nonRecorded action, similar to how reaction works in MobX.

## invalidateOnChange

There is a famous quote from programmer Jeff Atwood (author of blog Coding Horrors):

*There are two hard things in computer science: cache invalidation, naming things, and off-by-one errors.*

Well, at least cache invalidation just got much more simple thanks to invalidateOnChange. While you could use an ensure to invalidate a cache, invalidateOnChange is a more basic primitive that is optimized for this specific purpose. For example, if a cache is filled up using lazy evaluation, it is convenient to just clear the cache without any direct reevaluation. 

Here is an example:

    invalidateOnChange(
        function() {
            x.value = y.value + z.value; xIsValid = true;
        },
        function() {
            xIsValid = false;
        }
    );

In this case, if y.value is changed for instance, it will only mean that the second function is run, setting xIsValid to false. invalidateOnChange is in particularly useful when integrating @liquefy/reactive with other frameworks. For example, rendering code could be run using invalidateOnChange, and the second function could simply invalidate a certain view-component. 

## withoutRecording and withoutReactions

When working with @liquefy/reactive it could be useful to sometimes break the rules. Reading data without creating a dependency could for example be useful for debug printouts. In the following code, the debug printout itself would create a false dependency on `z.value`  if it wasnt for the withoutRecording clause.

    let x = null
    let y = observable({ value: false });
    let z = observable({ value: 10});

    ensure(function() {
        withoutRecording(function() {
            console.log("Repeating with these values:");
            console.log(y.value);
            console.log(z.value);
        })
        if (y.value) {
            x = z.value;
        } else {
            x = 42;
        }
    }

    // No one is going to notice!
    withoutReactions(function() {
        y.value = true;
    });

There are probably less use cases for being able to change data without triggering any reactions, using withoutReactions, it is available nevertheless.

## Emiting Events   

Somtimes you just need to observe objects, and record events. For this purpose you can set an onEventGlobal callback in the world's configuration. This callback can then monitor any change that happens in the world from a birds eye perspective.
 
Activating sendEventsToObjects will also make the world try to send events directly to your observable objects. If your objects implement the following callbacks, it will then try to call them.  

 - onChange
 - onEstablish
 - onDispose

onChange will receive a message, containing information about any change that happened to the object - including, when doing data structure rebuilding, events of type `create`, `reCreate` and `dispose`.

onEstablish and onDispose are called on an object built in a rebuild when it is first established, and when a rebuild no longer creates it. They correspond to the React concepts of componentDidMount and componentWillUnmount, but for a generalized data structure rebuilding framework.

## hasObservers and sourcesOf

Two questions about who depends on what, answered without reaching into how @liquefy/reactive keeps its observers.

hasObservers(object, key) tells whether any repeater or invalidator observes that property right now; hasObservers(object), whether anything of the object is observed at all. Use it to keep something going only while it is shown - a server subscription, a polling loop - and stop it when nothing reads the data any more (like hasSinks in the TC39 Signals proposal):

    if (!hasObservers(document, "comments")) unsubscribe(document, "comments");

Ask once the reruns are done - after a flush, or at the end of a transaction. A sole reader that reruns lets go of what it read and reads it again: onRemovedLastObserver fires in between, and is best taken as a reason to ask hasObservers() a moment later. Some keys are observed together, so the answer covers more than the key: a method or getter on the prototype is observed if any prototype member of the object is read, and an array's length and indices if any of its elements are.

sourcesOf(observer) lists what a repeater (its own reads, not its child repeaters') or an invalidator read in its last run, as `{ object, key, kind }`, one entry each - for devtools, or for explaining why something reruns:

    const repeater = ensure(() => total.value = cart.items.length * price.value);
    sourcesOf(repeater);
    // [{ object: cart, key: "items", kind: "property" },
    //  { object: cart.items, key: null, kind: "elements" },
    //  { object: price, key: "value", kind: "property" }]

kind is "property" (key is the property's name), "keys" (it enumerated the object), "elements" (it read an array's elements or length) or "prototype" (it read a method or getter on the prototype; key is null, since which one is not kept).

## innerMeta(object).checkWrite

A function set on one object's inner metadata, asked before every write to that object: `checkWrite(key, value, operation)`. It refuses a write by throwing; the write is then not made, no event is emitted, and nothing is invalidated.

```js
const settings = observable({});
innerMeta(settings).checkWrite = (key, value) => {
  if (typeof value === "function") throw new Error("No functions in settings.");
};
settings.tabs = 4;         // fine
settings.load = () => {};  // throws, and settings.load stays undefined
```

`operation` says what kind of write it is:

- `"set"`: an assignment, or `Object.defineProperty` (with the value, or with the getter or setter of an accessor).
- `"delete"`: a delete, with an undefined value.
- the name of an array method (`"push"`, `"unshift"`, `"pop"`, `"shift"`, `"splice"`, `"sort"`, `"reverse"`, `"fill"`, `"copyWithin"`), asked once before the method changes anything, with an undefined key and value;
- `"add"`: then once for each element the method adds, with an undefined key, since the method decides where the element lands.

A check that only cares about values looks at `"set"` and `"add"`; one that decides who may change the object at all, such as authorization, looks at every call.

Unlike `onWriteGlobal`, which a world has once and which is told only the key, `checkWrite` belongs to one object and is given the value. Deepwell uses it for the write check of its synchronized objects.

## innerMeta(object).rebuildTwin

The re building mechanism internally uses a forwarding mechanism that can be used directly - with checkWrite, the only places where you write to innerMeta(). To use it, simply type innerMeta(myObject).rebuildTwin = otherObject. This will cause myObject have the identity of myObject, but the state of otherObject. Quite useful for some very special scenarios. innerMeta(myObject) itself is never forwarded: it stays myObject's own, id included. A getter, though, runs on the object it is forwarded to, so inside a getter `this` is otherObject, and innerMeta(this).id is otherObject's id - in a rebuild, the temporary twin's. Also, forwarding takes place before any onReadGlobal and onWriteGlobal event can be fired, those events will be fired, but for the object that the object was forwarding to.


## transaction

It is possible to do many changes at once, before @liquefy/reactive has a chance to respond to any of the changes. This can be done by the use of "transaction".  Here is an example: 

    transaction(function() {
       x.a = 12;
       x.b = 30;
    })

Warning: A transaction should typically only write data, as reading data inside a transaction might result in reading non-updated data since all repeaters are frozen inside the transaction.

## onEvent

onEvent(listener) calls the listener with every event of the world - each set, delete and array change - as an onEventGlobal callback does, and returns a function that removes it:

    const stop = onEvent((event) => noticeChange(event));
    ...
    stop();

An array change is a `splice` event, with the `index` it is at, the elements `removed` and those `added`: also a write by index, and a write of `length`, which gives what it cut off, or, written longer, the `undefined` places it added.

Unlike onEventGlobal, which is part of a world's configuration, it can be added to a world that already exists, and that others share: cascade.component's world, say, so that what components read and what a store watches is one world.

## onTransactionEnd

onTransactionEnd(listener) calls the listener each time a transaction that changed something has ended, and returns a function that removes it:

    const stop = onTransactionEnd(() => sendChanges());
    ...
    stop();

It is for whoever gathers changes and acts on them as a whole - a store that sends one message per transaction to a server, say - with the events (onEventGlobal, onChange) telling it what changed.

A transaction is one outermost transaction(), or postponeInvalidations() ... continueInvalidations(), together with what it sets off: the repeaters it invalidated have run again when the listener is called, and their writes are part of it. A write made outside any transaction and outside any repeater is a transaction of its own, and so is the first run of a repeater made outside any. A change is a set, a delete or an array change; creating an object is none. A write made by a listener is a new transaction, ended right after the listeners return.

# Comparison to MobX

@liquefy/reactive is comparable to MobX. 

Early, non-conclusive experiments indicated that causality, the library this one grew from, could be almost twice as fast as MobX; @liquefy/reactive has not been benchmarked against it. It takes full advantage of ES6 proxies, which makes it comparable to MobX version 5 and above. 

It also offers features that can not be found in MobX: temporal signals, and data structure rebuilding using rebuild keys. On the other hand, MobX is a more mature library with a large supporting community and better integration with other libraries.

# Context

@liquefy/reactive is the core of [Liquefy](https://github.com/erobwen/liquefy#readme): the reactivity under the Cascade front end framework, and under full stack reactivity: [Deepwell](https://github.com/erobwen/liquefy/tree/main/deepwell#readme), a garbage collected JavaScript object database on [Aquifer](https://github.com/erobwen/liquefy/tree/main/aquifer#readme), and [Fountain](https://github.com/erobwen/liquefy/tree/main/fountain#readme), which shares its objects between the server and the browser. It is just as useful on its own, to anyone who would like to do [reactive programming](https://en.wikipedia.org/wiki/Reactive_programming) in JavaScript.