"use server";

import { publicErrorMessage } from "@/lib/errors";
import { requireAdmin } from "@/lib/auth";
import { recordAdminAudit } from "@/features/audit/service";
import { coursePaths, queueIndexNowPaths } from "@/lib/indexnow";
import { revalidatePath } from "next/cache";
import * as courseService from "./service";
import {
  createCourseSchema,
  updateCourseSchema,
  createSectionSchema,
  renameSectionSchema,
  createLessonSchema,
  updateLessonSchema,
  sectionReleaseSchema,
  lessonReleaseSchema,
} from "./types";

export type ActionState<T = unknown> = {
  ok: boolean;
  data?: T;
  error?: string;
};

function fail(error: unknown, fallback: string): ActionState<never> {
  return { ok: false, error: publicErrorMessage(error, fallback) };
}

/**
 * Expire the public sales surfaces together: the `/courses` list, the
 * affected detail page(s) and the sitemap. Called on every Studio mutation
 * that changes what the sales pages render (course fields, lifecycle,
 * curriculum, preview flags, durations). `oldSlug` covers renames so the
 * previous URL stops serving a stale 200 and becomes the 308.
 */
function revalidateCourseSalesPaths(oldSlug?: string | null, newSlug?: string | null) {
  revalidatePath("/courses");
  revalidatePath("/sitemap.xml");
  if (oldSlug && oldSlug !== newSlug) revalidatePath(`/courses/${oldSlug}`);
  if (newSlug) revalidatePath(`/courses/${newSlug}`);
}

/** Same as above when only the course id is known (section/lesson edits). */
export async function revalidateCourseSales(courseId: string): Promise<void> {
  const course = await courseService.getAdminCourseById(courseId);
  revalidateCourseSalesPaths(course?.slug, course?.slug);
  // Curriculum edits change the public sales page; ping it when the course
  // is live. Draft-course edits stay unqueued.
  if (course?.status === "published") {
    await queueIndexNowPaths(coursePaths(course.slug));
  }
}

export async function createCourseAction(
  input: unknown
): Promise<ActionState<{ id: string; slug: string }>> {
  try {
    const session = await requireAdmin();
    const parsed = createCourseSchema.safeParse(input);
    if (!parsed.success) {
      return { ok: false, error: parsed.error.issues.map((i) => i.message).join(", ") };
    }
    const created = await courseService.createCourse(parsed.data);
    await recordAdminAudit({ actorId: session.user.id, action: "course.create", entityType: "course", entityId: created.id, details: { slug: created.slug, certificateEnabled: created.certificateEnabled } });
    revalidatePath("/admin/courses");
    return { ok: true, data: { id: created.id, slug: created.slug } };
  } catch (err: unknown) {
    return fail(err, "Failed to create course");
  }
}

export async function updateCourseAction(
  input: unknown
): Promise<ActionState<{ id: string; slug: string }>> {
  try {
    const session = await requireAdmin();
    const parsed = updateCourseSchema.safeParse(input);
    if (!parsed.success) {
      return { ok: false, error: parsed.error.issues.map((i) => i.message).join(", ") };
    }
    const before = await courseService.getAdminCourseById(parsed.data.id);
    const updated = await courseService.updateCourse(parsed.data.id, parsed.data);
    await recordAdminAudit({ actorId: session.user.id, action: "course.update", entityType: "course", entityId: updated.id, details: { slug: updated.slug, certificateEnabled: updated.certificateEnabled, sequential: updated.sequential } });
    revalidatePath("/admin/courses");
    revalidatePath(`/learn/courses/${updated.slug}`);
    revalidateCourseSalesPaths(before?.slug, updated.slug);
    if (updated.status === "published") {
      await queueIndexNowPaths(coursePaths(updated.slug, before ? [before.slug] : []));
    }
    return { ok: true, data: { id: updated.id, slug: updated.slug } };
  } catch (err: unknown) {
    return fail(err, "Failed to update course");
  }
}

export async function publishCourseAction(id: string): Promise<ActionState<{ slug: string }>> {
  try {
    const session = await requireAdmin();
    const course = await courseService.publishCourse(id);
    await recordAdminAudit({ actorId: session.user.id, action: "course.publish", entityType: "course", entityId: id, details: { slug: course.slug, status: "published" } });
    revalidatePath("/admin/courses");
    revalidatePath(`/learn/courses/${course.slug}`);
    revalidateCourseSalesPaths(course.slug, course.slug);
    await queueIndexNowPaths(coursePaths(course.slug));
    return { ok: true, data: { slug: course.slug } };
  } catch (err: unknown) {
    return fail(err, "Failed to publish course");
  }
}

export async function unpublishCourseAction(id: string): Promise<ActionState<{ slug: string }>> {
  try {
    const session = await requireAdmin();
    const course = await courseService.unpublishCourse(id);
    await recordAdminAudit({ actorId: session.user.id, action: "course.unpublish", entityType: "course", entityId: id, details: { slug: course.slug, status: "draft" } });
    revalidatePath("/admin/courses");
    revalidateCourseSalesPaths(course.slug, course.slug);
    // The sales page just left the public index — ping it for removal.
    await queueIndexNowPaths(coursePaths(course.slug));
    return { ok: true, data: { slug: course.slug } };
  } catch (err: unknown) {
    return fail(err, "Failed to unpublish course");
  }
}

