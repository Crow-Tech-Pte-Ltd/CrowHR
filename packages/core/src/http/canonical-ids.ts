import { z } from "zod";

/**
 * One spelling per ID.
 *
 * PostgreSQL `uuid` columns compare case-insensitively (`A1B2…` and `a1b2…` are the same value),
 * but JavaScript strings do not. Every "is this me?", "is this in my team?" and "did this person
 * already decide?" comparison in the services is a string comparison, so an ID sent in capitals
 * could slip past a self-change check (an HR user correcting their own attendance) or make an
 * in-scope record look out of scope. IDs we generate and IDs the database returns are always
 * lowercase, so the one place where another spelling can enter is the request.
 *
 * Request schemas therefore declare every internal record ID with `uuidId()` (never a bare
 * `z.uuid()`), which validates exactly like `z.uuid()` and hands the handler the lowercase form.
 * Only declared IDs are touched: free text, provider-issued identifiers (an OIDC client ID),
 * payment references, passwords and tokens that happen to look like a UUID stay as the caller
 * sent them. `canonical-ids.test.ts` fails when a route schema uses `z.uuid()` directly.
 */

const UUID_SHAPE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** Whether the whole string is a UUID in the 8-4-4-4-12 form, in either case. */
export function isUuidShaped(value: string): boolean {
  return value.length === 36 && UUID_SHAPE.test(value);
}

/**
 * The canonical (lowercase) spelling of a UUID; any other string is returned unchanged. Only the
 * hyphenated 8-4-4-4-12 form is folded: the other forms Postgres tolerates (no hyphens, braces)
 * are not valid IDs for our schemas, and folding arbitrary 32-hex strings would corrupt tokens.
 */
export function canonicalUuid<T extends string>(value: T): T {
  return isUuidShaped(value) ? (value.toLowerCase() as T) : value;
}

/** Whether two IDs are the same record, whatever their case. False when either is missing. */
export function sameUuid(a: string | null | undefined, b: string | null | undefined): boolean {
  return a != null && b != null && canonicalUuid(a) === canonicalUuid(b);
}

/**
 * A record ID in a request: validates like `z.uuid()` (same messages, same OpenAPI output) and
 * yields the lowercase spelling. Use it for every path, query and body field that names one of our
 * records, including array items and record keys.
 */
export function uuidId(params?: Parameters<typeof z.uuid>[0]) {
  return z.uuid(params).overwrite((id) => id.toLowerCase());
}

/**
 * An object keyed by record ID (`{ [scheduleId]: "09:00" }`). Keys are lowercased like any other
 * ID. Two keys that differ only in case would silently merge into one, so that is refused with a
 * 400 that names the key: `scheduleStartTimes.<id>`.
 */
export function uuidRecord<V extends z.ZodType>(value: V) {
  return z.preprocess(
    (input, ctx) => {
      if (typeof input === "object" && input !== null && !Array.isArray(input)) {
        const seen = new Set<string>();
        for (const key of Object.keys(input)) {
          const canonical = canonicalUuid(key);
          if (seen.has(canonical)) {
            ctx.addIssue({
              code: "custom",
              message: "This ID is listed twice, possibly written in a different case. List each ID once.",
              path: [key],
            });
          }
          seen.add(canonical);
        }
      }
      return input;
    },
    z.record(uuidId(), value),
  );
}
