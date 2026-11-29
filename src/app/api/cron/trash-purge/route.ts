import { TRASH_PURGE_BATCH_LIMIT } from "@/features/publishing/lifecycle";
import { purgeExpiredTrash } from "@/features/trash/service";
import {
  AUDIT_PRUNE_BATCH_LIMIT,
  isAuditChainConflict,
  pruneAuditLog,
} from "@/features/audit/service";
import { archiveEndedCampaigns, queueStartedCampaigns } from "@/features/landing-pages/service";
import { revalidatePath } from "next/cache";
import { isValidDrainToken } from "@/lib/email/drain-token";
import { isUniqueConstraintError } from "@/lib/db/sqlite-errors";

// ============================================================================
// INTERNAL TRASH PURGE ROUTE (§1 lifecycle auto-purge)
// ----------------------------------------------------------------------------
// POST-only cron target. The worker's `scheduled()` handler calls this
// in-process with the per-isolate drain token; every other caller (missing or
// wrong token, or a GET) gets a 404. Deletes (a few per type per run) items
// trashed longer than the retention window, with the same dependency checks
// as manual permanent delete — protected items stay in Trash and stay flagged.
// Also prunes audit rows older than the audit retention window (small bounded
// batch with a chained checkpoint row). Private, no-store, and excluded from
// the sitemap/prewarm (neither lists /api/* paths).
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
  const now = new Date();
  const purged = await purgeExpiredTrash(now, TRASH_PURGE_BATCH_LIMIT);
  // Campaigns past their end date move to archived (bounded per run).
  const archivedIds = await archiveEndedCampaigns(now, 20);
  // Scheduled campaigns whose starts_at just passed flipped 404 -> live.
  const startedIds = await queueStartedCampaigns(now, 20);
  if (archivedIds.length > 0 || startedIds.length > 0) {
    revalidatePath("/sitemap.xml");
    revalidatePath("/admin/content");
  }
  // Audit retention (400-day window): prune old rows in a small bounded
  // batch. Each prune appends a chained checkpoint row so verification
  // stays anchored on the oldest surviving row. A lost race against a
  // concurrent append rolls the atomic prune batch back instead of half
  // committing, so report it as "nothing pruned" (the next run retries)
  // rather than 500ing the cron.
  let prunedAudit = 0;
  try {
    prunedAudit = (await pruneAuditLog(now, AUDIT_PRUNE_BATCH_LIMIT)).pruned;
  } catch (error) {
    if (isAuditChainConflict(error) || isUniqueConstraintError(error)) {
      prunedAudit = 0;
    } else {
      throw error;
    }
  }
  return Response.json(
      { purged, archivedCampaigns: archivedIds.length, prunedAudit, startedCampaigns: startedIds.length },
    { headers: { "Cache-Control": "private, no-store" } }
  );
}

export async function GET() {
  return notFound();
}
