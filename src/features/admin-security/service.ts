import { and, eq } from "drizzle-orm";

import { getAuth } from "@/lib/auth";
import { verifyAuthPassword } from "@/lib/auth/credential-policy";
import { AppError } from "@/lib/errors";
import { accounts, getDb, twoFactors, users } from "@/lib/db";
import { batchWithChainedAudit } from "@/features/audit/service";
import { consumePublicFixedWindowLimit } from "@/features/public-intake/rate-limit";
import { APIError } from "better-auth/api";
import { disableTwoFactorSchema } from "./types";

// ============================================================================
// VERIFIED 2FA DISABLE (threat-model G3)
// ----------------------------------------------------------------------------
// The Better Auth `two-factor/disable` endpoint needs only the password, so
// `src/lib/auth` refuses direct calls from admins (403). The only supported
// path is this service, driven by `disableTwoFactorAction`: it checks the
// password against the stored credential hash, verifies a current TOTP code
// (or consumes a backup code) through the plugin's own verifiers, then clears
// the 2FA state directly and writes the admin audit row. A wrong code never
// touches 2FA state; a backup code is single-use, so a code that verifies but
// is followed by a failed disable is spent, exactly like the plugin.
// ============================================================================

export async function disableTwoFactorForAdmin(input: {
  userId: string;
  password: unknown;
  code: unknown;
  headers: Headers;
}): Promise<{ status: boolean }> {
  const parsed = disableTwoFactorSchema.parse({ password: input.password, code: input.code });
  const db = await getDb();

  const [row] = await db.select().from(users).where(eq(users.id, input.userId));
  if (!row) {
    throw new AppError("unauthorized", "Unauthorized: You must be signed in");
  }
  if (row.role !== "admin") {
    throw new AppError("forbidden", "Forbidden: Admin access required");
  }
  if (row.twoFactorEnabled !== true) {
    throw new AppError("invalid", "Two-factor authentication is not enabled.");
  }

  // Throttle guesses per admin (a stolen session must not get unlimited
  // password/code attempts): 5 per 15 minutes.
  const allowed = await consumePublicFixedWindowLimit({
    scopeKey: `two-factor-disable:${input.userId}`,
    now: new Date(),
    windowMinutes: 15,
    maxCount: 5,
  });
  if (!allowed) {
    throw new AppError("invalid", "Too many attempts. Wait 15 minutes, then try again.");
  }

  // Password first: a wrong code must not spend a backup code.
  const [credential] = await db
    .select({ password: accounts.password })
    .from(accounts)
    .where(and(eq(accounts.userId, input.userId), eq(accounts.providerId, "credential")));
  const hash = credential?.password ?? null;
  if (!hash || !(await verifyAuthPassword({ password: parsed.password, hash }))) {
    throw new AppError("invalid", "The password you entered is incorrect.");
  }

  // Current TOTP code, else a single-use backup code, verified by the plugin.
  const auth = await getAuth();
  let verified = false;
  // Only an APIError means "wrong code"; anything else (D1, network) is a
  // real failure and surfaces as the action's generic error.
  try {
    await auth.api.verifyTOTP({ body: { code: parsed.code }, headers: input.headers });
    verified = true;
  } catch (error) {
    if (!(error instanceof APIError)) throw error;
    try {
      await auth.api.verifyBackupCode({ body: { code: parsed.code }, headers: input.headers });
      verified = true;
    } catch (backupError) {
      if (!(backupError instanceof APIError)) throw backupError;
      verified = false;
    }
  }
  if (!verified) {
    throw new AppError(
      "invalid",
      "That code did not match. Try the next code from your app or use a backup code."
    );
  }

  // Direct state clear: the plugin endpoint is blocked for admins, and the
  // session cookie cache is off, so the next session read sees this at once.
  // One batch: flag, secret and audit row land together or not at all.
  await batchWithChainedAudit(
    db,
    [
      db.update(users).set({ twoFactorEnabled: false }).where(eq(users.id, input.userId)),
      db.delete(twoFactors).where(eq(twoFactors.userId, input.userId)),
    ],
    {
      actorId: input.userId,
      action: "security.two_factor_disable",
      entityType: "security",
      entityId: input.userId,
    },
  );

  return { status: true };
}
