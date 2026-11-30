import { getRequestClientIpHash } from "@/features/public-intake/rate-limit";
import { parseCspReportBody } from "@/features/csp/types";
import { recordCspViolation } from "@/features/csp/service";

// ============================================================================
// CSP REPORT-ONLY COLLECTOR
// ----------------------------------------------------------------------------
// Receives browser violation reports for the report-only policy in
// next.config.ts. Always answers 204 with no-store so the endpoint can never
// be used as an oracle or cached. Junk (wrong content type, bad JSON,
// unknown shape, invalid directive) is dropped silently. Valid reports are
// aggregated into the business-event ledger behind per-IP and global
// fixed-window budgets, so a hostile client cannot blow the D1 write budget.
// Full URLs (with query strings) are never logged or stored: only the
// blocked-uri origin and the document path reach the ledger.
// ============================================================================

export const dynamic = "force-dynamic";

/** Caps one request's JSON body; larger payloads are dropped unread. */
const MAX_BODY_BYTES = 20 * 1024;

function noContent(): Response {
  return new Response(null, {
    status: 204,
    headers: { "Cache-Control": "no-store" },
  });
}

export async function POST(request: Request) {
  try {
    const contentType = (request.headers.get("content-type") ?? "")
      .toLowerCase()
      .split(";")[0]
      ?.trim();
    if (
      contentType !== "application/csp-report" &&
      contentType !== "application/reports+json"
    ) {
      return noContent();
    }
    const text = await request.text();
    if (!text || text.length > MAX_BODY_BYTES) return noContent();
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return noContent();
    }
    const violation = parseCspReportBody(body);
    if (!violation) return noContent();

    const clientIpHash = await getRequestClientIpHash();
    await recordCspViolation(violation, { clientIpHash });
    return noContent();
  } catch (error) {
    // Never reflect report content (it may hold full URLs); log the cause.
    console.error(
      "[csp-report] collector failed:",
      error instanceof Error ? error.message : String(error),
    );
    return noContent();
  }
}

export async function GET() {
  return noContent();
}
