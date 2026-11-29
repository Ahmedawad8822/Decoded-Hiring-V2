"use server";

import { requireAdmin } from "@/lib/auth";
import { toActionResult } from "@/lib/action-result";
import { verifyAuditChain } from "./service";

export async function verifyAuditChainAction() {
  return toActionResult(async () => {
    await requireAdmin();
    return verifyAuditChain({});
  }, "Could not verify the audit log");
}
