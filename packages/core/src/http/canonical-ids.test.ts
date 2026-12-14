import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createTestDb, createTestDeps } from "../../testing/index.ts";
import { createApp } from "../app.ts";
import { employees } from "../db/schema/employees.ts";
import type { Db } from "../db/types.ts";
import type { ErrorEnvelope } from "../errors.ts";
import { canonicalUuid, isUuidShaped, sameUuid, uuidId, uuidRecord } from "./canonical-ids.ts";
import { defineModule, defineRoute } from "./route.ts";
import { validate } from "./validate.ts";

const A = "01A18F78-7A80-7BF0-8566-0113BB827B62";
const a = A.toLowerCase();
const B = "0194B2C3-D4E5-7F60-9A1B-2C3D4E5F6A7B";
const b = B.toLowerCase();

describe("canonicalUuid", () => {
  it("lowercases a UUID and leaves every other string alone", () => {
    expect(canonicalUuid(A)).toBe(a);
    expect(canonicalUuid(a)).toBe(a);
    expect(canonicalUuid("00000000-0000-0000-0000-000000000000")).toBe("00000000-0000-0000-0000-000000000000");
    for (const other of [
      "",
      "Kopi Kaki",
      "ABCDEF",
      `${A}\n`,
      ` ${A}`,
      `${A}x`,
      A.replaceAll("-", ""), // Postgres would accept this form; it is not a canonical ID, so it is left for validation
      `{${A}}`,
      "ZZZZZZZZ-7A80-7BF0-8566-0113BB827B62",
    ]) {
      expect(canonicalUuid(other), JSON.stringify(other)).toBe(other);
    }
  });

  it("sameUuid compares in canonical form", () => {
    expect(sameUuid(A, a)).toBe(true);
    expect(sameUuid(a, b)).toBe(false);
    expect(sameUuid(null, a)).toBe(false);
    expect(sameUuid(undefined, undefined)).toBe(false);
    expect(isUuidShaped(A)).toBe(true);
    expect(isUuidShaped("Tan Mei Ling")).toBe(false);
  });
});

describe("uuidId", () => {
  it("accepts either case, yields lowercase, and still rejects what z.uuid() rejects", () => {
    expect(uuidId().parse(A)).toBe(a);
    expect(uuidId().parse(a)).toBe(a);
    expect(uuidId().nullable().optional().parse(A)).toBe(a);
    expect(uuidId().nullable().optional().parse(null)).toBeNull();
    expect(z.array(uuidId()).parse([A, B])).toEqual([a, b]);
    expect(z.object({ ids: z.array(uuidId()).max(2) }).parse({ ids: [A] })).toEqual({ ids: [a] });
    for (const bad of ["", "nope", A.slice(1), A.replaceAll("-", ""), `{${A}}`, `${A} `]) {
      expect(uuidId().safeParse(bad).success, JSON.stringify(bad)).toBe(false);
      expect(z.uuid().safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("keeps the custom message and the OpenAPI output of z.uuid()", () => {
    const issue = uuidId({ error: "Pick a claim type." }).safeParse("x");
    expect(issue.success ? null : issue.error.issues[0]?.message).toBe("Pick a claim type.");
    for (const io of ["input", "output"] as const) {
      expect(z.toJSONSchema(uuidId(), { io })).toEqual(z.toJSONSchema(z.uuid(), { io }));
    }
  });

  it("lowercases the keys of a uuid-keyed record and refuses one ID written twice", () => {
    const schema = z.object({ starts: uuidRecord(z.string()) });
    expect(schema.parse({ starts: { [A]: "09:00", [B.toLowerCase()]: "10:00" } })).toEqual({
      starts: { [a]: "09:00", [b]: "10:00" },
    });
    const twice = schema.safeParse({ starts: { [A]: "09:00", [a]: "10:00" } });
    expect(twice.success).toBe(false);
    expect(twice.success ? [] : twice.error.issues.map((i) => i.path.join("."))).toEqual([`starts.${a}`]);
    expect(schema.safeParse({ starts: { "not-an-id": "09:00" } }).success).toBe(false);
    expect(z.toJSONSchema(uuidRecord(z.string()), { io: "input", unrepresentable: "any" })).toEqual(
      z.toJSONSchema(z.record(z.uuid(), z.string()), { io: "input", unrepresentable: "any" }),
    );
  });

  it("finds a bare uuid() call in code, and ignores comments, strings and other names", () => {
    const calls = (source: string) => bareUuidCalls(source, "x.ts");
    expect(calls("const a = z.uuid();")).toEqual(["x.ts:1"]);
    expect(calls("const a = z.string().uuid();")).toEqual(["x.ts:1"]);
    expect(calls("const a = z\n  .uuidv7(\n  );")).toEqual(["x.ts:2"]);
    expect(calls("// a bare z.uuid() would keep capitals\nconst a = 1;")).toEqual([]);
    expect(calls("/* z.uuid() */ const a = 1;\n/**\n * z.guid()\n */")).toEqual([]);
    expect(calls('const text = "z.uuid()"; const url = "https://x.sg/z.uuid()";')).toEqual([]);
    expect(calls("const a = uuidId(); const b = uuidRecord(time); const c = id.uuid;")).toEqual([]);
  });

  it("no route schema declares an ID with a bare z.uuid()", () => {
    const root = fileURLToPath(new URL("..", import.meta.url));
    const offenders: string[] = [];
    const visit = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== "node_modules") visit(path);
        } else if (/\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name) && entry.name !== "canonical-ids.ts") {
          offenders.push(...bareUuidCalls(readFileSync(path, "utf8"), path.slice(root.length)));
        }
      }
    };
    visit(root);
    expect(offenders, "use uuidId() from http/canonical-ids.ts, so IDs reach handlers in lowercase").toEqual([]);
  });
});

