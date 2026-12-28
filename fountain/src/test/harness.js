// A server and channels to clients, for tests of the protocol: messages are copied through
// JSON, as a socket would, and queued in each direction until pump() delivers them.
import { MemoryStore } from "@liquefy/aquifer";
import { open } from "@liquefy/deepwell";
import { createFountain, classesDigest } from "../index.js";
import { PlainClient } from "../plainClient.js";

export const SCRYPT = { N: 1 << 10, r: 8, p: 1 };

/** A server on a store, with a session class and selectors: `{ well, fountain, store }`. */
export function server({ store = new MemoryStore(), Session, selectors = {}, ...options } = {}) {
  const well = open({ store });
  // Messages are taken at once, as pump() delivers them: the scheduler is tested in scheduler.test.js.
  const fountain = createFountain({ well, Session, superUser: { name: "admin", password: "secret" }, scrypt: SCRYPT, asyncPasswords: false, schedule: false, ...options });
  for (const [name, rules] of Object.entries(selectors)) fountain.registerSelector(name, rules);
  return { well, fountain, store };
}

/** Connects a client to a server through a new channel. `onSend(channel, message)` sees what the server sends. */
export function link(world, client, onSend = () => {}) {
  const channel = { toClient: [], toServer: [], connection: null, cut: false, client };
  channel.connection = world.fountain.connect((message) => {
    const copy = JSON.parse(JSON.stringify(message));
    onSend(channel, copy);
    channel.toClient.push(copy);
  });
  client.connect((message) => channel.toServer.push(JSON.parse(JSON.stringify(message))));
  return channel;
}

/** Delivers every queued message, in order on each channel, in a random order between them. */
export function pump(channels, next = Math.random) {
  for (;;) {
    const ready = channels.filter((channel) => !channel.cut && (channel.toClient.length > 0 || channel.toServer.length > 0));
    if (ready.length === 0) return;
    const channel = ready[Math.floor(next() * ready.length)];
    const toServer = channel.toServer.length > 0 && (channel.toClient.length === 0 || next() < 0.5);
    if (toServer) channel.connection.receive(channel.toServer.shift());
    else channel.client.receive(channel.toClient.shift());
  }
}

/**
 * Delivers every queued message, and takes the server's turns meanwhile, until each client that
 * connected again is resumed (protocol section 11.2).
 */
export function pumpResumed(world, channels, next = Math.random) {
  pump(channels, next);
  while (channels.some((channel) => !channel.cut && channel.connection.phase !== "closed" && channel.connection.resuming !== null)) {
    world.well.grow();
    pump(channels, next);
  }
}

/** Cuts a channel: what is in flight is lost, and both ends know. */
export function cut(channel) {
  channel.cut = true;
  channel.connection.close();
  channel.client.disconnected();
}

export function newClient(options = {}) {
  return new PlainClient({ classes: classesDigest(), ...options });
}

/** Signs a client in over its channel, and keeps the token. */
export function signIn(channel, name, password) {
  let token = null;
  channel.client.call("signIn", [name, password], (error, value) => { token = value; });
  pump([channel]);
  channel.client.token = token;
  return token;
}

/** A small deterministic random number generator, so that a failing run can be repeated. */
export function random(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
