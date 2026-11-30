import assert from "assert";
import { JSDOM } from "jsdom";
import { createClientStore } from "@liquefy/fountain/client";
import { connectWebSocket } from "@liquefy/fountain/client/websocket";
import { startServer } from "../server.js";
import { defineClasses, CODE } from "../shared/classes.js";

/** Waits until `condition()` is true, or fails after a while. */
async function until(condition, what, ms = 5000) {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error("Timed out waiting for " + what + ".");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// One tab is the page itself, rendered by Cascade into jsdom; the other is a client store of
// its own, with the same classes, as a second tab would have.
describe("the demo", function () {
  this.timeout(20000);
  let server;
  let other;
  let otherTransport;

  before(async function () {
    server = await startServer({ port: 0, vite: false });
    const dom = new JSDOM("<!DOCTYPE html><body><div id=\"application\"></div></body>", { url: "http://127.0.0.1:" + server.port + "/" });
    global.window = dom.window;
    global.document = dom.window.document;
    global.location = dom.window.location;
    global.sessionStorage = dom.window.sessionStorage;
  });

  after(async function () {
    if (otherTransport) otherTransport.close();
    const { transport } = await import("../src/state.js");
    transport.close();
    await server.close();
  });

  const page = () => document.getElementById("application");
  const buttonWith = (label) => [...page().querySelectorAll("button")].find((button) => button.textContent.trim() === label);
  const cardAreas = () => [...page().querySelectorAll("textarea")];

  it("is a board edited from two tabs, with each other's cursors", async function () {
    await import("../src/main.js");
    await until(() => buttonWith("ann") !== undefined, "the sign-in buttons");
    buttonWith("ann").click();
    await until(() => cardAreas().length === 3, "the board's cards");
    assert.ok(page().textContent.includes("Our board"));
    assert.ok(page().textContent.includes("connected"));

    // The other tab, signed in as ben.
    other = createClientStore({ code: CODE });
    const classes = defineClasses(other);
    other.registerClasses(classes);
    otherTransport = connectWebSocket(other, "ws://127.0.0.1:" + server.port + "/fountain", { minDelay: 20 });
    await until(() => other.session !== null, "ben's session");
    other.token = await other.session.signIn("ben", "demo");
    await until(() => other.session.home, "ben's board");
    other.subscribe(other.session.home, "board");
    await until(() => other.session.home.cards && other.session.home.cards.length === 3, "ben's cards");

    // Typing in the page reaches the other tab.
    const area = cardAreas()[0];
    area.focus();
    area.dispatchEvent(new window.FocusEvent("focus"));
    area.value = "Typed in the page";
    area.dispatchEvent(new window.Event("input", { bubbles: true }));
    await until(() => other.session.home.cards[0].text === "Typed in the page", "ben to see ann's typing");

    // Ann's cursor is on the first card, for ben, with her name.
    const annOnCard = () => other.presence.find((presence) => presence.at === other.session.home.cards[0]);
    await until(() => annOnCard() !== undefined, "ann's cursor at ben's");
    assert.equal(annOnCard().user.name, "ann");

    // Ben writes, and puts his cursor on the second card: the page shows both.
    const cursor = new classes.DemoCursor(other.session.home.cards[1]);
    other.connection.presence.push(cursor);
    other.session.home.cards[1].text = "Written by ben";
    await until(() => cardAreas()[1].value === "Written by ben", "the page to show ben's text");
    const badges = () => [...page().querySelectorAll("span")].map((span) => span.textContent.trim());
    await until(() => badges().includes("ben"), "ben's badge on the page");
    assert.ok(badges().includes("ann"), "and ann's own, in the header");

    // A card added in the page appears at ben's; one removed by ben leaves the page.
    buttonWith("+ Add a card").click();
    await until(() => other.session.home.cards.length === 4, "the new card at ben's");
    other.session.home.cards.splice(2, 1);
    await until(() => cardAreas().length === 3, "the page to lose the removed card");
    assert.deepEqual([...server.well.root.board.cards].map((card) => card.text), ["Typed in the page", "Written by ben", ""]);
  });
});