export async function archiveCourseAction(id: string): Promise<ActionState<{ slug: string }>> {
  try {
    const session = await requireAdmin();
    const course = await courseService.archiveCourse(id);
    await recordAdminAudit({ actorId: session.user.id, action: "course.archive", entityType: "course", entityId: id, details: { slug: course.slug, status: "archived" } });
    revalidatePath("/admin/courses");
    revalidateCourseSalesPaths(course.slug, course.slug);
    await queueIndexNowPaths(coursePaths(course.slug));
    return { ok: true, data: { slug: course.slug } };
  } catch (err: unknown) {
    return fail(err, "Failed to archive course");
  }
}

export async function createSectionAction(
  input: unknown
): Promise<ActionState<{ id: string }>> {
  try {
    const session = await requireAdmin();
    const parsed = createSectionSchema.safeParse(input);
    if (!parsed.success) {
      return { ok: false, error: parsed.error.issues.map((i) => i.message).join(", ") };
    }
    const section = await courseService.createSection(parsed.data);
    await recordAdminAudit({ actorId: session.user.id, action: "course_section.create", entityType: "course_section", entityId: section.id, details: { courseId: section.courseId } });
    revalidatePath(`/admin/courses/${section.courseId}/curriculum`);
    await revalidateCourseSales(section.courseId);
    return { ok: true, data: { id: section.id } };
  } catch (err: unknown) {
    return fail(err, "Failed to create section");
  }
}

export async function renameSectionAction(
  input: unknown
): Promise<ActionState<{ id: string }>> {
  try {
    const session = await requireAdmin();
    const parsed = renameSectionSchema.safeParse(input);
    if (!parsed.success) {
      return { ok: false, error: parsed.error.issues.map((i) => i.message).join(", ") };
    }
    const section = await courseService.renameSection(parsed.data.id, parsed.data.title);
    await recordAdminAudit({ actorId: session.user.id, action: "course_section.rename", entityType: "course_section", entityId: section.id, details: { courseId: section.courseId } });
    revalidatePath(`/admin/courses/${section.courseId}/curriculum`);
    await revalidateCourseSales(section.courseId);
    return { ok: true, data: { id: section.id } };
  } catch (err: unknown) {
    return fail(err, "Failed to rename section");
  }
}

export async function moveSectionAction(
  id: string,
  direction: "up" | "down"
): Promise<ActionState<null>> {
  try {
    const session = await requireAdmin();
    if (direction !== "up" && direction !== "down") {
      return { ok: false, error: "Direction must be 'up' or 'down'." };
    }
    const sections = await courseService.moveSection(id, direction);
    await recordAdminAudit({ actorId: session.user.id, action: "course_section.move", entityType: "course_section", entityId: id, details: { direction } });
    // The moved section is always in its own sibling list, so the course id
    // is available without an extra read. The sales page renders section
    // order, so it must expire with the admin curriculum page.
    const courseId = sections[0]?.courseId;
    if (courseId) {
      revalidatePath(`/admin/courses/${courseId}/curriculum`);
      await revalidateCourseSales(courseId);
    }
    return { ok: true, data: null };
  } catch (err: unknown) {
    return fail(err, "Failed to move section");
  }
}

export async function updateSectionReleaseAction(
  input: unknown
): Promise<ActionState<{ id: string }>> {
  try {
    const session = await requireAdmin();
    const parsed = sectionReleaseSchema.safeParse(input);
    if (!parsed.success) {
      return { ok: false, error: parsed.error.issues.map((i) => i.message).join(", ") };
    }
    const section = await courseService.updateSectionRelease(parsed.data);
    await recordAdminAudit({ actorId: session.user.id, action: "course_section.release", entityType: "course_section", entityId: section.id, details: { courseId: section.courseId, releaseMode: section.releaseMode } });
    revalidatePath(`/admin/courses/${section.courseId}/curriculum`);
    await revalidateCourseSales(section.courseId);
    return { ok: true, data: { id: section.id } };
  } catch (err: unknown) {
    return fail(err, "Failed to update section release");
  }
}

export async function createLessonAction(
  input: unknown
): Promise<ActionState<{ id: string; slug: string }>> {
  try {
    const session = await requireAdmin();
    const parsed = createLessonSchema.safeParse(input);
    if (!parsed.success) {
      return { ok: false, error: parsed.error.issues.map((i) => i.message).join(", ") };
    }
    const lesson = await courseService.createLesson(parsed.data);
    await recordAdminAudit({ actorId: session.user.id, action: "lesson.create", entityType: "lesson", entityId: lesson.id, details: { courseId: lesson.courseId, slug: lesson.slug, isPreview: lesson.isPreview, durationMinutes: lesson.durationMinutes } });
    revalidatePath(`/admin/courses/${lesson.courseId}/curriculum`);
    await revalidateCourseSales(lesson.courseId);
    return { ok: true, data: { id: lesson.id, slug: lesson.slug } };
  } catch (err: unknown) {
    return fail(err, "Failed to create lesson");
  }
}

