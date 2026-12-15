import assert from "assert";
import { model } from "@liquefy/deepwell";
import { inspectionOf } from "../src/inspection.js";
import { until, startServer, client, PASSWORD } from "./support/server.js";

describe("the users page's server side", function () {
  this.timeout(20000);
  let server;
  const transports = [];

  beforeEach(async function () {
    server = await startServer();
  });

  afterEach(async function () {
    for (const transport of transports.splice(0)) transport.close();
    await server.close();
  });

  async function signIn(name) {
    const { store, transport } = await client(server, name);
    transports.push(transport);
    return store;
  }

  it("pages through the users by the name they sign in by, with what each has", async function () {
    const store = await signIn("admin");
    assert.equal(await store.session.mayManageUsers(), true);
    for (const name of ["cy", "dee", "eve"]) await store.session.createUser(Object.freeze({ name, password: PASSWORD }));
    const first = await store.session.inspectUsers(Object.freeze({ limit: 4 }));
    assert.deepEqual(first.users.map((row) => row.signInName), ["admin", "ann", "ben", "cy"]);
    const admin = first.users[0];
    assert.equal(admin.superUser, true);
    assert.equal(admin.password, true);
    assert.ok(admin.sessions >= 1); // this one, and the one the test's server made for itself
    assert.equal(admin.connections, 1);
    assert.ok(admin.tokens >= 1);
    assert.equal(admin.id, model.identityOf(server.fountain.superUser)); // by identity: a frozen value holds no reference
    assert.equal(store.classNameOf(await store.session.inspectUserObject(admin.id)), "Fountain.User");
    assert.notEqual(first.next, null);
    const second = await store.session.inspectUsers(Object.freeze({ limit: 4, after: first.next }));
    assert.deepEqual(second.users.map((row) => row.signInName), ["dee", "eve"]);
    assert.equal(second.next, null);
    const named = await store.session.inspectUsers(Object.freeze({ prefix: "d" }));
    assert.deepEqual(named.users.map((row) => row.signInName), ["dee"]);
  });

  it("disables, enables, sets a password and removes, as Fountain's operations", async function () {
    const store = await signIn("admin");
    const ann = await signIn("ann");
    const page = await store.session.inspectUsers(Object.freeze({ prefix: "ann" }));
    const user = page.users[0].id;
    assert.equal(page.users[0].sessions, 1);

    let row = await store.session.inspectDisableUser(user);
    assert.equal(row.disabled, true);
    assert.equal(row.sessions, 0);
    await until(() => ann.session === null || ann.session.user === null, "ann's session to end");
    row = await store.session.inspectEnableUser(user);
    assert.equal(row.disabled, false);

    await store.session.inspectSetPassword(user, "another");
    const fresh = server.fountain.createSession();
    assert.notEqual(server.fountain.call(fresh, "signIn", ["ann", "another"]), null);
    await assert.rejects(() => store.session.inspectSetPassword(user, ""), /not empty/);

    // Removed: what keeps the user object afterwards is the board's field referring to it.
    server.well.atomic(() => { server.well.root.board.owner = server.fountain.accountNamed("ann").user; });
    row = await store.session.inspectRemoveUser(user);
    assert.equal(row.removed, true);
    assert.equal(row.disabled, true);
    const path = await store.session.inspectWhyAlive(user);
    assert.deepEqual(path.map((step) => step.field).filter(Boolean), ["board", "owner"]);
    assert.equal(server.fountain.accountNamed("ann"), null);
    assert.equal((await store.session.inspectUsers(Object.freeze({ prefix: "ann" }))).users.length, 0);
    row = await store.session.inspectUser(user);
    assert.equal(row.removed, true);
    await assert.rejects(() => store.session.inspectEnableUser(user), /removed/);

    // Not oneself, nor the super user.
    const admin = (await store.session.inspectUsers(Object.freeze({ prefix: "admin" }))).users[0].id;
    await assert.rejects(() => store.session.inspectRemoveUser(admin), /yourself/);
    await assert.rejects(() => store.session.inspectDisableUser(admin), /yourself/);
  });

  it("is only for whoever may create users", async function () {
    const store = await signIn("ben");
    assert.equal(await store.session.mayManageUsers(), false);
    await assert.rejects(() => store.session.inspectUsers(), /may not manage users/);
  });
});

