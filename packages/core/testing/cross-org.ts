import { getTableColumns, is, sql } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import type { z } from "zod";
import { type App, allV1Modules } from "../src/app.ts";
import * as schema from "../src/db/schema/index.ts";
import type { Db } from "../src/db/types.ts";
import { type AnyRoute, type ApiModule, describeRoute, fullPath, pathParamNames } from "../src/http/route.ts";
import type { TestClient } from "./http.ts";

/**
 * Cross-organisation isolation sweep (access-control "Organisation data isolation"; roadmap
 * merge-hotspot 5). Discovers every non-public v1 route that takes a path parameter, calls it
 * as an owner of org A with the IDs of org B's records, and expects 404 every time.
 *
 * A route counts as `checked` only when at least one request that passes the route's own
 * `request.params` schema reached it and got the isolation answer. Enum parameters (such as
 * `:kind`) take each of their values and a numeric one (`:year`) a value its schema accepts.
 * Record parameters take org B's IDs, once as the same ID in every position and, for nested
 * records (`/runs/:runId/payslips/:payslipId`), once with a different ID per position. A route for
 * which no valid request could be built is reported in `untestable`, never as checked. A route
 * whose path parameters are all enums or numbers has no record ID to forge and is listed in
 * `notApplicable`.
 *
 * New modules need no registration: mount the module in V1_MODULES, seed org B with at least
 * one row of each of your tables, and the sweep covers your routes. Mutating routes need
 * `example.body` (a body that passes validation) or they are reported as untestable. Routes that
 * take no record ID in their path params may set `crossOrgExempt: "<reason>"`.
 */
export async function foreignIds(db: Db, orgId: string, opts: { perTable?: number } = {}): Promise<string[]> {
  const perTable = opts.perTable ?? 50;
  const ids = new Set<string>([orgId]);
  for (const table of Object.values(schema) as unknown[]) {
    if (!is(table, PgTable)) continue;
    const cols = getTableColumns(table) as Record<string, { name: string }>;
    const names = Object.values(cols).map((c) => c.name);
    if (!names.includes("org_id")) continue;
    const idCol = names.includes("id")
      ? "id"
      : names.includes("state_hash")
        ? "state_hash"
        : names.includes("token_hash")
          ? "token_hash"
          : null;
    if (!idCol) continue;
    const name = (table as unknown as Record<symbol, string>)[Symbol.for("drizzle:Name")];
    const rows = await db.execute<{ id: string }>(
      sql.raw(`select ${idCol}::text as id from "${name}" where org_id = '${orgId}' order by 1 limit ${perTable}`),
    );
    for (const row of (rows as unknown as { rows?: { id: string }[] }).rows ?? (rows as unknown as { id: string }[]))
      ids.add(row.id);
  }
  return [...ids];
}

export interface CrossOrgResult {
  /**
   * Routes where at least one request that passed parameter validation was routed to the handler
   * and answered (404, or a failure listed below). A request that validation of the query or body
   * rejected, or that the app routes to another handler (or none), does not count.
   */
  checked: string[];
  failures: string[];
  /** Routes the sweep could not exercise, with the reason. Treat any entry as a gap to close. */
  untestable: string[];
  /** Routes whose path parameters are all enums or numbers (a kind, a year): there is no record ID to forge. */
  notApplicable: string[];
  /** Per checked route: requests that reached the handler, and how many of them used a supplied related tuple. */
  exercised: Record<string, { requests: number; related: number }>;
  /**
   * Checked routes with two or more record IDs in the path for which no related tuple was supplied:
   * their parent and child IDs are unrelated, so a handler that only leaks a correctly paired record
   * would not be caught. Supply the pair through `relatedIdsOfB`.
   */
  nestedWithoutPairs: string[];
}

type ZodDef = { type?: string; [key: string]: unknown };

/** The definition of a path parameter's schema, looking through optional/default/pipe wrappers. */
function definition(schema: unknown): ZodDef | undefined {
  const def = (schema as { _zod?: { def?: ZodDef } } | undefined)?._zod?.def;
  switch (def?.type) {
    case "optional":
    case "nullable":
    case "default":
    case "prefault":
    case "readonly":
      return definition(def.innerType);
    case "pipe":
      return definition(def.in);
    default:
      return def;
  }
}

/** The values a path parameter can take when its schema is a finite set (enum, literal, or a union of those). */
function finiteValues(schema: unknown): string[] | null {
  const def = definition(schema);
  switch (def?.type) {
    case "enum":
      return [...new Set(Object.values(def.entries as Record<string, string | number>).map(String))];
    case "literal":
      return (def.values as unknown[]).map(String);
    case "union": {
      const parts = (def.options as unknown[]).map(finiteValues);
      return parts.every((p): p is string[] => p !== null) ? [...new Set(parts.flat())] : null;
    }
    default:
      return null;
  }
}

/** Probes for a numeric path parameter such as a calendar year: record IDs are UUIDs and hashes, never numbers. */
const NUMBER_PROBES = ["2026", "1", "0"];

