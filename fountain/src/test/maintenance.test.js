import assert from "assert";
import { Synchronized, synchronized, registerClasses, model } from "@liquefy/deepwell";
import { Session, Job } from "../index.js";
import { createClientStore } from "../client/store.js";
import { server, link, pump } from "./harness.js";

// Maintenance (documents/maintenance.md): what clients see, their messages held and taken up in
// order, jobs wound down, background work stopped, and the full validation that uses it.

class Note extends Synchronized {
  constructor(text) {
    super();
    this.text = text;
  }
}
class Notes extends Synchronized {
  constructor() {
    super();
    this.items = synchronized([]);
  }
}
registerClasses({ MaintainedNote: Note, MaintainedNotes: Notes });

class NotesSession extends Session {
  signedIn() { this.notes = this.fountain.well.root.notes || null; }
}
const selectors = { notes: { MaintainedNotes: (notes, selection) => selection.add(...notes.items) } };

function clientStore() {
  const store = createClientStore();
  class ClientNote extends store.Synchronized {}
  class ClientNotes extends store.Synchronized {}
  store.registerClasses({ MaintainedNote: ClientNote, MaintainedNotes: ClientNotes });
  return store;
}

const opened = [];
afterEach(() => {
  while (opened.length) {
    const { well, fountain } = opened.pop();
    fountain.close();
    well.close();
  }
});

function started(options = {}) {
  const world = server({ Session: NotesSession, selectors, ...options });
  opened.push(world);
  const { fountain, well } = world;
  const admin = fountain.sessionFor(fountain.superUser);
  fountain.call(admin, "createUser", [{ name: "alice", password: "a" }]);
  well.atomic(() => {
    well.root.notes = new Notes();
    well.root.notes.items.push(new Note("first"));
  });
  return world;
}

async function member(world, name, password) {
  const store = clientStore();
  const channel = link(world, store);
  pump([channel]);
  const signedIn = store.session.signIn(name, password);
  pump([channel]);
  store.token = await signedIn;
  store.subscribe(store.session.notes, "notes");
  pump([channel]);
  return { store, channel, note: store.session.notes.items[0] };
}

const waitFor = async (condition, what, ms = 4000) => {
  const until = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > until) throw new Error("Timed out waiting for " + what + ".");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

