/**
 * CSP REPORT-ONLY COLLECTOR: report parsing (legacy + Reporting API), junk
 * rejection, per-IP and global rate limits, hourly aggregation, and the
 * admin-only Studio summary.
 */
import test from "node:test";
import assert from "node:assert/strict";
import "./helpers/env"; // MUST be first: fake TEST-ONLY secret before any app module.
import { markEmailVerified } from "./helpers/verified";
// The 2FA gate itself is covered by tests/admin-two-factor.test.ts.
process.env.ADMIN_REQUIRE_2FA = "false";

import { createRequire } from "node:module";
import { eq } from "drizzle-orm";

import { businessEvents, getDb, users } from "../src/lib/db";
import { getD1Database } from "../src/lib/cloudflare/bindings";
import { disposeCloudflareBindings } from "../src/lib/cloudflare/bindings";
import { migrateLocalDb } from "../src/lib/db/migrate";
import { parseCspReportBody } from "../src/features/csp/types";
import { CSP_REPORT_BUDGET } from "../src/features/csp/types";
import { PUBLIC_IP_LIMITS } from "../src/features/public-intake/rate-limit";
import { countBusinessEvents } from "../src/features/analytics/service";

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

type Mods = {
  csp: typeof import("../src/features/csp/service");
  route: typeof import("../src/app/api/csp-report/route");
};
let m: Mods;
let adminId = "";
let learnerCookie = "";

const uid = () => crypto.randomUUID().slice(0, 8);

test.before(async () => {
  await migrateLocalDb();
  stubModule("next/headers", {
    headers: async () => new Headers({ cookie: cookieHeader }),
  });
  stubModule("next/cache", {
    revalidatePath: () => {},
    revalidateTag: () => {},
    unstable_cache: <T>(fn: T) => fn,
  });

  m = {
    csp: await import("../src/features/csp/service"),
    route: await import("../src/app/api/csp-report/route"),
  };

  // Real admin + learner sessions for the authorization checks.
  const { getAuth } = await import("../src/lib/auth");
  const auth = await getAuth();
  const adminEmail = `csp-admin-${uid()}@example.com`;
  const adminPassword = "CspAdminPass123!";
  const created = await auth.api.signUpEmail({
    body: { email: adminEmail, password: adminPassword, name: "CSP Admin" },
  });
  adminId = created.user.id;
  await (await getDb())
    .update(users)
    .set({ role: "admin" })
    .where(eq(users.id, adminId));
  await markEmailVerified(created.user.id);
  const adminSignIn = await auth.api.signInEmail({
    body: { email: adminEmail, password: adminPassword },
    returnHeaders: true,
  });
  cookieHeader = adminSignIn.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  assert.ok(cookieHeader, "admin sign-in must yield a session cookie");

  const learnerEmail = `csp-learner-${uid()}@example.com`;
  const learnerPassword = "CspLearnerPass123!";
  const learner = await auth.api.signUpEmail({
    body: { email: learnerEmail, password: learnerPassword, name: "CSP Learner" },
  });
  await markEmailVerified(learner.user.id);
  const learnerSignIn = await auth.api.signInEmail({
    body: { email: learnerEmail, password: learnerPassword },
    returnHeaders: true,
  });
  learnerCookie = learnerSignIn.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  assert.ok(learnerCookie, "learner sign-in must yield a session cookie");
});

test.after(async () => {
  await disposeCloudflareBindings();
});

async function cspRows(): Promise<number> {
  return countBusinessEvents("csp_violation");
}

async function metadataFor(dedupeKey: string): Promise<Record<string, unknown>> {
  const db = await getDb();
  const row = await db
    .select({ metadata: businessEvents.metadata })
    .from(businessEvents)
    .where(eq(businessEvents.dedupeKey, dedupeKey))
    .get();
  assert.ok(row, `expected a row for ${dedupeKey}`);
  return JSON.parse(row.metadata ?? "{}");
}

test("parses the legacy application/csp-report shape, keeping origin only", () => {
  const parsed = parseCspReportBody({
    "csp-report": {
      "blocked-uri": "https://evil.example.com/x.js?token=secret&next=1",
      "effective-directive": "script-src",
      "document-uri": "https://site.example/learn?course=1&ref=abc",
      "line-number": 12,
      "column-number": 34,
      "violated-directive": "script-src 'self'",
    },
  });
  assert.deepEqual(parsed, {
    effectiveDirective: "script-src",
    blockedOrigin: "https://evil.example.com",
    documentPath: "/learn",
    line: 12,
    column: 34,
  });
});