/**
 * The values to send for a path parameter that selects rather than names a record: an enum or
 * literal (every value) or a number such as `:year` (the first probe its schema accepts). Null for
 * everything else, which is treated as a record ID.
 */
async function selectorValues(schema: z.ZodType | undefined): Promise<string[] | null> {
  const finite = finiteValues(schema);
  if (finite) return finite;
  if (schema && definition(schema)?.type === "number") {
    for (const probe of NUMBER_PROBES) if ((await schema.safeParseAsync(probe)).success) return [probe];
  }
  return null;
}

interface ParamSet {
  params: Record<string, string>;
  /** Built from a tuple the fixture supplied as a real parent/child pair. */
  related: boolean;
}

type ParamSets = { sets: ParamSet[]; nested: boolean } | { notApplicable: true } | { untestable: string };

/**
 * Every schema-valid path-parameter combination worth trying for a route: the selector values (enum, year) times
 * the foreign record IDs. Record IDs are tried as the same ID in every record position, with a different ID per
 * position, and as the related tuples the fixture supplied for exactly these parameter names.
 */
async function parameterSets(
  route: AnyRoute,
  names: string[],
  idsOfB: string[],
  related: readonly Record<string, string>[],
): Promise<ParamSets> {
  const schema = route.request?.params as z.ZodType;
  const shape = (schema as unknown as { shape: Record<string, z.ZodType> }).shape;
  const enums: (readonly [string, string[]])[] = [];
  for (const n of names) {
    const values = await selectorValues(shape[n]);
    if (values) enums.push([n, values]);
  }
  const recordNames = names.filter((n) => !enums.some(([e]) => e === n));
  if (!recordNames.length) return { notApplicable: true };
  // Each record position only ever receives IDs its own schema accepts (a UUID, a 64-character hash, …).
  const accepted: string[][] = [];
  for (const n of recordNames) {
    const ok: string[] = [];
    for (const id of idsOfB) if ((await (shape[n] as z.ZodType).safeParseAsync(id)).success) ok.push(id);
    if (!ok.length) return { untestable: `no foreign ID fits the path parameter "${n}" (${idsOfB.length} tried)` };
    accepted.push(ok);
  }
  const idTuples = new Map<string, { tuple: string[]; related: boolean }>();
  const addTuple = (tuple: string[], isRelated = false) => {
    const key = tuple.join("\0");
    idTuples.set(key, { tuple, related: isRelated || (idTuples.get(key)?.related ?? false) });
  };
  for (const id of idsOfB) if (accepted.every((ids) => ids.includes(id))) addTuple(recordNames.map(() => id));
  if (recordNames.length > 1) {
    const longest = Math.max(...accepted.map((ids) => ids.length));
    for (let i = 0; i < longest; i++) addTuple(accepted.map((ids, j) => ids[(i + j) % ids.length] as string));
    for (const pair of related) {
      const keys = Object.keys(pair);
      if (keys.length !== recordNames.length || !recordNames.every((n) => n in pair)) continue;
      const tuple = recordNames.map((n) => pair[n] as string);
      if (tuple.every((id, j) => (accepted[j] as string[]).includes(id))) addTuple(tuple, true);
    }
  }
  let enumCombos: Record<string, string>[] = [{}];
  for (const [n, values] of enums) enumCombos = enumCombos.flatMap((c) => values.map((v) => ({ ...c, [n]: v })));
  const sets: ParamSet[] = [];
  for (const combo of enumCombos) {
    for (const { tuple, related: isRelated } of idTuples.values()) {
      const params = { ...combo, ...Object.fromEntries(recordNames.map((n, i) => [n, tuple[i] as string])) };
      // The whole object must pass too (a cross-field rule can reject a combination the fields accept).
      if ((await schema.safeParseAsync(params)).success) sets.push({ params, related: isRelated });
    }
  }
  return sets.length
    ? { sets, nested: recordNames.length > 1 }
    : { untestable: "no generated path parameters passed the route's `request.params` schema" };
}

function pathWith(template: string, set: Record<string, string>): string {
  let path = template;
  for (const [name, value] of Object.entries(set)) {
    // `:name` may carry a Hono pattern, as in `:id{[0-9]+}`.
    path = path.replace(new RegExp(`:${name}(\\{[^}]*\\})?(?![A-Za-z0-9_])`), () => encodeURIComponent(value));
  }
  return path;
}

/**
 * True when the app would answer this request with the handler of the route at `template`: the first
 * matched entry that is not a wildcard (middleware, catch-alls) is the route Hono runs, and its
 * registered pattern must be the one under test. Overlapping patterns (`/items/:id` and
 * `/items/:other{[0-9]+}`) and "no such endpoint" fall out the same way, with no dependence on the
 * answer's status or wording.
 */
function routesTo(app: App, method: string, path: string, template: string): boolean {
  const [matched] = app.router.match(method, path) as unknown as [[[unknown, { path?: string }?], unknown][]];
  const winner = matched
    .map(([entry]) => entry[1]?.path)
    .find((registered) => typeof registered === "string" && !registered.endsWith("*"));
  return winner === template;
}

