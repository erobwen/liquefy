// Threads that answer (workers.md, section 2): a module started in a worker thread, asked by name.
import assert from "assert";
import { fileURLToPath } from "node:url";
import { AnsweringThread, ThreadError, ThreadEndedError } from "../index.js";
import { server } from "./harness.js";

const MODULE = fileURLToPath(new URL("./fixtures/answeringThread.js", import.meta.url));

describe("threads that answer", function () {
  this.timeout(20000);
  const threads = [];
  const started = (options) => {
    const thread = new AnsweringThread(MODULE, options);
    threads.push(thread);
    return thread;
  };
  afterEach(async () => {
    while (threads.length) await threads.pop().close();
  });

  it("W11: answers an ask by its handler, and keeps what it holds between asks", async function () {
    const thread = started({ workerData: { name: "given" } });
    assert.equal(await thread.ask("sum", 1, 2, 3), 6);
    assert.deepEqual(await thread.ask("given"), { name: "given" });
    assert.deepEqual(await Promise.all([thread.ask("count"), thread.ask("count"), thread.ask("count")]), [1, 2, 3]);
    assert.equal(await thread.ask("later", 30, "late"), "late");
    assert.equal(thread.starts, 1, "one thread for every ask");
    assert.equal(thread.waiting, 0);
  });

  it("W12: an ask that fails fails alone, and the thread goes on", async function () {
    const thread = started();
    await assert.rejects(thread.ask("fails", "bad input"), (error) => error instanceof ThreadError && error.message === "bad input" && error.remoteName === "TypeError" && /bad input/.test(error.remoteStack));
    await assert.rejects(thread.ask("nothing such"), (error) => error instanceof ThreadError && /No handler/.test(error.message));
    await assert.rejects(thread.ask("uncopyable"), (error) => error instanceof ThreadError);
    assert.equal(await thread.ask("count"), 1);
    assert.equal(thread.starts, 1);
  });

  it("W13: a thread that ends fails what waits on it, and is started again at the next ask", async function () {
    const ends = [];
    const thread = started({ onEnd: (end) => ends.push(end) });
    assert.equal(await thread.ask("count"), 1);
    const waiting = assert.rejects(thread.ask("later", 5000, "never"), ThreadEndedError);
    await assert.rejects(thread.ask("crash"), (error) => error instanceof ThreadEndedError && /crashed on purpose/.test(error.message));
    await waiting;
    assert.equal(await thread.ask("count"), 1, "a new thread, holding nothing of the last");
    await assert.rejects(thread.ask("exits"), (error) => error instanceof ThreadEndedError && /code 3/.test(error.message));
    assert.equal(await thread.ask("sum", 2, 2), 4);
    assert.equal(thread.starts, 3);
    assert.equal(ends.length, 2);
    assert.match(ends[0].error.message, /crashed on purpose/);
    assert.equal(ends[1].code, 3);
  });

  it("W13: a closed thread fails what waits and every later ask", async function () {
    const thread = started();
    const waiting = assert.rejects(thread.ask("later", 5000, "never"), ThreadEndedError);
    await thread.close();
    await waiting;
    await assert.rejects(thread.ask("sum", 1), ThreadEndedError);
  });

  it("W13: a thread doesn't keep the process alive while nothing waits on it", async function () {
    const thread = started();
    await thread.ask("count");
    assert.equal(thread.holdsProcess, false);
    const waiting = thread.ask("later", 50, 1);
    assert.equal(thread.holdsProcess, true);
    await waiting;
    assert.equal(thread.holdsProcess, false);
  });

  it("W13: the Fountain's threads are closed with it", async function () {
    const { well, fountain } = server();
    const thread = fountain.thread(MODULE);
    assert.equal(await thread.ask("sum", 1, 1), 2);
    const waiting = assert.rejects(thread.ask("later", 5000, "never"), ThreadEndedError);
    fountain.close();
    well.close();
    await waiting;
    await assert.rejects(thread.ask("sum", 1), ThreadEndedError);
    await assert.rejects(fountain.thread(MODULE).ask("sum", 1), ThreadEndedError, "a thread asked for once the Fountain is closed");
  });
});
