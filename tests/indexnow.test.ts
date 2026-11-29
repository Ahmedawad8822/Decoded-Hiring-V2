/**
 * INDEXNOW PINGS ON PUBLISH
 * ---------------------------------------------------------------------------
 * Key ownership (getIndexNowKey + /<key>.txt route), URL filtering, queue
 * dedupe, drain success/failure/backoff with a mocked fetch, the cron gate,
 * and Studio hooks (publish/unpublish enqueue; drafts, noindex and
 * unauthorized callers enqueue nothing). Real D1 (local Miniflare), no
 * network — the drain uses an injected fetch stub.
 */
import test from "node:test";
import assert from "node:assert/strict";
import "./helpers/env"; // MUST be first: fake TEST-ONLY secret before any app module.
// These admins have no 2FA enrolled; the 2FA gate itself is covered by
// tests/admin-two-factor.test.ts.
process.env.ADMIN_REQUIRE_2FA = "false";
import { createRequire } from "node:module";
import { asc, eq } from "drizzle-orm";
import { courses, fieldNotes, getDb, guides, indexnowQueue, landingPages, pages, users } from "../src/lib/db";
import { migrateLocalDb } from "../src/lib/db/migrate";
import { disposeCloudflareBindings } from "../src/lib/cloudflare/bindings";
import { getAuth } from "../src/lib/auth";
import { markEmailVerified } from "./helpers/verified";
import {
  absolutePublicUrls,
  coursePaths,
  drainIndexNowQueue,
  fieldNotePaths,
  filterIndexNowUrls,
  getIndexNowKey,
  getIndexNowKeyLocation,
  guidePaths,
  isIndexablePublicPath,
  landingPagePaths,
  pagePaths,
  queueIndexNow,
  queueIndexNowPaths,
} from "../src/lib/indexnow";
import { getSiteUrl } from "../src/lib/seo";

const TEST_KEY = "ab12cd34ef56ab78"; // gitleaks:allow (test fixture, not a real key)

const nodeRequire = createRequire(__filename);
let cookieHeader = "";
let adminCookie = "";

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

const uid = () => crypto.randomUUID().slice(0, 8);
const origin = () => getSiteUrl().toString().replace(/\/$/, "");

type Mods = {
  guides: typeof import("../src/features/guides/actions");
  guideService: typeof import("../src/features/guides/service");
  pages: typeof import("../src/features/pages/actions");
  pageService: typeof import("../src/features/pages/service");
  landing: typeof import("../src/features/landing-pages/actions");
  landingService: typeof import("../src/features/landing-pages/service");
  courses: typeof import("../src/features/courses/actions");
  courseService: typeof import("../src/features/courses/service");
  fieldNotes: typeof import("../src/features/field-notes/actions");
  fieldNoteService: typeof import("../src/features/field-notes/service");
  trash: typeof import("../src/features/trash/actions");
  trashService: typeof import("../src/features/trash/service");
  keyRoute: typeof import("../src/app/api/indexnow-key/[key]/route");
  cronRoute: typeof import("../src/app/api/cron/indexnow-drain/route");
};
let m: Mods;

async function queuedUrls(): Promise<string[]> {
  const db = await getDb();
  const rows = await db.select().from(indexnowQueue).orderBy(asc(indexnowQueue.createdAt));
  return rows.map((row) => row.url);
}

async function queuedAttempts(): Promise<Array<{ url: string; attempts: number }>> {
  const db = await getDb();
  const rows = await db.select().from(indexnowQueue).orderBy(asc(indexnowQueue.createdAt));
  return rows.map((row) => ({ url: row.url, attempts: row.attempts }));
}

async function clearQueue(): Promise<void> {
  const db = await getDb();
  await db.delete(indexnowQueue).run();
}