export async function sweepCrossOrg(input: {
  app: App;
  /** A client signed in as an owner of org A (the attacker's own organisation). */
  ownerOfA: TestClient;
  /** IDs of records belonging to org B. */
  idsOfB: string[];
  /**
   * Real parent/child records of org B, keyed by the path parameter names of the nested routes they
   * fit, e.g. `{ runId, payslipId }` read from one payslip row. A tuple is used for every route whose
   * record parameters are exactly those names. Without it a nested route only sees unrelated IDs.
   */
  relatedIdsOfB?: readonly Record<string, string>[];
  /** Defaults to every built-in v1 module. */
  modules?: readonly ApiModule[];
  /** Requests in flight at once (default 8). Results are reported in route/ID order either way. */
  concurrency?: number;
}): Promise<CrossOrgResult> {
  const modules = input.modules ?? allV1Modules();
  const result: CrossOrgResult = {
    checked: [],
    failures: [],
    untestable: [],
    notApplicable: [],
    exercised: {},
    nestedWithoutPairs: [],
  };
  const calls: {
    route: number;
    label: string;
    path: string;
    related: boolean;
    /** False when the app would answer this path with another route (or none): the request is not sent. */
    routed: boolean;
    init: RequestInit & { json?: unknown };
  }[] = [];
  const planned: { name: string; nested: boolean }[] = [];
  for (const module of modules) {
    for (const route of module.routes) {
      const params = pathParamNames(route.path);
      if (!params.length || route.access === "public" || route.crossOrgExempt) continue;
      const name = describeRoute(module, route);
      const needsBody = !!route.request?.body && !route.request.body.safeParse({}).success;
      if (needsBody && route.example?.body === undefined) {
        result.untestable.push(`${name}: add \`example.body\` so the sweep can call it`);
        continue;
      }
      const generated = await parameterSets(route, params, input.idsOfB, input.relatedIdsOfB ?? []);
      if ("notApplicable" in generated) {
        result.notApplicable.push(name);
        continue;
      }
      if ("untestable" in generated) {
        result.untestable.push(`${name}: ${generated.untestable}, so the isolation check never ran`);
        continue;
      }
      const index = planned.push({ name, nested: generated.nested }) - 1;
      const template = fullPath(module, route);
      for (const set of generated.sets) {
        calls.push({
          route: index,
          label: Object.values(set.params).join(" / "),
          path: pathWith(template, set.params),
          related: set.related,
          routed: routesTo(input.app, route.method.toUpperCase(), pathWith(template, set.params), template),
          init: {
            method: route.method.toUpperCase(),
            ...(route.request?.body ? { json: route.example?.body ?? {} } : {}),
          },
        });
      }
    }
  }
  const failures: (string | null)[] = new Array(calls.length).fill(null);
  /** Per route: requests that reached the handler, and those that did not, by reason. */
  const tally = planned.map(() => ({ reached: 0, related: 0, badParams: 0, unrouted: 0, invalid: 0 }));
  let next = 0;
  const worker = async () => {
    while (next < calls.length) {
      const i = next++;
      const { route, label, path, related, routed, init } = calls[i] as (typeof calls)[number];
      const { name } = planned[route] as (typeof planned)[number];
      const counts = tally[route] as (typeof tally)[number];
      if (!routed) {
        counts.unrouted++;
        continue;
      }
      const res = await input.ownerOfA.request(path, init);
      let body: { error?: { message?: string; details?: { target?: string } } } | null = null;
      if (res.status === 400) body = await res.json().catch(() => null);
      else await res.body?.cancel();
      if (res.status === 400) {
        const target = body?.error?.details?.target;
        if (target === "param") {
          // Our own schema check passed, so the server read the value differently: never reached the route.
          counts.badParams++;
        } else {
          counts.invalid++;
          failures[i] =
            `${name} with ${label}: 400 on the ${target ?? "request"}, so the isolation check did not run — fix example.body or send the required query`;
        }
        continue;
      }
      counts.reached++;
      if (related) counts.related++;
      if (res.status !== 404) failures[i] = `${name} with ${label}: expected 404, got ${res.status}`;
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, input.concurrency ?? 8) }, worker));
  planned.forEach(({ name, nested }, route) => {
    const counts = tally[route] as (typeof tally)[number];
    if (counts.reached) {
      result.checked.push(name);
      result.exercised[name] = { requests: counts.reached, related: counts.related };
      if (nested && !counts.related) result.nestedWithoutPairs.push(name);
    } else {
      const why = [
        counts.badParams ? `${counts.badParams} rejected as invalid path parameters` : "",
        counts.unrouted
          ? `${counts.unrouted} not routed to this route (no matching route, or another route answers the path)`
          : "",
        counts.invalid ? `${counts.invalid} rejected as an invalid query or body` : "",
      ].filter(Boolean);
      result.untestable.push(
        `${name}: no generated request reached the route (${why.join(", ")}), so the isolation check never ran`,
      );
    }
  });
  result.failures = failures.filter((o): o is string => o !== null);
  return result;
}
