"use server";

import { z } from "zod";
import { revalidatePath } from "next/cache";
import { requireAdmin } from "@/lib/auth";
import { toActionResult, type ActionResult } from "@/lib/action-result";
import { AppError } from "@/lib/errors";
import { recordAdminAudit } from "@/features/audit/service";
import { addPersonTag, removePersonTag, savePersonNote } from "./service";

// ============================================================================
// PEOPLE ACTIONS (Batch I)
// ----------------------------------------------------------------------------
// Admin-only tag/note mutations. The service validates (slug rule, 5000-char
// note cap, person must be role 'user'); the audit rows below carry bare
// facts only — never note bodies or emails.
// ============================================================================

const tagActionSchema = z.object({
  userId: z.string().min(1),
  tag: z.string().trim().min(1).max(40),
});

const noteActionSchema = z.object({
  userId: z.string().min(1),
  body: z.string(),
});

function personPaths(userId: string): [string, string] {
  return [`/admin/people/${userId}`, "/admin/people"];
}

export async function addPersonTagAction(input: unknown): Promise<ActionResult<{ tag: string }>> {
  return toActionResult(async () => {
    const session = await requireAdmin();
    const parsed = tagActionSchema.safeParse(input);
    if (!parsed.success) {
      throw new AppError(
        "invalid",
        parsed.error.issues.map((issue) => issue.message).join(", ")
      );
    }
    const { tag } = await addPersonTag(parsed.data.userId, parsed.data.tag);
    await recordAdminAudit({
      actorId: session.user.id,
      action: "person.tag_add",
      entityType: "person",
      entityId: parsed.data.userId,
      details: { tag },
    });
    for (const path of personPaths(parsed.data.userId)) revalidatePath(path);
    return { tag };
  }, "Could not add the tag");
}

export async function removePersonTagAction(
  input: unknown,
): Promise<ActionResult<{ tag: string }>> {
  return toActionResult(async () => {
    const session = await requireAdmin();
    const parsed = tagActionSchema.safeParse(input);
    if (!parsed.success) {
      throw new AppError(
        "invalid",
        parsed.error.issues.map((issue) => issue.message).join(", ")
      );
    }
    const { tag } = await removePersonTag(parsed.data.userId, parsed.data.tag);
    await recordAdminAudit({
      actorId: session.user.id,
      action: "person.tag_remove",
      entityType: "person",
      entityId: parsed.data.userId,
      details: { tag },
    });
    for (const path of personPaths(parsed.data.userId)) revalidatePath(path);
    return { tag };
  }, "Could not remove the tag");
}

export async function savePersonNoteAction(
  input: unknown,
): Promise<ActionResult<{ cleared: boolean }>> {
  return toActionResult(async () => {
    const session = await requireAdmin();
    const parsed = noteActionSchema.safeParse(input);
    if (!parsed.success) {
      throw new AppError(
        "invalid",
        parsed.error.issues.map((issue) => issue.message).join(", ")
      );
    }
    const result = await savePersonNote(parsed.data.userId, parsed.data.body, session.user.id);
    // No body in the audit details — bare fact only.
    await recordAdminAudit({
      actorId: session.user.id,
      action: "person.note_save",
      entityType: "person",
      entityId: parsed.data.userId,
    });
    revalidatePath(`/admin/people/${parsed.data.userId}`);
    return result;
  }, "Could not save the note");
}