test.before(async () => {
  await migrateLocalDb();
  stubModule("next/headers", { headers: async () => new Headers(cookieHeader ? { cookie: cookieHeader } : {}) });
  stubModule("next/cache", {
    revalidatePath: () => {},
    revalidateTag: () => {},
    unstable_cache: <T>(fn: T) => fn,
  });

  m = {
    guides: await import("../src/features/guides/actions"),
    guideService: await import("../src/features/guides/service"),
    pages: await import("../src/features/pages/actions"),
    pageService: await import("../src/features/pages/service"),
    landing: await import("../src/features/landing-pages/actions"),
    landingService: await import("../src/features/landing-pages/service"),
    courses: await import("../src/features/courses/actions"),
    courseService: await import("../src/features/courses/service"),
    fieldNotes: await import("../src/features/field-notes/actions"),
    fieldNoteService: await import("../src/features/field-notes/service"),
    trash: await import("../src/features/trash/actions"),
    trashService: await import("../src/features/trash/service"),
    keyRoute: await import("../src/app/api/indexnow-key/[key]/route"),
    cronRoute: await import("../src/app/api/cron/indexnow-drain/route"),
  };

  const auth = await getAuth();
  const email = `indexnow-admin-${uid()}@example.com`;
  const password = "IndexNowAdmin123!";
  const created = await auth.api.signUpEmail({ body: { email, password, name: "IndexNow Admin" } });
  const db = await getDb();
  await db.update(users).set({ role: "admin" }).where(eq(users.id, created.user.id));
  await markEmailVerified(created.user.id);
  const signIn = await auth.api.signInEmail({ body: { email, password }, returnHeaders: true });
  adminCookie = signIn.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  assert.ok(adminCookie, "sign-in must yield a session cookie");
  cookieHeader = adminCookie;

  process.env.INDEXNOW_KEY = TEST_KEY;
});

test.after(async () => {
  delete process.env.INDEXNOW_KEY;
  await disposeCloudflareBindings();
});

// ------------------------------------------------------------ key validation

test("IN-01: key validation accepts 8-128 hex chars, rejects everything else", () => {
  const saved = process.env.INDEXNOW_KEY;
  try {
    delete process.env.INDEXNOW_KEY;
    assert.equal(getIndexNowKey(), null, "unset key is a silent no-op");
    process.env.INDEXNOW_KEY = "not-hex!!";
    assert.equal(getIndexNowKey(), null, "non-hex rejected");
    process.env.INDEXNOW_KEY = "abc123";
    assert.equal(getIndexNowKey(), null, "too short rejected");
    process.env.INDEXNOW_KEY = ` ${TEST_KEY} `;
    assert.equal(getIndexNowKey(), TEST_KEY, "surrounding whitespace trimmed");
    process.env.INDEXNOW_KEY = TEST_KEY.toUpperCase();
    assert.equal(getIndexNowKey(), TEST_KEY.toUpperCase(), "uppercase hex accepted");
  } finally {
    if (saved === undefined) delete process.env.INDEXNOW_KEY;
    else process.env.INDEXNOW_KEY = saved;
  }
});

test("IN-02: key location is the canonical /<key>.txt URL", () => {
  assert.equal(getIndexNowKeyLocation(), `${origin()}/${TEST_KEY}.txt`);
});

// --------------------------------------------------------------- key route

test("IN-03: key route serves the key as text/plain when it matches", async () => {
  const res = await m.keyRoute.GET(new Request("https://example.com/x"), {
    params: Promise.resolve({ key: TEST_KEY }),
  });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), TEST_KEY);
  assert.match(res.headers.get("content-type") ?? "", /text\/plain/);
  assert.match(res.headers.get("cache-control") ?? "", /public/);
});

test("IN-04: key route 404s on mismatch and when unset", async () => {
  const mismatch = await m.keyRoute.GET(new Request("https://example.com/x"), {
    params: Promise.resolve({ key: "deadbeefdeadbeef" }),
  });
  assert.equal(mismatch.status, 404);
  assert.match(mismatch.headers.get("cache-control") ?? "", /private, no-store/);

  const saved = process.env.INDEXNOW_KEY;
  try {
    delete process.env.INDEXNOW_KEY;
    const unset = await m.keyRoute.GET(new Request("https://example.com/x"), {
      params: Promise.resolve({ key: TEST_KEY }),
    });
    assert.equal(unset.status, 404);
  } finally {
    if (saved === undefined) delete process.env.INDEXNOW_KEY;
    else process.env.INDEXNOW_KEY = saved;
  }
});

// ------------------------------------------------------------ URL filtering

test("IN-05: only absolute canonical public URLs are kept", () => {
  const base = origin();
  const kept = filterIndexNowUrls([
    `${base}/guides/hello`,
    `http://${getSiteUrl().host}/courses`,
    `${base}/go/campaign`,
    `${base}/some-page`,
  ]);
  assert.deepEqual(kept, [
    `${base}/guides/hello`,
    `${base}/courses`,
    `${base}/go/campaign`,
    `${base}/some-page`,
  ]);
});

