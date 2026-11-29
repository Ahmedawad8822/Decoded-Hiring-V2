import test from "node:test";
import assert from "node:assert/strict";
import "./helpers/env"; // MUST be first: fake TEST-ONLY secret before any app module.
import { markEmailVerified } from "./helpers/verified";
// Tokenless admin previews go through requireAdmin(); these admins have no
// 2FA enrolled and the 2FA gate itself is covered by admin-two-factor.test.ts.
process.env.ADMIN_REQUIRE_2FA = "false";
import { createRequire } from "node:module";
import * as fs from "node:fs";
import * as path from "node:path";
import { eq } from "drizzle-orm";
import { getDb, users } from "../src/lib/db";
import { migrateLocalDb } from "../src/lib/db/migrate";
import { disposeCloudflareBindings } from "../src/lib/cloudflare/bindings";
import { getAuth } from "../src/lib/auth";
import {
  buildSignedCourseResourceUrl,
  signCourseResourceToken,
  signCourseResourceUrls,
  verifyCourseResourceToken,
} from "../src/lib/course-resources/signed-url";
import {
  createCourse,
  createLesson,
  createSection,
  publishCourse,
  publishLesson,
} from "../src/features/courses/service";
import { enrollFree } from "../src/features/enrollments/service";
import { uploadCourseResource } from "../src/lib/course-resources/service";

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

// ---------------------------------------------------------------------------
// Token helper unit tests (no DB)
// ---------------------------------------------------------------------------

test("SIGNED-TOKEN: valid token verifies for the same resource + user", async () => {
  const token = await signCourseResourceToken("res_abc", "user_1");
  const verdict = await verifyCourseResourceToken("res_abc", "user_1", token);
  assert.equal(verdict.ok, true);
});

test("SIGNED-TOKEN: expired token is rejected", async () => {
  const token = await signCourseResourceToken("res_abc", "user_1", {
    expiresAt: Date.now() - 60_000,
  });
  const verdict = await verifyCourseResourceToken("res_abc", "user_1", token);
  assert.deepEqual(verdict, { ok: false, reason: "expired" });
});

test("SIGNED-TOKEN: tampered signature is rejected", async () => {
  const token = await signCourseResourceToken("res_abc", "user_1");
  const [exp, sig] = token.split(".");
  const flipped = sig.slice(0, -1) + (sig.endsWith("0") ? "1" : "0");
  const verdict = await verifyCourseResourceToken("res_abc", "user_1", `${exp}.${flipped}`);
  assert.deepEqual(verdict, { ok: false, reason: "invalid" });
});

test("SIGNED-TOKEN: tampered expiry is rejected", async () => {
  const token = await signCourseResourceToken("res_abc", "user_1");
  const sig = token.split(".")[1];
  const later = Math.floor(Date.now() / 1000) + 3600;
  const verdict = await verifyCourseResourceToken("res_abc", "user_1", `${later}.${sig}`);
  assert.deepEqual(verdict, { ok: false, reason: "invalid" });
});

test("SIGNED-TOKEN: another user's token is rejected", async () => {
  const token = await signCourseResourceToken("res_abc", "user_other");
  const verdict = await verifyCourseResourceToken("res_abc", "user_1", token);
  assert.deepEqual(verdict, { ok: false, reason: "invalid" });
});

test("SIGNED-TOKEN: another resource's token is rejected", async () => {
  const token = await signCourseResourceToken("res_other", "user_1");
  const verdict = await verifyCourseResourceToken("res_abc", "user_1", token);
  assert.deepEqual(verdict, { ok: false, reason: "invalid" });
});

test("SIGNED-TOKEN: missing and malformed tokens are rejected", async () => {
  for (const bad of [null, undefined, "", "no-dot-here", "abc.def", "0." + "0".repeat(64)]) {
    const verdict = await verifyCourseResourceToken("res_abc", "user_1", bad as string);
    assert.equal(verdict.ok, false, `token ${String(bad)} must fail`);
  }
});

