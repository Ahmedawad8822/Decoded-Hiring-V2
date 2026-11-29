import { assertSafeAuthSecret, hashAuthPassword, verifyAuthPassword } from "./credential-policy";
import { cache } from "react";
import { redirect } from "next/navigation";
import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { admin, twoFactor } from "better-auth/plugins";
import { getDb, users, sessions, accounts, verifications, twoFactors } from "../db";
import { AppError } from "@/lib/errors";
import { authAdvancedIpOptions, buildAuthRateLimitOptions } from "./rate-limit";
import { notifyEmailVerification, notifyPasswordReset } from "../email/triggers";

/**
 * Resolve the Better Auth secret from environment configuration ONLY.
 *
 * SECURITY (Mission 06 hardening): there is intentionally NO committed
 * fallback secret. Authentication fails closed — when BETTER_AUTH_SECRET
 * is absent this throws, in every environment including production.
 * Local development provides it via environment configuration
 * (.env.local, never committed).
 */
export function resolveAuthSecret(): string {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret) {
    throw new Error(
      "Missing BETTER_AUTH_SECRET environment variable. Authentication is disabled until it is configured."
    );
  }
  assertSafeAuthSecret(secret, process.env);
  return secret;
}

export const TWO_FACTOR_ISSUER = "Decoded Hiring";

/** Where an admin without 2FA is sent, and the only admin page that allows it. */
export const ADMIN_SECURITY_PATH = "/admin/security";

/**
 * G3: admin 2FA is enforced unless ADMIN_REQUIRE_2FA is exactly "false"
 * (local dev, CI/e2e). Anything else, including unset, means enforced.
 */
export function isAdmin2faRequired(): boolean {
  return process.env.ADMIN_REQUIRE_2FA !== "false";
}

export type AdminGateOptions = {
  /** Only the security page and its actions may set this: lets an admin who has not enrolled 2FA in. */
  allowWithout2fa?: boolean;
};

function hasTwoFactor(user: unknown): boolean {
  return (user as { twoFactorEnabled?: boolean | null }).twoFactorEnabled === true;
}

function createAuth(db: Parameters<typeof drizzleAdapter>[0]) {
  return betterAuth({
    database: drizzleAdapter(db, {
      provider: "sqlite",
      schema: {
        user: users,
        session: sessions,
        account: accounts,
        verification: verifications,
        twoFactor: twoFactors,
      },
    }),
    emailAndPassword: {
      enabled: true,
      // New accounts must verify their email before they can sign in. Accounts
      // that existed before this was switched on were marked verified by
      // migration 0033, and create-admin inserts admins as verified.
      requireEmailVerification: true,
      // Password resets revoke all sessions (the reset link is single-use and
      // short-lived; sessions minted before the reset must not survive it).
      revokeSessionsOnPasswordReset: true,
      // Reset link valid 1 hour (matches the email_outbox expiry for the kind).
      resetPasswordTokenExpiresIn: 3600,
      // Queued, never sent inline: the trigger catches everything, so a mail
      // failure can never fail the reset request (which stays generic to
      // avoid revealing whether the account exists).
      sendResetPassword: async ({ user, url }) => {
        await notifyPasswordReset(user, url);
      },
      password: { hash: hashAuthPassword, verify: verifyAuthPassword },
    },
    emailVerification: {
      // Verify link valid 1 hour (matches the email_outbox expiry).
      expiresIn: 3600,
      // Send on signup. An unverified sign-in gets EMAIL_NOT_VERIFIED and the
      // login page requests a fresh link via /send-verification-email (not
      // sendOnSignIn: that needs a sign-in callbackURL, which Better Auth's
      // client would also follow after every successful sign-in).
      sendOnSignUp: true,
      // Clicking the link signs the learner in.
      autoSignInAfterVerification: true,
      sendVerificationEmail: async ({ user, url }) => {
        await notifyEmailVerification(user, url);
      },
    },
    // Correction 1: normal users default to "user", staff get "admin"
    plugins: [
      admin({
        defaultRole: "user",
        adminRole: "admin",
      }),
      // G3: TOTP + backup codes only (no SMS/email OTP: sendOTP is not set).
      twoFactor({ issuer: TWO_FACTOR_ISSUER }),
    ],
    // Durable per-client throttling on D1 (see ./rate-limit).
    rateLimit: buildAuthRateLimitOptions(),
    // G3 gap: the twoFactor plugin's disable endpoint needs only the
    // password. Admins must disable through the verified server action
    // (password + a current TOTP or backup code, audited) in
    // features/admin-security instead, so direct calls are refused here.
    // Non-admin callers keep the plugin behaviour.
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        // Only Studio admins enrol in two-factor, and they must disable it
        // through the verified, audited server action. The plugin's
        // password-only endpoint is refused for everyone, so demoting
        // yourself first can't reopen it.
        if (ctx.path === "/two-factor/disable") {
          throw new APIError("FORBIDDEN", {
            message:
              "Disabling two-factor authentication needs a fresh code: use the Security page.",
          });
        }
        // Admins may not change their own role or remove themselves through
        // the admin plugin (self-demotion was an escape hatch around 2FA).
        if (ctx.path === "/admin/set-role" || ctx.path === "/admin/remove-user") {
          const session = await getSessionFromCtx(ctx).catch(() => null);
          const targetId = (ctx.body as { userId?: string } | undefined)?.userId;
          if (session?.user?.id && targetId === session.user.id) {
            throw new APIError("FORBIDDEN", { message: "You can't change your own admin account here." });
          }
        }
      }),
    },
    advanced: { ipAddress: authAdvancedIpOptions() },
    secret: resolveAuthSecret(),
    baseURL:
      process.env.BETTER_AUTH_URL ||
      process.env.NEXT_PUBLIC_SITE_URL ||
      "http://localhost:3000",
  });
}