test("IN-06: private, external, draft-by-query and malformed URLs are dropped", () => {
  const base = origin();
  const kept = filterIndexNowUrls([
    `${base}/admin/content`,
    `${base}/learn/courses/x`,
    `${base}/api/cron/email-drain`,
    `${base}/preview/guides/x`,
    `${base}/guides/x?preview=true`,
    `${base}/guides/x#frag`,
    "https://evil.example/guides/x",
    "not-a-url",
    "",
    `${base}/login`,
    `${base}/signup`,
  ]);
  assert.deepEqual(kept, []);
  assert.equal(isIndexablePublicPath("/guides/x"), true);
  assert.equal(isIndexablePublicPath("/admin/content"), false);
  assert.equal(isIndexablePublicPath("/learn"), false);
  assert.equal(isIndexablePublicPath("/api/cron/indexnow-drain"), false);
  assert.equal(isIndexablePublicPath("relative/path"), false);
});

test("IN-07: per-type path builders cover list, detail and renames", () => {
  assert.deepEqual(guidePaths("a"), ["/guides", "/guides/a"]);
  assert.deepEqual(guidePaths("b", ["a"]), ["/guides", "/guides/b", "/guides/a"]);
  assert.deepEqual(fieldNotePaths("n"), ["/field-notes", "/field-notes/n"]);
  assert.deepEqual(pagePaths("p", ["old"]), ["/p", "/old"]);
  assert.deepEqual(landingPagePaths("c"), ["/go/c"]);
  assert.deepEqual(landingPagePaths("n", ["o"]), ["/go/n", "/go/o"]);
  assert.deepEqual(landingPagePaths("n", ["n"]), ["/go/n"], "same slug dedupes");
  assert.deepEqual(coursePaths("s"), ["/courses", "/courses/s"]);
  assert.deepEqual(absolutePublicUrls(["/guides/a"]).length, 1);
});

// ------------------------------------------------------------ queue behaviour

test("IN-08: queue dedupes repeat publishes on the url primary key", async () => {
  await clearQueue();
  const base = origin();
  assert.equal(await queueIndexNow([`${base}/guides/dedupe`, `${base}/courses`]), 2);
  assert.equal(await queueIndexNow([`${base}/guides/dedupe`, `${base}/courses`]), 2);
  assert.deepEqual(await queuedUrls(), [`${base}/guides/dedupe`, `${base}/courses`]);
  await clearQueue();
});

test("IN-09: queue is a silent no-op when the key is unset", async () => {
  await clearQueue();
  const saved = process.env.INDEXNOW_KEY;
  try {
    delete process.env.INDEXNOW_KEY;
    assert.equal(await queueIndexNow([`${origin()}/guides/x`]), 0);
    assert.equal(await queueIndexNowPaths(["/guides/x"]), 0);
    assert.deepEqual(await queuedUrls(), []);
  } finally {
    if (saved === undefined) delete process.env.INDEXNOW_KEY;
    else process.env.INDEXNOW_KEY = saved;
  }
});

// ------------------------------------------------------------------- drain

function fakeFetch(status: number, seen: Array<{ url: string; body: string }>) {
  return async (url: string, init: { method: string; headers: Record<string, string>; body: string }) => {
    seen.push({ url, body: init.body });
    return { status, text: async () => "fake-body" };
  };
}

test("IN-10: drain posts one batch and deletes rows on 200", async () => {
  await clearQueue();
  const base = origin();
  await queueIndexNow([`${base}/guides/one`, `${base}/guides/two`]);
  const seen: Array<{ url: string; body: string }> = [];
  const counts = await drainIndexNowQueue({ limit: 100, fetchFn: fakeFetch(200, seen) });
  assert.deepEqual(counts, { checked: 2, sent: 2, failed: 0, dropped: 0, skipped: false });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, "https://api.indexnow.org/indexnow");
  const payload = JSON.parse(seen[0].body) as {
    host: string;
    key: string;
    keyLocation: string;
    urlList: string[];
  };
  assert.equal(payload.host, getSiteUrl().host);
  assert.equal(payload.key, TEST_KEY);
  assert.equal(payload.keyLocation, `${base}/${TEST_KEY}.txt`);
  assert.deepEqual(payload.urlList, [`${base}/guides/one`, `${base}/guides/two`]);
  assert.deepEqual(await queuedUrls(), [], "accepted rows are deleted");
});