test("SIGNED-TOKEN: helper builds the signed download path", async () => {
  const urls = await signCourseResourceUrls([{ id: "res_1" }, { id: "res_2" }], "user_9");
  assert.equal(urls.size, 2);
  for (const [id, href] of urls) {
    assert.ok(href.startsWith(`/api/course-resources/${id}?t=`), href);
    const token = decodeURIComponent(href.split("?t=")[1]);
    assert.equal((await verifyCourseResourceToken(id, "user_9", token)).ok, true);
  }
  assert.equal(buildSignedCourseResourceUrl("res_1", "tok"), "/api/course-resources/res_1?t=tok");
});

test("SIGNED-TOKEN: lesson page renders signed URLs server-side", async () => {
  const source = fs.readFileSync(
    path.join(
      __dirname,
      "..",
      "src",
      "app",
      "learn",
      "courses",
      "[courseSlug]",
      "lessons",
      "[lessonSlug]",
      "page.tsx"
    ),
    "utf-8"
  );
  assert.ok(source.includes("signCourseResourceUrls"), "lesson page must mint signed resource URLs");
  assert.ok(!source.includes("/api/course-resources/${r.id}`"), "no bare stable resource href may remain");
});

// ---------------------------------------------------------------------------
// Route matrix (real Miniflare D1/R2 + real Better Auth sessions)
// ---------------------------------------------------------------------------

const stamp = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;
let downloadRoute: typeof import("../src/app/api/course-resources/[resourceId]/route");
let learnerId = "";
let learnerCookie = "";
let strangerId = "";
let strangerCookie = "";
let adminCookie = "";
let lessonSlug = "";
let courseSlug = "";
let resourceId = "";
let draftResourceId = "";

async function makeAccount(name: string, admin: boolean) {
  const auth = await getAuth();
  const email = `signed-${stamp()}-${Math.random().toString(36).slice(2, 6)}@example.test`;
  const password = `Fixture-${crypto.randomUUID()}`;
  const created = await auth.api.signUpEmail({ body: { email, password, name } });
  if (admin) {
    await (await getDb()).update(users).set({ role: "admin" }).where(eq(users.id, created.user.id));
  }
  await markEmailVerified(created.user.id);
  const signIn = await auth.api.signInEmail({ body: { email, password }, returnHeaders: true });
  return {
    id: created.user.id,
    cookie: signIn.headers.getSetCookie().map((c) => c.split(";")[0]).join("; "),
  };
}

test.before(async () => {
  await migrateLocalDb();
  stubModule("next/headers", { headers: async () => new Headers({ cookie: cookieHeader }) });
  stubModule("next/cache", {
    revalidatePath: () => {},
    revalidateTag: () => {},
    unstable_cache: <T>(fn: T) => fn,
  });
  downloadRoute = await import("../src/app/api/course-resources/[resourceId]/route");

  const learner = await makeAccount("Signed Learner", false);
  learnerId = learner.id;
  learnerCookie = learner.cookie;
  const stranger = await makeAccount("Signed Stranger", false);
  strangerId = stranger.id;
  strangerCookie = stranger.cookie;
  const admin = await makeAccount("Signed Admin", true);
  adminCookie = admin.cookie;

  const slug = `signed-${stamp()}`;
  courseSlug = slug;
  const course = await createCourse({ title: "Signed Course", slug, accessMode: "FREE" });
  await publishCourse(course.id);
  const section = await createSection({ courseId: course.id, title: "Section" });
  const lslug = `lesson-${stamp()}`;
  lessonSlug = lslug;
  const lesson = await createLesson({
    courseId: course.id,
    sectionId: section.id,
    title: "Published Lesson",
    slug: lslug,
    required: true,
  });
  await publishLesson(lesson.id);

  // Draft lesson: the existing published-gate must still 404 even with a token.
  const draft = await createLesson({
    courseId: course.id,
    sectionId: section.id,
    title: "Draft Lesson",
    slug: `draft-${stamp()}`,
    required: false,
  });

  const pdf = Buffer.from("%PDF-1.4 signed-content");
  const uploaded = await uploadCourseResource({
    buffer: pdf,
    filename: "signed.pdf",
    contentType: "application/pdf",
    courseId: course.id,
    lessonId: lesson.id,
    title: "Signed PDF",
  });
  resourceId = uploaded.id;
  const draftUploaded = await uploadCourseResource({
    buffer: pdf,
    filename: "draft.pdf",
    contentType: "application/pdf",
    courseId: course.id,
    lessonId: draft.id,
    title: "Draft PDF",
  });
  draftResourceId = draftUploaded.id;

  await enrollFree(learnerId, course.id);
});

