import assert from "assert";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import { model } from "@liquefy/deepwell";
import { startMcp, runCli } from "../mcp/server.js";
import { argumentsOf } from "../mcp/cli.js";
import { until, startServer, PASSWORD } from "./support/server.js";

/** An agent's side of the MCP server: sends requests as lines, and gives each its answer. */
function agent(server, options = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const logged = [];
  const served = startMcp({
    url: "ws://127.0.0.1:" + server.port + "/fountain", user: "admin", password: PASSWORD, timeout: 4000,
    input, output, log: (message) => logged.push(message), ...options,
  });
  const waiting = new Map();
  let next = 1;
  createInterface({ input: output }).on("line", (line) => {
    const message = JSON.parse(line);
    const resolve = waiting.get(message.id);
    waiting.delete(message.id);
    if (resolve) resolve(message);
  });
  const request = (method, params) => new Promise((resolve) => {
    const id = next++;
    waiting.set(id, resolve);
    input.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  return {
    served,
    logged,
    request,
    notify: (method, params) => input.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n"),
    raw: (line) => input.write(line + "\n"),
    /** Calls a tool, and gives what it answered, parsed; a tool's error is thrown. */
    async call(name, args = {}) {
      const { result, error } = await request("tools/call", { name, arguments: args });
      if (error) throw new Error("protocol: " + error.message);
      if (result.isError) throw new Error(result.content[0].text);
      return JSON.parse(result.content[0].text);
    },
    async close() {
      input.end();
      await served.closed;
    },
  };
}

describe("the inspector as an MCP server", function () {
  this.timeout(30000);
  let server;
  let agents = [];

  const connect = (options) => {
    const made = agent(server, options);
    agents.push(made);
    return made;
  };
  /** How many subscriptions the server's views hold. */
  const subscriptions = () => [...server.fountain.views].reduce((sum, view) => sum + view.subscriptions.size, 0);

  beforeEach(async function () {
    server = await startServer();
  });

  afterEach(async function () {
    for (const each of agents) await each.close();
    agents = [];
    await server.close();
  });

  it("speaks the protocol: initialize, the tools, a ping, and what it does not know", async function () {
    const claude = connect();
    const hello = await claude.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    assert.equal(hello.result.protocolVersion, "2025-06-18");
    assert.equal(hello.result.serverInfo.name, "liquefy-inspector");
    assert.deepEqual(hello.result.capabilities, { tools: {} });
    assert.match(hello.result.instructions, /persistent root/);
    claude.notify("notifications/initialized");
    assert.equal((await claude.request("initialize", { protocolVersion: "1999-01-01" })).result.protocolVersion, "2025-11-25");
    assert.deepEqual((await claude.request("ping")).result, {});

    const { tools } = (await claude.request("tools/list")).result;
    assert.deepEqual(tools.map((tool) => tool.name), [
      "liquefy_object", "liquefy_index", "liquefy_record", "liquefy_why_alive", "liquefy_classes",
      "liquefy_status", "liquefy_users", "liquefy_validate", "liquefy_ask", "liquefy_session",
    ]);
    for (const tool of tools) {
      assert.equal(tool.inputSchema.type, "object");
      assert.equal(tool.annotations.readOnlyHint, true);
      assert.ok(tool.description.length > 40);
    }
    assert.equal((await claude.request("no/such")).error.code, -32601);
    assert.equal((await claude.request("tools/call", { name: "liquefy_nothing" })).error.code, -32602);
    // Nothing was asked of the application yet: it has not connected.
    assert.equal(claude.served.link.state, "not connected");
  });

  it("reads the root, an object by a path and by its identity, and follows references to a depth", async function () {
    const claude = connect();
    const root = await claude.call("liquefy_object");
    assert.equal(root.at, "root");
    assert.equal(root.class, "Object");
    const boardId = model.identityOf(server.well.root.board);
    assert.deepEqual(root.fields.board, { $ref: boardId, class: "InspectedBoard" });
    assert.equal(root.fields.cardsByText.class, "InspectedCardsByText");
    assert.equal(root.fields.fountain.class, "Fountain.State");

    // The board: its parts written out, its cards as references.
    const board = await claude.call("liquefy_object", { path: "board" });
    assert.equal(board.id, boardId);
    assert.equal(board.class, "InspectedBoard");
    assert.equal(board.fields.title, "Ours");
    assert.deepEqual(board.fields.settings, { colour: "yellow" });
    assert.equal(board.fields.cards.length, 3);
    const cardId = model.identityOf(server.well.root.board.cards[1]);
    assert.deepEqual(board.fields.cards[1], { $ref: cardId, class: "InspectedCard" });

    // By identity, as a reference gives it; and a path from there, into a part and to a value.
    const card = await claude.call("liquefy_object", { id: cardId });
    assert.deepEqual(card, { at: cardId, id: cardId, class: "InspectedCard", fields: { text: "two", done: false } });
    const cards = await claude.call("liquefy_object", { id: boardId, path: "cards", offset: 1, limit: 1 });
    assert.equal(cards.class, "Array");
    assert.equal(cards.length, 3);
    assert.equal(cards.from, 1);
    assert.deepEqual(cards.elements, [{ $ref: cardId, class: "InspectedCard" }]);
    assert.deepEqual(await claude.call("liquefy_object", { path: "board.cards.2.text" }), { at: "root.board.cards.2.text", value: "three" });

    // A depth follows the references, and writes out what they refer to.
    const deep = await claude.call("liquefy_object", { path: "board", depth: 1 });
    assert.deepEqual(deep.fields.cards.map((each) => each.fields.text), ["one", "two", "three"]);

    // What is not there is said, with what is.
    await assert.rejects(() => claude.call("liquefy_object", { path: "board.nothing" }), /has no "nothing": it is the fields title, cards, settings/);
    await assert.rejects(() => claude.call("liquefy_object", { id: "no-such-id" }), /no object no-such-id/);
    // An object of a class no client reads is refused, and its stored record is pointed to.
    await assert.rejects(() => claude.call("liquefy_object", { path: "fountain" }), /Fountain\.State .* cannot be read by this session.*liquefy_record/);

    // It let go of everything it read.
    await until(() => subscriptions() === 0, "the subscriptions to be let go");
  });

  it("reads what the server has now, also after another code version is deployed", async function () {
    const claude = connect();
    assert.equal((await claude.call("liquefy_object", { path: "board" })).fields.title, "Ours");
    assert.equal(claude.served.link.code, "1"); // not given: the server said which it wants
    server.well.atomic(() => { server.well.root.board.title = "Changed"; });
    assert.equal((await claude.call("liquefy_object", { path: "board" })).fields.title, "Changed");
    server.fountain.setCode("2");
    assert.equal((await claude.call("liquefy_object", { path: "board" })).fields.title, "Changed");
    assert.equal(claude.served.link.code, "2");
    const session = await claude.call("liquefy_session");
    assert.equal(session.user.name, "admin");
    assert.equal(session.mayInspect, true);
    assert.equal(session.code, "2");
    assert.ok(session.methods.includes("inspectObject"));
  });

  it("pages through an index, with its keys", async function () {
    const claude = connect();
    const first = await claude.call("liquefy_index", { path: "cardsByText", limit: 2 });
    assert.equal(first.class, "InspectedCardsByText");
    assert.deepEqual(first.members.map((member) => member.key), ["one", "three"]);
    assert.equal(first.members[0].class, "InspectedCard");
    assert.equal(first.more, true);
    const second = await claude.call("liquefy_index", { id: first.id, limit: 2, pageAfter: first.next, fields: true });
    assert.deepEqual(second.members.map((member) => member.key), ["two"]);
    assert.deepEqual(second.members[0].fields, { text: "two", done: false });
    assert.equal(second.more, false);
    assert.equal(second.next, null);
    const from = await claude.call("liquefy_index", { path: "cardsByText", from: "three" });
    assert.deepEqual(from.members.map((member) => member.key), ["three", "two"]);
    const back = await claude.call("liquefy_index", { path: "cardsByText", reverse: true, limit: 1 });
    assert.deepEqual(back.members.map((member) => member.key), ["two"]);
    await assert.rejects(() => claude.call("liquefy_index", { path: "board" }), /not an index/);
    await assert.rejects(() => claude.call("liquefy_index", { path: "cardsByText", pageAfter: { nothing: 1 } }), /range cannot have pageAfter/);
    await until(() => subscriptions() === 0, "the subscriptions to be let go");
  });

  it("gives the stored record, what keeps an object, the classes, the status, the users and a validation", async function () {
    const claude = connect();
    const boardId = model.identityOf(server.well.root.board);
    const cardId = model.identityOf(server.well.root.board.cards[0]);

    const record = await claude.call("liquefy_record", { id: boardId });
    assert.equal(record.class, "InspectedBoard");
    assert.equal(record.record.title, "Ours");
    assert.equal((await claude.call("liquefy_record", { id: "no-such-id" })).record, null);

    const why = await claude.call("liquefy_why_alive", { id: cardId });
    assert.equal(why.kept, true);
    assert.equal(why.path[0].id, "root");
    assert.equal(why.path[why.path.length - 1].id, cardId);

    const classes = await claude.call("liquefy_classes");
    const board = classes.classes.find((each) => each.name === "InspectedBoard");
    assert.deepEqual(board, { name: "InspectedBoard", extends: "Synchronized", kind: "stored", version: board.version, fields: ["title", "cards", "settings"] });
    assert.equal(classes.classes.find((each) => each.name === "InspectedCardsByText").kind, "index");
    assert.ok(!classes.classes.some((each) => each.name.startsWith("Fountain.")));
    assert.ok((await claude.call("liquefy_classes", { all: true })).classes.some((each) => each.name === "Fountain.User"));
    const one = await claude.call("liquefy_classes", { name: "InspectedCard", source: true, references: true });
    assert.ok(one.class.members.includes("canWrite()"));
    assert.match(one.class.source, /class Card extends Synchronized/);
    assert.ok(one.references.some((edge) => edge.startsWith("InspectedBoard.cards[] → InspectedCard (3)")), one.references.join("; "));
    assert.ok(one.references.every((edge) => edge.includes("InspectedCard")));
    await assert.rejects(() => claude.call("liquefy_classes", { name: "Nothing" }), /No class "Nothing" is registered/);

    const status = await claude.call("liquefy_status");
    assert.equal(typeof(status.aquifer.lastCommit), "number");
    assert.equal(typeof(status.deepwell.inMemory === undefined ? 0 : status.deepwell.inMemory), "number");
    assert.equal(status.fountain.code, "1");

    const users = await claude.call("liquefy_users", { limit: 2 });
    assert.deepEqual(users.users.map((user) => user.signInName), ["admin", "ann"]);
    assert.ok(!JSON.stringify(users).includes(PASSWORD));
    assert.deepEqual((await claude.call("liquefy_users", { after: users.next })).users.map((user) => user.signInName), ["ben"]);

    const report = await claude.call("liquefy_validate");
    assert.equal(report.state, "done");
    assert.equal(report.ok, true, JSON.stringify(report.findings));
    await until(() => subscriptions() === 0, "the subscriptions to be let go");
    assert.deepEqual(claude.logged, []);

    // Closed, it has signed out: no token of its sign-in is left in the application.
    const tokens = () => [...server.fountain.superUser.account.tokens].length;
    assert.equal(tokens(), 1);
    await claude.close();
    agents = [];
    assert.equal(tokens(), 0);
  });

  it("is what its user may do: one who may not inspect is told so, and a wrong password too", async function () {
    const ben = connect({ user: "ben" });
    await assert.rejects(() => ben.call("liquefy_object"), /may not inspect/);
    // Ben's own session is still his to read.
    const session = await ben.call("liquefy_session");
    assert.equal(session.mayInspect, false);
    assert.equal(session.session.fields.home.class, "InspectedBoard");
    const wrong = connect({ password: "not it" });
    await assert.rejects(() => wrong.call("liquefy_object"), /did not sign in "admin"/);
    const nobody = connect({ user: null, password: null });
    await assert.rejects(() => nobody.call("liquefy_object"), /give a user and a password/);
  });

  it("calls one tool from the command line, and prints its answer", async function () {
    const run = async (...argv) => {
      const out = [];
      const err = [];
      const code = await runCli(["--url", "ws://127.0.0.1:" + server.port + "/fountain", ...argv], { user: "admin" },
        { env: { LIQUEFY_PASSWORD: PASSWORD }, out: { write: (text) => out.push(text) }, err: { write: (text) => err.push(text) } });
      return { code, out: out.join(""), err: err.join("") };
    };
    const board = await run("liquefy_object", "path=board", "depth=1");
    assert.equal(board.code, 0, board.err);
    assert.deepEqual(JSON.parse(board.out).fields.cards.map((card) => card.fields.text), ["one", "two", "three"]);
    const page = await run("index", "{\"path\":\"cardsByText\",\"limit\":1}"); // without the prefix, and as JSON
    assert.deepEqual(JSON.parse(page.out).members.map((member) => member.key), ["one"]);
    const listed = await run("tools");
    assert.match(listed.out, /liquefy_object \[id=\] \[path=\]/);
    const wrong = await run("liquefy_object", "path=nothing");
    assert.equal(wrong.code, 1);
    assert.match(wrong.err, /root has no "nothing"/);
    assert.equal((await run("liquefy_nothing")).code, 1);
    assert.equal((await runCli([], {}, { env: {}, err: { write() {} } })), 1); // no address: the usage
    assert.deepEqual(argumentsOf(["id=12", "limit=5", "fields=true", "from=a b"]), { id: "12", limit: 5, fields: true, from: "a b" });
    assert.throws(() => argumentsOf(["board"]), /name=value/);
    // Each run signed out when it ended.
    assert.equal([...server.fountain.superUser.account.tokens].length, 0);
  });

  it("offers the tools that write only when asked to", async function () {
    const reader = connect();
    assert.ok(!(await reader.request("tools/list")).result.tools.some((tool) => /write|call/.test(tool.name)));
    assert.equal((await reader.request("tools/call", { name: "liquefy_write", arguments: { path: "board", field: "title", value: "No" } })).error.code, -32602);
    assert.match((await reader.request("initialize", {})).result.instructions, /They change nothing/);
    assert.equal((await reader.call("liquefy_session")).writeTools, false);
    assert.equal(server.well.root.board.title, "Ours");

    const writer = connect({ write: true });
    const { tools } = (await writer.request("tools/list")).result;
    assert.deepEqual(tools.slice(-2).map((tool) => [tool.name, tool.annotations.readOnlyHint]), [["liquefy_write", false], ["liquefy_call", false]]);
    assert.equal(tools.filter((tool) => !tool.annotations.readOnlyHint).length, 2);
    const instructions = (await writer.request("initialize", {})).result.instructions;
    assert.match(instructions, /liquefy_write writes a field/);
    assert.doesNotMatch(instructions, /They change nothing/);
    assert.equal((await writer.call("liquefy_session")).writeTools, true);
  });

  it("calls the methods the application says only read, without --write, and no other", async function () {
    // Offered to a reader, as a tool that reads, with the methods it may call
    const reader = connect({ user: "ann" });
    const { tools } = (await reader.request("tools/list")).result;
    const ask = tools.find((tool) => tool.name === "liquefy_ask");
    assert.ok(ask);
    assert.equal(ask.annotations.readOnlyHint, true);
    const session = await reader.call("liquefy_session");
    assert.deepEqual([session.readingMethods, session.mayEdit, session.writeTools], [["countCards"], false, false]);
    // Called, with its arguments: what it returned
    assert.deepEqual(await reader.call("liquefy_ask", { method: "countCards" }), { method: "countCards", returned: 3 });
    assert.equal((await reader.call("liquefy_ask", { method: "countCards", arguments: ["t"] })).returned, 2);
    // Any other method is refused, as is one there is not; a refusal of the method's own is said
    await assert.rejects(() => reader.call("liquefy_ask", { method: "createUser", arguments: [{ name: "eve", password: PASSWORD }] }), /does not say that "createUser" only reads\. The methods it says only read: countCards/);
    await assert.rejects(() => reader.call("liquefy_ask", { method: "nothing" }), /no remote method "nothing"/);
    const ben = connect({ user: "ben" });
    await assert.rejects(() => ben.call("liquefy_ask", { method: "countCards" }), /Only who may inspect counts the cards/);
  });

  it("writes a field, a part and an array, and says what the server refused", async function () {
    const claude = connect({ write: true });
    const board = server.well.root.board;
    const boardId = model.identityOf(board);
    const ids = board.cards.map((card) => model.identityOf(card));

    // A field of an object, by a path: applied on the server when the tool has answered.
    const title = await claude.call("liquefy_write", { path: "board", field: "title", value: "Theirs" });
    assert.deepEqual(title, { at: "root.board", id: boardId, class: "InspectedBoard", field: "title", was: "Ours", written: true, now: "Theirs" });
    assert.equal(board.title, "Theirs");
    // The same again writes nothing.
    assert.equal((await claude.call("liquefy_write", { id: boardId, field: "title", value: "Theirs" })).written, false);

    // A field of a part, a new field, a date, a frozen plain value and a new part.
    await claude.call("liquefy_write", { path: "board.settings", field: "colour", value: "blue" });
    assert.equal(board.settings.colour, "blue");
    await claude.call("liquefy_write", { path: "board", field: "due", value: { $date: "2027-01-02T03:04:05Z" } });
    assert.equal(board.due.toISOString(), "2027-01-02T03:04:05.000Z");
    await claude.call("liquefy_write", { path: "board", field: "size", value: { width: 3, rows: [1, 2] } });
    assert.deepEqual(board.size, { width: 3, rows: [1, 2] });
    assert.ok(Object.isFrozen(board.size) && !model.isSynchronized(board.size));
    const part = await claude.call("liquefy_write", { path: "board", field: "labels", value: { $part: ["red"] } });
    assert.deepEqual(part.now, ["red"]);
    assert.ok(model.isSynchronized(board.labels));
    assert.equal((await claude.call("liquefy_write", { path: "board.labels", value: "green" })).length, 2); // at the end
    await claude.call("liquefy_write", { path: "board.labels", field: 0, value: "first", insert: true });
    await claude.call("liquefy_write", { path: "board.labels", field: 1, value: "crimson" });
    assert.deepEqual([...board.labels], ["first", "crimson", "green"]);

    // An element taken out, which deletes nothing; and a reference put in, by its identity.
    const removed = await claude.call("liquefy_write", { path: "board.cards", field: 0, remove: true });
    assert.deepEqual(removed.was, { $ref: ids[0], class: "InspectedCard" });
    assert.equal(removed.removed, true);
    assert.match(removed.note, /liquefy_why_alive/);
    assert.deepEqual(board.cards.map((card) => model.identityOf(card)), [ids[1], ids[2]]);
    await claude.call("liquefy_write", { path: "board", field: "first", value: { $ref: ids[2] } });
    assert.equal(board.first, board.cards[1]);
    await claude.call("liquefy_write", { path: "board", field: "first", remove: true });
    assert.equal("first" in board, false);
    await claude.call("liquefy_write", { path: "board", field: "due", value: null });
    assert.equal(board.due, null);

    // What cannot be: said before anything is sent.
    await assert.rejects(() => claude.call("liquefy_write", { path: "board", field: "title" }), /either a `value` to set, or `remove`/);
    await assert.rejects(() => claude.call("liquefy_write", { path: "board", field: "title", value: "x", remove: true }), /either a/);
    await assert.rejects(() => claude.call("liquefy_write", { path: "board", value: "x" }), /name of the field/);
    await assert.rejects(() => claude.call("liquefy_write", { path: "board", field: "nothing", remove: true }), /has no "nothing"/);
    await assert.rejects(() => claude.call("liquefy_write", { path: "board.title", field: "x", value: 1 }), /not an object or an array/);
    await assert.rejects(() => claude.call("liquefy_write", { path: "board.cards", field: 9, value: 1 }), /array of 2/);
    await assert.rejects(() => claude.call("liquefy_write", { path: "board", field: "first", value: { $ref: "no-such-id" } }), /no object no-such-id to refer to/);
    await assert.rejects(() => claude.call("liquefy_write", { path: "board", field: "due", value: { $date: "then" } }), /not a date/);

    // What the server refuses: the reason, and nothing changed, here or there.
    const statusId = (await claude.call("liquefy_call", { method: "inspectStatus" })).returned.$ref;
    await assert.rejects(() => claude.call("liquefy_write", { path: "board", field: "status", value: { $ref: statusId } }), /server refused the write \(value/);
    assert.equal("status" in board, false);
    assert.equal("status" in (await claude.call("liquefy_object", { path: "board" })).fields, false);
    assert.equal(board.title, "Theirs");

    await until(() => subscriptions() === 0, "the subscriptions to be let go");
    assert.deepEqual(claude.logged, []);
  });

  it("calls a session method, with references and values, and gives what it returned or why it failed", async function () {
    const claude = connect({ write: true });
    const made = await claude.call("liquefy_call", { method: "createUser", arguments: [{ name: "dan", password: PASSWORD }] });
    assert.equal(made.method, "createUser");
    assert.equal(made.returned.class, "Fountain.User");
    assert.ok((await claude.call("liquefy_users")).users.some((user) => user.signInName === "dan"));
    // What it returned is an object the tools read.
    assert.equal((await claude.call("liquefy_object", { id: made.returned.$ref })).class, "Fountain.User");
    // A reference as an argument; and a value returned.
    const index = await claude.call("liquefy_call", { method: "inspectIndex", arguments: [{ $ref: model.identityOf(server.well.root.cardsByText) }, 2] });
    assert.equal(typeof(index.returned.$ref), "string");
    assert.deepEqual(await claude.call("liquefy_call", { method: "mayInspect" }), { method: "mayInspect", returned: true });

    // The method's own refusal, a method that is not there, and the tools' own sign-in.
    await assert.rejects(() => claude.call("liquefy_call", { method: "inspectObject", arguments: [7] }), /inspectObject\(\) failed: .*identity/);
    await assert.rejects(() => claude.call("liquefy_call", { method: "nothing" }), /no remote method "nothing"\. Its methods: .*inspectRoot/);
    await assert.rejects(() => claude.call("liquefy_call", { method: "signOut" }), /own sign-in/);
    await assert.rejects(() => claude.call("liquefy_call", { method: "mayInspect", arguments: "no" }), /is an array/);
    assert.equal((await claude.call("liquefy_session")).user.name, "admin");
    await until(() => subscriptions() === 0, "the subscriptions to be let go");
  });

  it("writes nothing for a session that may look and not edit", async function () {
    const ann = connect({ user: "ann", write: true });
    assert.equal((await ann.call("liquefy_object", { path: "board" })).fields.title, "Ours");
    await assert.rejects(() => ann.call("liquefy_write", { path: "board", field: "title", value: "Hers" }), /may look and not change/);
    await assert.rejects(() => ann.call("liquefy_call", { method: "mayInspect" }), /may look and not change/);
    assert.equal(server.well.root.board.title, "Ours");
  });

  it("writes from the command line only with --write", async function () {
    const run = async (...argv) => {
      const out = [];
      const err = [];
      const code = await runCli(["--url", "ws://127.0.0.1:" + server.port + "/fountain", ...argv], { user: "admin", password: PASSWORD },
        { env: {}, out: { write: (text) => out.push(text) }, err: { write: (text) => err.push(text) } });
      return { code, out: out.join(""), err: err.join("") };
    };
    const without = await run("liquefy_write", "path=board", "field=title", "value=No");
    assert.equal(without.code, 1);
    assert.match(without.err, /No tool "liquefy_write"/);
    assert.match((await run("tools")).out, /With --write there are also liquefy_write and liquefy_call/);
    assert.equal(server.well.root.board.title, "Ours");
    const written = await run("--write", "write", "path=board", "field=title", "value=Yes");
    assert.equal(written.code, 0, written.err);
    assert.equal(JSON.parse(written.out).now, "Yes");
    assert.equal(server.well.root.board.title, "Yes");
    assert.match((await run("--write", "tools")).out, /liquefy_call \[method=\] \[arguments=\]/);
  });

  it("gives its token on the upgrade too, to a server that lets in only who is signed in", async function () {
    // An application whose accept() lets an upgrade in by its Authorization header alone, as a
    // page's by its session cookie (Fountain's WS8)
    await server.close();
    const bearer = (request) => /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1] ?? null;
    server = await startServer({ accept: (request, fountain) => fountain.userOfToken(bearer(request)) ? true : { status: 401, reason: "Sign in first." } });
    const { fountain } = server;
    const token = fountain.signInAs(fountain.createSession(), fountain.superUser);
    const claude = connect({ user: null, password: null, token });
    assert.equal((await claude.call("liquefy_session")).user.name, "admin");
    assert.equal((await claude.call("liquefy_object", { path: "board" })).fields.title, "Ours");
    // Without one, it is refused before its hello
    const stranger = connect({ timeout: 500 });
    await assert.rejects(() => stranger.call("liquefy_object"), /Could not connect/);
  });

  it("says that the server is not there", async function () {
    const claude = connect({ url: "ws://127.0.0.1:1/fountain", timeout: 300 });
    await assert.rejects(() => claude.call("liquefy_object"), /is the application's server running/);
  });
});
