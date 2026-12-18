import { z, type ZodRawShape } from 'zod';
import type { ServerConfig, ToolTier } from '../config.js';
import type { InkyClient } from '../client.js';
import { RequestRejectedError } from '../errors.js';

export type Domain =
  | 'account'
  | 'teams'
  | 'usage'
  | 'messages'
  | 'statistics'
  | 'reported_mail'
  | 'allow_block'
  | 'vips'
  | 'admins'
  | 'reference';

export interface ToolContext {
  /** Build a client for this call from the request-scoped credentials. */
  client(): InkyClient;
  config: ServerConfig;
  /** HTTP request abort signal; aborted when the caller disconnects before the response finishes. */
  signal?: AbortSignal;
}

/** Registered MCP tool: schema, SEC tier, and handler. */
export interface ToolDefinition<S extends ZodRawShape = ZodRawShape> {
  name: string;
  title: string;
  description: string;
  domain: Domain;
  /** Conduit access tier (`read` | `admin`). All v1 handlers remain read-only. */
  tier: ToolTier;
  inputSchema: S;
  handler: (args: z.infer<z.ZodObject<S>>, ctx: ToolContext) => Promise<unknown>;
}

/** Identity helper that keeps handler argument types tied to the schema. */
export function defineTool<S extends ZodRawShape>(tool: ToolDefinition<S>): ToolDefinition<S> {
  return tool;
}

/** Tool shape before SEC tiers are applied in `tools/index.ts`. */
export type UntieredToolDefinition<S extends ZodRawShape = ZodRawShape> = Omit<ToolDefinition<S>, 'tier'>;

/** Identity helper for tools whose tier is assigned in the registry. */
export function defineUntieredTool<S extends ZodRawShape>(tool: UntieredToolDefinition<S>): UntieredToolDefinition<S> {
  return tool;
}

// ---------------------------------------------------------------------------
// Shared input schemas
// ---------------------------------------------------------------------------

export const teamIdSchema = z
  .string()
  .min(1)
  .max(256)
  .describe("Team or organization node id exactly as returned by inky_teams_list (org node ids start with '$'). Opaque; pass verbatim.");

export const opaqueIdSchema = (what: string) =>
  z.string().min(1).max(256).describe(`${what}, exactly as returned by the API. Opaque; pass verbatim.`);

export const cursorSchema = z
  .string()
  .min(1)
  .max(4096)
  .optional()
  .describe("Opaque next_cursor from a previous call of THIS tool with the SAME filters. Omit for the first page.");

export const limitSchema = (max: number, def: number) =>
  z.number().int().min(1).max(max).optional().describe(`Page size, 1-${max} (default ${def}).`);

export const dateTimeSchema = (what: string) =>
  z
    .string()
    .max(64)
    .refine((v) => !Number.isNaN(Date.parse(v)), "must be an ISO-8601 date-time, e.g. 2026-11-01T00:00:00Z")
    .optional()
    .describe(`${what} (ISO-8601 date-time, UTC, e.g. 2026-11-01T00:00:00Z).`);

export const dateSchema = (what: string) =>
  z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "must be YYYY-MM-DD")
    .optional()
    .describe(`${what} (YYYY-MM-DD, UTC day).`);

export const emailSchema = (what: string) => z.string().min(3).max(320).optional().describe(what);

// ---------------------------------------------------------------------------
// Output shaping
// ---------------------------------------------------------------------------

/** Shorten long free text (subjects, comments, URLs) to keep results bounded. */
export function clip(value: unknown, max: number): unknown {
  if (typeof value !== "string" || value.length <= max) return value;
  return `${value.slice(0, max)}… [${value.length - max} more chars]`;
}

/** Drop null / undefined fields so rows stay compact. */
export function compact<T extends Record<string, unknown>>(row: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [key, value] of Object.entries(row)) {
    if (value !== null && value !== undefined) (out as Record<string, unknown>)[key] = value;
  }
  return out;
}

/** Keep the first `max` items of an array and say how many were left out. */
export function capList<T>(items: readonly T[] | undefined | null, max: number): { items: T[]; omitted: number } {
  const list = items ?? [];
  return { items: list.slice(0, max), omitted: Math.max(0, list.length - max) };
}

export interface Pagination {
  next_cursor?: string | null;
  limit?: number;
}

export function pageInfo(pagination: Pagination | undefined, returned: number): Record<string, unknown> {
  const next = pagination?.next_cursor ?? null;
  return {
    returned,
    page_size: pagination?.limit,
    has_more: next !== null,
    next_cursor: next,
  };
}

export function reject(message: string): never {
  throw new RequestRejectedError(message);
}

function truncationEnvelope(message: string, meta?: Record<string, unknown>): string {
  return JSON.stringify(
    {
      delivery_incomplete: true,
      error: { code: "OUTPUT_TOO_LARGE", message },
      ...meta,
    },
    null,
    2,
  );
}

