import { and, count, desc, eq, gte, sql } from "drizzle-orm";

import { requireAdmin } from "@/lib/auth";
import { businessEvents, getDb } from "@/lib/db";
import {
  PUBLIC_IP_LIMITS,
  consumePublicFixedWindowLimit,
  consumePublicIpLimit,
} from "@/features/public-intake/rate-limit";
import { recordBusinessEventBestEffort } from "@/features/analytics/service";
import {
  CSP_REPORT_BUDGET,
  type CspViolation,
  type CspViolationSummary,
  parseCspReportBody,
} from "./types";

export { parseCspReportBody };

/**
 * Admits one parsed violation into the business-event ledger, aggregated by
 * (directive, blocked origin, UTC hour): the first report in a bucket writes
 * one `csp_violation` row, later reports in the same bucket are deduped by
 * the unique dedupe key and cost no extra row. Per-IP bucket first, then the
 * shared budget, mirroring the public analytics admission order.
 */
export async function recordCspViolation(
  violation: CspViolation,
  params?: { now?: Date; clientIpHash?: string | null },
): Promise<boolean> {
  const now = params?.now ?? new Date();
  if (params?.clientIpHash) {
    const ipAllowed = await consumePublicIpLimit({
      ipHash: params.clientIpHash,
      limit: PUBLIC_IP_LIMITS.csp,
      now,
    });
    if (!ipAllowed) return false;
  }
  const admitted = await consumePublicFixedWindowLimit({
    scopeKey: CSP_REPORT_BUDGET.scopeKey,
    now,
    windowMinutes: CSP_REPORT_BUDGET.windowMinutes,
    maxCount: CSP_REPORT_BUDGET.maxCount,
  });
  if (!admitted) return false;

  const hourBucket = Math.floor(now.getTime() / 3_600_000);
  // Dedupe key carries only the bucket identity (directive, origin, hour):
  // document paths and line numbers vary per page and must not fan out rows.
  const dedupeKey = `csp:${violation.effectiveDirective}:${violation.blockedOrigin}:${hourBucket}`.slice(
    0,
    240,
  );
  return recordBusinessEventBestEffort({
    dedupeKey,
    eventName: "csp_violation",
    subjectType: "PUBLIC",
    route: violation.documentPath.slice(0, 180),
    surface: violation.effectiveDirective.slice(0, 120),
    metadata: {
      blocked_origin: violation.blockedOrigin.slice(0, 100),
      effective_directive: violation.effectiveDirective.slice(0, 64),
      document_path: violation.documentPath.slice(0, 180),
      line: violation.line,
      column: violation.column,
    },
    occurredAt: now,
  });
}

/**
 * Top CSP violations by (directive, blocked origin) over the window.
 * Indexed read on (event_name, occurred_at); grouped in SQLite over at most
 * the window's rows, capped at `limit` groups.
 */
export async function getCspTopViolations(params?: {
  windowDays?: number;
  limit?: number;
  now?: Date;
}): Promise<CspViolationSummary> {
  const now = params?.now ?? new Date();
  const windowDays = Math.max(1, Math.min(params?.windowDays ?? 7, 90));
  const limit = Math.max(1, Math.min(params?.limit ?? 20, 100));
  const windowStart = new Date(now.getTime() - windowDays * 24 * 60 * 60 * 1000);
  const windowSeconds = Math.floor(windowStart.getTime() / 1000);

  const db = await getDb();
  const rows = await db
    .select({
      directive: businessEvents.surface,
      origin: sql<string | null>`json_extract(${businessEvents.metadata}, '$.blocked_origin')`,
      total: count(),
    })
    .from(businessEvents)
    .where(
      and(
        eq(businessEvents.eventName, "csp_violation"),
        gte(businessEvents.occurredAt, windowSeconds),
      ),
    )
    .groupBy(
      businessEvents.surface,
      sql`json_extract(${businessEvents.metadata}, '$.blocked_origin')`,
    )
    .orderBy(desc(count()))
    .limit(limit)
    .all();

  // Each stored row is one (directive, origin, UTC hour) bucket, so counts
  // are "hours observed", not raw report volume.
  const totalRow = await db
    .select({ total: count() })
    .from(businessEvents)
    .where(and(eq(businessEvents.eventName, "csp_violation"), gte(businessEvents.occurredAt, windowSeconds)))
    .get();

  const items = rows
    .filter(
      (row): row is typeof row & { directive: string } =>
        typeof row.directive === "string" && row.directive.length > 0,
    )
    .map((row) => ({
      effectiveDirective: row.directive,
      blockedOrigin:
        typeof row.origin === "string" && row.origin.length > 0
          ? row.origin
          : "other",
      count: Number(row.total ?? 0),
    }));
  return {
    windowDays,
    windowStart: windowStart.toISOString(),
    generatedAt: now.toISOString(),
    total: Number(totalRow?.total ?? 0),
    items,
  };
}

/** Admin-only read for the Studio CSP card (server-side auth, every call). */

/** Admin-gated read of the same summary (for callers outside the guarded Studio dashboard). */
export async function getCspTopViolationsForAdmin(params?: {
  windowDays?: number;
  limit?: number;
  now?: Date;
}): Promise<CspViolationSummary> {
  await requireAdmin();
  return getCspTopViolations(params);
}
