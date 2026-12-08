import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { LmdbStore } from "../store/LmdbStore.js";
import { LOCK_FILE, networkDiskOf } from "../store/serverLock.js";

const STORE = fileURLToPath(new URL("../store/LmdbStore.js", import.meta.url));

/** Another process that opens the store at `path`, and keeps it open until it is killed. */
function holder(path) {
  const child = spawn(process.execPath, ["--input-type=module", "-e",
    `import { LmdbStore } from ${JSON.stringify(STORE)}; new LmdbStore(${JSON.stringify(path)}); console.log("open"); setInterval(() => {}, 1000);`],
  { stdio: ["ignore", "pipe", "inherit"] });
  return new Promise((resolve) => child.stdout.once("data", () => resolve(child)));
}

describe("one server per database", function () {
  this.timeout(10000);
  let base;
  beforeEach(() => { base = mkdtempSync(join(tmpdir(), "aquifer-lock-")); });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  it("refuses a second opening by another process, and names the first one's host and pid", async function () {
    const path = join(base, "db");
    const first = await holder(path);
    try {
      assert.throws(() => new LmdbStore(path), (error) => error.message.includes(hostname()) && error.message.includes(String(first.pid)));
    } finally {
      first.kill("SIGKILL");
    }
  });

  it("refuses a second opening in the same process, and opens again once the first is closed", function () {
    const path = join(base, "db");
    const store = new LmdbStore(path);
    assert.throws(() => new LmdbStore(path), /one server per database/);
    store.close();
    assert.equal(existsSync(join(path, LOCK_FILE)), false);
    new LmdbStore(path).close();
  });

  it("takes over, with a warning, a lock whose process was killed", async function () {
    const path = join(base, "db");
    const first = await holder(path);
    first.kill("SIGKILL");
    await new Promise((resolve) => first.once("exit", resolve));
    const warnings = [];
    const store = new LmdbStore(path, { warn: (message) => warnings.push(message) });
    assert.match(warnings[0], new RegExp(`process ${first.pid}.*gone`));
    assert.equal(JSON.parse(readFileSync(join(path, LOCK_FILE), "utf8")).pid, process.pid);
    store.close();
  });

  it("never takes over a lock held on another host", function () {
    const path = join(base, "db");
    new LmdbStore(path).close();
    writeFileSync(join(path, LOCK_FILE), JSON.stringify({ host: "elsewhere.example", pid: 1, since: "2026-12-08T10:42:00Z" }));
    assert.throws(() => new LmdbStore(path), /on elsewhere\.example \(process 1\) since 2026-12-08T10:42:00Z/);
  });

  it("tells a network disk by its file system's type, and refuses a database on one unless told otherwise", function () {
    assert.equal(networkDiskOf(base, () => ({ type: 0x6969 })), "NFS");
    assert.equal(networkDiskOf(base, () => ({ type: 0xff534d42 })), "CIFS");
    assert.match(networkDiskOf(base, () => ({ type: 0x01021997 })), /9p/);
    assert.equal(networkDiskOf(base, () => ({ type: 0xef53 })), null); // ext4
    // (This machine's temporary directory: local, so a database opens there)
    assert.equal(networkDiskOf(base), null);
    new LmdbStore(join(base, "local")).close();
  });
});
