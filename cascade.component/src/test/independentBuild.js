import { observable } from "../Cascade.js";
import { Component } from "../Component.js";
import { RenderContext } from "../RenderContext.js";
import assert from "assert";

// A component's build repeater is an *independent* repeater (see
// @liquefy/reactive's repeat({independent: true}) and Component.js's
// buildOneStep()): its own pipeline at the render's time level,
// not a child of the render repeater - so render pipeline operations never
// visit build repeaters. Render and build are parallel pipelines, each
// reading the other's latest writings; the build's lifecycle follows the
// render's by hand (retracted with it, rebuilt fresh on reattachment,
// retracted when the component is dropped).
describe("independent build repeaters", function () {
  const context = () => new RenderContext(observable({ theme: "light" }));
  const target = { name: "target" };

  function repeaterChildren(repeater) {
    const children = [];
    for (let node = repeater.children.first; node !== null; node = node.nextSibling) {
      if (node.type !== "partial") children.push(node);
    }
    return children;
  }

  class Leaf extends Component {
    render() {
      this.untracked.renderCount = (this.untracked.renderCount || 0) + 1;
      this.untracked.sawTheme = this.inherit("theme");
    }
  }

  it("is its own pipeline - not among the render repeater's children, not in its partial chain", function () {
    class Parent extends Component {
      build() {
        return new Leaf({ key: "leaf" });
      }
    }
    const parent = new Parent();
    parent.renderOnto(target, context());

    const { repeater: render, buildRepeater: build } = parent.untracked;
    assert.equal(build.parentRepeater, null);
    assert.notEqual(build.chainHead, render.chainHead);
    assert.equal(build.time(), render.time());
    // The render repeater's own children are just the leaf's render repeater.
    const children = repeaterChildren(render);
    assert.equal(children.length, 1);
    assert.equal(children[0], parent.currentBuild.untracked.repeater);
  });

  it("build() sees the render context's latest values, and a change there rebuilds and rerenders", function () {
    class Themed extends Component {
      build() {
        this.untracked.buildCount = (this.untracked.buildCount || 0) + 1;
        return new Leaf({ key: "leaf-" + this.inherit("theme") });
      }
    }
    const renderContext = context();
    const themed = new Themed();
    themed.renderOnto(target, renderContext);
    assert.equal(themed.currentBuild.key, "leaf-light");

    renderContext.provided.theme = "dark";
    assert.equal(themed.untracked.buildCount, 2);
    assert.equal(themed.currentBuild.key, "leaf-dark");
    assert.equal(themed.currentBuild.untracked.sawTheme, "dark");
  });

  it("a render rerun that doesn't change the build's inputs doesn't rebuild", function () {
    class Parent extends Component {
      build() {
        this.untracked.buildCount = (this.untracked.buildCount || 0) + 1;
        return new Leaf({ key: "leaf" });
      }
    }
    const parent = new Parent();
    parent.renderOnto(target, context());
    parent.untracked.repeater.restart();
    parent.untracked.repeater.restart();
    assert.equal(parent.untracked.buildCount, 1);
  });

  it("survives the component being hidden: keyed children keep their identity and state; no rebuilding while hidden", function () {
    // Found via cascade.application/demo: leaving a page and coming back
    // reset every keyed child's state (the recursive demo's per-item values,
    // the hybrid dialog's counter). Hiding a component retracted its build
    // repeater too, and showing it again replaced that with a fresh one -
    // with an empty build-key map, so every keyed child was constructed
    // anew. The build repeater is now kept for the component's whole life:
    // left pending while hidden, revalidated - keys intact - when shown.
    const model = observable({ label: "a" });
    class Counter extends Component {
      initialState() {
        return { count: 0 };
      }
      render() {}
    }
    class Labelled extends Component {
      build() {
        this.untracked.buildCount = (this.untracked.buildCount || 0) + 1;
        return new Counter({ key: "counter", label: model.label });
      }
    }
    class Switch extends Component {
      initialState() {
        return { show: true };
      }
      setProperties({ child }) {
        this.child = child;
      }
      render(target, context) {
        if (this.show) this.child.renderOnto(target, context);
      }
    }
    const labelled = new Labelled();
    const toggle = new Switch({ child: labelled });
    toggle.renderOnto(target, context());
    const buildRepeater = labelled.untracked.buildRepeater;
    const counter = labelled.currentBuild;
    counter.count = 5;

    toggle.show = false;
    assert.ok(labelled.untracked.repeater.retracted);
    assert.ok(!buildRepeater.retracted, "the build repeater is kept");
    model.label = "b";
    assert.equal(labelled.untracked.buildCount, 1, "no rebuilding while not rendered");

    toggle.show = true;
    assert.equal(labelled.untracked.buildRepeater, buildRepeater, "the same build repeater");
    assert.equal(labelled.untracked.buildCount, 2, "revalidated once, when shown again");
    assert.equal(labelled.currentBuild, counter, "the same keyed child object");
    assert.equal(counter.count, 5, "with its state");
    assert.equal(counter.label, "b", "and its properties rebuilt from what changed while hidden");
  });

  it("a dropped keyed component's build repeater is retracted too", function () {
    const model = observable({ label: "x" });
    class Inner extends Component {
      build() {
        this.untracked.buildCount = (this.untracked.buildCount || 0) + 1;
        return new Leaf({ key: "leaf-" + model.label });
      }
    }
    class Outer extends Component {
      initialState() {
        return { includeInner: true };
      }
      build() {
        return this.includeInner ? new Inner({ key: "inner" }) : new Leaf({ key: "other" });
      }
    }
    const outer = new Outer();
    outer.renderOnto(target, context());
    const inner = outer.currentBuild;
    assert.ok(inner instanceof Inner);

    outer.includeInner = false;
    assert.ok(inner.untracked.buildRepeater.retracted);
    model.label = "y";
    assert.equal(inner.untracked.buildCount, 1, "a dropped component never rebuilds again");
  });
});
