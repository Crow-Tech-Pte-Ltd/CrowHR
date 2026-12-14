import { spawn } from "node:child_process";
import { Readable } from "node:stream";

/**
 * `DbDumper.restore` threw before or without committing: the database is exactly as it was. Any
 * other error from `restore` is an uncertain outcome (a connection that dropped around COMMIT may
 * or may not have committed), so the caller must keep its recovery copies and not assume a rollback.
 */
export class DatabaseUnchangedError extends Error {
  override name = "DatabaseUnchangedError";
}

/** Dumps and restores the database. Real: pg_dump/pg_restore/psql. Tests inject a fake. */
export interface DbDumper {
  readonly kind: string;
  /** Writes a pg_dump custom-format file. */
  dump(outFile: string): Promise<void>;
  /**
   * Replaces the whole database with the dump, atomically: either everything is restored or
   * the database is left as it was. Throws {@link DatabaseUnchangedError} only when it knows
   * that the database was not changed.
   */
  restore(dumpFile: string): Promise<void>;
}

/** libpq environment from a postgres:// URL, so the password never appears in `ps` output. */
export function pgEnv(databaseUrl: string): Record<string, string> {
  const url = new URL(databaseUrl);
  const env: Record<string, string> = {
    PGHOST: url.hostname,
    PGPORT: url.port || "5432",
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: decodeURIComponent(url.pathname.replace(/^\//, "")),
    PGCONNECT_TIMEOUT: "10",
  };
  const sslmode = url.searchParams.get("sslmode");
  if (sslmode) env.PGSSLMODE = sslmode;
  return env;
}

/**
 * Everything the app owns lives in `public` (tables) and `drizzle` (migration tracking).
 * pg_dump 17 never emits CREATE SCHEMA public, so dropping and recreating both schemas inside
 * the same transaction as the restore gives an exact, all-or-nothing replacement.
 */
const RESTORE_PRELUDE =
  "DROP SCHEMA IF EXISTS drizzle CASCADE;\nDROP SCHEMA IF EXISTS public CASCADE;\nCREATE SCHEMA public;\n";

interface RunResult {
  code: number | null;
  stderr: string;
  /** Writing the program's input failed (it closed its input or exited early). It says nothing about what the program did. */
  inputError: Error | null;
}

/** The program could not be started at all (not installed, not executable): it did nothing. */
class NotStartedError extends Error {
  override name = "NotStartedError";
}

function run(cmd: string, args: string[], env: Record<string, string>, stdin?: Readable): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      env: { ...process.env, ...env },
      stdio: [stdin ? "pipe" : "ignore", "ignore", "pipe"],
    });
    let started = false;
    let inputError: Error | null = null;
    let stderr = "";
    child.on("spawn", () => {
      started = true;
    });
    child.stderr?.on("data", (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-8000);
    });
    child.on("error", (err) => {
      if (started) return; // a started program's fate is decided by its exit code
      reject(
        new NotStartedError(
          (err as NodeJS.ErrnoException).code === "ENOENT"
            ? `${cmd} is not installed. The Crow HR image ships it; outside Docker install the PostgreSQL 17 client.`
            : `${cmd} could not be started: ${err.message}`,
        ),
      );
    });
    if (stdin && child.stdin) {
      // EPIPE when the program exits before reading everything: record it, never throw it.
      child.stdin.on("error", (err) => {
        inputError = err;
      });
      stdin.on("error", (err) => {
        inputError = err;
        child.kill(); // its input will never end; do not leave it waiting
      });
      stdin.pipe(child.stdin);
    }
    child.on("close", (code) => resolve({ code, stderr, inputError }));
  });
}

export interface PgCommands {
  /** The psql executable (default `psql`); tests use a stand-in to make it misbehave. */
  psql?: string;
}

