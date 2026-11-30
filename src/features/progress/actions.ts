"use server";

import { toActionResult, type ActionResult } from "@/lib/action-result";
import { requireUser } from "@/lib/auth";
import { revalidatePath } from "next/cache";
import { completeLessonAndContinue } from "./service";

/** Learner mark-lesson-complete — authenticated, enrollment-owned, idempotent. */
export async function markLessonCompleteAction(
  enrollmentId: string,
  lessonId: string
): Promise<ActionResult<{ percent: number; completed: boolean; alreadyComplete: boolean; nextHref: string }>> {
  return toActionResult(async () => {
    const session = await requireUser();
    const { progress, alreadyComplete, course, nextHref } = await completeLessonAndContinue(
      session.user.id, enrollmentId, lessonId
    );
    revalidatePath(`/learn/courses/${course.slug}`);
    revalidatePath(`/learn/courses/${course.slug}/complete`);
    const lesson = progress.publishedLessons.find((entry) => entry.id === lessonId);
    if (lesson) revalidatePath(`/learn/courses/${course.slug}/lessons/${lesson.slug}`);
    revalidatePath("/learn");
    return {
      percent: progress.percent,
      completed: progress.completed,
      alreadyComplete,
      nextHref,
    };
  }, "Could not mark lesson complete");
}
