import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearMaintenance,
  createMaintenanceProbe,
  maintenanceFile,
  maintenanceMessage,
  readMaintenanceMarker,
  setMaintenance,
  syncDirectory,
  writeFileAtomic,
} from "./maintenance.ts";
import { createActivityTracker, createServingAgent } from "./maintenance-agent.ts";

/** Lets a test make flushing (or opening) a path fail the way a disk error or an odd filesystem would. */
const faults = vi.hoisted(() => ({
  open: null as null | ((path: string) => void),
  sync: null as null | ((path: string) => void),
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: (async (path: Parameters<typeof actual.open>[0], ...rest: unknown[]) => {
      faults.open?.(String(path));
      const handle = await (actual.open as (...args: unknown[]) => ReturnType<typeof actual.open>)(path, ...rest);
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        faults.sync?.(String(path));
        return sync();
      };
      return handle;
    }) as typeof actual.open,
  };
});

describe("maintenance marker", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "crowhr-maintenance-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("is seen by the very next check, even when the probe has just answered `none`", async () => {
    const probe = createMaintenanceProbe(dir);
    expect(probe()).toBeNull();
    expect(probe()).toBeNull();
    await setMaintenance(dir, "restoring", new Date(), { restoreId: "r1", phase: "draining" });
    expect(probe()).toMatchObject({ state: "restoring", restoreId: "r1" });
    await setMaintenance(dir, "interrupted", new Date(), { restoreId: "r1", phase: "database" });
    expect(probe()).toMatchObject({ state: "interrupted", phase: "database" });
    await clearMaintenance(dir);
    expect(probe()).toBeNull();
  });

  it("keeps the app offline when the marker is damaged or unreadable (fail closed)", async () => {
    const probe = createMaintenanceProbe(dir);
    expect(probe()).toBeNull();
    await writeFile(maintenanceFile(dir), '{"state":"restor');
    expect(probe()).toMatchObject({ state: "interrupted" });
    expect(readMaintenanceMarker(dir)).toMatchObject({ kind: "unreadable" });
    await writeFile(maintenanceFile(dir), '{"state":"banana"}');
    expect(probe()).toMatchObject({ state: "interrupted" });
    expect(maintenanceMessage(probe() ?? { state: "restoring", since: "" })).toContain("cannot be read");
  });

  it("does not trust a marker that names a phase this version does not know", async () => {
    await writeFile(maintenanceFile(dir), JSON.stringify({ state: "restoring", since: "x", phase: "teleporting" }));
    expect(readMaintenanceMarker(dir)).toMatchObject({ kind: "unreadable" });
    expect(createMaintenanceProbe(dir)()).toMatchObject({ state: "interrupted" });
  });

  it("keeps the unfinished restore a newer one was started over, nested in its own journal", async () => {
    await setMaintenance(dir, "restoring", new Date(), {
      restoreId: "new",
      phase: "draining",
      supersedes: { state: "interrupted", since: "s", restoreId: "old", phase: "key-installed" },
    });
    expect(readMaintenanceMarker(dir)).toMatchObject({
      kind: "present",
      info: { restoreId: "new", supersedes: { restoreId: "old", phase: "key-installed" } },
    });
  });

  it("is published atomically: a reader never sees half a marker, and no temporary file is left", async () => {
    const probe = createMaintenanceProbe(dir);
    await setMaintenance(dir, "restoring", new Date(), { restoreId: "r0", phase: "draining" });
    expect(probe()).not.toBeNull();
    let writing = true;
    const writer = (async () => {
      for (let i = 0; i < 150; i++) {
        await setMaintenance(dir, i % 2 ? "restoring" : "interrupted", new Date(), {
          restoreId: `r${i}`,
          phase: "database",
          error: "x".repeat(2000),
        });
      }
      writing = false;
    })();
    let reads = 0;
    while (writing) {
      // A truncate-then-write publication would sometimes be seen empty or cut off here.
      expect(probe()).not.toBeNull();
      expect(readMaintenanceMarker(dir).kind).toBe("present");
      reads += 1;
      await new Promise((r) => setImmediate(r));
    }
    await writer;
    expect(reads).toBeGreaterThan(0);
    expect((await readdir(dir)).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  it("writeFileAtomic replaces a file in one step and cleans up when it fails", async () => {
    const file = join(dir, "x.json");
    await writeFileAtomic(file, "one");
    await writeFileAtomic(file, "two");
    expect(await readFile(file, "utf8")).toBe("two");
    await expect(writeFileAtomic(join(dir, "x.json", "nested"), "no")).rejects.toThrow();
    expect((await readdir(dir)).sort()).toEqual(["x.json"]);
  });

  it("explains an interrupted restore with the command that finishes it", () => {
    const message = maintenanceMessage({
      state: "interrupted",
      since: "2026-12-14T00:00:00Z",
      phase: "files-installed",
    });
    expect(message).toContain("installing the encryption key");
    expect(message).toContain("docker compose exec app crowhr restore --resume");
  });
});

describe("activity tracker", () => {
  it("resolves idle() only when every piece of work has ended", async () => {
    const tracker = createActivityTracker();
    await tracker.idle();
    const a = tracker.enter();
    const b = tracker.enter();
    let idle = false;
    void tracker.idle().then(() => {
      idle = true;
    });
    a();
    a(); // leaving twice must not count twice
    await Promise.resolve();
    expect(idle).toBe(false);
    expect(tracker.active).toBe(1);
    b();
    await Promise.resolve();
    expect(idle).toBe(true);
  });
});

describe("serving agent (stepping aside for a restore)", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "crowhr-agent-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function setup(over: { restoreEnded?: () => Promise<boolean>; drainers?: Array<() => Promise<unknown>> } = {}) {
    const tracker = createActivityTracker();
    const events: string[] = [];
    let ended = false;
    const agent = createServingAgent({
      probe: createMaintenanceProbe(dir),
      tracker,
      drainers: over.drainers ?? [],
      releaseServing: async () => {
        events.push("released");
      },
      restoreEnded: over.restoreEnded ?? (async () => ended),
      onRetired: () => {
        events.push("retired");
      },
      onLockLost: () => {
        events.push("lock lost");
      },
      pollMs: 5,
      retiredPollMs: 5,
    });
    return { agent, tracker, events, endRestore: () => (ended = true) };
  }

  it("does nothing while there is no marker", async () => {
    const { agent, events } = setup();
    await agent.check();
    expect(agent.probe()).toBeNull();
    expect(agent.retired).toBe(false);
    expect(events).toEqual([]);
  });

  it("releases the serving lock only after requests and the sweep are done, then exits once the restore has ended", async () => {
    let finishSweep: () => void = () => undefined;
    const sweep = new Promise<void>((resolve) => {
      finishSweep = resolve;
    });
    const { agent, tracker, events, endRestore } = setup({ drainers: [() => sweep] });
    const leave = tracker.enter();
    await setMaintenance(dir, "restoring", new Date(), { restoreId: "r1", phase: "draining" });
    await agent.check();
    expect(agent.retired).toBe(true);
    await new Promise((r) => setTimeout(r, 40));
    expect(events).toEqual([]); // a request is still in progress
    leave();
    await new Promise((r) => setTimeout(r, 40));
    expect(events).toEqual([]); // the sweep is still running
    finishSweep();
    await vi.waitFor(() => expect(events).toEqual(["released"]));
    await new Promise((r) => setTimeout(r, 40));
    expect(events).toEqual(["released"]); // the restore is still alive: no exit yet
    endRestore();
    await vi.waitFor(() => expect(events).toEqual(["released", "retired"]));
  });

  it("never admits requests again once it has seen a restore, even after the marker is gone", async () => {
    const { agent, endRestore } = setup();
    await setMaintenance(dir, "restoring", new Date(), { restoreId: "r1", phase: "draining" });
    await agent.check();
    expect(agent.probe()).toMatchObject({ state: "restoring" });
    await setMaintenance(dir, "restored", new Date(), { restoreId: "r1", phase: "migrated" });
    expect(agent.probe()).toMatchObject({ state: "restored" });
    await clearMaintenance(dir); // another server started and cleared the finished restore's marker
    expect(agent.probe()).toMatchObject({ state: "restoring" });
    expect(agent.retired).toBe(true);
    endRestore();
  });

  it("stops at once when its lock connection is lost, without waiting for anything", () => {
    const { agent, events } = setup();
    agent.lost();
    expect(agent.probe()).not.toBeNull();
    expect(events).toEqual(["lock lost"]); // not a graceful retirement, and nothing to release
  });

  it("stops at once when the lock is lost while it is draining, even with a request in flight", async () => {
    const { agent, tracker, events } = setup();
    const leaveRequest = tracker.enter(); // a write that was accepted before the restore began
    await setMaintenance(dir, "restoring", new Date(), { restoreId: "r1", phase: "draining" });
    await agent.check();
    expect(agent.retired).toBe(true);
    agent.lost(); // the connection died: the restore may take the database now
    expect(events).toEqual(["lock lost"]);
    expect(tracker.active).toBe(1); // it did not pretend the request had finished
    leaveRequest();
    await new Promise((r) => setTimeout(r, 40));
    expect(events).toEqual(["lock lost"]); // and it does not go on to "release" or "retire" afterwards
    agent.stop();
  });
});

