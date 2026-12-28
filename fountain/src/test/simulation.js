// A simulation of the whole stack: a Fountain on Deepwell on Aquifer, with client stores on
// channels that lose, delay and interleave messages, a server that restarts, and the collector
// working between everything, in small steps. Each run follows a seed, so that a failure can be
// repeated exactly.
//
//   simulate({ seed, steps, lmdb, gradual })   in the tests (simulation.test.js)
//   node tools/simulate.js --seeds 1-500       a sweep, from the fountain directory
//
// The model is a tree of folders holding notes and folders. Notes link to other notes, anywhere,
// in cycles too; a folder can be moved into one of its own descendants, which cuts a cycle loose.
// A note may be private, and may belong to one user, whom alone it lets write it. Folders the
// server makes own a claimed directory each (Deepwell's files.claim), from a few names, so that
// paths are claimed again while their old objects are being collected.
//
// What it checks, whenever every message has been delivered:
//   - every client holds exactly what the server says it should, record for record (protocol P1);
//   - no client holds a note it may not read;
//   - no write the server should have refused is in the store;
//   - nothing reachable is missing, and the collector's metadata is consistent.
// And at the end, once the collector is idle and the directories are released:
//   - what is stored is exactly what is reachable: nothing leaked, nothing lost;
//   - the directories on disk are exactly those of the Directory objects that are stored.

