import { getDb, courseSections, courses, lessonProgress, lessonResources, lessons } from "@/lib/db";
import { getServerSession, isAdminWithTwoFactor } from "@/lib/auth";
import { getCourseResourceObject } from "@/lib/course-resources/service";
import { resolveLessonResourceAccess } from "@/lib/course-resources/access";
import { verifyCourseResourceToken } from "@/lib/course-resources/signed-url";
import { findSequentialBlocker, lessonReleaseAt } from "@/features/courses/release";
import { getEnrollment } from "@/features/enrollments/service";
import { hasLearnerAccess } from "@/features/enrollments/access";
import { and, asc, eq, isNull } from "drizzle-orm";
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

/**
 * Protected resource download by database ID.
 * Authenticated user AND a fresh per-learner token AND (admin OR active
 * enrollment in the resource's course with the lesson PUBLISHED). Admins
 * pass requireAdmin() (including 2FA) to preview without a token; everyone
 * else needs `?t=<token>` minted for their user id and this resource id
 * (about 10 minutes). Missing/expired tokens answer 403 with a friendly
 * message plus the lesson URL so an old tab recovers by reloading.
 * Private caching semantics — never public/immutable. 404 for unpublished
 * resources to avoid existence leakage. Trashed lessons and trashed courses
 * answer 404 for everyone (restore from the Studio Trash page first).
 * Authorization verdict lives in lib/course-resources/access.ts (shared with
 * the regression suite; route modules must not export non-HTTP members).
 */
export async function GET(
  request: Request,
  props: { params: Promise<{ resourceId: string }> }
) {
  const { resourceId } = await props.params;

  const session = await getServerSession();
  if (!session?.user) {
    return NextResponse.json({ error: "Unauthorized: You must be signed in" }, { status: 401 });
  }

  const db = await getDb();
  const resource = await db
    .select()
    .from(lessonResources)
    .where(eq(lessonResources.id, resourceId))
    .get();
  if (!resource) {
    return NextResponse.json({ error: "Resource not found" }, { status: 404 });
  }

  // Resolve the associated lesson (404 when missing — same as unpublished).
  const lesson = await db
    .select()
    .from(lessons)
    .where(eq(lessons.id, resource.lessonId))
    .get();
  // Trash hides content from every learner view: trashed lessons (and
  // resources whose course is trashed) 404 for everyone, admins included.
  const courseRow = await db
    .select({ trashedAt: courses.trashedAt, slug: courses.slug })
    .from(courses)
    .where(eq(courses.id, resource.courseId))
    .get();
  if (!lesson || lesson.trashedAt !== null || !courseRow || courseRow.trashedAt !== null) {
    return NextResponse.json({ error: "Resource not found" }, { status: 404 });
  }

  const lessonHref =
    lesson.slug && courseRow.slug
      ? `/learn/courses/${courseRow.slug}/lessons/${lesson.slug}`
      : null;
  const expiredHelp = (message: string) =>
    NextResponse.json(
      lessonHref ? { error: message, lessonHref } : { error: message },
      { status: 403 }
    );

  const role = (session.user as { role?: string }).role;
  const twoFactorEnabled =
    (session.user as { twoFactorEnabled?: boolean | null }).twoFactorEnabled === true;
  // Same 2FA rule as requireAdmin: an admin without 2FA gets the admin-pages
  // treatment as a 403 here, never draft bytes.
  if (role === "admin" && !isAdminWithTwoFactor(session)) {
    return NextResponse.json(
      { error: "Forbidden: Two-factor authentication is required" },
      { status: 403 }
    );
  }
  const isAdmin = isAdminWithTwoFactor(session);
  // Admins (with 2FA) skip the token; everyone else must present a fresh
  // per-learner token.
  if (!isAdmin) {
    const token = new URL(request.url).searchParams.get("t");
    const verdict = await verifyCourseResourceToken(resourceId, session.user.id, token);
    if (!verdict.ok) {
      return expiredHelp(
        verdict.reason === "expired"
          ? "This download link has expired. Reopen the lesson to get a fresh link."
          : "This download link isn't valid. Reopen the lesson to get a working link."
      );
    }
  }
  // The enrollment lookup ONLY happens for non-admins — admins retrieve
  // draft-lesson resources for authoring/review without an enrollment.
  const enrollment = isAdmin ? null : await getEnrollment(session.user.id, resource.courseId);

  // DRIP (Batch J): enrolled learners get a locked verdict (not a 404) while
  // the lesson is unreleased; admins bypass. Section carries the section rule.
  let dripLocked = false;
  let dripReleaseAt: Date | null = null;
  // SEQUENTIAL (learner polish): same locked verdict while earlier required
  // lessons are incomplete; previews bypass. One ordered curriculum read only
  // when the course has `sequential` on.
  let sequentialLocked = false;
  if (lesson && !isAdmin && hasLearnerAccess(enrollment)) {
    const section = await db
      .select()
      .from(courseSections)
      .where(eq(courseSections.id, lesson.sectionId))
      .get();
    dripReleaseAt = lessonReleaseAt(section ?? null, lesson, enrollment.enrolledAt);
    dripLocked = dripReleaseAt !== null && dripReleaseAt.getTime() > Date.now();
    if (!dripLocked && !lesson.isPreview) {
      const course = await db
        .select({ sequential: courses.sequential })
        .from(courses)
        .where(eq(courses.id, resource.courseId))
        .get();
      if (course?.sequential) {
        const published = await db
          .select()
          .from(lessons)
          .innerJoin(courseSections, eq(lessons.sectionId, courseSections.id))
          .where(and(eq(lessons.courseId, resource.courseId), eq(lessons.status, "published"), isNull(lessons.trashedAt)))
          .orderBy(asc(courseSections.position), asc(lessons.position), asc(lessons.createdAt));
        const ordered = published.map((row) => row.lessons);
        const doneRows = await db
          .select({ lessonId: lessonProgress.lessonId })
          .from(lessonProgress)
          .where(eq(lessonProgress.enrollmentId, enrollment.id));
        sequentialLocked =
          findSequentialBlocker(ordered, new Set(doneRows.map((r) => r.lessonId)), lesson.id) !== null;
      }
    }
  }

  const verdict = resolveLessonResourceAccess({
    role,
    twoFactorEnabled,
    lessonStatus: lesson?.status ?? null,
    enrollment,
    dripLocked,
    dripReleaseAt,
    sequentialLocked,
  });

  if (verdict.status === "not-found") {
    return NextResponse.json({ error: "Resource not found" }, { status: 404 });
  }
  if (verdict.status === "forbidden") {
    return NextResponse.json(
      { error: "Forbidden: You are not enrolled in this course" },
      { status: 403 }
    );
  }
  if (verdict.status === "locked") {
    return NextResponse.json(
      sequentialLocked
        ? { error: "Finish the previous lesson to unlock this one." }
        : {
            error: "This lesson has not unlocked yet.",
            ...(verdict.releaseAt ? { releaseAt: verdict.releaseAt.toISOString() } : {}),
          },
      { status: 403 }
    );
  }

  const object = await getCourseResourceObject(resource.storageKey);
  if (!object) {
    return NextResponse.json({ error: "Resource file not found" }, { status: 404 });
  }

  const safeFilename = resource.filename.replace(/["\r\n]/g, "_");
  return new Response(object.body as unknown as BodyInit, {
    status: 200,
    headers: {
      "Content-Type": object.contentType,
      "Content-Length": object.size.toString(),
      "Content-Disposition": `attachment; filename="${safeFilename}"`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      ...(object.etag ? { ETag: object.etag } : {}),
    },
  });
}