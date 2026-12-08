import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { LmdbStore, StoreLockError, LOCK_FILE, networkFilesystem } from "../store/LmdbStore.js";

const storeModule = pathToFileURL(join(import.meta.dirname, "../store/LmdbStore.js")).href;

/** Another process that opens the database in `path` and keeps it open: resolves once it has. */
function openElsewhere(path) {
  const script = `
    import { LmdbStore } from ${JSON.stringify(storeModule)};
    new LmdbStore(${JSON.stringify(path)}, { noSync: true });
    console.log("open");
    setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
  const exited = new Promise((resolve) => child.on("exit", resolve));
  return new Promise((resolve, reject) => {
    child.stdout.on("data", (data) => { if (String(data).includes("open")) resolve({ child, exited }); });
    child.on("exit", (code) => reject(new Error("The other process ended first, with code " + code)));
  });
}

describe("One server process to a database", function () {
  this.timeout(20000);
  let path;
  const stores = [];
  const children = [];
  const warnings = [];
  const open = (options = {}) => {
    const store = new LmdbStore(path, { noSync: true, warn: (message) => warnings.push(message), ...options });
    stores.push(store);
    return store;
  };
  beforeEach(() => {
    path = mkdtempSync(join(tmpdir(), "aquifer-lock-"));
    warnings.length = 0;
  });
  afterEach(async () => {
    for (const store of stores.splice(0)) await store.close();
    for (const { child, exited } of children.splice(0)) {
      child.kill("SIGKILL");
      await exited;
    }
    rmSync(path, { recursive: true, force: true });
  });

  it("is refused while another process has it open, naming that process", async function () {
    const other = await openElsewhere(path);
    children.push(other);
    assert.throws(() => open(), (error) => {
      assert.ok(error instanceof StoreLockError);
      assert.equal(error.code, "locked");
      assert.equal(error.holder.host, hostname());
      assert.equal(error.holder.pid, other.child.pid);
      assert.match(error.message, new RegExp(`the server on host .* \\(pid ${other.child.pid}\\) since \\d{4}-`));
      assert.match(error.message, /If that server is gone, delete .*server\.lock/);
      return true;
    });
  });

  it("is taken over, with a warning, from a process that was killed", async function () {
    const other = await openElsewhere(path);
    other.child.kill("SIGKILL");
    await other.exited;
    assert.ok(existsSync(join(path, LOCK_FILE)), "a killed process leaves its lock behind");

    const store = open();
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], new RegExp(`from pid ${other.child.pid}, which is gone`));
    assert.equal(JSON.parse(readFileSync(join(path, LOCK_FILE), "utf8")).pid, process.pid);
    store.transaction((tx) => tx.put("k", 1));
  });

  it("gives up its lock when closed, so that the database can be opened again", async function () {
    const store = open();
    assert.ok(existsSync(join(path, LOCK_FILE)));
    stores.pop();
    await store.close();
    assert.ok(!existsSync(join(path, LOCK_FILE)));
    open();
    assert.deepEqual(warnings, []);
  });

  it("is refused to a second store in the same process", function () {
    open();
    assert.throws(() => open(), /is open by this process/);
  });

  it("never takes over a lock of another host", function () {
    writeFileSync(join(path, LOCK_FILE), JSON.stringify({ host: "elsewhere.example", pid: 1, started: "2026-12-08T10:42:00.000Z" }));
    assert.throws(() => open(), /open by the server on host elsewhere\.example \(pid 1\) since 2026-12-08T10:42/);
    assert.ok(existsSync(join(path, LOCK_FILE)), "left as it was");
  });

  it("treats a lock it cannot read as held", function () {
    writeFileSync(join(path, LOCK_FILE), "not json");
    assert.throws(() => open(), /is open by an unknown process/);
  });

  it("is refused on a network filesystem, unless told to open it anyway", function () {
    assert.throws(() => open({ networkFilesystem: () => "nfs" }), (error) => {
      assert.equal(error.code, "network");
      assert.match(error.message, /on a network filesystem \(nfs\).*networkDisk: true/);
      return true;
    });
    assert.ok(!existsSync(join(path, LOCK_FILE)), "refused before it is locked");
    open({ networkFilesystem: () => "nfs", networkDisk: true });
  });

  it("tells a local disk from a network one", function () {
    assert.equal(networkFilesystem(path), null, "the temporary directory is local");
    if (process.platform === "win32") {
      assert.equal(networkFilesystem("\\\\server\\share\\db"), "network share");
      assert.equal(networkFilesystem("\\\\?\\UNC\\server\\share\\db"), "network share");
    }
  });
});