test("IN-11: drain keeps rows with an attempt count on failure, drops after 5", async () => {
  await clearQueue();
  const base = origin();
  const url = `${base}/guides/flaky`;
  await queueIndexNow([url]);
  const seen: Array<{ url: string; body: string }> = [];
  const failed = await drainIndexNowQueue({ fetchFn: fakeFetch(500, seen) });
  assert.deepEqual(failed, { checked: 1, sent: 0, failed: 1, dropped: 0, skipped: false });
  assert.deepEqual(await queuedAttempts(), [{ url, attempts: 1 }]);

  // Four more failures: the fifth drops the row.
  for (let i = 0; i < 3; i += 1) {
    await drainIndexNowQueue({ fetchFn: fakeFetch(500, seen) });
  }
  assert.deepEqual(await queuedAttempts(), [{ url, attempts: 4 }]);
  const last = await drainIndexNowQueue({ fetchFn: fakeFetch(500, seen) });
  assert.deepEqual(last, { checked: 1, sent: 0, failed: 1, dropped: 1, skipped: false });
  assert.deepEqual(await queuedUrls(), [], "poison row dropped after 5 attempts");
});

test("IN-12: drain is skipped without a key and empty without rows", async () => {
  await clearQueue();
  const saved = process.env.INDEXNOW_KEY;
  try {
    await queueIndexNow([`${origin()}/guides/untouched`]);
    delete process.env.INDEXNOW_KEY;
    const seen: Array<{ url: string; body: string }> = [];
    const skipped = await drainIndexNowQueue({ fetchFn: fakeFetch(200, seen) });
    assert.equal(skipped.skipped, true);
    assert.equal(seen.length, 0, "no network without a key");
    assert.equal((await queuedUrls()).length, 1, "rows untouched");
  } finally {
    if (saved === undefined) delete process.env.INDEXNOW_KEY;
    else process.env.INDEXNOW_KEY = saved;
  }
  await clearQueue();
  const seen: Array<{ url: string; body: string }> = [];
  const empty = await drainIndexNowQueue({ fetchFn: fakeFetch(200, seen) });
  assert.deepEqual(empty, { checked: 0, sent: 0, failed: 0, dropped: 0, skipped: false });
  assert.equal(seen.length, 0, "no network when the queue is empty");
});

// --------------------------------------------------------------- cron route

test("IN-13: cron route 404s without the token, drains with it", async () => {
  await clearQueue();
  const { getDrainToken } = await import("../src/lib/email/drain-token");
  const noToken = await m.cronRoute.POST(
    new Request("https://example.com/api/cron/indexnow-drain", { method: "POST" }),
  );
  assert.equal(noToken.status, 404);

  const withToken = await m.cronRoute.POST(
    new Request("https://example.com/api/cron/indexnow-drain", {
      method: "POST",
      headers: { "x-email-drain-token": getDrainToken() },
    }),
  );
  assert.equal(withToken.status, 200);
  const counts = (await withToken.json()) as { checked: number; skipped: boolean };
  assert.equal(counts.checked, 0);
  assert.equal(counts.skipped, false);
  assert.match(withToken.headers.get("cache-control") ?? "", /private, no-store/);

  const get = await m.cronRoute.GET();
  assert.equal(get.status, 404);
});

// ------------------------------------------------------------ studio hooks

test("IN-14: publish enqueues list + detail, unpublish re-enqueues the removal", async () => {
  await clearQueue();
  const slug = `in-guide-${uid()}`;
  const created = await m.guideService.createGuide({ title: `IN Guide ${slug}`, slug, author: "Test Author", body: [] });
  assert.deepEqual(await queuedUrls(), [], "draft creation queues nothing");

  const published = await m.guides.publishGuideAction(created.id);
  assert.equal(published.ok, true);
  const base = origin();
  assert.deepEqual(await queuedUrls(), [`${base}/guides`, `${base}/guides/${slug}`]);

  await clearQueue();
  const unpublished = await m.guides.unpublishGuideAction(created.id);
  assert.equal(unpublished.ok, true);
  assert.deepEqual(await queuedUrls(), [`${base}/guides`, `${base}/guides/${slug}`]);
  await clearQueue();
});

