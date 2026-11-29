"use server";

import { requireAdmin } from "@/lib/auth";
import { toActionResult } from "@/lib/action-result";
import { verifyAuditChain } from "./service";

export async function verifyAuditChainAction() {
  return toActionResult(async () => {
    await requireAdmin();
    // Full walk: anchor at the oldest retained row so the Studio button
    // reports on the retention boundary, not just the newest rows.
    return verifyAuditChain();
  }, "Could not verify the audit log");
}