export function createPgDumper(databaseUrl: string, commands: PgCommands = {}): DbDumper {
  const env = pgEnv(databaseUrl);
  const psql = commands.psql ?? "psql";
  return {
    kind: "pg_dump",
    async dump(outFile) {
      const r = await run("pg_dump", ["--format=custom", "--no-owner", "--no-acl", `--file=${outFile}`], env);
      if (r.code !== 0) throw new Error(`pg_dump failed: ${r.stderr.trim() || `exit ${r.code}`}`);
    },
    async restore(dumpFile) {
      // Only two things prove the database was not touched: the SQL was never sent (a program that
      // cannot start, a dump that cannot be read) and psql's own exit code 3, "a statement failed under
      // ON_ERROR_STOP" inside the single transaction, which is rolled back. Every other failure
      // (exit 2 connection lost, a signal, a broken pipe) may have happened around COMMIT and is
      // reported as a plain Error: the outcome is unknown.
      const started = async <T>(work: Promise<T>): Promise<T> => {
        try {
          return await work;
        } catch (err) {
          throw err instanceof NotStartedError ? new DatabaseUnchangedError(err.message) : err;
        }
      };
      // Refuse unreadable dumps before psql has run a single statement.
      const listed = await started(run("pg_restore", ["--list", dumpFile], env));
      if (listed.code !== 0)
        throw new DatabaseUnchangedError(
          `pg_restore cannot read the dump: ${listed.stderr.trim() || `exit ${listed.code}`}`,
        );
      // pg_restore renders SQL; psql applies prelude + SQL in ONE transaction, stopping at the first error.
      const sqlStream = spawn("pg_restore", ["--no-owner", "--no-acl", "--file=-", dumpFile], {
        env: { ...process.env, ...env },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let restoreErr = "";
      sqlStream.stderr.on("data", (d: Buffer) => {
        restoreErr = (restoreErr + d.toString()).slice(-4000);
      });
      const exited = new Promise<number | null>((r) => sqlStream.on("close", r));
      sqlStream.on("error", () => undefined);
      const input = Readable.from(
        (async function* () {
          yield RESTORE_PRELUDE;
          for await (const chunk of sqlStream.stdout) yield chunk;
          // psql commits at end of input; if pg_restore failed part-way, force a rollback instead.
          if ((await exited) !== 0) yield "\nDO $$ BEGIN RAISE EXCEPTION 'pg_restore failed; rolling back'; END $$;\n";
        })(),
      );
      let r: RunResult;
      try {
        r = await started(
          run(
            psql,
            ["--no-psqlrc", "--quiet", "--single-transaction", "--set=ON_ERROR_STOP=1", "--file=-"],
            env,
            input,
          ),
        );
      } catch (err) {
        sqlStream.kill();
        input.destroy();
        throw err;
      }
      // psql may have left before reading everything: do not wait for a producer nobody reads.
      const killedByUs = sqlStream.exitCode === null && sqlStream.signalCode === null;
      if (killedByUs) sqlStream.kill();
      input.destroy();
      const code = await exited;
      if (r.code === 3) {
        const dumpProblem = !killedByUs && code !== 0;
        throw new DatabaseUnchangedError(
          dumpProblem
            ? `pg_restore could not read the dump: ${restoreErr.trim() || `exit ${code}`}`
            : `psql failed while restoring: ${r.stderr.trim() || "exit 3"} (nothing was changed)`,
        );
      }
      if (r.code !== 0 || r.inputError || code !== 0) {
        throw new Error(
          `psql did not finish cleanly while restoring (exit ${r.code ?? "by signal"}${r.inputError ? `, input: ${r.inputError.message}` : ""}): ${r.stderr.trim() || restoreErr.trim() || "no output"}. The database may or may not have been changed.`,
        );
      }
    },
  };
}

/** PGlite (development) has no pg_dump. */
export const unsupportedDumper: DbDumper = {
  kind: "unsupported",
  dump: async () => {
    throw new Error(
      "Backups need PostgreSQL. This server uses PGlite (development); run with DATABASE_URL=postgres://… or docker compose.",
    );
  },
  restore: async () => {
    throw new Error("Restore needs PostgreSQL. This server uses PGlite (development).");
  },
};