test("IN-15: draft updates queue nothing; published updates queue", async () => {
  await clearQueue();
  const slug = `in-update-${uid()}`;
  const created = await m.guideService.createGuide({ title: `IN Update ${slug}`, slug, author: "Test Author", body: [] });
  const draftEdit = await m.guides.updateGuideAction({ id: created.id, title: `IN Update ${slug} v2` });
  assert.equal(draftEdit.ok, true);
  assert.deepEqual(await queuedUrls(), [], "draft edits queue nothing");

  const published = await m.guides.publishGuideAction(created.id);
  assert.equal(published.ok, true);
  await clearQueue();
  const liveEdit = await m.guides.updateGuideAction({ id: created.id, title: `IN Update ${slug} v3` });
  assert.equal(liveEdit.ok, true);
  const base = origin();
  assert.deepEqual(await queuedUrls(), [`${base}/guides`, `${base}/guides/${slug}`]);
  await clearQueue();
});

test("IN-16: signed-out and learner publishers fail and queue nothing", async () => {
  await clearQueue();
  const slug = `in-auth-${uid()}`;
  const created = await m.guideService.createGuide({ title: `IN Auth ${slug}`, slug, author: "Test Author", body: [] });

  cookieHeader = "";
  const signedOut = await m.guides.publishGuideAction(created.id);
  assert.equal(signedOut.ok, false, "signed-out publish must fail");
  assert.deepEqual(await queuedUrls(), [], "failed publish queues nothing");

  const auth = await getAuth();
  const email = `indexnow-learner-${uid()}@example.com`;
  const learner = await auth.api.signUpEmail({ body: { email, password: "LearnerPass123!", name: "IN Learner" } });
  await markEmailVerified(learner.user.id);
  const learnerSignIn = await auth.api.signInEmail({ body: { email, password: "LearnerPass123!" }, returnHeaders: true });
  cookieHeader = learnerSignIn.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const learnerAttempt = await m.guides.publishGuideAction(created.id);
  assert.equal(learnerAttempt.ok, false, "learner publish must fail");
  assert.deepEqual(await queuedUrls(), [], "forbidden publish queues nothing");

  cookieHeader = adminCookie;
  const invalid = await m.guides.publishGuideAction("guide-missing");
  assert.equal(invalid.ok, false, "unknown id fails validation");
  assert.deepEqual(await queuedUrls(), []);
  await clearQueue();
});

test("IN-17: noindex pages never queue; indexable pages queue on publish", async () => {
  await clearQueue();
  const hiddenSlug = `in-hidden-${uid()}`;
  const hidden = await m.pageService.createPage({ title: `Hidden ${hiddenSlug}`, slug: hiddenSlug, noindex: true, body: [] });
  const hiddenPublish = await m.pages.publishPageAction(hidden.id);
  assert.equal(hiddenPublish.ok, true);
  assert.deepEqual(await queuedUrls(), [], "noindex publish queues nothing");

  const liveSlug = `in-live-${uid()}`;
  const live = await m.pageService.createPage({ title: `Live ${liveSlug}`, slug: liveSlug, body: [] });
  const livePublish = await m.pages.publishPageAction(live.id);
  assert.equal(livePublish.ok, true);
  assert.deepEqual(await queuedUrls(), [`${origin()}/${liveSlug}`]);
  await clearQueue();
});

test("IN-18: trash and permanent delete queue the removed URLs", async () => {
  await clearQueue();
  const slug = `in-trash-${uid()}`;
  const title = `IN Trash ${slug}`;
  const created = await m.guideService.createGuide({ title, slug, author: "Test Author", body: [] });
  assert.equal((await m.guides.publishGuideAction(created.id)).ok, true);
  assert.equal((await m.guides.unpublishGuideAction(created.id)).ok, true);
  await clearQueue();

  const trashed = await m.trash.trashItemAction({ type: "guide", id: created.id });
  assert.equal(trashed.ok, true);
  const base = origin();
  assert.deepEqual(await queuedUrls(), [`${base}/guides`, `${base}/guides/${slug}`]);

  await clearQueue();
  const deleted = await m.trash.deletePermanentlyAction({ type: "guide", id: created.id, confirmTitle: title });
  assert.equal(deleted.ok, true);
  assert.deepEqual(await queuedUrls(), [`${base}/guides`, `${base}/guides/${slug}`]);
  await clearQueue();
});