import assert from "assert";
import { mkdtempSync, rmSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { MemoryStore, checkIntegrity, reachableFromRoot } from "@liquefy/aquifer";
import { LmdbStore } from "@liquefy/aquifer/lmdb";
import { transaction, Synchronized, synchronized, registerClasses, model } from "@liquefy/deepwell";
import { fileRoot, Directory } from "@liquefy/deepwell/files";
import { Session } from "../index.js";
import { createClientStore } from "../client/store.js";
import { server, link, cut, random } from "./harness.js";

// The server's classes.
class SimFolder extends Synchronized {
  constructor(name) {
    super();
    this.name = name;
    this.items = synchronized([]);
    this.work = null; // a Directory, for folders the server made
  }
  canWrite(user) { return user !== null; }
}
class SimNote extends Synchronized {
  constructor(ownerName, text) {
    super();
    this.ownerName = ownerName; // null: anyone may write it
    this.text = text;
    this.isPublic = true;
    this.link = null;
  }
  canRead(user) { return this.isPublic || this.ownerName === null || (user !== null && user.name === this.ownerName); }
  canWrite(user) { return user !== null && (this.ownerName === null || user.name === this.ownerName); }
}
registerClasses({ SimFolder, SimNote });

class SimSession extends Session {
  signedIn() { this.home = this.fountain.well.root.top || null; }
}
// A folder's subscription takes in everything under it, and the notes its notes link to.
const selectors = {
  tree: {
    SimFolder: (folder, selection) => selection.add(...folder.items),
    SimNote: (note, selection) => { if (note.link) selection.add(note.link); },
  },
};

/** A client store with the same classes, in a world of its own. */
function clientStore() {
  const store = createClientStore();
  class ClientFolder extends store.Synchronized {
    constructor(name) {
      super();
      this.name = name;
      this.items = store.synchronized([]);
      this.work = null;
    }
  }
  class ClientNote extends store.Synchronized {
    constructor(ownerName, text) {
      super();
      this.ownerName = ownerName;
      this.text = text;
      this.isPublic = true;
      this.link = null;
    }
  }
  store.registerClasses({ SimFolder: ClientFolder, SimNote: ClientNote });
  store.Folder = ClientFolder;
  store.Note = ClientNote;
  return store;
}

const NAMES = ["a", "b", "c"]; // the few directory names, so that paths are claimed again

/**
 * Runs one simulation. Throws an AssertionError that names the seed and the step if a check
 * fails; returns what it did otherwise.
 */
export async function simulate({ seed, steps = 200, lmdb = false, gradual = false, log = () => {} }) {
  const next = random(seed);
  const pick = (list) => (list.length === 0 ? null : list[Math.floor(next() * list.length)]);
  const chance = (p) => next() < p;
  const temp = mkdtempSync(join(tmpdir(), "liquefy-simulation-"));
  const workRoot = join(temp, "work");
  const done = { seed, writes: 0, refusedWrites: 0, serverWrites: 0, cuts: 0, restarts: 0, collectorSteps: 0, releases: 0, resubscribes: 0, checks: 0, moves: 0, cycles: 0, claims: 0 };
  let where = "setup";
  // The last actions, named in a failure, so that it can be understood without a debugger.
  const history = [];
  const did = (action) => {
    history.push(`${where}: ${action}`);
    if (history.length > 14) history.shift();
  };
  const fail = (message) => {
    throw new assert.AssertionError({ message: `seed ${seed}, ${where}: ${message}\n  The last actions:\n    ${history.join("\n    ")}` });
  };
  const check = (condition, message) => { if (!condition) fail(typeof(message) === "function" ? message() : message); };

  let world = null;
  let files = null;
  const newStore = () => (lmdb ? new LmdbStore(join(temp, "db"), { noSync: true }) : new MemoryStore());
  const start = (store, first) => {
    const options = { store, Session: SimSession, selectors, ...(gradual ? { gradual: { threshold: 0, batch: 1, select: 2 } } : {}) };
    if (!first) options.superUser = undefined;
    world = server(options);
    files = fileRoot(world.well, workRoot);
    // The server's turns that send announced records and grow selections are the simulation's
    // to take (settle), not timers': a timer could fire while a release is awaited, or not,
    // and a seed would not repeat its run.
    const fountain = world.fountain;
    const sendUnsent = fountain.sendUnsent.bind(fountain);
    fountain.scheduleUnsent = (state) => { fountain.unsentViews.add(state); };
    fountain.sendUnsent = () => {
      sendUnsent();
      if (fountain.unsentTimer !== null) clearTimeout(fountain.unsentTimer);
      fountain.unsentTimer = null;
    };
    world.well.scheduleGrowth = () => {};
  };
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    world.fountain.close();
    world.well.close();
    if (lmdb) await world.store.close();
  };

  try {
    start(newStore(), true);
    stopped = false;
    const { fountain, well } = world;
    const admin = fountain.sessionFor(fountain.superUser);
    fountain.call(admin, "createUser", [{ name: "alice", password: "a" }]);
    fountain.call(admin, "createUser", [{ name: "bob", password: "b" }]);
    transaction(() => { well.root.top = new SimFolder("top"); });

    // Clients: alice twice, and bob.
    const members = [];
    const channels = [];
    // What each client was sent, the last messages, for a failure to show.
    const received = [[], [], []];
    const linked = (i) => link(world, members[i] ? members[i].store : pendingStore, (channel, message) => {
      received[i].push(`${where}: ${JSON.stringify(message)}`);
      if (received[i].length > 200) received[i].shift();
    });
    let pendingStore = null;
    const journal = [[], [], []]; // what each client received and sent, as delivered
    const forbidden = new Set(); // values written by a client that may not write them: never stored

    /** Delivers up to `count` messages, in order on each channel, in a random order between them. */
    const deliver = (count = Infinity) => {
      for (let n = 0; n < count; n++) {
        const ready = channels.filter((channel) => !channel.cut && (channel.toClient.length > 0 || channel.toServer.length > 0));
        if (ready.length === 0) return false;
        const channel = pick(ready);
        const toServer = channel.toServer.length > 0 && (channel.toClient.length === 0 || chance(0.5));
        const message = toServer ? channel.toServer.shift() : channel.toClient.shift();
        const i = channels.indexOf(channel);
        journal[i].push(`${where}: ${toServer ? "sends" : "receives"} ${JSON.stringify(message).slice(0, 400)}`);
        if (journal[i].length > 60) journal[i].shift();
        if (toServer) channel.connection.receive(message);
        else channel.client.receive(message);
      }
      return true;
    };
    /** Everything delivered, and every gradual selection finished. */
    const settle = () => {
      for (let round = 0; round < 10000; round++) {
        deliver();
        if (world.fountain.unsentViews.size === 0 && world.well.growing.size === 0) return;
        world.well.grow();
        world.fountain.sendUnsent();
      }
      fail("the selections never finished arriving");
    };

    for (const [name, password] of [["alice", "a"], ["bob", "b"], ["alice", "a"]]) {
      const store = clientStore();
      if (gradual) store.resumePart = 3; // what it holds is said in many messages, as with thousands of objects
      pendingStore = store;
      const channel = linked(members.length);
      channels.push(channel);
      settle();
      const signedIn = store.session.signIn(name, password);
      settle();
      store.token = await signedIn;
      store.subscribe(store.session.home, "tree");
      settle();
      members.push({ store, name });
    }
    const reconnect = (i) => {
      members[i].store.disconnected();
      channels[i] = linked(i);
    };

    // What a client may touch: what it holds, loaded.
    const loaded = (store, object) => {
      const meta = store.world.meta(object);
      return meta.sync ? meta.sync.loaded === "loaded" : store.model.identityOf(object) === undefined;
    };
    const heldOf = (store) => {
      const folders = [], notes = [];
      for (const id of store.held) {
        const object = store.objects.get(id);
        if (!object || !loaded(store, object)) continue;
        if (object instanceof store.Folder) folders.push(object);
        else if (object instanceof store.Note) notes.push(object);
      }
      return { folders, notes };
    };
    // Everything the server has under its top folder, and the notes linked from there.
    const serverObjects = () => {
      const folders = [], notes = [], seen = new Set();
      const visit = (object) => {
        if (!object || seen.has(object)) return;
        seen.add(object);
        if (object instanceof SimFolder) {
          folders.push(object);
          for (const item of object.items) visit(item);
        } else if (object instanceof SimNote) {
          notes.push(object);
          visit(object.link);
        }
      };
      visit(world.well.root.top);
      return { folders, notes };
    };
    const isInside = (folder, ancestor) => {
      // Whether `ancestor` is reached from `folder` through items, on the server.
      const stack = [ancestor], seen = new Set();
      while (stack.length) {
        const current = stack.pop();
        if (current === folder) return true;
        if (seen.has(current) || !(current instanceof SimFolder)) continue;
        seen.add(current);
        stack.push(...current.items);
      }
      return false;
    };

    /** A client writes, as an application does in a component. */
    const clientWrites = (i, step) => {
      const { store, name } = members[i];
      const id = (object) => (object ? store.model.identityOf(object) ?? "a new object" : "nothing");
      const { folders, notes } = heldOf(store);
      if (folders.length === 0) return;
      store.world.transaction(() => {
        const what = next();
        const folder = pick(folders);
        const note = pick(notes);
        if (what < 0.2) {
          folder.items.splice(Math.floor(next() * (folder.items.length + 1)), 0, new store.Note(chance(0.5) ? name : null, `new ${name} ${step}`));
          did(`store ${i} adds a note to ${id(folder)}`);
        } else if (what < 0.27) {
          folder.items.push(new store.Folder(`f${step}`));
          did(`store ${i} adds a folder to ${id(folder)}`);
        } else if (what < 0.37 && folder.items.length > 0) {
          const [removed] = folder.items.splice(Math.floor(next() * folder.items.length), 1);
          did(`store ${i} removes ${id(removed)} from ${id(folder)}`);
        } else if (what < 0.5 && folder.items.length > 0) {
          // Moves an item to another folder it holds, perhaps into the item itself, or under it.
          const at = Math.floor(next() * folder.items.length);
          const item = folder.items[at];
          const to = pick(folders);
          if (item !== undefined && loaded(store, item)) {
            folder.items.splice(at, 1);
            to.items.push(item);
            did(`store ${i} moves ${id(item)} from ${id(folder)} to ${id(to)}`);
            done.moves++;
          }
        } else if (what < 0.75 && note) {
          const value = `${name} ${step}`;
          if (note.ownerName !== null && note.ownerName !== name) {
            forbidden.add(value);
            done.refusedWrites++;
          }
          note.text = value;
          did(`store ${i} writes "${value}" into ${id(note)}`);
        } else if (what < 0.87 && note) {
          note.link = chance(0.8) ? pick(notes) : null;
          did(`store ${i} links ${id(note)} to ${id(note.link)}`);
        } else if (note && (note.ownerName === null || note.ownerName === name)) {
          note.isPublic = chance(0.6);
          did(`store ${i} makes ${id(note)} ${note.isPublic ? "public" : "private"}`);
        }
      });
      done.writes++;
    };

    /** The server writes, as a job does: anywhere, with the rights of the system. */
    const serverWrites = (step) => {
      const { folders, notes } = serverObjects();
      transaction(() => {
        const what = next();
        const folder = pick(folders);
        const note = pick(notes);
        if (what < 0.25) {
          folder.items.push(new SimNote(pick(["alice", "bob", null]), `server ${step}`));
        } else if (what < 0.45) {
          // A folder with a directory of its own, under its parent's if that has one.
          const made = new SimFolder(`s${step}`);
          const claimed = files.claim(folder.work, pick(NAMES));
          made.work = claimed;
          files.ensure(made.work);
          writeFileSync(join(files.pathOf(made.work), "marker"), String(step));
          folder.items.push(made);
          done.claims++;
        } else if (what < 0.6) {
          // Removes an item, often a folder with a directory, so that directories are released.
          const owners = folders.filter((each) => each.work !== null && each !== world.well.root.top);
          const owner = chance(0.6) ? pick(owners) : null;
          const from = owner ? folders.find((each) => [...each.items].includes(owner)) : folder;
          if (from && from.items.length > 0) from.items.splice(owner ? [...from.items].indexOf(owner) : Math.floor(next() * from.items.length), 1);
        } else if (what < 0.72 && folder.items.length > 0) {
          const at = Math.floor(next() * folder.items.length);
          const item = folder.items[at];
          // Now and then into the item itself, or a folder under it: a cycle, cut loose.
          const under = item instanceof SimFolder ? folders.filter((each) => isInside(each, item)) : [];
          const to = under.length > 0 && chance(0.3) ? pick(under) : pick(folders);
          folder.items.splice(at, 1);
          to.items.push(item);
          if (item instanceof SimFolder && isInside(to, item)) done.cycles++; // cut loose, in a cycle
          done.moves++;
        } else if (what < 0.85 && note) {
          note.text = `server ${step}`;
        } else if (note) {
          note.isPublic = chance(0.6);
        }
      });
      did("the server writes");
      done.serverWrites++;
    };

    /** What must hold whenever every message has been delivered. */
    const checkQuiet = () => {
      done.checks++;
      for (let i = 0; i < members.length; i++) {
        const { store, name } = members[i];
        const connection = channels[i].connection;
        const who = `store ${i} (${name})`;
        check(store.pending.length === 0, () => `${who} has ${store.pending.length} transactions unanswered`);
        check(store.errors.length === 0, () => `${who} has errors: ${store.errors.join("; ")}`);
        const view = world.fountain.clientView(connection);
        const mine = store.view();
        const missing = [...view.keys()].filter((id) => !mine.has(id));
        const extra = [...mine.keys()].filter((id) => !view.has(id));
        check(missing.length === 0 && extra.length === 0, () => `${who} holds what it should not (${extra.join(", ")}) or lacks what it should hold (${missing.join(", ")})`);
        for (const [id, record] of view) {
          try {
            assert.deepStrictEqual(mine.get(id), record);
          } catch {
            const about = received[i].filter((line) => line.includes(`"${id}"`)).slice(-8);
            fail(`${who} has ${id} as ${JSON.stringify(mine.get(id))}, the server as ${JSON.stringify(record)}\n  What it was sent of ${id}, last:\n    ${about.join("\n    ")}\n  What it received and sent, last:\n    ${journal[i].slice(-14).join("\n    ")}`);
          }
        }
        // Read rights, checked against the server's objects, apart from the server's own answer.
        for (const id of mine.keys()) {
          const object = world.well.objectFor(id);
          if (object instanceof SimNote) check(object.canRead({ name }), () => `${who} holds ${id}, a note it may not read`);
        }
      }
      for (const note of serverObjects().notes) check(!forbidden.has(note.text), () => `the store has "${note.text}", which the server should have refused`);
      try {
        reachableFromRoot(world.store);
      } catch (error) {
        fail("an object is lost: " + error.message);
      }
      const problems = checkIntegrity(world.store);
      check(problems.length === 0, () => "the collector's metadata: " + problems.slice(0, 5).join("; "));
    };

    for (let step = 0; step < steps; step++) {
      where = `step ${step}`;
      const choice = next();
      if (choice < 0.5) clientWrites(Math.floor(next() * members.length), step);
      else if (choice < 0.7) serverWrites(step);
      else if (choice < 0.78) {
        // Subscribes again, perhaps to a folder further down, perhaps to the top.
        const { store } = pick(members);
        if (store.open && store.session && store.session.home) {
          for (const subscription of [...store.subscriptions.values()]) subscription.release();
          const { folders } = heldOf(store);
          const target = chance(0.5) ? store.session.home : (pick(folders.filter((folder) => store.model.identityOf(folder) !== undefined)) || store.session.home);
          store.subscribe(target, "tree");
          did(`a store subscribes again, to ${store.model.identityOf(target)}`);
          done.resubscribes++;
        }
      } else if (choice < 0.9) {
        const i = Math.floor(next() * members.length);
        journal[i].push(`${where}: cut, with ${channels[i].toClient.length} messages to it and ${channels[i].toServer.length} from it lost`);
        cut(channels[i]);
        did(`store ${i}'s channel is cut`);
        done.cuts++;
        if (chance(0.5)) deliver(Math.floor(next() * 20));
        reconnect(i);
      } else if (choice < 0.95) {
        settle();
        for (const channel of channels) cut(channel);
        const store = world.store;
        await stop();
        start(lmdb ? newStore() : store, false);
        stopped = false;
        members.forEach((member, i) => reconnect(i));
        did("the server restarts");
        done.restarts++;
      } else {
        done.releases += await world.well.releaseAll();
      }
      // The collector, a few steps at a time, between everything else.
      if (chance(0.6)) done.collectorSteps += world.well.work(1 + Math.floor(next() * 8), { flush: chance(0.3) }).steps;
      if (gradual && chance(0.5)) {
        if (chance(0.5)) world.well.grow();
        world.fountain.sendUnsent();
      }
      // Messages stay in flight, some delivered, while the application goes on.
      if (chance(0.4)) {
        deliver(Math.floor(next() * 10));
        continue;
      }
      settle();
      checkQuiet();
    }

    // The end: everything delivered, the collector idle, the directories released.
    where = "the end";
    settle();
    checkQuiet();
    // What the inspector's validation does: the collector brought to idle, the releases done, and
    // then every layer's checks, among them that nothing leaked and nothing is lost, and that no
    // directory on disk is left without an object.
    const releasing = world.well.pendingReleases;
    const report = await world.fountain.validate({ settle: true });
    done.releases += releasing;
    const errors = report.findings.filter((each) => each.severity === "error");
    check(report.settled, () => "the collector did not become idle");
    check(errors.length === 0, () => "validation: " + errors.slice(0, 5).map((each) => each.layer + " " + each.rule + ": " + each.message).join("; "));
    const stored = new Set(world.store.keys("o/").map((key) => key.slice(2)));
    // The directories on disk, and the Directory objects stored: here every one is made on disk,
    // which validation, where ensure() may not have been asked yet, only warns of.
    const expected = new Set();
    for (const id of stored) {
      const object = world.well.objectFor(id);
      if (object instanceof Directory) expected.add(object.path);
    }
    const onDisk = new Set();
    const walk = (directory) => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const path = join(directory, entry.name);
        onDisk.add(relative(workRoot, path).split(sep).join("/"));
        walk(path);
      }
    };
    walk(workRoot);
    const strays = [...onDisk].filter((path) => !expected.has(path));
    const absent = [...expected].filter((path) => !onDisk.has(path));
    check(strays.length === 0, () => `directories on disk with no object: ${strays.join(", ")}`);
    check(absent.length === 0, () => `Directory objects with no directory: ${absent.join(", ")}`);
    done.objects = stored.size;
    done.directories = onDisk.size;
    log(done);
    return done;
  } finally {
    try { await stop(); } catch { /* already closed */ }
    rmSync(temp, { recursive: true, force: true });
  }
}
