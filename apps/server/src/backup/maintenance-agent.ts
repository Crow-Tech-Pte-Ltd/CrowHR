import { type Logger, noopLogger } from "@crowhr/core";
import type { MaintenanceInfo } from "./maintenance.ts";

/**
 * How a restore knows the running servers have stopped writing (finding R2) without clocks,
 * heartbeats or process ids: a PostgreSQL advisory lock.
 *
 * - A server holds the **shared** lock `crowhr:serving` on a dedicated connection for as long as it
 *   may serve requests or run background jobs.
 * - A restore publishes the maintenance marker, then takes the same lock **exclusively**. That is
 *   only possible once every server has released its shared lock, and a server that dies (or loses
 *   its connection) drops the lock by itself.
 * - A server that sees the marker refuses every new request at once, waits for the requests it
 *   already accepted and for its running sweep, releases the lock, and retires: it never serves
 *   again. When no restore process is alive any more (finished, abandoned or crashed) it exits so the
 *   container's restart policy starts a fresh process, which inspects the marker before serving.
 *
 * A server whose lock connection dies stops at once (process exit), mid-request if need be: a
 * restore may take the database the same instant, and exiting rolls back what it was writing.
 *
 * A server that cannot see the marker (a different data volume) never releases, so the restore
 * times out and changes nothing.
 */
export const SERVING_LOCK = "crowhr:serving";
export const RESTORE_LOCK = "crowhr:restore";

/** Counts work in progress, so "has it all finished?" is a question the server can answer. */
export interface ActivityTracker {
  /** Marks the start of one piece of work; call the returned function when it ends. */
  enter(): () => void;
  readonly active: number;
  /** Resolves once nothing is in progress. */
  idle(): Promise<void>;
}

export function createActivityTracker(): ActivityTracker {
  let active = 0;
  let waiters: Array<() => void> = [];
  return {
    enter() {
      active += 1;
      let done = false;
      return () => {
        if (done) return;
        done = true;
        active -= 1;
        if (active === 0) {
          const ready = waiters;
          waiters = [];
          for (const resolve of ready) resolve();
        }
      };
    },
    get active() {
      return active;
    },
    idle() {
      if (active === 0) return Promise.resolve();
      return new Promise<void>((resolve) => waiters.push(resolve));
    },
  };
}

export interface ServingAgentOptions {
  /** Reads the marker (`createMaintenanceProbe`). */
  probe: () => MaintenanceInfo | null;
  /** Requests and startup work in progress; the lock is released only when it has ended. */
  tracker: ActivityTracker;
  /** More work to wait for (the scheduler's running sweep). */
  drainers?: ReadonlyArray<() => Promise<unknown>>;
  /** Releases the shared serving lock. */
  releaseServing: () => Promise<void>;
  /** True when no restore process is alive (the restore lock is free). */
  restoreEnded: () => Promise<boolean>;
  /** The process should exit so it is started again (it will not serve again itself). */
  onRetired: () => void;
  /**
   * The serving lock's connection died, so a restore may take the database at any moment while
   * requests or jobs are still running. Must stop the process at once (`process.exit`): exiting
   * closes its database connections, which rolls back whatever it was writing. Finishing the work
   * first would mean writing without the lock.
   */
  onLockLost: () => void;
  logger?: Logger;
  pollMs?: number;
  retiredPollMs?: number;
}

export interface ServingAgent {
  /**
   * The maintenance probe for the guard and the scheduler: the marker, and from the moment this
   * process has seen a restore, a `restoring` answer even if the marker has since gone.
   */
  probe(): MaintenanceInfo | null;
  readonly retired: boolean;
  /** Starts watching the marker. */
  start(): void;
  /** One look at the marker (the timer calls it; tests call it directly). */
  check(): Promise<void>;
  /** The serving lock is gone (its connection died): stop at once, without finishing the work in progress. */
  lost(): void;
  stop(): void;
}

export function createServingAgent(options: ServingAgentOptions): ServingAgent {
  const logger = options.logger ?? noopLogger;
  const pollMs = options.pollMs ?? 250;
  const retiredPollMs = options.retiredPollMs ?? 1000;
  let latched: MaintenanceInfo | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let stopped = false;
  let lostReported = false;

  const retire = async () => {
    // Work can start while we wait (a request accepted a moment before the marker appeared), so
    // look again until everything is quiet at the same time.
    for (;;) {
      await options.tracker.idle();
      await Promise.all((options.drainers ?? []).map((fn) => fn()));
      if (options.tracker.active === 0) break;
    }
    if (lostReported) return; // the lock is already gone and the process is on its way out
    await options.releaseServing();
    logger.warn("Stopped for a restore: no requests or background work are running, serving lock released");
    // From here the restore may replace the database. Wait for it to end, then exit.
    while (!stopped && !lostReported) {
      if (await options.restoreEnded().catch(() => false)) {
        logger.warn("The restore has ended; exiting so this app starts again with the data as it now is");
        options.onRetired();
        return;
      }
      await new Promise((r) => setTimeout(r, retiredPollMs));
    }
  };

  const check = async () => {
    const info = options.probe();
    if (info) begin(info);
  };

  const begin = (info: MaintenanceInfo) => {
    if (latched) return;
    latched = info;
    logger.warn("A restore is starting: refusing new requests and finishing the work in progress");
    void retire().catch((err: unknown) =>
      logger.error("Could not step aside for the restore", { error: err instanceof Error ? err.message : String(err) }),
    );
  };

  return {
    probe() {
      return options.probe() ?? latched;
    },
    get retired() {
      return latched !== null;
    },
    start() {
      timer = setInterval(() => void check(), pollMs);
      timer.unref?.();
    },
    check,
    lost() {
      if (lostReported) return;
      lostReported = true;
      // Without the lock a restore may already be running: never serve again, and do not drain.
      latched ??= { state: "restoring", since: new Date().toISOString() };
      logger.error("The serving lock was lost (database connection dropped); stopping at once");
      options.onLockLost();
    },
    stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