test("IN-19: only live indexable landing pages queue on publish", async () => {
  await clearQueue();
  const target = await m.guideService.createGuide({ title: `IN Target ${uid()}`, slug: `in-target-${uid()}`, author: "Test Author", body: [] });
  const publishedTarget = await m.guideService.publishGuide(target.id);
  const base = origin();

  const hiddenSlug = `in-camp-hidden-${uid()}`;
  const hidden = await m.landing.createLandingPageAction({
    title: `Hidden ${hiddenSlug}`,
    slug: hiddenSlug,
    campaignName: `Hidden ${hiddenSlug}`,
    targetKind: "guide",
    targetOfferId: null,
    targetCourseId: null,
    targetGuideId: publishedTarget.id,
    ctaLabel: "Start now",
    sections: [{ id: "s1", type: "hero", heading: "Hello" }],
    seoTitle: null,
    seoDescription: null,
    noindex: true,
    startsAt: undefined,
    endsAt: undefined,
  });
  assert.equal(hidden.ok, true);
  if (hidden.ok) {
    const hiddenPublish = await m.landing.publishLandingPageAction(hidden.data.id);
    assert.equal(hiddenPublish.ok, true);
    assert.deepEqual(await queuedUrls(), [], "noindex campaign queues nothing");
  }

  const liveSlug = `in-camp-live-${uid()}`;
  const live = await m.landing.createLandingPageAction({
    title: `Live ${liveSlug}`,
    slug: liveSlug,
    campaignName: `Live ${liveSlug}`,
    targetKind: "guide",
    targetOfferId: null,
    targetCourseId: null,
    targetGuideId: publishedTarget.id,
    ctaLabel: "Start now",
    sections: [{ id: "s1", type: "hero", heading: "Hello" }],
    seoTitle: null,
    seoDescription: null,
    noindex: false,
    startsAt: undefined,
    endsAt: undefined,
  });
  assert.equal(live.ok, true);
  if (live.ok) {
    const livePublish = await m.landing.publishLandingPageAction(live.data.id);
    assert.equal(livePublish.ok, true);
    assert.deepEqual(await queuedUrls(), [`${base}/go/${liveSlug}`]);
  }
  await clearQueue();
});

// ------------------------------------------------- finding 2 + 3 follow-ups

test("IN-20: renaming a live landing page pings the old and new URLs", async () => {
  await clearQueue();
  const target = await m.guideService.createGuide({ title: `IN Rename Target ${uid()}`, slug: `in-rename-target-${uid()}`, author: "Test Author", body: [] });
  const publishedTarget = await m.guideService.publishGuide(target.id);
  const base = origin();
  const oldSlug = `in-camp-rename-${uid()}`;
  const created = await m.landing.createLandingPageAction({
    title: `Rename ${oldSlug}`,
    slug: oldSlug,
    campaignName: `Rename ${oldSlug}`,
    targetKind: "guide",
    targetOfferId: null,
    targetCourseId: null,
    targetGuideId: publishedTarget.id,
    ctaLabel: "Start now",
    sections: [{ id: "s1", type: "hero", heading: "Hello" }],
    seoTitle: null,
    seoDescription: null,
    noindex: false,
    startsAt: undefined,
    endsAt: undefined,
  });
  assert.equal(created.ok, true);
  if (!created.ok) return;
  assert.equal((await m.landing.publishLandingPageAction(created.data.id)).ok, true);
  await clearQueue();

  const newSlug = `in-camp-renamed-${uid()}`;
  // The Studio form sends the full payload (including the noindex toggle);
  // the partial update schema defaults an omitted noindex to true.
  const renamed = await m.landing.updateLandingPageAction({ id: created.data.id, slug: newSlug, noindex: false });
  assert.equal(renamed.ok, true);
  assert.deepEqual(await queuedUrls(), [`${base}/go/${newSlug}`, `${base}/go/${oldSlug}`]);
  await clearQueue();
});

test("IN-21: course publish and unpublish enqueue the sales URLs", async () => {
  await clearQueue();
  const slug = `in-course-${uid()}`;
  const created = await m.courseService.createCourse({ title: `IN Course ${slug}`, slug, accessMode: "FREE" });
  assert.deepEqual(await queuedUrls(), [], "draft creation queues nothing");

  const published = await m.courses.publishCourseAction(created.id);
  assert.equal(published.ok, true);
  const base = origin();
  assert.deepEqual(await queuedUrls(), [`${base}/courses`, `${base}/courses/${slug}`]);

  await clearQueue();
  const unpublished = await m.courses.unpublishCourseAction(created.id);
  assert.equal(unpublished.ok, true);
  assert.deepEqual(await queuedUrls(), [`${base}/courses`, `${base}/courses/${slug}`]);
  await clearQueue();
});