test.after(async () => {
  await disposeCloudflareBindings();
});

function get(resource: string, token: string | null) {
  const url =
    token === null
      ? `https://class.test/api/course-resources/${resource}`
      : `https://class.test/api/course-resources/${resource}?t=${encodeURIComponent(token)}`;
  return downloadRoute.GET(new Request(url), { params: Promise.resolve({ resourceId: resource }) });
}

test("SIGNED-ROUTE: signed-out download is 401", async () => {
  cookieHeader = "";
  const res = await get(resourceId, null);
  assert.equal(res.status, 401);
});

test("SIGNED-ROUTE: enrolled learner without a token is 403 with a lesson link", async () => {
  cookieHeader = learnerCookie;
  const res = await get(resourceId, null);
  assert.equal(res.status, 403);
  const body = (await res.json()) as { error: string; lessonHref?: string };
  assert.match(body.error, /isn.t valid|working link/i);
  assert.equal(body.lessonHref, `/learn/courses/${courseSlug}/lessons/${lessonSlug}`);
  assert.ok(!JSON.stringify(body).includes("t="), "error body must not echo the token");
});

test("SIGNED-ROUTE: expired token is 403 with a lesson link", async () => {
  cookieHeader = learnerCookie;
  const token = await signCourseResourceToken(resourceId, learnerId, {
    expiresAt: Date.now() - 60_000,
  });
  const res = await get(resourceId, token);
  assert.equal(res.status, 403);
  const body = (await res.json()) as { error: string; lessonHref?: string };
  assert.match(body.error, /expired/i);
  assert.equal(body.lessonHref, `/learn/courses/${courseSlug}/lessons/${lessonSlug}`);
});

test("SIGNED-ROUTE: another learner's token is 403", async () => {
  cookieHeader = learnerCookie;
  const othersToken = await signCourseResourceToken(resourceId, strangerId);
  const res = await get(resourceId, othersToken);
  assert.equal(res.status, 403);
});

test("SIGNED-ROUTE: valid token downloads with private headers", async () => {
  cookieHeader = learnerCookie;
  const token = await signCourseResourceToken(resourceId, learnerId);
  const res = await get(resourceId, token);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Cache-Control"), "private, no-store");
  assert.match(res.headers.get("Content-Disposition") ?? "", /attachment/);
  assert.equal(res.headers.get("Content-Type"), "application/pdf");
  const bytes = new Uint8Array(await res.arrayBuffer());
  assert.ok(bytes.length > 0, "file bytes are streamed");
  assert.deepEqual([...bytes.slice(0, 5)], [0x25, 0x50, 0x44, 0x46, 0x2d]);
});

test("SIGNED-ROUTE: token does not bypass the enrollment gate", async () => {
  // A stranger's own valid token still fails: the lesson is published but
  // they hold no enrollment in the course.
  cookieHeader = strangerCookie;
  const token = await signCourseResourceToken(resourceId, strangerId);
  const res = await get(resourceId, token);
  assert.equal(res.status, 403);
});

test("SIGNED-ROUTE: token does not bypass the published gate (draft 404s)", async () => {
  cookieHeader = learnerCookie;
  const token = await signCourseResourceToken(draftResourceId, learnerId);
  const res = await get(draftResourceId, token);
  assert.equal(res.status, 404);
});

test("SIGNED-ROUTE: admin previews download without a token", async () => {
  cookieHeader = adminCookie;
  const res = await get(resourceId, null);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Cache-Control"), "private, no-store");
});
