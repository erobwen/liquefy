/**
 * The transport of a worker client (whitepaper section 8.21): connects a client store, in a
 * process that `fountain.fork(module, { user, give })` started, to the server that started it,
 * over the process's IPC channel. The store signs in with the token the server gave the
 * process, and works as any client does: it subscribes, and writes in transactions.
 *
 *   const store = createClientStore();
 *   store.registerClasses(classes);
 *   const parent = connectParent(store);
 *   store.subscribe(parent.given.table, "rows", () => ...);
 *
 * `parent.given` holds the objects the server gave the worker, by the names it gave them. They
 * are objects of the client's classes, to subscribe from. `parent.close()` lets go of the
 * channel; the process then ends when it has nothing else to do.
 *
 * In a worker thread (`fork(module, { thread: true })`), the channel is the thread's port to the
 * server's thread, and messages are copied by structured clone. The same module runs in either.
 *
 * It answers the server's heartbeat by itself (fork's `heartbeat`), so a worker that is busy
 * in a loop, and answers nothing, is found out. When the channel to the server is lost, because
 * the server has gone, `onParentLost()` is called: by default the process exits, so that no
 * worker outlives its server. An application may save first, and exit itself.
 */

import { isMainThread, parentPort } from "node:worker_threads";

/** The thread's port, as a channel of the same shape as a child process's. */
function portChannel(port) {
  let connected = true;
  port.on("close", () => { connected = false; });
  return {
    get connected() { return connected; },
    send: (message) => port.postMessage(message),
    on: (event, listener) => port.on(event === "disconnect" ? "close" : event, listener),
    off: (event, listener) => port.off(event === "disconnect" ? "close" : event, listener),
    disconnect: () => { connected = false; port.unref(); },
  };
}

export function connectParent(store, { channel = isMainThread ? process : portChannel(parentPort), onParentLost = () => process.exit(1) } = {}) {
  if (typeof(channel.send) !== "function") throw new Error("connectParent() runs in a process that fountain.fork() started: it has no channel to its parent.");
  const env = typeof(process) !== "undefined" ? process.env : {};
  if ((store.token === null || store.token === undefined) && env.FOUNTAIN_TOKEN) store.token = env.FOUNTAIN_TOKEN;
  if ((store.code === null || store.code === undefined) && env.FOUNTAIN_CODE) store.code = env.FOUNTAIN_CODE;
  let closing = false;
  const receive = (message) => {
    // The server's heartbeat, answered here, apart from the protocol.
    if (message !== null && typeof(message) === "object" && message.$worker === "ping") {
      if (channel.connected !== false) channel.send({ $worker: "pong", n: message.n });
      return;
    }
    store.receive(message);
  };
  const disconnected = () => {
    store.disconnected();
    if (!closing && typeof(onParentLost) === "function") onParentLost();
  };
  channel.on("message", receive);
  channel.on("disconnect", disconnected);
  store.connect((message) => {
    if (channel.connected !== false) channel.send(message);
  });
  // What the server gave the worker: stubs of their classes, which the store fills when a
  // subscription brings them.
  const given = {};
  for (const [name, { id, class: className }] of Object.entries(JSON.parse(env.FOUNTAIN_GIVEN || "{}"))) {
    given[name] = store.objectFor(id, className);
  }
  return {
    given,
    close() {
      closing = true;
      channel.off("message", receive);
      channel.off("disconnect", disconnected);
      if (typeof(channel.disconnect) === "function" && channel.connected) channel.disconnect();
    },
  };
}
