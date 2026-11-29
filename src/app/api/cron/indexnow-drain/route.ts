import { drainIndexNowQueue, INDEXNOW_BATCH_LIMIT } from "@/lib/indexnow";
import { isValidDrainToken } from "@/lib/email/drain-token";

// ============================================================================
// INTERNAL INDEXNOW DRAIN ROUTE
// ----------------------------------------------------------------------------
// POST-only cron target, gated EXACTLY like the email-drain route (same
// in-process token header, 404 otherwise). The worker's `scheduled()`
// handler calls this every 5 minutes; it sends one IndexNow batch (at most
// INDEXNOW_BATCH_LIMIT URLs) for the queued public content changes. No key
// configured: the drain is a silent no-op (`skipped: true`). Private,
// no-store, and excluded from the sitemap/prewarm (neither lists /api/*
// paths).
// ============================================================================

export const dynamic = "force-dynamic";

function notFound(): Response {
  return new Response("Not found", {
    status: 404,
    headers: { "Cache-Control": "private, no-store" },
  });
}

export async function POST(request: Request) {
  if (!isValidDrainToken(request.headers.get("x-email-drain-token"))) {
    return notFound();
  }
  const counts = await drainIndexNowQueue({ limit: INDEXNOW_BATCH_LIMIT });
  return Response.json(counts, {
    headers: { "Cache-Control": "private, no-store" },
  });
}

export async function GET() {
  return notFound();
}