export async function updateLessonAction(
  input: unknown
): Promise<ActionState<{ id: string; slug: string }>> {
  try {
    const session = await requireAdmin();
    const parsed = updateLessonSchema.safeParse(input);
    if (!parsed.success) {
      return { ok: false, error: parsed.error.issues.map((i) => i.message).join(", ") };
    }
    const lesson = await courseService.updateLesson(parsed.data.id, parsed.data);
    await recordAdminAudit({ actorId: session.user.id, action: "lesson.update", entityType: "lesson", entityId: lesson.id, details: { courseId: lesson.courseId, slug: lesson.slug, isPreview: lesson.isPreview, durationMinutes: lesson.durationMinutes } });
    revalidatePath(`/admin/courses/${lesson.courseId}/curriculum`);
    await revalidateCourseSales(lesson.courseId);
    return { ok: true, data: { id: lesson.id, slug: lesson.slug } };
  } catch (err: unknown) {
    return fail(err, "Failed to update lesson");
  }
}

export async function publishLessonAction(id: string): Promise<ActionState<{ slug: string }>> {
  try {
    const session = await requireAdmin();
    const lesson = await courseService.publishLesson(id);
    await recordAdminAudit({ actorId: session.user.id, action: "lesson.publish", entityType: "lesson", entityId: id, details: { courseId: lesson.courseId, slug: lesson.slug, status: "published" } });
    revalidatePath(`/admin/courses/${lesson.courseId}/curriculum`);
    await revalidateCourseSales(lesson.courseId);
    return { ok: true, data: { slug: lesson.slug } };
  } catch (err: unknown) {
    return fail(err, "Failed to publish lesson");
  }
}

export async function unpublishLessonAction(id: string): Promise<ActionState<{ slug: string }>> {
  try {
    const session = await requireAdmin();
    const lesson = await courseService.unpublishLesson(id);
    await recordAdminAudit({ actorId: session.user.id, action: "lesson.unpublish", entityType: "lesson", entityId: id, details: { courseId: lesson.courseId, slug: lesson.slug, status: "draft" } });
    revalidatePath(`/admin/courses/${lesson.courseId}/curriculum`);
    await revalidateCourseSales(lesson.courseId);
    return { ok: true, data: { slug: lesson.slug } };
  } catch (err: unknown) {
    return fail(err, "Failed to unpublish lesson");
  }
}

export async function archiveLessonAction(id: string): Promise<ActionState<{ slug: string }>> {
  try {
    const session = await requireAdmin();
    const lesson = await courseService.archiveLesson(id);
    await recordAdminAudit({ actorId: session.user.id, action: "lesson.archive", entityType: "lesson", entityId: id, details: { courseId: lesson.courseId, slug: lesson.slug, status: "archived" } });
    revalidatePath(`/admin/courses/${lesson.courseId}/curriculum`);
    return { ok: true, data: { slug: lesson.slug } };
  } catch (err: unknown) {
    return fail(err, "Failed to archive lesson");
  }
}

export async function moveLessonAction(
  id: string,
  direction: "up" | "down"
): Promise<ActionState<null>> {
  try {
    const session = await requireAdmin();
    if (direction !== "up" && direction !== "down") {
      return { ok: false, error: "Direction must be 'up' or 'down'." };
    }
    const lessons = await courseService.moveLesson(id, direction);
    await recordAdminAudit({ actorId: session.user.id, action: "lesson.move", entityType: "lesson", entityId: id, details: { direction } });
    // The moved lesson is always in its own sibling list, so the course id
    // is available without an extra read. The sales page renders lesson
    // order, so it must expire with the admin curriculum page.
    const courseId = lessons[0]?.courseId;
    if (courseId) {
      revalidatePath(`/admin/courses/${courseId}/curriculum`);
      await revalidateCourseSales(courseId);
    }
    return { ok: true, data: null };
  } catch (err: unknown) {
    return fail(err, "Failed to move lesson");
  }
}

export async function updateLessonReleaseAction(
  input: unknown
): Promise<ActionState<{ id: string }>> {
  try {
    const session = await requireAdmin();
    const parsed = lessonReleaseSchema.safeParse(input);
    if (!parsed.success) {
      return { ok: false, error: parsed.error.issues.map((i) => i.message).join(", ") };
    }
    const lesson = await courseService.updateLessonRelease(parsed.data);
    await recordAdminAudit({ actorId: session.user.id, action: "lesson.release", entityType: "lesson", entityId: lesson.id, details: { courseId: lesson.courseId, releaseMode: lesson.releaseMode } });
    revalidatePath(`/admin/courses/${lesson.courseId}/curriculum`);
    await revalidateCourseSales(lesson.courseId);
    return { ok: true, data: { id: lesson.id } };
  } catch (err: unknown) {
    return fail(err, "Failed to update lesson release");
  }
}
