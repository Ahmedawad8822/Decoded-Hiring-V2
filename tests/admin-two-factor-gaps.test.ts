/**
 * Close admin two-factor gaps: previews, lesson-resource reads and 2FA disable.
 * ---------------------------------------------------------------------------
 * Runs with 2FA ENFORCED (the default): ADMIN_REQUIRE_2FA is left unset, the
 * opposite of most suites. A real admin enrolls TOTP against the isolated D1
 * and every gap is driven end to end: pure gate helpers, draft-guide reads,
 * resource verdicts, the blocked plugin disable endpoint and the verified
 * server action (password + current TOTP or backup code, audited).
 */
import test from "node:test";
import assert from "node:assert/strict";
import "./helpers/env"; // MUST be first: fake TEST-ONLY secret before any app module.
import { markEmailVerified } from "./helpers/verified";
import { createRequire } from "node:module";

import { eq } from "drizzle-orm";
import { symmetricDecrypt } from "better-auth/crypto";
import { createOTP } from "@better-auth/utils/otp";
import { isRedirectError } from "next/dist/client/components/redirect-error";
import {
  ADMIN_SECURITY_PATH,
  hasAdminRole,
  isAdminWithTwoFactor,
  redirectAdminWithout2fa,
  getAuth,
} from "../src/lib/auth";
import { canPreviewAsAdmin, resolvePreviewAccess } from "../src/features/publishing/preview";
import { resolveLessonResourceAccess } from "../src/lib/course-resources/access";
import { createGuide, getPublicGuideBySlug } from "../src/features/guides/service";
import { adminAuditLog, getDb, guides, twoFactors, users } from "../src/lib/db";
import { migrateLocalDb } from "../src/lib/db/migrate";
import { disposeCloudflareBindings } from "../src/lib/cloudflare/bindings";

const nodeRequire = createRequire(__filename);
let cookieHeader = "";

/** Install stubs in require.cache BEFORE the app modules that import them load. */
function stubModule(id: string, exports: Record<string, unknown>) {
  const resolved = nodeRequire.resolve(id);
  nodeRequire.cache[resolved] = {
    id: resolved,
    filename: resolved,
    loaded: true,
    exports,
    children: [],
    paths: [],
  } as unknown as NodeJS.Module;
}

const ORIGIN = "http://localhost:3000";
const ADMIN_EMAIL = "gaps-admin@example.test";
const ADMIN_PASSWORD = "gaps-admin-password-2026!";
const LEARNER_EMAIL = "gaps-learner@example.test";
const LEARNER_PASSWORD = "gaps-learner-password-2026!";

let adminId = "";
let adminCookie = "";
let adminBackupCodes: string[] = [];
let learnerId = "";
let learnerCookie = "";

type Mods = {
  security: typeof import("../src/features/admin-security/actions");
};
let m: Mods;

