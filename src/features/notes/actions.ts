"use server";

import { revalidatePath } from "next/cache";
import { requireUser } from "@/lib/auth";
import { toActionResult, type ActionResult } from "@/lib/action-result";
import { AppError } from "@/lib/errors";
import { deleteMyLessonNote, saveMyLessonNote } from "./service";
import { deleteLessonNoteSchema, saveLessonNoteSchema } from "./types";

function revalidateLearnerNotePaths(courseSlug: string, lessonSlug: string) {
  revalidatePath(`/learn/courses/${courseSlug}`);
  revalidatePath(`/learn/courses/${courseSlug}/lessons/${lessonSlug}`);
  revalidatePath(`/learn/courses/${courseSlug}/notes`);
}

/** Save the signed-in learner's note. Empty bodies delete it server-side. */
export async function saveLessonNoteAction(
  input: unknown,
): Promise<ActionResult<{ updatedAt: string | null }>> {
  return toActionResult(async () => {
    const session = await requireUser();
    const parsed = saveLessonNoteSchema.safeParse(input);
    if (!parsed.success) {
      throw new AppError(
        "invalid",
        parsed.error.issues.map((issue) => issue.message).join(", ")
      );
    }
    const result = await saveMyLessonNote(session.user.id, parsed.data);
    revalidateLearnerNotePaths(parsed.data.courseSlug, parsed.data.lessonSlug);
    return {
      updatedAt: result.updatedAt ? result.updatedAt.toISOString() : null,
    };
  }, "Could not save your note");
}

/** Delete the signed-in learner's note for a lesson. */
export async function deleteLessonNoteAction(
  input: unknown,
): Promise<ActionResult<{ deleted: boolean }>> {
  return toActionResult(async () => {
    const session = await requireUser();
    const parsed = deleteLessonNoteSchema.safeParse(input);
    if (!parsed.success) {
      throw new AppError(
        "invalid",
        parsed.error.issues.map((issue) => issue.message).join(", ")
      );
    }
    const result = await deleteMyLessonNote(session.user.id, parsed.data);
    revalidateLearnerNotePaths(parsed.data.courseSlug, parsed.data.lessonSlug);
    return result;
  }, "Could not delete your note");
}