test("IN-22: field-note publish and unpublish enqueue list + detail", async () => {
  await clearQueue();
  const slug = `in-note-${uid()}`;
  const created = await m.fieldNoteService.createFieldNote({ title: `IN Note ${slug}`, slug, author: "Test Author", body: [] });
  assert.deepEqual(await queuedUrls(), [], "draft creation queues nothing");

  const published = await m.fieldNotes.publishFieldNoteAction(created.id);
  assert.equal(published.ok, true);
  const base = origin();
  assert.deepEqual(await queuedUrls(), [`${base}/field-notes`, `${base}/field-notes/${slug}`]);

  await clearQueue();
  const unpublished = await m.fieldNotes.unpublishFieldNoteAction(created.id);
  assert.equal(unpublished.ok, true);
  assert.deepEqual(await queuedUrls(), [`${base}/field-notes`, `${base}/field-notes/${slug}`]);
  await clearQueue();
});

test("IN-23: auto-purge enqueues removed guide, field-note and course URLs", async () => {
  await clearQueue();
  const db = await getDb();
  const base = origin();
  const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
  const now = new Date();

  const guide = await m.guideService.createGuide({ title: `IN Purge Guide ${uid()}`, slug: `in-purge-guide-${uid()}`, author: "Test Author", body: [] });
  await m.guideService.trashGuide(guide.id);
  await db.update(guides).set({ trashedAt: old }).where(eq(guides.id, guide.id));

  const note = await m.fieldNoteService.createFieldNote({ title: `IN Purge Note ${uid()}`, slug: `in-purge-note-${uid()}`, author: "Test Author", body: [] });
  await m.fieldNoteService.trashFieldNote(note.id);
  await db.update(fieldNotes).set({ trashedAt: old }).where(eq(fieldNotes.id, note.id));

  const courseSlug = `in-purge-course-${uid()}`;
  const course = await m.courseService.createCourse({ title: `IN Purge Course ${uid()}`, slug: courseSlug, accessMode: "FREE" });
  await m.courseService.trashCourse(course.id);
  await db.update(courses).set({ trashedAt: old }).where(eq(courses.id, course.id));

  const purged = await m.trashService.purgeExpiredTrash(now, 10);
  assert.ok(purged >= 3, "guide, field note and course are purged");
  const queued = await queuedUrls();
  assert.ok(queued.includes(`${base}/guides/${guide.slug}`), "purged guide URL queued");
  assert.ok(queued.includes(`${base}/field-notes/${note.slug}`), "purged field-note URL queued");
  assert.ok(queued.includes(`${base}/courses/${courseSlug}`), "purged course URL queued");
  await clearQueue();
});

test("IN-24: auto-purge enqueues removed page, landing and ended-campaign URLs", async () => {
  await clearQueue();
  const db = await getDb();
  const base = origin();
  const now = new Date();
  const old = new Date(now.getTime() - 31 * 24 * 60 * 60 * 1000);

  const pageSlug = `in-purge-page-${uid()}`;
  const page = await m.pageService.createPage({ title: `Purge ${pageSlug}`, slug: pageSlug, body: [] });
  await m.pageService.movePageToTrash(page.id);
  await db.update(pages).set({ trashedAt: old }).where(eq(pages.id, page.id));
  const { purged: purgedPages } = await m.pageService.purgeExpiredPages(now, 10);
  assert.ok(purgedPages.includes(page.id), "stale page is purged");

  const target = await m.guideService.createGuide({ title: `IN Purge Target ${uid()}`, slug: `in-purge-target-${uid()}`, author: "Test Author", body: [] });
  const publishedTarget = await m.guideService.publishGuide(target.id);
  const campSlug = `in-purge-camp-${uid()}`;
  const camp = await m.landing.createLandingPageAction({
    title: `Purge ${campSlug}`,
    slug: campSlug,
    campaignName: `Purge ${campSlug}`,
    targetKind: "guide",
    targetOfferId: null,
    targetCourseId: null,
    targetGuideId: publishedTarget.id,
    ctaLabel: "Start now",
    sections: [{ id: "s1", type: "hero", heading: "Hello" }],
    seoTitle: null,
    seoDescription: null,
    noindex: false,
    startsAt: undefined,
    endsAt: undefined,
  });
  assert.equal(camp.ok, true);
  if (!camp.ok) return;
  await m.landingService.moveLandingPageToTrash(camp.data.id);
  await db
    .update(landingPages)
    .set({ trashedAt: old })
    .where(eq(landingPages.id, camp.data.id));
  const purgedLanding = await m.landingService.purgeExpiredLandingPages(now, 10);
  assert.ok(purgedLanding.includes(camp.data.id), "stale landing page is purged");

  const endSlug = `in-purge-end-${uid()}`;
  const ending = await m.landing.createLandingPageAction({
    title: `End ${endSlug}`,
    slug: endSlug,
    campaignName: `End ${endSlug}`,
    targetKind: "guide",
    targetOfferId: null,
    targetCourseId: null,
    targetGuideId: publishedTarget.id,
    ctaLabel: "Start now",
    sections: [{ id: "s1", type: "hero", heading: "Hello" }],
    seoTitle: null,
    seoDescription: null,
    noindex: false,
    startsAt: undefined,
    endsAt: new Date(now.getTime() - 1000),
  });
  assert.equal(ending.ok, true);
  if (!ending.ok) return;
  assert.equal((await m.landing.publishLandingPageAction(ending.data.id)).ok, true);
  const archived = await m.landingService.archiveEndedCampaigns(now, 10);
  assert.ok(archived.includes(ending.data.id), "ended campaign is archived");

  const queued = await queuedUrls();
  assert.ok(queued.includes(`${base}/${pageSlug}`), "purged page URL queued");
  assert.ok(queued.includes(`${base}/go/${campSlug}`), "purged landing URL queued");
  assert.ok(queued.includes(`${base}/go/${endSlug}`), "ended campaign URL queued");
  await clearQueue();
});