function post(path: string, body: unknown, cookie?: string) {
  return new Request(`${ORIGIN}/api/auth/${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: ORIGIN,
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(body),
  });
}

function responseCookies(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
}

async function currentTotpCode(userId: string): Promise<string> {
  const db = await getDb();
  const [row] = await db.select().from(twoFactors).where(eq(twoFactors.userId, userId));
  assert.ok(row?.secret, "2FA secret must exist");
  const secret = await symmetricDecrypt({ key: process.env.BETTER_AUTH_SECRET!, data: row.secret });
  return createOTP(secret, { digits: 6, period: 30 }).totp();
}

async function enrollTotp(
  email: string,
  password: string,
  cookie: string
): Promise<{ backupCodes: string[]; cookie: string }> {
  const auth = await getAuth();
  const db = await getDb();
  const enable = await auth.handler(
    post("two-factor/enable", { password, method: "totp", issuer: "Decoded Hiring" }, cookie)
  );
  assert.equal(enable.status, 200);
  const enabled = (await enable.json()) as { totpURI: string; backupCodes: string[] };
  const [user] = await db.select().from(users).where(eq(users.email, email));
  const code = await currentTotpCode(user.id);
  const verify = await auth.handler(post("two-factor/verify-totp", { code }, cookie));
  assert.equal(verify.status, 200);
  // Enabling rotates the session: the verify response carries the live cookie.
  return { backupCodes: enabled.backupCodes, cookie: responseCookies(verify.headers) || cookie };
}

test.before(async () => {
  await migrateLocalDb();
  stubModule("next/headers", { headers: async () => new Headers({ cookie: cookieHeader }) });

  const auth = await getAuth();
  const db = await getDb();

  // Admin with 2FA enrolled.
  const created = await auth.api.signUpEmail({
    body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD, name: "Gaps Admin" },
  });
  adminId = created.user.id;
  await db.update(users).set({ role: "admin", emailVerified: true }).where(eq(users.id, adminId));
  await markEmailVerified(adminId);
  const signIn = await auth.api.signInEmail({
    body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
    returnHeaders: true,
  });
  adminCookie = responseCookies(signIn.headers);
  assert.ok(adminCookie, "admin sign-in must yield a session cookie");
  const enrolled = await enrollTotp(ADMIN_EMAIL, ADMIN_PASSWORD, adminCookie);
  adminBackupCodes = enrolled.backupCodes;
  adminCookie = enrolled.cookie;
  assert.ok(adminBackupCodes.length >= 8);

  // Plain learner (role check only: must never pass the admin gates).
  const learner = await auth.api.signUpEmail({
    body: { email: LEARNER_EMAIL, password: LEARNER_PASSWORD, name: "Gaps Learner" },
  });
  learnerId = learner.user.id;
  await markEmailVerified(learnerId);
  const learnerSignIn = await auth.api.signInEmail({
    body: { email: LEARNER_EMAIL, password: LEARNER_PASSWORD },
    returnHeaders: true,
  });
  learnerCookie = responseCookies(learnerSignIn.headers);

  cookieHeader = adminCookie;
  m = {
    security: await import("../src/features/admin-security/actions"),
  };
});

test.after(async () => {
  await disposeCloudflareBindings();
});

const uid = () => crypto.randomUUID().slice(0, 8);
const asSession = (u: Record<string, unknown> | null) =>
  (u ? { user: u, session: {} } : null) as unknown as Parameters<
    typeof isAdminWithTwoFactor
  >[0];

// ---------------------------------------------------------------------------
// 1. Pure gates: one helper, same 2FA rule as requireAdmin.
// ---------------------------------------------------------------------------

test("gates: admin reads need role plus 2FA when enforced", () => {
  const noTfa = asSession({ id: "a", role: "admin", twoFactorEnabled: false });
  const withTfa = asSession({ id: "b", role: "admin", twoFactorEnabled: true });
  const learner = asSession({ id: "c", role: "user", twoFactorEnabled: false });

  assert.equal(hasAdminRole(noTfa), true);
  assert.equal(hasAdminRole(learner), false);
  assert.equal(hasAdminRole(null), false);

  assert.equal(isAdminWithTwoFactor(withTfa), true);
  assert.equal(isAdminWithTwoFactor(noTfa), false);
  assert.equal(isAdminWithTwoFactor(learner), false);
  assert.equal(isAdminWithTwoFactor(null), false);

  assert.equal(canPreviewAsAdmin({ user: { id: "a", role: "admin", twoFactorEnabled: true } }), true);
  assert.equal(
    canPreviewAsAdmin({ user: { id: "a", role: "admin", twoFactorEnabled: false } }),
    false
  );
  assert.equal(resolvePreviewAccess({ preview: true, session: noTfa }), false);
  assert.equal(resolvePreviewAccess({ preview: true, session: withTfa }), true);
  assert.equal(resolvePreviewAccess({ session: withTfa }), false);

  // Pages: an admin without 2FA is redirected to /admin/security, like on
  // admin pages; everyone else flows through untouched.
  assert.throws(
    () => redirectAdminWithout2fa(noTfa),
    (err: unknown) =>
      isRedirectError(err) && (err as { digest: string }).digest.includes(`;${ADMIN_SECURITY_PATH};`)
  );
  assert.doesNotThrow(() => redirectAdminWithout2fa(withTfa));
  assert.doesNotThrow(() => redirectAdminWithout2fa(learner));
  assert.doesNotThrow(() => redirectAdminWithout2fa(null));
});

// ---------------------------------------------------------------------------
// 2. Draft guides: hidden from admins without 2FA, visible with it.
// ---------------------------------------------------------------------------

test("draft guide preview refuses an admin without 2FA and allows with 2FA", async () => {
  const slug = `gaps-draft-${uid()}`;
  const created = await createGuide({
    title: "Gaps Draft",
    slug,
    author: "Test",
    body: [],
  });
  try {
    const hidden = await getPublicGuideBySlug(slug, {
      preview: true,
      session: { user: { id: adminId, role: "admin", twoFactorEnabled: false } },
    });
    assert.equal(hidden, null);

    const visible = await getPublicGuideBySlug(slug, {
      preview: true,
      session: { user: { id: adminId, role: "admin", twoFactorEnabled: true } },
    });
    assert.equal(visible?.id, created.id);
  } finally {
    await (await getDb()).delete(guides).where(eq(guides.id, created.id));
  }
});

// ---------------------------------------------------------------------------
// 3. Lesson resources: admins without 2FA are forbidden, never allowed.
// ---------------------------------------------------------------------------

test("lesson-resource verdicts: admin without 2FA is forbidden", () => {
  assert.deepEqual(
    resolveLessonResourceAccess({
      role: "admin",
      twoFactorEnabled: true,
      lessonStatus: "draft",
      enrollment: null,
    }),
    { status: "allowed" }
  );
  assert.deepEqual(
    resolveLessonResourceAccess({
      role: "admin",
      twoFactorEnabled: false,
      lessonStatus: "published",
      enrollment: null,
    }),
    { status: "forbidden" }
  );
  // Drafts keep existence hiding (404) even for admins without 2FA; the
  // route answers 403 before the verdict is reached.
  assert.deepEqual(
    resolveLessonResourceAccess({
      role: "admin",
      lessonStatus: "draft",
      enrollment: null,
    }),
    { status: "not-found" }
  );
  assert.deepEqual(
    resolveLessonResourceAccess({ role: "user", lessonStatus: "published", enrollment: null }),
    { status: "forbidden" }
  );
});

// ---------------------------------------------------------------------------
// 4. Disable: direct plugin calls are refused for admins.
// ---------------------------------------------------------------------------

test("direct POST to the plugin disable endpoint is refused for admins", async () => {
  const auth = await getAuth();
  const res = await auth.handler(post("two-factor/disable", { password: ADMIN_PASSWORD }, adminCookie));
  assert.equal(res.status, 403);
  const body = (await res.json()) as { message?: string };
  assert.match(body.message ?? "", /Security page|fresh code/i);

  // 2FA is still on: a fresh sign-in still returns the challenge.
  const challenge = await auth.handler(post("sign-in/email", { email: ADMIN_EMAIL, password: ADMIN_PASSWORD }));
  assert.equal(challenge.status, 200);
  assert.equal(
    ((await challenge.json()) as { twoFactorRedirect?: boolean }).twoFactorRedirect,
    true
  );
});

test("self-demotion escape hatch is closed: own set-role and plugin disable are refused", async () => {
  const auth = await getAuth();
  const demote = await auth.handler(post("admin/set-role", { userId: adminId, role: "user" }, adminCookie));
  assert.equal(demote.status, 403);
  const [row] = await (await getDb()).select({ role: users.role }).from(users).where(eq(users.id, adminId));
  assert.equal(row?.role, "admin");
  // The plugin disable endpoint is refused for every caller, not only admins.
  const learnerDisable = await auth.handler(post("two-factor/disable", { password: "x" }, learnerCookie));
  assert.equal(learnerDisable.status, 403);
});

// ---------------------------------------------------------------------------
// 5. Disable action: password plus a current code, then audited.
// ---------------------------------------------------------------------------

test("disable action refuses a wrong password and a wrong code", async () => {
  cookieHeader = adminCookie;
  const goodCode = await currentTotpCode(adminId);

  const badPassword = await m.security.disableTwoFactorAction({
    password: "wrong-password",
    code: goodCode,
  });
  assert.equal(badPassword.ok, false);
  assert.match(badPassword.error, /password/i);

  const badCode = await m.security.disableTwoFactorAction({
    password: ADMIN_PASSWORD,
    code: "000000",
  });
  assert.equal(badCode.ok, false);
  assert.match(badCode.error, /did not match/i);

  const empty = await m.security.disableTwoFactorAction({ password: "", code: "" });
  assert.equal(empty.ok, false);

  // Still enabled after the refusals.
  const db = await getDb();
  const [row] = await db.select().from(users).where(eq(users.id, adminId));
  assert.equal(row.twoFactorEnabled, true);
});

test("disable action works with a backup code and writes the audit row", async () => {
  cookieHeader = adminCookie;
  const res = await m.security.disableTwoFactorAction({
    password: ADMIN_PASSWORD,
    code: adminBackupCodes[0],
  });
  assert.equal(res.ok, true);

  const db = await getDb();
  const [row] = await db.select().from(users).where(eq(users.id, adminId));
  assert.equal(row.twoFactorEnabled, false);
  assert.equal((await db.select().from(twoFactors).where(eq(twoFactors.userId, adminId))).length, 0);

  const audit = await db
    .select()
    .from(adminAuditLog)
    .where(eq(adminAuditLog.entityId, adminId));
  const disable = audit.find(
    (r) => r.action === "security.two_factor_disable" && r.entityType === "security"
  );
  assert.ok(disable, "2FA disable must write an admin audit row");
  assert.equal(disable.actorId, adminId);
});

test("disable action works with a current TOTP code", async () => {
  // Re-enroll so there is something to disable again.
  const reenrolled = await enrollTotp(ADMIN_EMAIL, ADMIN_PASSWORD, adminCookie);
  adminBackupCodes = reenrolled.backupCodes;
  adminCookie = reenrolled.cookie;
  cookieHeader = adminCookie;
  const res = await m.security.disableTwoFactorAction({
    password: ADMIN_PASSWORD,
    code: await currentTotpCode(adminId),
  });
  assert.equal(res.ok, true);
  const [row] = await (await getDb()).select().from(users).where(eq(users.id, adminId));
  assert.equal(row.twoFactorEnabled, false);

  // No challenge any more: password sign-in yields a session.
  const auth = await getAuth();
  const signIn = await auth.handler(
    post("sign-in/email", { email: ADMIN_EMAIL, password: ADMIN_PASSWORD })
  );
  assert.equal(signIn.status, 200);
  assert.match(responseCookies(signIn.headers), /session_token=/);
});

test("disable action refuses learners and signed-out callers", async () => {
  cookieHeader = learnerCookie;
  const learner = await m.security.disableTwoFactorAction({
    password: LEARNER_PASSWORD,
    code: "123456",
  });
  assert.equal(learner.ok, false);
  assert.match(learner.error, /Admin access/);

  cookieHeader = "";
  const signedOut = await m.security.disableTwoFactorAction({
    password: ADMIN_PASSWORD,
    code: "123456",
  });
  assert.equal(signedOut.ok, false);
  assert.match(signedOut.error, /signed in/i);

  cookieHeader = adminCookie;
});