/**
 * Build the Better Auth instance once per REQUEST.
 *
 * NO cross-request singleton: React `cache()` memoizes per server request
 * (server components, actions, route handlers) and is discarded when the
 * request ends, so every request still resolves its DB binding and secret
 * from its own runtime context. A process-lifetime singleton would pin the
 * first request's DB binding and secret, which breaks per-request runtime
 * resolution (local dev, tests, any future runtime adapter). Outside a React
 * server request (e.g. plain `tsx` tests) `cache()` does not memoize.
 * Fail-closed BETTER_AUTH_SECRET behavior is unchanged.
 */
export const getAuth = cache(async () => {
  const db = await getDb();
  return createAuth(db);
});

/** Request-cached session lookup (null outside a request). */
export const getServerSession = cache(async () => {
  const auth = await getAuth();
  try {
    const { headers } = await import("next/headers");
    const reqHeaders = await headers();
    return auth.api.getSession({
      headers: reqHeaders,
    });
  } catch {
    return null;
  }
});

/**
 * Admin page gate for server components: anonymous -> /admin/login,
 * non-admin -> /admin/login?error=forbidden, otherwise returns the session.
 * Not placed in admin/layout.tsx because /admin/login lives under it.
 */
type GateSession = Awaited<ReturnType<typeof getServerSession>>;

/** Pure page-gate decision (exported so tests can drive it without a request). */
export function checkAdminPage(session: GateSession, options: AdminGateOptions = {}) {
  if (!session?.user) redirect("/admin/login");
  const role = (session.user as { role?: string }).role;
  if (role !== "admin") redirect("/admin/login?error=forbidden");
  if (isAdmin2faRequired() && !options.allowWithout2fa && !hasTwoFactor(session.user)) {
    redirect(ADMIN_SECURITY_PATH);
  }
  return session;
}

/** Pure action-gate decision (exported so tests can drive it without a request). */
export function checkAdmin(session: GateSession, options: AdminGateOptions = {}) {
  if (!session?.user) {
    throw new AppError("unauthorized", "Unauthorized: You must be signed in");
  }
  const userRole = (session.user as { role?: string }).role;
  if (userRole !== "admin") {
    throw new AppError("forbidden", "Forbidden: Admin access required");
  }
  if (isAdmin2faRequired() && !options.allowWithout2fa && !hasTwoFactor(session.user)) {
    throw new AppError(
      "forbidden",
      "Two-factor authentication is required: enable it at /admin/security first"
    );
  }
  return session;
}

/** Role check only: true for any signed-in admin, even one missing 2FA. */
export function hasAdminRole(session: GateSession | null | undefined): boolean {
  return (session?.user as { role?: string | null } | undefined)?.role === "admin";
}

/**
 * Single read-path gate: an admin who also satisfies the 2FA rule. Preview
 * and lesson-resource read paths must use this instead of a bare role check,
 * so an admin without 2FA gets exactly the admin-pages treatment.
 */
export function isAdminWithTwoFactor(session: GateSession | null | undefined): boolean {
  if (!hasAdminRole(session)) return false;
  if (!isAdmin2faRequired()) return true;
  return hasTwoFactor(session?.user);
}

/**
 * Preview pages: a signed-in admin without 2FA is redirected to
 * /admin/security, exactly like on admin pages. Everyone else flows through
 * to the service, so published content and signed-out 404s behave as before.
 */
export function redirectAdminWithout2fa(session: GateSession | null | undefined): void {
  if (hasAdminRole(session) && !isAdminWithTwoFactor(session)) {
    redirect(ADMIN_SECURITY_PATH);
  }
}

export async function requireAdminPage(options: AdminGateOptions = {}) {
  return checkAdminPage(await getServerSession(), options);
}

export async function requireAdmin(options: AdminGateOptions = {}) {
  return checkAdmin(await getServerSession(), options);
}

export async function requireUser() {
  const session = await getServerSession();
  if (!session?.user) {
    throw new AppError("unauthorized", "Unauthorized: You must be signed in");
  }
  return session;
}
