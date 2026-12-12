import { JSDOM } from "jsdom";
import assert from "assert";
import { Component, observable } from "@liquefy/cascade.component";
import { DOMElementTarget } from "../DOMElementTarget.js";
import { kept } from "../Kept.js";
import { div, p, span } from "../HTMLTags.js";
import { text } from "../DOMTextComponent.js";

// kept(): an element whose children stay built while it's hidden - out of
// the document, their work held - and, shown again, only what changed
// meanwhile renders (unlike showIf(false), which retracts them: every one
// of them renders again).
describe("kept (a page kept built while another is shown)", function () {
  let container;

  beforeEach(function () {
    const dom = new JSDOM("<!DOCTYPE html><body></body>");
    global.document = dom.window.document;
    container = document.createElement("div");
  });

  const html = () => container.innerHTML.replace(/ id="[^"]*"/g, "");

  // A page of rows, each reading its own item and counting its renders; the app shows it kept, or (`showIf`) the old way
  function app({ showIf = false } = {}) {
    const model = observable({ page: "rows", items: [observable({ label: "a" }), observable({ label: "b" }), observable({ label: "c" })] });
    const renders = [];
    class Row extends Component {
      setProperties({ item }) {
        this.item = item;
      }
      build() {
        renders.push(this.item.label);
        return p(text(this.item.label));
      }
    }
    class Rows extends Component {
      build() {
        renders.push("rows");
        return div(...model.items.map((item, index) => new Row({ key: "row" + index, item })));
      }
    }
    class App extends Component {
      build() {
        const rows = new Rows({ key: "rows" });
        return div(
          span({ key: "before" }, text("before")),
          showIf ? div({ key: "page" }, rows).showIf(model.page === "rows") : kept({ key: "page", shown: model.page === "rows" }, rows),
          span({ key: "after" }, text("after")));
      }
    }
    new App().renderOnto(new DOMElementTarget(container));
    return { model, renders };
  }

  it("hidden, out of the document; shown again, back in its place", function () {
    const { model } = app();
    assert.equal(html(), "<div><span>before</span><div><div><p>a</p><p>b</p><p>c</p></div></div><span>after</span></div>");
    model.page = "other";
    assert.equal(html(), "<div><span>before</span><span>after</span></div>");
    model.page = "rows";
    assert.equal(html(), "<div><span>before</span><div><div><p>a</p><p>b</p><p>c</p></div></div><span>after</span></div>");
  });

  it("does nothing while hidden, and shown again renders only what changed", function () {
    const { model, renders } = app();
    renders.length = 0;
    model.page = "other";
    model.items[1].label = "B";
    assert.deepEqual(renders, [], "nothing ran while hidden");
    model.page = "rows";
    assert.deepEqual(renders, ["B"], "only the row that changed");
    assert.equal(html(), "<div><span>before</span><div><div><p>a</p><p>B</p><p>c</p></div></div><span>after</span></div>");
  });

  it("shown again with nothing changed, renders nothing", function () {
    const { model, renders } = app();
    renders.length = 0;
    model.page = "other";
    model.page = "rows";
    assert.deepEqual(renders, []);
  });

  it("(showIf(false), for comparison: shown again, every row renders again - rebuilt from what it was)", function () {
    // Retracted, a row's build is kept but its render isn't: its rows render again, their builds up to date
    const { model, renders } = app({ showIf: true });
    renders.length = 0;
    model.page = "other";
    model.items[1].label = "B";
    model.page = "rows";
    assert.deepEqual(renders, ["B"]);
    assert.equal(html(), "<div><span>before</span><div><div><p>a</p><p>B</p><p>c</p></div></div><span>after</span></div>");
  });

  it("a row added while hidden is there when shown again", function () {
    const { model, renders } = app();
    renders.length = 0;
    model.page = "other";
    model.items = [...model.items, observable({ label: "d" })];
    assert.deepEqual(renders, [], "nothing ran while hidden, its list neither");
    model.page = "rows";
    assert.deepEqual(renders, ["rows", "d"]);
    assert.equal(html(), "<div><span>before</span><div><div><p>a</p><p>b</p><p>c</p><p>d</p></div></div><span>after</span></div>");
  });

  it("a row added while shown is there at once", function () {
    const { model, renders } = app();
    renders.length = 0;
    model.items = [...model.items, observable({ label: "d" })];
    assert.deepEqual(renders, ["rows", "d"]);
    assert.equal(html(), "<div><span>before</span><div><div><p>a</p><p>b</p><p>c</p><p>d</p></div></div><span>after</span></div>");
  });

  it("follows what changes while shown, as any element", function () {
    const { model, renders } = app();
    renders.length = 0;
    model.items[2].label = "C";
    assert.deepEqual(renders, ["C"]);
    assert.equal(html(), "<div><span>before</span><div><div><p>a</p><p>b</p><p>C</p></div></div><span>after</span></div>");
  });

  it("its attributes are its element's", function () {
    const model = observable({ shown: true });
    class App extends Component {
      build() {
        return kept({ key: "page", shown: model.shown, "data-page": "rows", style: { display: "contents" } }, text("inside"));
      }
    }
    new App().renderOnto(new DOMElementTarget(container));
    assert.equal(html(), "<div data-page=\"rows\" style=\"display: contents;\">inside</div>");
  });

  it("dropped for good, what it showed does nothing more", function () {
    const model = observable({ there: true, label: "a" });
    const renders = [];
    class Row extends Component {
      build() {
        renders.push(model.label);
        return p(text(model.label));
      }
    }
    class App extends Component {
      build() {
        return div(model.there ? kept({ key: "page", shown: true }, new Row({ key: "row" })) : null);
      }
    }
    new App().renderOnto(new DOMElementTarget(container));
    model.there = false;
    renders.length = 0;
    model.label = "b";
    assert.deepEqual(renders, []);
    assert.equal(html(), "<div></div>");
  });
});