type OmittedRecordId = { team_id: string; record_id: string };

function stringifyEnvelope(value: Record<string, unknown>): string {
  return JSON.stringify(value, null, 2);
}

/**
 * Terminal overflow when no truncatable arrays remain. For reported-mail,
 * packs as many `omitted_records` ids as fit. For other tools, keeps the
 * small `output_truncated` collection/count summary so callers can reconcile.
 * Never exceeds `maxChars`.
 */
function fitRecoveryEnvelope(obj: Record<string, unknown>, maxChars: number): string {
  const all: OmittedRecordId[] = Array.isArray(obj.omitted_records)
    ? (obj.omitted_records as OmittedRecordId[]).filter(
        (r) => r && typeof r.team_id === "string" && typeof r.record_id === "string",
      )
    : [];
  const total = all.length;
  const continuation =
    "Rerun the list with a smaller limit so more omitted_records fit the output budget; fetch each delivered id via inky_reported_mail_get.";

  // Non-reported-mail (or records with no extractable ids): preserve the
  // truncation summary (field + shown + omitted) instead of emitting
  // omitted_count: 0 with an empty omitted_records list.
  if (total === 0) {
    const summary: Record<string, unknown> = {
      delivery_incomplete: true,
      error: {
        code: "OUTPUT_TOO_LARGE",
        message: "Result exceeded INKY_MAX_OUTPUT_CHARS after emptying truncatable arrays.",
      },
    };
    if (obj.poll_from_withheld === true) summary.poll_from_withheld = true;
    if (obj.output_truncated && typeof obj.output_truncated === "object") {
      const ot = obj.output_truncated as { field?: unknown; shown?: unknown; omitted?: unknown; note?: unknown };
      summary.output_truncated = {
        field: ot.field,
        shown: ot.shown,
        omitted: ot.omitted,
        note: ot.note,
      };
      if (typeof ot.field === "string") summary.truncated_field = ot.field;
      if (typeof ot.omitted === "number") summary.omitted_count = ot.omitted;
    }
    let text = stringifyEnvelope(summary);
    if (text.length <= maxChars) return text;
    // Drop the longer note first; keep field/count for reconcile.
    if (summary.output_truncated && typeof summary.output_truncated === "object") {
      const ot = { ...(summary.output_truncated as Record<string, unknown>) };
      delete ot.note;
      summary.output_truncated = ot;
      text = stringifyEnvelope(summary);
      if (text.length <= maxChars) return text;
    }
    const minimal = {
      delivery_incomplete: true,
      error: { code: "OUTPUT_TOO_LARGE", message: "Result exceeded INKY_MAX_OUTPUT_CHARS." },
      truncated_field: summary.truncated_field,
      omitted_count: summary.omitted_count,
    };
    text = stringifyEnvelope(minimal);
    if (text.length <= maxChars) return text;
    return truncationEnvelope("Result exceeded INKY_MAX_OUTPUT_CHARS and could not be shortened safely.");
  }

  const build = (keep: number): Record<string, unknown> => {
    const truncated = keep < total;
    // Intentionally omit bulky `output_truncated` here so recovery ids fit.
    const meta: Record<string, unknown> = {
      delivery_incomplete: true,
      omitted_count: total,
      omitted_records: all.slice(0, keep),
    };
    if (obj.poll_from_withheld === true) meta.poll_from_withheld = true;
    if (truncated) {
      meta.omitted_records_truncated = true;
      meta.omitted_records_continuation = continuation;
    }
    return {
      ...meta,
      error: {
        code: "OUTPUT_TOO_LARGE",
        message: "Result exceeded INKY_MAX_OUTPUT_CHARS after emptying truncatable arrays.",
      },
    };
  };

  // Complete envelope first: build(total) drops continuation fields, so sizes
  // are not monotonic with truncated prefixes. Prefer the full id list when it fits.
  const complete = build(total);
  let text = stringifyEnvelope(complete);
  if (text.length <= maxChars) return text;

  // Otherwise search only truncated prefixes (0..total-1), where metadata is consistent.
  let lo = 0;
  let hi = total - 1;
  let best = build(0);
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = build(mid);
    text = stringifyEnvelope(candidate);
    if (text.length <= maxChars) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  text = stringifyEnvelope(best);
  if (text.length <= maxChars) return text;

  // Even zero ids overflow (tiny budget): drop optional metadata.
  const minimal = {
    delivery_incomplete: true,
    error: { code: "OUTPUT_TOO_LARGE", message: "Result exceeded INKY_MAX_OUTPUT_CHARS." },
    omitted_count: total,
    omitted_records: [] as OmittedRecordId[],
    omitted_records_truncated: true,
    omitted_records_continuation: continuation,
  };
  text = stringifyEnvelope(minimal);
  if (text.length <= maxChars) return text;
  return truncationEnvelope("Result exceeded INKY_MAX_OUTPUT_CHARS and could not be shortened safely.");
}

