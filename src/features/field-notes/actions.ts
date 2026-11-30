"use server";

import { toActionResult, type ActionResult } from "@/lib/action-result";
import { AppError } from "@/lib/errors";
import { requireAdmin } from "@/lib/auth";
import { recordAdminAudit } from "@/features/audit/service";
import { fieldNotePaths, queueIndexNowPaths } from "@/lib/indexnow";
import { revalidatePath } from "next/cache";
import * as fieldNoteService from "./service";
import { createFieldNoteSchema, updateFieldNoteSchema, CreateFieldNoteInput, UpdateFieldNoteInput } from "./types";
import type { FieldNoteRevision } from "@/lib/db";

function revalidateFieldNotes(slug: string, previousSlug?: string) {
  revalidatePath("/field-notes");
  revalidatePath("/sitemap.xml");
  revalidatePath(`/field-notes/${slug}`);
  // /field-notes/[slug] is static/ISR: after a rename the cached page at the
  // OLD slug must re-render as a 308 to the new one.
  if (previousSlug && previousSlug !== slug) {
    revalidatePath(`/field-notes/${previousSlug}`);
  }
  revalidatePath("/admin/content");
}

export async function createFieldNoteAction(
  input: CreateFieldNoteInput
): Promise<ActionResult<{ id: string; slug: string }>> {
  return toActionResult(async () => {
    const session = await requireAdmin();

    const parsed = createFieldNoteSchema.safeParse(input);
    if (!parsed.success) {
      throw new AppError(
        "invalid",
        parsed.error.issues.map((i) => i.message).join(", ")
      );
    }

    const created = await fieldNoteService.createFieldNote(parsed.data);

    revalidateFieldNotes(created.slug);
    await recordAdminAudit({ actorId: session.user.id, action: "field_note.create", entityType: "field_note", entityId: created.id, details: { slug: created.slug } });

    return { id: created.id, slug: created.slug };
  }, "Failed to create field note");
}

export async function updateFieldNoteAction(
  input: UpdateFieldNoteInput
): Promise<ActionResult<{ id: string; slug: string }>> {
  return toActionResult(async () => {
    const session = await requireAdmin();

    const parsed = updateFieldNoteSchema.safeParse(input);
    if (!parsed.success) {
      throw new AppError(
        "invalid",
        parsed.error.issues.map((i) => i.message).join(", ")
      );
    }

    const before = await fieldNoteService.getAdminFieldNoteById(parsed.data.id);
    const updated = await fieldNoteService.updateFieldNote(parsed.data.id, parsed.data, {
      createdBy: session.user.id,
    });

    revalidateFieldNotes(updated.slug, before?.slug);
    // Only published edits change what crawlers see; drafts stay unqueued.
    if (updated.status === "published") {
      await queueIndexNowPaths(fieldNotePaths(updated.slug, before ? [before.slug] : []));
    }
    await recordAdminAudit({ actorId: session.user.id, action: "field_note.update", entityType: "field_note", entityId: updated.id, details: { oldSlug: before?.slug ?? null, newSlug: updated.slug } });

    return { id: updated.id, slug: updated.slug };
  }, "Failed to update field note");
}

export async function publishFieldNoteAction(id: string): Promise<ActionResult<{ slug: string }>> {
  return toActionResult(async () => {
    const session = await requireAdmin();

    const published = await fieldNoteService.publishFieldNote(id, {
      createdBy: session.user.id,
    });

    revalidateFieldNotes(published.slug);
    await queueIndexNowPaths(fieldNotePaths(published.slug));
    await recordAdminAudit({ actorId: session.user.id, action: "field_note.publish", entityType: "field_note", entityId: id, details: { slug: published.slug, status: "published" } });

    return { slug: published.slug };
  }, "Failed to publish field note");
}

export async function unpublishFieldNoteAction(id: string): Promise<ActionResult<{ slug: string }>> {
  return toActionResult(async () => {
    const session = await requireAdmin();

    const draft = await fieldNoteService.unpublishFieldNote(id, {
      createdBy: session.user.id,
    });

    revalidateFieldNotes(draft.slug);
    // The URL just left the public index — ping it so crawlers drop it.
    await queueIndexNowPaths(fieldNotePaths(draft.slug));
    await recordAdminAudit({ actorId: session.user.id, action: "field_note.unpublish", entityType: "field_note", entityId: id, details: { slug: draft.slug, status: "draft" } });

    return { slug: draft.slug };
  }, "Failed to unpublish field note");
}

export async function archiveFieldNoteAction(id: string): Promise<ActionResult<{ slug: string }>> {
  return toActionResult(async () => {
    const session = await requireAdmin();

    const archived = await fieldNoteService.archiveFieldNote(id, {
      createdBy: session.user.id,
    });

    revalidateFieldNotes(archived.slug);
    await queueIndexNowPaths(fieldNotePaths(archived.slug));
    await recordAdminAudit({ actorId: session.user.id, action: "field_note.archive", entityType: "field_note", entityId: id, details: { slug: archived.slug, status: "archived" } });

    return { slug: archived.slug };
  }, "Failed to archive field note");
}

export async function getFieldNoteRevisionsAction(
  id: string
): Promise<ActionResult<FieldNoteRevision[]>> {
  return toActionResult(async () => {
    await requireAdmin();
    return fieldNoteService.getFieldNoteRevisions(id);
  }, "Failed to load revision history");
}