test("parses the Reporting API shape, single and array bodies", () => {
  const single = parseCspReportBody({
    type: "csp-violation",
    url: "https://site.example/about",
    body: {
      blockedURL: "inline",
      effectiveDirective: "script-src",
      sourceFile: "https://site.example/about",
      lineNumber: 1,
      columnNumber: 2,
    },
  });
  assert.deepEqual(single, {
    effectiveDirective: "script-src",
    blockedOrigin: "inline",
    documentPath: "/about",
    line: 1,
    column: 2,
  });

  const arrayed = parseCspReportBody([
    { nonsense: true },
    {
      body: {
        blockedURL: "https://cdn.example.net/lib.js?v=2",
        violatedDirective: "script-src-elem",
      },
    },
  ]);
  assert.deepEqual(arrayed, {
    effectiveDirective: "script-src-elem",
    blockedOrigin: "https://cdn.example.net",
    documentPath: "/",
    line: null,
    column: null,
  });
});

test("junk reports are rejected without a row", () => {
  for (const junk of [
    null,
    "not-an-object",
    42,
    {},
    { "csp-report": {} },
    { "csp-report": { "blocked-uri": "https://x.example/a.js" } },
    { "csp-report": { "effective-directive": "not a directive!!" } },
    { "csp-report": { "effective-directive": 42 } },
    [],
    [{ junk: true }],
  ]) {
    assert.equal(parseCspReportBody(junk), null, JSON.stringify(junk));
  }
});

test("recorded violations store origins and paths, never query strings", async () => {
  const before = await cspRows();
  const admitted = await m.csp.recordCspViolation(
    {
      effectiveDirective: "script-src",
      blockedOrigin: "https://tracker.example.com",
      documentPath: "/learn",
      line: 7,
      column: 8,
    },
    { now: new Date("2026-10-20T10:05:00.000Z"), clientIpHash: `csp-ip-store-${uid()}` },
  );
  assert.equal(admitted, true);
  assert.equal(await cspRows(), before + 1);
  const hourBucket = Math.floor(new Date("2026-10-20T10:05:00.000Z").getTime() / 3_600_000);
  const metadata = await metadataFor(
    `csp:script-src:https://tracker.example.com:${hourBucket}`,
  );
  assert.equal(metadata["blocked_origin"], "https://tracker.example.com");
  assert.equal(metadata["document_path"], "/learn");
  assert.ok(!JSON.stringify(metadata).includes("?"), "no query string stored");
});

test("repeats of one directive/origin pair share an hourly bucket", async () => {
  const now = new Date("2026-10-21T10:05:00.000Z");
  const violation = {
    effectiveDirective: "script-src",
    blockedOrigin: "https://repeat.example.com",
    documentPath: "/guides",
    line: null as number | null,
    column: null as number | null,
  };
  const before = await cspRows();
  assert.equal(
    await m.csp.recordCspViolation(violation, { now, clientIpHash: null }),
    true,
  );
  assert.equal(await cspRows(), before + 1);
  // Same UTC hour: admitted but deduped, no extra row.
  assert.equal(
    await m.csp.recordCspViolation(
      { ...violation, documentPath: "/other", line: 3 },
      { now: new Date("2026-10-21T10:55:00.000Z"), clientIpHash: null },
    ),
    true,
  );
  assert.equal(await cspRows(), before + 1);
  // Next hour: a new bucket row.
  assert.equal(
    await m.csp.recordCspViolation(violation, {
      now: new Date("2026-10-21T11:05:00.000Z"),
      clientIpHash: null,
    }),
    true,
  );
  assert.equal(await cspRows(), before + 2);
});

test("per-IP bucket caps one client and leaves another alone", async () => {
  const now = new Date("2026-10-22T10:05:00.000Z");
  const ipA = `csp-ip-a-${uid()}`;
  const ipB = `csp-ip-b-${uid()}`;
  const violation = {
    effectiveDirective: "style-src",
    blockedOrigin: "https://per-ip.example.com",
    documentPath: "/",
    line: null as number | null,
    column: null as number | null,
  };
  for (let i = 0; i < PUBLIC_IP_LIMITS.csp.maxCount; i += 1) {
    assert.equal(
      await m.csp.recordCspViolation(violation, { now, clientIpHash: ipA }),
      true,
      `admission ${i}`,
    );
  }
  assert.equal(
    await m.csp.recordCspViolation(violation, { now, clientIpHash: ipA }),
    false,
    "over-limit IP is dropped",
  );
  assert.equal(
    await m.csp.recordCspViolation(violation, { now, clientIpHash: ipB }),
    true,
    "another IP is unaffected",
  );
});

test("global budget drops reports past the cap", async () => {
  const now = new Date("2026-10-23T10:05:00.000Z");
  const violation = {
    effectiveDirective: "img-src",
    blockedOrigin: "https://global-cap.example.com",
    documentPath: "/",
    line: null as number | null,
    column: null as number | null,
  };
  for (let i = 0; i < CSP_REPORT_BUDGET.maxCount; i += 1) {
    assert.equal(
      await m.csp.recordCspViolation(violation, { now, clientIpHash: null }),
      true,
      `admission ${i}`,
    );
  }
  assert.equal(
    await m.csp.recordCspViolation(violation, { now, clientIpHash: null }),
    false,
    "over-budget report is dropped",
  );
});

