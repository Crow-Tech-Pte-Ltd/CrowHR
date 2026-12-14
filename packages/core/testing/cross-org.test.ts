import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { createApp } from "../src/app.ts";
import { AppError } from "../src/errors.ts";
import { defineModule, defineRoute } from "../src/http/route.ts";
import { organisationModule } from "../src/organisation/routes.ts";
import {
  clientAs,
  createTestDb,
  createTestDeps,
  seedMember,
  seedOrg,
  sweepCrossOrg,
  type TestClient,
  type TestDb,
} from "./index.ts";

/**
 * The isolation sweep's own tests (audit T1): a route counts as checked only when a request that
 * passes its parameter schema reached the handler and got the isolation answer.
 */
describe("sweepCrossOrg helper", () => {
  let t: TestDb;
  let deps: ReturnType<typeof createTestDeps>;
  let ownerOfA: TestClient;
  // Shaped like the real foreignIds(): record UUIDs plus session/token hashes.
  const uuidIds = Array.from({ length: 4 }, (_, i) => `00000000-0000-7000-8000-00000000b00${i}`);
  const idsOfB = [...uuidIds, "e".repeat(64)];

  const seen = {
    enumAndId: [] as { kind: string; id: string }[],
    nested: [] as { parentId: string; childId: string }[],
    yearAndId: [] as { year: number; id: string }[],
    never: 0,
    leaky: 0,
    body: [] as unknown[],
  };
  const notFound = () => new AppError("not_found", "No such record.");
  const stub = defineModule({
    name: "sweep-stub",
    basePath: "/sweep-stub",
    routes: [
      defineRoute({
        method: "get",
        path: "/things/:kind/:id",
        summary: "An enum plus a record ID",
        access: "authenticated",
        request: { params: z.object({ kind: z.enum(["alpha", "beta"]), id: z.uuid() }) },
        responses: { 200: z.object({ ok: z.boolean() }) },
        handler: ({ params }) => {
          seen.enumAndId.push(params);
          throw notFound();
        },
      }),
      defineRoute({
        method: "get",
        path: "/parents/:parentId/children/:childId",
        summary: "A child record under its parent",
        access: "authenticated",
        request: { params: z.object({ parentId: z.uuid(), childId: z.uuid() }) },
        responses: { 200: z.object({ ok: z.boolean() }) },
        handler: ({ params }) => {
          seen.nested.push(params);
          throw notFound();
        },
      }),
      defineRoute({
        method: "get",
        path: "/codes/:code",
        summary: "No foreign ID can ever be a valid code",
        access: "authenticated",
        request: { params: z.object({ code: z.string().regex(/^[A-Z]{3}$/) }) },
        responses: { 200: z.object({ ok: z.boolean() }) },
        handler: () => {
          seen.never++;
          throw notFound();
        },
      }),
      defineRoute({
        method: "get",
        path: "/kinds/:kind",
        summary: "Enum only, no record ID",
        access: "authenticated",
        request: { params: z.object({ kind: z.enum(["alpha", "beta"]) }) },
        responses: { 200: z.object({ ok: z.boolean() }) },
        handler: () => ({ ok: true }),
      }),
      defineRoute({
        method: "get",
        path: "/years/:year",
        summary: "A year, no record ID",
        access: "authenticated",
        request: { params: z.object({ year: z.coerce.number().int().min(2000).max(2100) }) },
        responses: { 200: z.object({ ok: z.boolean() }) },
        handler: () => ({ ok: true }),
      }),
      defineRoute({
        method: "get",
        path: "/years/:year/records/:id",
        summary: "A record filed under a year",
        access: "authenticated",
        request: { params: z.object({ year: z.coerce.number().int().min(2000).max(2100), id: z.uuid() }) },
        responses: { 200: z.object({ ok: z.boolean() }) },
        handler: ({ params }) => {
          seen.yearAndId.push(params);
          throw notFound();
        },
      }),
      defineRoute({
        method: "post",
        path: "/records/:id/rename",
        summary: "A mutation that needs a valid body",
        example: { body: { name: "Renamed" } },
        access: "authenticated",
        request: { params: z.object({ id: z.uuid() }), body: z.object({ name: z.string().min(1) }) },
        responses: { 200: z.object({ ok: z.boolean() }) },
        handler: ({ body }) => {
          seen.body.push(body);
          throw notFound();
        },
      }),
      defineRoute({
        method: "post",
        path: "/records/:id/no-example",
        summary: "A mutation without an example body",
        access: "authenticated",
        request: { params: z.object({ id: z.uuid() }), body: z.object({ name: z.string().min(1) }) },
        responses: { 200: z.object({ ok: z.boolean() }) },
        handler: () => {
          throw notFound();
        },
      }),
    ],
  });
  const leaky = defineModule({
    name: "sweep-leaky",
    basePath: "/sweep-leaky",
    routes: [
      defineRoute({
        method: "get",
        path: "/items/:kind/:id",
        summary: "Answers any ID, even another organisation's",
        access: "authenticated",
        request: { params: z.object({ kind: z.enum(["alpha", "beta"]), id: z.uuid() }) },
        responses: { 200: z.object({ ok: z.boolean() }) },
        handler: () => {
          seen.leaky++;
          return { ok: true };
        },
      }),
    ],
  });

  // A handler that only leaks a correctly paired child: no unrelated pair of foreign IDs finds it.
  const pairedChild = new Map([[uuidIds[0] as string, uuidIds[2] as string]]);
  const pairLeak = defineModule({
    name: "sweep-pair",
    basePath: "/sweep-pair",
    routes: [
      defineRoute({
        method: "get",
        path: "/parents/:parentId/children/:childId",
        summary: "Answers a child that belongs to its parent, whoever owns them",
        access: "authenticated",
        request: { params: z.object({ parentId: z.uuid(), childId: z.uuid() }) },
        responses: { 200: z.object({ ok: z.boolean() }) },
        handler: ({ params }) => {
          if (pairedChild.get(params.parentId) === params.childId) return { ok: true };
          throw notFound();
        },
      }),
    ],
  });
  // Requests the sweep can build but the app can never route or accept.
  const unreachable = defineModule({
    name: "sweep-unreachable",
    basePath: "/sweep-unreachable",
    routes: [
      defineRoute({
        method: "get",
        path: "/numbers/:num{[0-9]+}",
        summary: "Only numeric segments are routed, so a UUID never reaches the handler",
        access: "authenticated",
        request: { params: z.object({ num: z.string() }) },
        responses: { 200: z.object({ ok: z.boolean() }) },
        handler: () => {
          throw notFound();
        },
      }),
      defineRoute({
        method: "get",
        path: "/months/:id",
        summary: "A listing that needs a query parameter the sweep does not send",
        access: "authenticated",
        request: { params: z.object({ id: z.uuid() }), query: z.object({ month: z.string() }) },
        responses: { 200: z.object({ ok: z.boolean() }) },
        handler: () => {
          throw notFound();
        },
      }),
    ],
  });

  // Overlapping patterns: a request for a UUID can only be answered by `/items/:id`, so a hit on it
  // is not a hit on `/items/:other{[0-9]+}` even though both answer 404 for a record that is not there.
  const overlapping = defineModule({
    name: "sweep-overlap",
    basePath: "/sweep-overlap",
    routes: [
      defineRoute({
        method: "get",
        path: "/items/:other{[0-9]+}",
        summary: "Numeric items",
        access: "authenticated",
        request: { params: z.object({ other: z.string() }) },
        responses: { 200: z.object({ ok: z.boolean() }) },
        handler: () => {
          throw notFound();
        },
      }),
      defineRoute({
        method: "get",
        path: "/items/:id",
        summary: "Any item",
        access: "authenticated",
        request: { params: z.object({ id: z.uuid() }) },
        responses: { 200: z.object({ ok: z.boolean() }) },
        handler: () => {
          throw notFound();
        },
      }),
    ],
  });

  beforeAll(async () => {
    t = await createTestDb();
    deps = createTestDeps(t.db);
    const app = createApp(deps, { modules: [stub, leaky, pairLeak, unreachable, overlapping] });
    const a = await seedOrg(deps, { slug: "org-a" });
    ownerOfA = await clientAs(app, deps, await seedMember(deps, a.id, { roles: ["owner"] }));
    sweepApp = app;
  });
  afterAll(() => t.close());
  let sweepApp: ReturnType<typeof createApp>;

  const sweep = (modules: Parameters<typeof sweepCrossOrg>[0]["modules"]) =>
    sweepCrossOrg({ app: sweepApp, ownerOfA, idsOfB, modules });

  it("supplies every value of an enum parameter next to the foreign record ID", async () => {
    seen.enumAndId.length = 0;
    const result = await sweep([stub]);
    expect(result.checked).toContain("GET /api/v1/sweep-stub/things/:kind/:id");
    expect(new Set(seen.enumAndId.map((p) => p.kind))).toEqual(new Set(["alpha", "beta"]));
    // The ID position only ever receives record IDs, and every foreign UUID is tried with every kind.
    expect(new Set(seen.enumAndId.map((p) => p.id))).toEqual(new Set(uuidIds));
    expect(seen.enumAndId).toHaveLength(2 * uuidIds.length);
  });

  it("uses distinct IDs for a parent and its child as well as one ID everywhere", async () => {
    seen.nested.length = 0;
    const result = await sweep([stub]);
    expect(result.checked).toContain("GET /api/v1/sweep-stub/parents/:parentId/children/:childId");
    expect(seen.nested.some((p) => p.parentId === p.childId)).toBe(true);
    expect(seen.nested.some((p) => p.parentId !== p.childId)).toBe(true);
    // Every foreign ID is tried in the parent position and in the child position.
    expect(new Set(seen.nested.map((p) => p.parentId))).toEqual(new Set(uuidIds));
    expect(new Set(seen.nested.map((p) => p.childId))).toEqual(new Set(uuidIds));
  });

  it("reports a route whose generated requests all fail validation as untestable, not checked", async () => {
    seen.never = 0;
    const result = await sweep([stub]);
    expect(result.checked).not.toContain("GET /api/v1/sweep-stub/codes/:code");
    expect(result.untestable.filter((u) => u.startsWith("GET /api/v1/sweep-stub/codes/:code"))).toHaveLength(1);
    expect(result.untestable.join("\n")).toMatch(/codes\/:code: .*no foreign ID fits the path parameter "code"/);
    expect(seen.never).toBe(0);
    expect(result.failures).toEqual([]);
  });

  it("does not count a route with only enum or year path parameters as checked", async () => {
    const result = await sweep([stub]);
    for (const route of ["GET /api/v1/sweep-stub/kinds/:kind", "GET /api/v1/sweep-stub/years/:year"]) {
      expect(result.checked).not.toContain(route);
      expect(result.untestable.join("\n")).not.toContain(route);
    }
    expect(result.notApplicable).toEqual(["GET /api/v1/sweep-stub/kinds/:kind", "GET /api/v1/sweep-stub/years/:year"]);
  });

  it("sends a year the schema accepts next to the foreign record ID", async () => {
    seen.yearAndId.length = 0;
    const result = await sweep([stub]);
    expect(result.checked).toContain("GET /api/v1/sweep-stub/years/:year/records/:id");
    expect(seen.yearAndId).toHaveLength(uuidIds.length);
    expect(new Set(seen.yearAndId.map((p) => p.id))).toEqual(new Set(uuidIds));
    expect(seen.yearAndId.every((p) => p.year === 2026)).toBe(true);
  });

  it("sends the example body, and asks for one when a mutation has none", async () => {
    seen.body.length = 0;
    const result = await sweep([stub]);
    expect(result.checked).toContain("POST /api/v1/sweep-stub/records/:id/rename");
    expect(seen.body.length).toBeGreaterThan(0);
    expect(seen.body.every((b) => JSON.stringify(b) === JSON.stringify({ name: "Renamed" }))).toBe(true);
    expect(result.untestable).toContain(
      "POST /api/v1/sweep-stub/records/:id/no-example: add `example.body` so the sweep can call it",
    );
  });

  it("reports a route that answers a foreign record as a failure, with the values it was called with", async () => {
    seen.leaky = 0;
    const result = await sweep([leaky]);
    expect(seen.leaky).toBe(2 * uuidIds.length);
    expect(result.checked).toEqual(["GET /api/v1/sweep-leaky/items/:kind/:id"]);
    expect(result.failures).toHaveLength(2 * uuidIds.length);
    expect(result.failures[0]).toMatch(/GET \/api\/v1\/sweep-leaky\/items\/:kind\/:id with .*: expected 404, got 200/);
  });

  it("reports how many valid requests reached each route", async () => {
    const result = await sweep([stub]);
    expect(result.exercised["GET /api/v1/sweep-stub/things/:kind/:id"]).toEqual({
      requests: 2 * uuidIds.length,
      related: 0,
    });
    expect(result.exercised["GET /api/v1/sweep-stub/codes/:code"]).toBeUndefined();
    expect(result.exercised["GET /api/v1/sweep-stub/kinds/:kind"]).toBeUndefined();
  });

  it("does not count requests the app could not route to the handler", async () => {
    const result = await sweep([unreachable]);
    expect(result.checked).not.toContain("GET /api/v1/sweep-unreachable/numbers/:num{[0-9]+}");
    expect(result.untestable.join("\n")).toMatch(
      /sweep-unreachable\/numbers\/:num\{\[0-9\]\+\}: no generated request reached the route .*another route/,
    );
  });

  it("credits a request to the route that answered it, not to an overlapping pattern", async () => {
    const result = await sweep([overlapping]);
    expect(result.checked).toEqual(["GET /api/v1/sweep-overlap/items/:id"]);
    expect(result.exercised["GET /api/v1/sweep-overlap/items/:id"]?.requests).toBe(uuidIds.length);
    expect(result.exercised["GET /api/v1/sweep-overlap/items/:other{[0-9]+}"]).toBeUndefined();
    expect(result.untestable.join("\n")).toMatch(
      /sweep-overlap\/items\/:other\{\[0-9\]\+\}: no generated request reached the route/,
    );
  });

  it("does not count requests that failed validation of the query or body", async () => {
    const result = await sweep([unreachable]);
    expect(result.checked).not.toContain("GET /api/v1/sweep-unreachable/months/:id");
    expect(result.untestable.join("\n")).toMatch(
      /sweep-unreachable\/months\/:id: no generated request reached the route/,
    );
    expect(result.failures.some((f) => /sweep-unreachable\/months\/:id with .*: 400 on the query/.test(f))).toBe(true);
  });

  it("finds a leak that only a correctly paired parent and child expose, when the fixture supplies the pair", async () => {
    const route = "GET /api/v1/sweep-pair/parents/:parentId/children/:childId";
    const blind = await sweep([pairLeak]);
    // Unrelated IDs never meet the pair, so without the pair the sweep passes and says what it lacks.
    expect(blind.failures).toEqual([]);
    expect(blind.nestedWithoutPairs).toEqual([route]);
    expect(blind.exercised[route]?.related).toBe(0);

    const withPair = await sweepCrossOrg({
      app: sweepApp,
      ownerOfA,
      idsOfB,
      modules: [pairLeak],
      relatedIdsOfB: [
        { parentId: uuidIds[0] as string, childId: uuidIds[2] as string },
        { runId: "00000000-0000-7000-8000-00000000c001", itemId: "00000000-0000-7000-8000-00000000c002" }, // another route's pair
      ],
    });
    expect(withPair.nestedWithoutPairs).toEqual([]);
    expect(withPair.exercised[route]?.related).toBe(1);
    expect(withPair.failures).toHaveLength(1);
    expect(withPair.failures[0]).toContain(`${route} with ${uuidIds[0]} / ${uuidIds[2]}: expected 404, got 200`);
  });

  it("covers the real structure routes with a valid kind and a record ID", async () => {
    const app = createApp(deps);
    const a = await seedOrg(deps, { slug: "org-structure-a" });
    const owner = await clientAs(app, deps, await seedMember(deps, a.id, { roles: ["owner"] }));
    const result = await sweepCrossOrg({ app, ownerOfA: owner, idsOfB, modules: [organisationModule] });
    expect(result.failures).toEqual([]);
    expect(result.untestable).toEqual([]);
    expect(result.checked).toEqual(
      expect.arrayContaining([
        "PATCH /api/v1/organisation/structure/:kind/:id",
        "POST /api/v1/organisation/structure/:kind/:id/archive",
      ]),
    );
    // Four kinds times four foreign UUIDs: each request had a valid kind and reached the handler.
    for (const route of [
      "PATCH /api/v1/organisation/structure/:kind/:id",
      "POST /api/v1/organisation/structure/:kind/:id/archive",
    ]) {
      expect(result.exercised[route]?.requests).toBe(4 * uuidIds.length);
    }
    // The two list/create routes name only a kind: nothing foreign to send.
    expect(result.notApplicable).toEqual([
      "GET /api/v1/organisation/structure/:kind",
      "POST /api/v1/organisation/structure/:kind",
    ]);
  });
});