test("IN-25: scheduled campaigns ping once when they go live", async () => {
  await clearQueue();
  const target = await m.guideService.createGuide({ title: `IN GoLive Target ${uid()}`, slug: `in-golive-target-${uid()}`, author: "Test Author", body: [] });
  const publishedTarget = await m.guideService.publishGuide(target.id);
  const base = origin();

  const slug = `in-camp-golive-${uid()}`;
  const created = await m.landing.createLandingPageAction({
    title: `GoLive ${slug}`,
    slug,
    campaignName: `GoLive ${slug}`,
    targetKind: "guide",
    targetOfferId: null,
    targetCourseId: null,
    targetGuideId: publishedTarget.id,
    ctaLabel: "Start now",
    sections: [{ id: "s1", type: "hero", heading: "Hello" }],
    seoTitle: null,
    seoDescription: null,
    noindex: false,
    startsAt: new Date(Date.now() + 60_000),
    endsAt: undefined,
  });
  assert.equal(created.ok, true);
  if (!created.ok) return;
  // Publishing a future-start campaign queues nothing (URL still 404s).
  assert.equal((await m.landing.publishLandingPageAction(created.data.id)).ok, true);
  assert.deepEqual(await queuedUrls(), [], "future-start publish queues nothing");

  // Five minutes later the start has passed: the cron backstop queues it.
  const goLiveNow = new Date(Date.now() + 5 * 60_000);
  const started = await m.landingService.queueStartedCampaigns(goLiveNow, 20);
  assert.ok(started.includes(created.data.id), "freshly started campaign is queued");
  assert.deepEqual(await queuedUrls(), [`${base}/go/${slug}`]);

  // One hour later the window has passed: the same live page is not re-pinged.
  await clearQueue();
  const later = new Date(goLiveNow.getTime() + 60 * 60_000);
  const again = await m.landingService.queueStartedCampaigns(later, 20);
  assert.ok(!again.includes(created.data.id), "live page is not re-queued every run");
  assert.deepEqual(await queuedUrls(), [], "no repeat ping outside the window");
  await clearQueue();
});

test("IN-26: next.config.ts rewrites /<key>.txt to the key route", async () => {
  const nextConfig = (await import("../next.config")).default as {
    rewrites: () => Promise<{ beforeFiles: { source: string; destination: string }[] }>;
  };
  const rewrites = await nextConfig.rewrites();
  const entry = rewrites.beforeFiles.find((r) => r.destination === "/api/indexnow-key/:key");
  assert.ok(entry, "IndexNow key rewrite is wired in next.config.ts");
  assert.ok(entry.source.includes("[0-9a-fA-F]"), "rewrite source constrains the key to hex");
  assert.ok(entry.source.endsWith("\\.txt"), "rewrite source only matches .txt files");
});
