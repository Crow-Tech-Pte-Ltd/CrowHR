import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { maintenanceFile, setMaintenance } from "./backup/maintenance.ts";

/** The real server process (Bun, in-memory PGlite) started against a data volume in a given restore state. */
describe("server start with a restore marker in the data volume", () => {
  let dataDir: string;
  let app: ChildProcess | null = null;
  let output = "";
  let url = "";

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "crowhr-start-"));
    output = "";
  });
  afterEach(async () => {
    if (app && app.exitCode === null) {
      const closed = once(app, "close");
      app.kill("SIGTERM");
      await closed;
    }
    app = null;
    await rm(dataDir, { recursive: true, force: true });
  });

  async function freePort(): Promise<number> {
    const probe = createServer();
    probe.listen(0, "127.0.0.1");
    await once(probe, "listening");
    const port = (probe.address() as { port: number }).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    return port;
  }

  async function startApp() {
    const port = await freePort();
    url = `http://127.0.0.1:${port}`;
    app = spawn("bun", ["--no-env-file", "--no-install", fileURLToPath(new URL("./main.ts", import.meta.url))], {
      env: {
        PATH: process.env.PATH,
        NODE_ENV: "development",
        PUBLIC_URL: url,
        HOST: "127.0.0.1",
        PORT: String(port),
        DATABASE_URL: "pglite:memory",
        DATA_DIR: dataDir,
        BACKUP_DIR: join(dataDir, "backups"),
        BACKUP_TIME: "off",
        SETUP_GATE: "false",
        LOG_LEVEL: "warn",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    for (const stream of [app.stdout, app.stderr]) {
      stream?.on("data", (chunk: Buffer) => {
        output = `${output}${chunk}`.slice(-4000);
      });
    }
  }

  const health = async () => {
    if (app?.exitCode != null) throw new Error(`server exited:\n${output}`);
    const res = await fetch(`${url}/api/health`).catch(() => null);
    return res ? { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> } : null;
  };

  it("stays offline for a restore that stopped part-way, keeps its marker, and serves once it is finished", async () => {
    await setMaintenance(dataDir, "restoring", new Date(), {
      restoreId: "20261214T000000000Z-abc123",
      phase: "files-installed",
    });
    await startApp();
    await expect.poll(async () => (await health())?.status, { timeout: 20_000, interval: 250 }).toBe(503);
    // Reachable only after the database is open and the marker has been inspected: it says why.
    await expect
      .poll(async () => (await health())?.body, { timeout: 20_000, interval: 250 })
      .toMatchObject({ status: "maintenance", message: expect.stringContaining("crowhr restore --resume") });
    expect((await fetch(`${url}/api/v1/setup`)).status).toBe(503);
    expect((await fetch(`${url}/`)).status).toBe(503);
    // The marker was not cleared by the start; it now says the restore was interrupted.
    const marker = JSON.parse(await readFile(maintenanceFile(dataDir), "utf8"));
    expect(marker).toMatchObject({ state: "interrupted", phase: "files-installed" });
    await new Promise((r) => setTimeout(r, 2500)); // it keeps looking, and keeps refusing
    expect((await health())?.status).toBe(503);

    // `crowhr restore --resume` finishes the restore and leaves a completed marker: the server serves.
    await setMaintenance(dataDir, "restored", new Date(), { restoreId: marker.restoreId, phase: "migrated" });
    await expect.poll(async () => (await health())?.status, { timeout: 30_000, interval: 500 }).toBe(200);
    await expect(stat(maintenanceFile(dataDir))).rejects.toThrow();
  }, 90_000);

  it("clears a finished restore's marker on start and serves the restored data", async () => {
    await setMaintenance(dataDir, "restored", new Date(), { restoreId: "r-done", phase: "migrated" });
    await startApp();
    await expect.poll(async () => (await health())?.status, { timeout: 30_000, interval: 250 }).toBe(200);
    await expect(stat(maintenanceFile(dataDir))).rejects.toThrow();
  }, 90_000);

  it("refuses a marker from another version that does not say how far the restore got", async () => {
    await writeFile(maintenanceFile(dataDir), JSON.stringify({ state: "restoring", since: "2026-11-01T00:00:00Z" }));
    await startApp();
    await expect
      .poll(async () => (await health())?.body, { timeout: 20_000, interval: 250 })
      .toMatchObject({ status: "maintenance", message: expect.stringContaining("different Crow HR version") });
    expect((await stat(maintenanceFile(dataDir))).isFile()).toBe(true);
  }, 90_000);
});