describe("the users page", function () {
  this.timeout(20000);
  let server;
  let signedIn = null;
  let cascade;
  let components;

  before(async function () {
    const { JSDOM } = await import("jsdom");
    const dom = new JSDOM("<!DOCTYPE html><body></body>", { url: "http://127.0.0.1/" });
    global.window = dom.window;
    global.document = dom.window.document;
    cascade = {
      ...(await import("@liquefy/cascade.component")),
      ...(await import("@liquefy/cascade.dom")),
      ...(await import("@liquefy/cascade.ui")),
    };
    components = await import("../src/index.js");
  });

  beforeEach(async function () {
    server = await startServer();
  });

  afterEach(async function () {
    if (signedIn !== null) {
      signedIn.transport.close();
      signedIn.store.close();
      signedIn = null;
    }
    await server.close();
  });

  function render(show) {
    const { Component, RenderContext, CompoundServiceLocator, DOMElementTarget, DOMServiceLocator, basicTheme } = cascade;
    class Page extends Component {
      build() {
        return show();
      }
    }
    const element = document.createElement("div");
    document.body.appendChild(element);
    const services = new CompoundServiceLocator(new DOMServiceLocator(), basicTheme);
    new Page().establish().renderOnto(DOMElementTarget.forElement(element), new RenderContext({ serviceLocator: services }));
    return element;
  }

  const click = (target) => target.dispatchEvent(new window.Event("click", { bubbles: true }));
  const buttonOf = (element, label) => [...element.querySelectorAll("button")].find((each) => each.textContent === label);
  const type = (field, value) => {
    field.value = value;
    field.dispatchEvent(new window.Event("input", { bubbles: true }));
  };

  it("lists, adds, disables and removes users", async function () {
    signedIn = await client(server, "admin", { world: cascade.world });
    const store = signedIn.store;
    await until(() => inspectionOf(store).state.start !== null, "the inspection to begin");
    const element = render(() => components.usersPage(store, { key: "users" }));
    await until(() => element.textContent.includes("ben") && element.textContent.includes("super user"), "the users");

    // Added.
    click(buttonOf(element, "+ user"));
    await until(() => element.querySelector("input[placeholder='name to sign in by']") !== null, "the form");
    type(element.querySelector("input[placeholder='name to sign in by']"), "zed");
    type(element.querySelector("input[type=password]"), "zed-pw");
    click(buttonOf(element, "add"));
    await until(() => element.textContent.includes("zed is added") && server.fountain.accountNamed("zed") !== null, "zed");
    await until(() => [...element.querySelectorAll("span")].some((each) => each.textContent === "zed"), "zed's row");

    // Disabled, from its row.
    const rowOf = (name) => [...element.querySelectorAll("span")].find((each) => each.textContent === name).parentElement;
    click(buttonOf(rowOf("ben"), "disable"));
    await until(() => server.fountain.accountNamed("ben").user.disabled === true && rowOf("ben").textContent.includes("disabled"), "ben disabled");

    // Ben's own fields, in an editor.
    click(buttonOf(rowOf("ben"), "fields"));
    await until(() => element.textContent.includes("The fields of ben"), "ben's fields");
    await until(() => [...element.querySelectorAll("input")].some((field) => field.value === "ben"), "ben's name, in a field");

    // Removed, after asking.
    click(buttonOf(rowOf("zed"), "remove…"));
    await until(() => buttonOf(rowOf("zed"), "remove") !== undefined, "the question");
    click(buttonOf(rowOf("zed"), "remove"));
    await until(() => element.textContent.includes("zed is removed") && server.fountain.accountNamed("zed") === null, "zed removed");
    await until(() => /The user object is (no longer kept|kept only)/.test(element.textContent), "what keeps zed");
    await until(() => ![...element.querySelectorAll("span")].some((each) => each.textContent === "zed"), "zed's row to go");
  });
});