test("summary groups the last 7 days by directive and blocked origin", async () => {
  const now = new Date("2026-10-24T12:00:00.000Z");
  const mk = (directive: string, origin: string) => ({
    effectiveDirective: directive,
    blockedOrigin: origin,
    documentPath: "/",
    line: null as number | null,
    column: null as number | null,
  });
  // Two buckets for A (two hours), one for B, one stale row outside the window.
  await m.csp.recordCspViolation(mk("script-src", "https://a.example.com"), {
    now: new Date("2026-10-24T10:05:00.000Z"),
    clientIpHash: null,
  });
  await m.csp.recordCspViolation(mk("script-src", "https://a.example.com"), {
    now: new Date("2026-10-24T11:05:00.000Z"),
    clientIpHash: null,
  });
  await m.csp.recordCspViolation(mk("frame-src", "https://b.example.com"), {
    now: new Date("2026-10-24T11:06:00.000Z"),
    clientIpHash: null,
  });
  const before = await cspRows();
  await m.csp.recordCspViolation(mk("script-src", "https://stale.example.com"), {
    now: new Date("2026-10-01T10:05:00.000Z"),
    clientIpHash: null,
  });
  assert.equal(await cspRows(), before + 1);

  const summary = await m.csp.getCspTopViolations({ windowDays: 7, now });
  const mine = summary.items.filter((item) =>
    ["https://a.example.com", "https://b.example.com"].includes(item.blockedOrigin),
  );
  assert.deepEqual(mine, [
    { effectiveDirective: "script-src", blockedOrigin: "https://a.example.com", count: 2 },
    { effectiveDirective: "frame-src", blockedOrigin: "https://b.example.com", count: 1 },
  ]);
  assert.ok(
    !summary.items.some((item) => item.blockedOrigin === "https://stale.example.com"),
    "rows older than 7 days stay out of the summary",
  );
});

test("collector route always answers 204 no-store; junk writes nothing", async () => {
  const post = (
    body: string | null,
    contentType: string | null,
  ): Promise<Response> => {
    const headers = new Headers();
    if (contentType) headers.set("content-type", contentType);
    return m.route.POST(
      new Request("https://site.example/api/csp-report", {
        method: "POST",
        headers,
        body,
      }),
    );
  };

  const before = await cspRows();

  const valid = await post(
    JSON.stringify({
      "csp-report": {
        "blocked-uri": "https://route-evil.example.com/p.js?x=1",
        "effective-directive": "script-src",
        "document-uri": "https://site.example/guides",
      },
    }),
    "application/csp-report",
  );
  assert.equal(valid.status, 204);
  assert.equal(valid.headers.get("Cache-Control"), "no-store");
  assert.equal(await cspRows(), before + 1);

  // Junk: wrong content type, bad JSON, unknown shape. All 204, no rows.
  for (const [body, contentType] of [
    ["{}", "application/json"],
    ["not-json{", "application/csp-report"],
    [JSON.stringify({ hello: "world" }), "application/reports+json"],
    [null, "application/csp-report"],
  ] as const) {
    const res = await post(body, contentType);
    assert.equal(res.status, 204);
    assert.equal(res.headers.get("Cache-Control"), "no-store");
  }
  assert.equal(await cspRows(), before + 1);

  // reports+json camelCase is accepted too.
  const reporting = await post(
    JSON.stringify([
      {
        type: "csp-violation",
        url: "https://site.example/about",
        body: {
          blockedURL: "https://route-cdn.example.com/a.js",
          effectiveDirective: "script-src",
        },
      },
    ]),
    "application/reports+json; charset=utf-8",
  );
  assert.equal(reporting.status, 204);
  assert.equal(await cspRows(), before + 2);

  // A stored row never holds a query string.
  const d1 = await getD1Database();
  const leaked = await d1
    .prepare(
      "SELECT COUNT(*) AS n FROM business_events WHERE event_name = 'csp_violation' AND (metadata LIKE '%?%' OR route LIKE '%?%')",
    )
    .first<{ n: number }>();
  assert.equal(Number(leaked?.n ?? 0), 0);
});

test("Studio summary is admin-only: signed-out and learner callers rejected", async () => {
  const saved = cookieHeader;
  try {
    cookieHeader = "";
    await assert.rejects(() => m.csp.getCspTopViolationsForAdmin());
    cookieHeader = learnerCookie;
    await assert.rejects(() => m.csp.getCspTopViolationsForAdmin());
  } finally {
    cookieHeader = saved;
  }
  const summary = await m.csp.getCspTopViolationsForAdmin({ windowDays: 7 });
  assert.ok(Array.isArray(summary.items));
});

test("commerce dashboard carries the CSP summary for the Studio card", async () => {
  const { getCommerceAdminDashboardWithGuard } = await import(
    "../src/features/commerce/admin"
  );
  const dashboard = await getCommerceAdminDashboardWithGuard(
    async () => {},
    {},
  );
  assert.ok(Array.isArray(dashboard.csp.items));
  assert.equal(dashboard.csp.windowDays, 7);
});
