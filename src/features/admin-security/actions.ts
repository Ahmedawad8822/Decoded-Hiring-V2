"use server";

import { headers } from "next/headers";

import { requireAdmin } from "@/lib/auth";
import { toActionResult, type ActionResult } from "@/lib/action-result";
import { disableTwoFactorForAdmin } from "./service";
import type { DisableTwoFactorInput } from "./types";

/**
 * Disable Studio two-factor for the signed-in admin. Needs the password and a
 * current authenticator or backup code; writes the admin audit row. The only
 * admin page that may call this without 2FA enrolled is /admin/security.
 */
export async function disableTwoFactorAction(
  input: DisableTwoFactorInput
): Promise<ActionResult<{ status: boolean }>> {
  return toActionResult(async () => {
    const session = await requireAdmin({ allowWithout2fa: true });
    return disableTwoFactorForAdmin({
      userId: session.user.id,
      password: input.password,
      code: input.code,
      headers: await headers(),
    });
  }, "Could not disable two-factor authentication.");
}