describe("maintenance (maintenance.md)", function () {
  this.timeout(20000);

  it("is shown to every client on the system object, which their connection refers to (M4)", async function () {
    const world = started();
    const alice = await member(world, "alice", "a");
    assert.equal(alice.store.system.state, "running");
    assert.equal(alice.store.system.reason, null);

    await world.fountain.enterMaintenance({ reason: "validating", by: "the super user" });
    pump([alice.channel]);
    assert.equal(alice.store.system.state, "maintenance");
    assert.equal(alice.store.system.reason, "validating");
    assert.equal(alice.store.system.by, "the super user");
    assert.ok(alice.store.system.since > 0);
    world.fountain.updateSystem({ phase: "store", progress: 0.5 });
    pump([alice.channel]);
    assert.equal(alice.store.system.phase, "store");
    assert.equal(alice.store.system.progress, 0.5);

    world.fountain.leaveMaintenance();
    pump([alice.channel]);
    assert.equal(alice.store.system.state, "running");
    assert.equal(alice.store.system.progress, null);
    assert.equal(alice.store.maintenance, null);
    // One system object for every connection, and a client cannot write it.
    const bob = await member(world, "alice", "a");
    assert.equal(model.identityOf(world.fountain.system), alice.store.model.identityOf(alice.store.system));
    assert.equal(bob.store.model.identityOf(bob.store.system), alice.store.model.identityOf(alice.store.system));
  });

  it("holds clients' messages in order, answers their pings, and takes them up after (M1)", async function () {
    const world = started();
    const alice = await member(world, "alice", "a");
    const stored = world.well.root.notes.items[0];
    await world.fountain.enterMaintenance();
    pump([alice.channel]);

    alice.store.world.transaction(() => { alice.note.text = "one"; });
    alice.store.world.transaction(() => { alice.note.text = "two"; });
    const called = alice.store.session.signIn("alice", "a");
    pump([alice.channel]);
    assert.equal(stored.text, "first", "nothing taken up");
    assert.equal(world.fountain.heldConnections.size, 1);
    // A ping is answered: the client does not take the connection as lost.
    const sent = [];
    const transmit = alice.channel.connection.transmit;
    alice.channel.connection.transmit = (message) => { sent.push(message.type); transmit(message); };
    alice.channel.toServer.push({ type: "ping" });
    pump([alice.channel]);
    assert.deepEqual(sent, ["pong"]);
    assert.equal(stored.text, "first");
    // A connection made meanwhile waits too, from its hello.
    const late = clientStore();
    const lateChannel = link(world, late);
    pump([lateChannel]);
    assert.equal(late.session, null, "not welcomed while in maintenance");

    world.fountain.leaveMaintenance();
    pump([alice.channel, lateChannel]);
    assert.equal(stored.text, "two", "taken up in order");
    assert.equal(typeof(await called), "string");
    assert.notEqual(late.session, null);
    assert.equal(world.fountain.heldConnections.size, 0);
  });

  it("holds them in order with the scheduler too, which takes them up in its turns (M1)", async function () {
    const world = started({ schedule: {} });
    const settle = async (channels) => {
      for (let i = 0; i < 20; i++) {
        pump(channels);
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
    };
    const alice = await member(world, "alice", "a");
    await settle([alice.channel]);
    const stored = world.well.root.notes.items[0];
    await world.fountain.enterMaintenance();
    for (const text of ["a", "b", "c"]) alice.store.world.transaction(() => { alice.note.text = text; });
    await settle([alice.channel]);
    assert.equal(stored.text, "first");
    world.fountain.leaveMaintenance();
    for (const text of ["d", "e"]) alice.store.world.transaction(() => { alice.note.text = text; });
    await settle([alice.channel]);
    assert.equal(stored.text, "e", "those held first, then those that came after");
  });

  it("takes up the messages of the session that started it (M1)", async function () {
    const world = started();
    const alice = await member(world, "alice", "a");
    const admin = await member(world, "admin", "secret");
    await world.fountain.enterMaintenance({ session: admin.channel.connection.view.session });
    admin.store.world.transaction(() => { admin.note.text = "the admin's"; });
    alice.store.world.transaction(() => { alice.note.text = "alice's"; });
    pump([admin.channel, alice.channel]);
    assert.equal(world.well.root.notes.items[0].text, "the admin's");
    // Each client can tell whether it is the one that is heard.
    assert.equal(admin.store.maintenance.mine, true);
    assert.equal(alice.store.maintenance.mine, false);
    assert.equal(alice.store.maintenance.reason, "maintenance");
    world.fountain.leaveMaintenance();
    pump([admin.channel, alice.channel]);
    assert.equal(world.well.root.notes.items[0].text, "alice's");
  });

  it("starts no job, and stops those that run past the grace, queued again (M2)", async function () {
    const world = started();
    const { fountain, well } = world;
    const runs = { quick: 0, long: 0 };
    fountain.startJobs({
      handlers: {
        quick: async () => { runs.quick++; await new Promise((resolve) => setTimeout(resolve, 10)); },
        long: (job, { signal }) => { runs.long++; return new Promise((resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })); },
      },
    });
    const long = well.atomic(() => fountain.enqueue(new Job("long")));
    const quick = well.atomic(() => fountain.enqueue(new Job("quick")));
    await waitFor(() => long.state === "running" && quick.state === "running", "both to run");

    const entered = fountain.enterMaintenance({ grace: 100 });
    const later = well.atomic(() => fountain.enqueue(new Job("quick")));
    await entered;
    assert.equal(quick.state, "done", "finished within the grace");
    assert.equal(long.state, "queued", "stopped, and queued again");
    assert.equal(later.state, "queued", "not started in maintenance");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(later.state, "queued");
    assert.equal(runs.long, 1);

    fountain.leaveMaintenance();
    await waitFor(() => later.state === "done" && long.state === "running", "jobs to run again");
    assert.equal(runs.long, 2);
    fountain.cancelJob(long);
  });

  it("does no background work, whoever started it drives the collector (M3)", async function () {
    const world = started();
    const { fountain, well } = world;
    const work = fountain.startWork({ idle: 10 });
    await work.settled();
    await fountain.enterMaintenance();
    const steps = work.stats().steps;
    well.atomic(() => { well.root.notes.items.splice(0, 1); }); // garbage for the collector
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(work.stats().steps, steps, "no step in maintenance");
    fountain.leaveMaintenance();
    await work.settled();
    assert.ok(work.stats().steps > steps);
  });

  it("is entered once at a time, and left once", async function () {
    const world = started();
    const { fountain } = world;
    await fountain.enterMaintenance();
    await assert.rejects(() => fountain.enterMaintenance(), /in maintenance already/);
    fountain.leaveMaintenance();
    fountain.leaveMaintenance(); // nothing: it is not on
  });
});

describe("the full validation (fountain.validate({ full: true }))", function () {
  this.timeout(20000);

  it("validates in maintenance, settled, and leaves it when done", async function () {
    const world = started();
    const alice = await member(world, "alice", "a");
    const seen = [];
    const report = await world.fountain.validate({
      full: true,
      by: "the super user",
      onProgress: (phase) => {
        seen.push([phase, world.fountain.maintenance !== null, world.fountain.system.phase]);
        pump([alice.channel]);
        if (phase === "store") assert.equal(alice.store.system.state, "maintenance");
      },
    });
    assert.deepEqual(report.findings, []);
    assert.equal(report.ok, true);
    assert.equal(report.full, true);
    assert.equal(report.settled, true);
    assert.equal(report.stopped, false);
    assert.deepEqual(seen.map(([phase]) => phase), ["winding down jobs", "settling", "store", "fountain", "selections"]);
    assert.ok(seen.slice(1).every(([, inMaintenance]) => inMaintenance));
    assert.equal(world.fountain.maintenance, null);
    pump([alice.channel]);
    assert.equal(alice.store.system.state, "running");
  });

  it("stops when its signal aborts, and leaves maintenance all the same", async function () {
    const world = started();
    const controller = new AbortController();
    const report = await world.fountain.validate({ full: true, signal: controller.signal, onProgress: (phase) => { if (phase === "store") controller.abort(); } });
    assert.equal(report.stopped, true);
    assert.equal(report.ok, false);
    assert.equal(world.fountain.maintenance, null);
    assert.equal(world.fountain.system.state, "running");
  });
});