describe("directory flushing", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "crowhr-syncdir-"));
  });
  afterEach(async () => {
    faults.open = null;
    faults.sync = null;
    await rm(dir, { recursive: true, force: true });
  });
  const failWith = (code: string, only?: string) => (path: string) => {
    if (only ? path === only : path.startsWith(dir)) throw Object.assign(new Error(`${code}: injected`), { code });
  };

  it("raises real I/O errors, so a checkpoint is not recorded for an entry that may not be on disk", async () => {
    for (const code of ["EIO", "ENOSPC", "EACCES"]) {
      faults.sync = failWith(code, dir);
      await expect(syncDirectory(dir)).rejects.toThrow(code);
    }
    faults.sync = failWith("EIO", dir);
    await expect(setMaintenance(dir, "restoring", new Date(), { restoreId: "r1", phase: "draining" })).rejects.toThrow(
      /EIO/,
    );
    await expect(clearMaintenance(dir)).rejects.toThrow(/EIO/);
    faults.sync = null;
    faults.open = failWith("ENOENT", join(dir, "missing"));
    await expect(syncDirectory(join(dir, "missing"))).rejects.toThrow(/ENOENT/);
  });

  it("ignores only the errors that mean the filesystem cannot flush a directory", async () => {
    for (const code of ["EINVAL", "ENOTSUP", "EOPNOTSUPP"]) {
      faults.sync = failWith(code, dir);
      await expect(syncDirectory(dir)).resolves.toBeUndefined();
    }
  });

  it("flushes the parent of every directory it creates for a file", async () => {
    const synced: string[] = [];
    faults.sync = (path) => {
      synced.push(path);
    };
    await writeFileAtomic(join(dir, "new", "deeper", "x.json"), "{}");
    expect(synced).toContain(dir); // the entry for `new` lives in `dir`
    expect(synced).toContain(join(dir, "new", "deeper")); // and the file's own entry in its directory
  });
});