/**
 * Serialise a tool result within the output budget. If it is too large, the
 * largest top-level arrays are shortened (never cut mid-JSON). When rows are
 * omitted, pagination / poll cursors are withheld so callers do not advance
 * past undelivered work. Fallback output is always valid JSON and never
 * exceeds `maxChars`.
 */
export function fitToBudget(result: unknown, maxChars: number): string {
  let text = JSON.stringify(result, null, 2);
  if (text.length <= maxChars) return text;
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return truncationEnvelope("Result exceeded INKY_MAX_OUTPUT_CHARS and could not be shortened safely.");
  }

  const obj = { ...(result as Record<string, unknown>) };
  const originalLengths = new Map<string, number>();

  const markIncompleteDelivery = (field: string, shown: number, originalCount: number): void => {
    const full = obj[field] as unknown[];
    // When reported-mail records are dropped for budget, keep identifiers so
    // callers can still fetch each omitted row via inky_reported_mail_get.
    if (field === "records" && shown < full.length) {
      const prior = Array.isArray(obj.omitted_records)
        ? (obj.omitted_records as OmittedRecordId[])
        : [];
      const seen = new Set(prior.map((r) => `${r.team_id}\0${r.record_id}`));
      const omittedIds = [...prior];
      for (const row of full.slice(shown)) {
        if (!row || typeof row !== "object") continue;
        const rec = row as Record<string, unknown>;
        const recordId = rec.record_id ?? rec.id;
        const teamId = rec.team_id;
        if (typeof recordId !== "string" || typeof teamId !== "string") continue;
        const key = `${teamId}\0${recordId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        omittedIds.push({ team_id: teamId, record_id: recordId });
      }
      if (omittedIds.length > 0) obj.omitted_records = omittedIds;
    }
    obj[field] = full.slice(0, shown);
    // Do not advance past omitted rows: clear next-page / poll watermarks.
    if ("next_cursor" in obj) obj.next_cursor = null;
    if ("has_more" in obj) obj.has_more = true;
    if ("poll_from" in obj) {
      delete obj.poll_from;
      obj.poll_from_withheld = true;
    }
    // `returned` must stay aligned with the paged collection it describes
    // (teams/records/…), never a sibling series like daily_totals_all_teams.
    if ("returned" in obj && Array.isArray(obj[field])) {
      const pageCollections = new Set([
        "teams",
        "records",
        "users",
        "entries",
        "messages",
        "matches",
        "actions",
        "items",
      ]);
      if (pageCollections.has(field)) {
        obj.returned = shown;
      }
    }
    obj.delivery_incomplete = true;
    obj.output_truncated = {
      field,
      shown,
      omitted: originalCount - shown,
      note:
        field === "records"
          ? "Partial page delivery. Do not advance poll_from or treat next_cursor as covering omitted rows. Retry with a smaller limit or narrower filters, or fetch omitted_records via inky_reported_mail_get."
          : "Partial page delivery. Do not advance cursors past omitted rows. Retry with a smaller limit or narrower filters.",
    };
  };

  for (;;) {
    text = JSON.stringify(obj, null, 2);
    const recordsEmpty = !Array.isArray(obj.records) || (obj.records as unknown[]).length === 0;
    const hasOmitted =
      Array.isArray(obj.omitted_records) && (obj.omitted_records as unknown[]).length > 0;
    // Once the page is empty, always finalize through fitRecoveryEnvelope so
    // omitted_records is capped to maxChars (with omitted_count / truncated flags).
    // Never return the unbounded intermediate id list as the tool result.
    if (recordsEmpty && hasOmitted) {
      return fitRecoveryEnvelope(obj, maxChars);
    }
    if (text.length <= maxChars) return text;

    // Recovery metadata arrays must not be trimmed away for budget in-loop;
    // the final recovery envelope packs as many ids as fit.
    const protectedArrays = new Set(["omitted_records"]);
    const arrayKeys = Object.keys(obj).filter(
      (k) => !protectedArrays.has(k) && Array.isArray(obj[k]) && (obj[k] as unknown[]).length > 0,
    );
    if (arrayKeys.length === 0) {
      return fitRecoveryEnvelope(obj, maxChars);
    }

    const key = arrayKeys.reduce((a, b) =>
      JSON.stringify(obj[a]).length >= JSON.stringify(obj[b]).length ? a : b,
    );
    const current = obj[key] as unknown[];
    if (!originalLengths.has(key)) originalLengths.set(key, current.length);
    const keep = Math.max(0, Math.floor(current.length * 0.75));
    markIncompleteDelivery(key, keep, originalLengths.get(key)!);
  }
}