/**
 * Calls to zod's `uuid()`, `guid()` or `uuidv1()`..`uuidv8()` (as `z.uuid()` or chained `.uuid()`) in
 * code, as `file:line`. Read from the syntax tree, so a comment or string that mentions one is not a call.
 */
function bareUuidCalls(source: string, file: string): string[] {
  const found: string[] = [];
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      /^(uuid|guid|uuidv[1-8])$/.test(node.expression.name.text)
    ) {
      const line = sourceFile.getLineAndCharacterOfPosition(node.expression.name.getStart(sourceFile)).line + 1;
      found.push(`${file}:${line}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

const probe = defineModule({
  name: "probe",
  basePath: "/probe",
  routes: [
    defineRoute({
      method: "get",
      path: "/:id",
      summary: "Echo the IDs the handler sees",
      access: "public",
      request: {
        params: z.object({ id: uuidId() }),
        query: z.object({ other: uuidId().optional(), note: z.string().optional() }),
      },
      responses: { 200: z.object({ id: z.string(), other: z.string().nullable(), note: z.string().nullable() }) },
      handler: ({ params, query }) => ({ id: params.id, other: query.other ?? null, note: query.note ?? null }),
    }),
    defineRoute({
      method: "post",
      path: "/",
      summary: "Echo a body",
      access: "public",
      request: {
        body: z.object({
          employeeId: uuidId(),
          lines: z.array(z.object({ claimTypeId: uuidId(), receiptIds: z.array(uuidId()) })),
          starts: uuidRecord(z.string()),
          clientId: z.string().optional(),
          paymentReference: z.string().optional(),
          password: z.string().optional(),
          note: z.string().optional(),
        }),
      },
      responses: { 200: z.object({ echoed: z.unknown() }) },
      handler: ({ body }) => ({ echoed: body }),
    }),
  ],
});

describe("route validation hands handlers lowercase IDs, and only IDs", () => {
  const app = createApp(createTestDeps({} as Db), { modules: [probe] });
  const post = (body: unknown) =>
    app.request("/api/v1/probe", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  it("path parameters and query IDs arrive in lowercase; a free-text query value is not an ID", async () => {
    const res = await app.request(`/api/v1/probe/${A}?other=${B}&note=${A}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: a, other: b, note: A });
  });

  it("body IDs arrive in lowercase at any depth, record keys included", async () => {
    const res = await post({
      employeeId: A,
      lines: [{ claimTypeId: B, receiptIds: [A, B] }],
      starts: { [A]: "09:00" },
    });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await res.json()).toEqual({
      echoed: { employeeId: a, lines: [{ claimTypeId: b, receiptIds: [a, b] }], starts: { [a]: "09:00" } },
    });
  });

  it("provider identifiers, payment references, passwords and notes that look like a UUID stay as sent", async () => {
    const res = await post({
      employeeId: A,
      lines: [],
      starts: {},
      clientId: A, // an Entra application ID is a provider-issued identifier, not one of our records
      paymentReference: A,
      password: A,
      note: A,
    });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await res.json()).toEqual({
      echoed: { employeeId: a, lines: [], starts: {}, clientId: A, paymentReference: A, password: A, note: A },
    });
  });

  it("a bad ID is still a 400 naming the field, and an ID listed twice names its full path", async () => {
    const bad = await app.request(`/api/v1/probe/${A.slice(1)}`);
    expect(bad.status).toBe(400);
    const dup = await post({ employeeId: A, lines: [], starts: { [A]: "09:00", [a]: "10:00" } });
    expect(dup.status).toBe(400);
    const issues = ((await dup.json()) as ErrorEnvelope).error.details as { issues: { path: string }[] };
    expect(issues.issues.map((i) => i.path)).toEqual([`starts.${a}`]);
  });

  it("the standalone validate() helper accepts the same schemas", async () => {
    const hono = new Hono();
    hono.post("/", validate("json", z.object({ ids: z.array(uuidId()) })), (c) => c.json(c.req.valid("json")));
    const res = await hono.request("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids: [A, B] }),
    });
    expect(await res.json()).toEqual({ ids: [a, b] });
  });
});

describe("IDs that come from the database are already canonical", () => {
  it("Postgres hands back lowercase UUIDs, so session and actor IDs never need folding", async () => {
    const t = await createTestDb();
    try {
      const deps = createTestDeps(t.db);
      const { seedOrg, seedEmployee } = await import("../../testing/fixtures.ts");
      const org = await seedOrg(deps);
      const id = await seedEmployee(deps, org.id, { id: A });
      expect(id).toBe(A);
      const rows = await deps.db.select({ id: employees.id }).from(employees);
      expect(rows.map((r) => r.id)).toEqual([a]);
    } finally {
      await t.close();
    }
  });
});
