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
 */

export function connectParent(store, { channel = process } = {}) {
  if (typeof(channel.send) !== "function") throw new Error("connectParent() runs in a process that fountain.fork() started: it has no channel to its parent.");
  const env = typeof(process) !== "undefined" ? process.env : {};
  if ((store.token === null || store.token === undefined) && env.FOUNTAIN_TOKEN) store.token = env.FOUNTAIN_TOKEN;
  if ((store.code === null || store.code === undefined) && env.FOUNTAIN_CODE) store.code = env.FOUNTAIN_CODE;
  const receive = (message) => store.receive(message);
  const disconnected = () => store.disconnected();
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
      channel.off("message", receive);
      channel.off("disconnect", disconnected);
      if (typeof(channel.disconnect) === "function" && channel.connected) channel.disconnect();
    },
  };
}
