/**
 * AUDIT HARDENING
 * ---------------------------------------------------------------------------
 * 1. Atomicity: a failing high-risk mutation writes no audit row; a
 *    successful one writes exactly one (same D1 batch as the mutation).
 * 2. Tamper evidence: chained appends verify; editing a row breaks the chain
 *    at that row; pre-cutover (NULL-hash) rows are a reported genesis segment.
 * 3. Retention: pruneAuditLog removes only rows older than 400 days, writes a
 *    checkpoint row, and verification still passes.
 *
 * Drives the REAL server actions / services as a signed-in admin (a real
 * Better Auth session cookie; only `next/headers` and `next/cache` are
 * stubbed because there is no Next request scope under tsx).
 */
import test from "node:test";
import assert from "node:assert/strict";
import "./helpers/env"; // MUST be first: fake TEST-ONLY secret before any app module.
import { markEmailVerified } from "./helpers/verified";
// These admins have no 2FA enrolled; the 2FA gate itself is covered by
// tests/admin-two-factor.test.ts.
process.env.ADMIN_REQUIRE_2FA = "false";
import { createRequire } from "node:module";
import { and, eq, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { adminAuditLog, getDb, leadSubmissions, users } from "../src/lib/db";
import { migrateLocalDb } from "../src/lib/db/migrate";
import { disposeCloudflareBindings } from "../src/lib/cloudflare/bindings";
import { getAuth } from "../src/lib/auth";
import { generateCertificateId } from "../src/features/certificates/types";
import { __bookingLifecycleTestOnly } from "../src/features/scheduling/bookings";
import {
  acquireSlotHold,
  createAvailabilityWindow,
  createBookingRequest,
  createBookingType,
  generateAcquisitionKey,
} from "../src/features/scheduling";

if (!__bookingLifecycleTestOnly) {
  throw new Error("Booking lifecycle test seam was not enabled by tests/helpers/env.");
}
const lifecycleTest = __bookingLifecycleTestOnly;

const nodeRequire = createRequire(__filename);
let cookieHeader = "";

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

const uid = () => crypto.randomUUID().slice(0, 8);
let adminId = "";
let seq = 0;

type Mods = {
  courses: typeof import("../src/features/courses/actions");
  certificates: typeof import("../src/features/certificates/actions");
  leads: typeof import("../src/features/leads/admin-actions");
  audit: typeof import("../src/features/audit/service");
  auditActions: typeof import("../src/features/audit/actions");
};
let m: Mods;

test.before(async () => {
  await migrateLocalDb();
  stubModule("next/headers", { headers: async () => new Headers({ cookie: cookieHeader }) });
  stubModule("next/cache", {
    revalidatePath: () => {},
    revalidateTag: () => {},
    unstable_cache: <T>(fn: T) => fn,
  });

  const auth = await getAuth();
  const email = `audit-hardening-${uid()}@example.com`;
  const password = "AuditHardeningPass123!";
  const created = await auth.api.signUpEmail({ body: { email, password, name: "Audit Hardening" } });
  adminId = created.user.id;
  const db = await getDb();
  await db.update(users).set({ role: "admin" }).where(eq(users.id, adminId));
  await markEmailVerified(created.user.id);
  const signIn = await auth.api.signInEmail({
    body: { email, password },
    returnHeaders: true,
  });
  cookieHeader = signIn.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  assert.ok(cookieHeader, "sign-in must yield a session cookie");

  m = {
    courses: await import("../src/features/courses/actions"),
    certificates: await import("../src/features/certificates/actions"),
    leads: await import("../src/features/leads/admin-actions"),
    audit: await import("../src/features/audit/service"),
    auditActions: await import("../src/features/audit/actions"),
  };
});

test.after(async () => {
  await disposeCloudflareBindings();
});

async function rowsFor(entityType: string, entityId: string) {
  const db = await getDb();
  return db
    .select()
    .from(adminAuditLog)
    .where(and(eq(adminAuditLog.entityType, entityType), eq(adminAuditLog.entityId, entityId)));
}

async function seedLead(status: "NEW" | "REVIEWED" | "CLOSED") {
  const db = await getDb();
  const id = `lead_${uid()}_${++seq}`;
  await db.insert(leadSubmissions).values({
    id,
    idempotencyKey: `idem-${id}`,
    kind: "contact",
    status,
    fullName: "Audit Harness",
    email: `audit-harness-${seq}@example.com`,
    countryCode: "US",
    sourceRoute: "/contact",
    privacyAcknowledged: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  return id;
}

// --- 1. Atomicity ------------------------------------------------------------

test("course publish is atomic: failure writes no row, success writes exactly one", async () => {
  const created = await m.courses.createCourseAction({ title: "Hardening course", slug: `hc-${uid()}` });
  assert.ok(created.ok, !created.ok ? created.error : "expected success");
  const courseId = created.data!.id;

  const first = await m.courses.publishCourseAction(courseId);
  assert.ok(first.ok, !first.ok ? first.error : "expected success");
  assert.equal((await rowsFor("course", courseId)).filter((r) => r.action === "course.publish").length, 1);

  // Already published: the transition fails, and no second audit row lands.
  const second = await m.courses.publishCourseAction(courseId);
  assert.equal(second.ok, false);
  assert.equal((await rowsFor("course", courseId)).filter((r) => r.action === "course.publish").length, 1);
});

test("lead transition is atomic: conflict writes no row, success writes exactly one", async () => {
  const id = await seedLead("NEW");
  const stale = await m.leads.reviewLeadAction(id, "REVIEWED");
  assert.equal(stale.ok, false);
  assert.equal((await rowsFor("lead", id)).length, 0);

  const reviewed = await m.leads.reviewLeadAction(id, "NEW");
  assert.ok(reviewed.ok, JSON.stringify(reviewed));
  const rows = await rowsFor("lead", id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].action, "lead.review");
  assert.equal(rows[0].actorId, adminId);
});

test("certificate revoke of a missing certificate writes no audit row", async () => {
  const missing = await m.certificates.mutateCertificateAction({
    id: generateCertificateId(),
    operation: "revoke",
    reason: "No such certificate",
  });
  assert.equal(missing.ok, false);
  const db = await getDb();
  const rows = await db.select().from(adminAuditLog).where(eq(adminAuditLog.entityType, "certificate"));
  assert.equal(rows.length, 0);
});

test("booking approve writes exactly one chained row; a lost race writes none", async () => {
  const bt = await createBookingType({
    slug: `ah-${uid()}`,
    title: "Hardening coaching",
    durationMinutes: 60,
    bufferBeforeMinutes: 0,
    bufferAfterMinutes: 0,
    minimumNoticeMinutes: 0,
    bookingHorizonDays: 30,
    timezone: "UTC",
    confirmationPolicy: "AHMED_APPROVAL",
    accessMode: "FREE",
    meetingMethod: "TO_BE_CONFIRMED",
    attendeeLimit: 1,
  });
  // 10:00 UTC two days out: both test slots (10:00 and 11:00) stay inside
  // one day's availability window whatever time the suite runs.
  const startAt = new Date(Date.now() + 48 * 3600 * 1000);
  startAt.setUTCHours(10, 0, 0, 0);
  await createAvailabilityWindow({
    bookingTypeId: bt.id,
    weekday: startAt.getUTCDay(),
    startMinute: 0,
    endMinute: 1439,
  });
  const hold = await acquireSlotHold({
    bookingTypeId: bt.id,
    startAt,
    now: new Date(),
    ttlMinutes: 30,
    acquisitionKey: generateAcquisitionKey(),
  });
  assert.ok(hold.success, JSON.stringify(hold));
  const booking = await createBookingRequest({
    bookingTypeId: bt.id,
    holdId: hold.hold.id,
    holdAcquisitionKey: hold.acquisitionKey,
    requestKey: crypto.randomUUID(),
    requesterName: "Audit Harness",
    requesterEmail: "audit-harness@example.com",
    now: new Date(),
  });

  const approved = await lifecycleTest.approve(
    { bookingId: booking.id, expectedVersion: booking.version, now: new Date() },
    adminId,
  );
  assert.equal(approved.status, "CONFIRMED");
  const rows = await rowsFor("booking", booking.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].action, "booking.approve");
  assert.equal(rows[0].actorId, adminId);
  assert.ok(rows[0].prevHash, "chained row carries prev_hash");
  assert.ok(rows[0].rowHash, "chained row carries row_hash");

  // Wrong version on a fresh booking: the guarded transition never runs,
  // so no audit row lands. (Re-approving an already-CONFIRMED booking is an
  // idempotent early return with no batch at all.)
  const hold2 = await acquireSlotHold({
    bookingTypeId: bt.id,
    startAt: new Date(startAt.getTime() + 3600 * 1000),
    now: new Date(),
    ttlMinutes: 30,
    acquisitionKey: generateAcquisitionKey(),
  });
  assert.ok(hold2.success, JSON.stringify(hold2));
  const booking2 = await createBookingRequest({
    bookingTypeId: bt.id,
    holdId: hold2.hold.id,
    holdAcquisitionKey: hold2.acquisitionKey,
    requestKey: crypto.randomUUID(),
    requesterName: "Audit Harness",
    requesterEmail: "audit-harness@example.com",
    now: new Date(),
  });
  await assert.rejects(
    lifecycleTest.approve(
      { bookingId: booking2.id, expectedVersion: booking2.version + 100, now: new Date() },
      adminId,
    ),
  );
  assert.equal((await rowsFor("booking", booking2.id)).length, 0);
});

// --- 2. Tamper evidence ------------------------------------------------------

test("chained rows verify; tampering breaks the chain at that row", async () => {
  const before = await m.audit.verifyAuditChain({});
  assert.equal(before.ok, true);

  const created = await m.courses.createCourseAction({ title: "Chain course", slug: `cc-${uid()}` });
  assert.ok(created.ok, !created.ok ? created.error : "expected success");
  const ok = await m.audit.verifyAuditChain({});
  assert.equal(ok.ok, true);
  assert.ok(ok.ok && ok.checked > 0);

  const rows = await rowsFor("course", created.data!.id);
  const target = rows.find((r) => r.rowHash != null);
  assert.ok(target, "new rows are chained");
  const db = await getDb();
  await db.update(adminAuditLog).set({ details: `{"tampered":true}` }).where(eq(adminAuditLog.id, target.id));

  const broken = await m.audit.verifyAuditChain({});
  assert.equal(broken.ok, false);
  assert.ok(!broken.ok && broken.brokenRowId === target.id);

  // Repair so later tests see a valid chain again.
  await db.update(adminAuditLog).set({ details: target.details }).where(eq(adminAuditLog.id, target.id));
  assert.equal((await m.audit.verifyAuditChain({})).ok, true);
});

test("pre-cutover rows form a reported genesis segment", async () => {
  const db = await getDb();
  await db.insert(adminAuditLog).values({
    id: `aud_legacy_${uid()}`,
    actorId: adminId,
    action: "guide.publish",
    entityType: "guide",
    entityId: `legacy-${uid()}`,
    details: null,
    createdAt: new Date("2024-01-01T00:00:00.000Z"),
    prevHash: null,
    rowHash: null,
  });
  const result = await m.audit.verifyAuditChain({});
  assert.equal(result.ok, true);
  assert.ok(result.ok && result.genesisSkipped >= 1);
});

test("the verify server action reports OK to Studio", async () => {
  const res = await m.auditActions.verifyAuditChainAction();
  assert.equal(res.ok, true);
  assert.ok(res.ok && res.data.ok, JSON.stringify(res));
});

// --- 3. Retention ------------------------------------------------------------

test("retention prunes only rows older than 400 days and verification still passes", async () => {
  const now = new Date();
  const old = new Date(now.getTime() - 401 * 24 * 60 * 60 * 1000);
  await m.audit.recordAdminAudit({
    actorId: adminId,
    action: "guide.publish",
    entityType: "guide",
    entityId: `old-1-${uid()}`,
    createdAt: old,
  });
  await m.audit.recordAdminAudit({
    actorId: adminId,
    action: "guide.publish",
    entityType: "guide",
    entityId: `old-2-${uid()}`,
    createdAt: old,
  });
  const recentId = `recent-${uid()}`;
  await m.audit.recordAdminAudit({
    actorId: adminId,
    action: "guide.publish",
    entityType: "guide",
    entityId: recentId,
  });

  const db = await getDb();
  const countBefore = (
    await db.select({ total: adminAuditLog.id }).from(adminAuditLog)
  ).length;

  const pruned = await m.audit.pruneAuditLog(now, 50);
  assert.ok(pruned.pruned >= 2, `expected at least the two old rows pruned, got ${pruned.pruned}`);
  assert.ok(pruned.checkpointId, "a checkpoint row anchors the pruned prefix");

  // Old rows are gone; the recent row and the checkpoint survive.
  const remaining = await db.select().from(adminAuditLog);
  assert.equal(remaining.length, countBefore - pruned.pruned + 1);
  assert.ok(remaining.some((r) => r.entityId === recentId), "recent rows are kept");
  const checkpoint = remaining.find((r) => r.id === pruned.checkpointId);
  assert.ok(checkpoint, "checkpoint row is stored");
  assert.equal(checkpoint!.action, "audit.checkpoint");
  assert.ok(checkpoint!.rowHash, "checkpoint is chained");
  const tip = JSON.parse(checkpoint!.details ?? "{}") as { tipHash?: string };
  assert.ok(tip.tipHash, "checkpoint records the pruned tip hash");

  const verified = await m.audit.verifyAuditChain({});
  assert.equal(verified.ok, true);
});

test("retention is a no-op when nothing is old enough", async () => {
  const pruned = await m.audit.pruneAuditLog(new Date(), 50);
  assert.equal(pruned.pruned, 0);
  assert.equal(pruned.checkpointId, null);
});

// --- 4. Concurrency + deep-chain tamper detection -----------------------------

test("concurrent recordAdminAudit appends both land with a valid chain", async () => {
  const aEntity = `race-a-${uid()}`;
  const bEntity = `race-b-${uid()}`;
  const [ra, rb] = await Promise.all([
    m.audit.recordAdminAudit({
      actorId: adminId,
      action: "guide.publish",
      entityType: "guide",
      entityId: aEntity,
    }),
    m.audit.recordAdminAudit({
      actorId: adminId,
      action: "guide.publish",
      entityType: "guide",
      entityId: bEntity,
    }),
  ]);
  assert.equal(ra, true, "first concurrent append lands (retrying on a tip collision)");
  assert.equal(rb, true, "second concurrent append lands (retrying on a tip collision)");
  const rowsA = await rowsFor("guide", aEntity);
  const rowsB = await rowsFor("guide", bEntity);
  assert.equal(rowsA.length, 1);
  assert.equal(rowsB.length, 1);
  assert.notEqual(rowsA[0].prevHash, rowsB[0].prevHash, "the loser retried onto a fresh tip");
  assert.equal((await m.audit.verifyAuditChain({})).ok, true);
});

test("concurrent batchWithChainedAudit appends both land with a valid chain", async () => {
  const id1 = await seedLead("NEW");
  const id2 = await seedLead("NEW");
  const [r1, r2] = await Promise.all([
    m.leads.reviewLeadAction(id1, "NEW"),
    m.leads.reviewLeadAction(id2, "NEW"),
  ]);
  assert.ok(r1.ok, JSON.stringify(r1));
  assert.ok(r2.ok, JSON.stringify(r2));
  assert.equal((await rowsFor("lead", id1)).length, 1);
  assert.equal((await rowsFor("lead", id2)).length, 1);
  assert.equal((await m.audit.verifyAuditChain({})).ok, true);
});

test("prune racing an append still leaves a verifiable chain", async () => {
  const now = new Date();
  const old = new Date(now.getTime() - 401 * 24 * 60 * 60 * 1000);
  await m.audit.recordAdminAudit({
    actorId: adminId,
    action: "guide.publish",
    entityType: "guide",
    entityId: `race-old-${uid()}`,
    createdAt: old,
  });
  const [pruned, appended] = await Promise.all([
    m.audit.pruneAuditLog(now, 50),
    m.audit.recordAdminAudit({
      actorId: adminId,
      action: "guide.publish",
      entityType: "guide",
      entityId: `race-new-${uid()}`,
    }),
  ]);
  // The prune never throws on a lost tip race: its atomic batch rolls back
  // and retries, so deletes are never committed without their checkpoint.
  assert.equal(appended, true, "the racing append lands");
  if (pruned.pruned > 0) {
    assert.ok(pruned.checkpointId, "a prune that deleted rows also wrote its checkpoint");
  }
  assert.equal((await m.audit.verifyAuditChain({})).ok, true);
});

test("verification detects tampering in the oldest retained row past 1,000 rows", async () => {
  const db = await getDb();
  // One production-computed probe exposes the live tip without writing; the
  // rest of the chain is built locally over the service's canonical form
  // (array JSON of the immutable fields) and inserted in batches — no tip
  // read per row. The immediate verify below self-checks the local encoding.
  const probe = await m.audit.computeChainedAuditValues(db, {
    actorId: adminId,
    action: "guide.publish",
    entityType: "guide",
    entityId: `bulk-probe-${uid()}`,
  });
  const prefix = `bulk-${uid()}`;
  const createdAt = new Date(Math.floor(Date.now() / 1000) * 1000);
  const createdAtMs = createdAt.getTime();
  const COUNT = 1100;
  const enc = new TextEncoder();
  let prev = probe.prevHash;
  const statements: BatchItem<"sqlite">[] = [];
  for (let i = 0; i < COUNT; i += 1) {
    const id = `aud_${prefix}_${i}`;
    const digest = await crypto.subtle.digest(
      "SHA-256",
      enc.encode(
        prev + JSON.stringify([id, adminId, "guide.publish", "guide", `${prefix}-${i}`, "", createdAtMs, prev]),
      ),
    );
    const rowHash = Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    statements.push(
      m.audit.buildAdminAuditStatement(db, {
        id,
        actorId: adminId,
        action: "guide.publish",
        entityType: "guide",
        entityId: `${prefix}-${i}`,
        details: null,
        createdAt,
        createdAtMs,
        prevHash: prev,
        rowHash,
      }) as BatchItem<"sqlite">,
    );
    prev = rowHash;
  }
  for (let i = 0; i < statements.length; i += 25) {
    await db.batch(statements.slice(i, i + 25) as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
  }

  const [{ total }] = await db
    .select({ total: sql<number>`count(*)` })
    .from(adminAuditLog)
    .where(sql`${adminAuditLog.rowHash} IS NOT NULL`);
  assert.ok(Number(total) > 1000, `table holds more than 1,000 chained rows (got ${total})`);
  assert.equal((await m.audit.verifyAuditChain({})).ok, true, "bulk chain verifies before tampering");

  const [oldest] = await db
    .select()
    .from(adminAuditLog)
    .where(sql`${adminAuditLog.rowHash} IS NOT NULL`)
    .orderBy(sql`admin_audit_log.rowid ASC`)
    .limit(1);
  assert.ok(oldest?.rowHash, "there is an oldest chained row");
  await db
    .update(adminAuditLog)
    .set({ details: `{"tampered":true}` })
    .where(eq(adminAuditLog.id, oldest.id));

  const broken = await m.audit.verifyAuditChain({});
  assert.equal(broken.ok, false, "tampering the oldest retained row is detected past 1,000 rows");
  assert.ok(!broken.ok && broken.brokenRowId === oldest.id);

  await db.update(adminAuditLog).set({ details: oldest.details }).where(eq(adminAuditLog.id, oldest.id));
  assert.equal((await m.audit.verifyAuditChain({})).ok, true, "chain verifies again after repair");
});

test("the trash-purge cron route also prunes audit rows in its bounded batch", async () => {
  const { POST } = await import("../src/app/api/cron/trash-purge/route");
  const { getDrainToken } = await import("../src/lib/email/drain-token");
  const res = await POST(
    new Request("https://internal.local/api/cron/trash-purge", {
      method: "POST",
      headers: { "x-email-drain-token": getDrainToken() },
    }),
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as { prunedAudit?: unknown };
  assert.equal(typeof body.prunedAudit, "number");
});
