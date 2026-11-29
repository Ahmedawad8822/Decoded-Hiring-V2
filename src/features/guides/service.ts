import { getDb, guides, slugRedirects, Guide } from "@/lib/db";
import { and, desc, eq, isNull, ne } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { batchWithChainedAudit } from "@/features/audit/service";
import { CreateGuideInput, UpdateGuideInput } from "./types";
import { resolvePreviewAccess } from "@/features/publishing/preview";
import {
  assertGuideTransition,
  assertNotTrashed,
  buildArchiveUpdate,
  buildEditTouch,
  buildPublishUpdate,
  buildRestoreFromArchiveUpdate,
  buildRestoreFromTrashUpdate,
  buildTrashUpdate,
  buildUnpublishUpdate,
} from "@/features/publishing/lifecycle";
import { isUniqueConstraintError } from "@/lib/db/sqlite-errors";
import { AppError } from "@/lib/errors";
import {
  buildReleaseSlugStatement,
  buildSlugChangeStatements,
} from "@/features/slug-redirects/service";
import {
  collectContentMediaKeys,
  deleteMediaIfUnreferenced,
} from "@/features/trash/media-cleanup";

export async function getPublishedGuides(): Promise<Guide[]> {
  const db = await getDb();
  return db
    .select()
    .from(guides)
    .where(and(eq(guides.status, "published"), isNull(guides.trashedAt)))
    .orderBy(desc(guides.publishedAt), desc(guides.updatedAt));
}

export async function getPublicGuideBySlug(
  slug: string,
  options?: { preview?: boolean; session?: { user?: { id?: string; role?: string | null; twoFactorEnabled?: boolean | null } } | null }
): Promise<Guide | null> {
  const db = await getDb();
  const guide = await db.select().from(guides).where(eq(guides.slug, slug)).get();

  if (!guide) {
    return null;
  }

  // Trashed guides are hidden everywhere except the Studio Trash page —
  // not even admin preview may resolve them.
  if (guide.trashedAt !== null) {
    return null;
  }

  // 1. Published guides are always visible
  if (guide.status === "published") {
    return guide;
  }

  // 2. Draft / Archived guides are only visible if preview is requested AND requester is an authenticated admin
  if (resolvePreviewAccess({ preview: options?.preview, session: options?.session })) {
    return guide;
  }

  // 3. Otherwise, return null (404 behavior per Correction 10 & 11)
  return null;
}

export async function getAllAdminGuides(): Promise<Guide[]> {
  const db = await getDb();
  // Trashed rows live only in the Studio Trash page, never in normal lists.
  return db.select().from(guides).where(isNull(guides.trashedAt)).orderBy(desc(guides.updatedAt));
}

export async function getAdminGuideById(id: string): Promise<Guide | null> {
  const db = await getDb();
  const guide = await db.select().from(guides).where(eq(guides.id, id)).get();
  return guide || null;
}

export async function createGuide(input: CreateGuideInput): Promise<Guide> {
  const db = await getDb();

  // Enforce slug uniqueness at domain level
  const existing = await db.select().from(guides).where(eq(guides.slug, input.slug)).get();
  if (existing) {
    throw new AppError("conflict", `A guide with the slug "${input.slug}" already exists. Please choose a unique slug.`);
  }

  const now = new Date();
  const id = `guide_${crypto.randomUUID().slice(0, 12)}`;

  try {
    // A new live guide wins over any redirect that used this slug.
    await db.batch([
      buildReleaseSlugStatement(db, { entityType: "guide", scope: "", slug: input.slug }),
      db.insert(guides).values({
      id,
      title: input.title,
      slug: input.slug,
      excerpt: input.excerpt || null,
      body: JSON.stringify(input.body || []),
      coverImage: input.coverImage || null,
      author: input.author || "Decoded Editorial",
      category: input.category || null,
      tags: input.tags || null,
      status: "draft",
      metaTitle: input.metaTitle || input.title,
      metaDescription: input.metaDescription || input.excerpt || null,
      createdAt: now,
      updatedAt: now,
      publishedAt: null,
      }),
    ]);
  } catch (error: unknown) {
    // The guides.slug UNIQUE index is the authoritative concurrency
    // backstop: the pre-check above cannot see a parallel insert. Only that
    // condition is converted to the same domain error the pre-check raises;
    // anything else propagates untouched.
    if (!isUniqueConstraintError(error)) throw error;
    // Verify the EXPECTED business-key conflict exists (a guide with this
    // slug) before converting; otherwise rethrow the original DB error.
    const conflict = await db.select().from(guides).where(eq(guides.slug, input.slug)).get();
    if (!conflict) throw error;
    throw new AppError("conflict", `A guide with the slug "${input.slug}" already exists. Please choose a unique slug.`);
  }

  const created = await getAdminGuideById(id);
  if (!created) {
    throw new Error("Failed to retrieve created guide");
  }
  return created;
}

export async function updateGuide(id: string, input: UpdateGuideInput): Promise<Guide> {
  const db = await getDb();
  const current = await getAdminGuideById(id);
  if (!current) {
    throw new AppError("not_found", `Guide with id "${id}" not found`);
  }

  // Check slug uniqueness if slug is being modified
  if (input.slug && input.slug !== current.slug) {
    const existing = await db
      .select()
      .from(guides)
      .where(and(eq(guides.slug, input.slug), ne(guides.id, id)))
      .get();
    if (existing) {
      throw new AppError("conflict", `A guide with the slug "${input.slug}" already exists.`);
    }
  }

  const now = new Date();
  const updateData: Partial<typeof guides.$inferInsert> = {
    ...buildEditTouch(now),
  };

  if (typeof input.title !== "undefined") updateData.title = input.title;
  if (typeof input.slug !== "undefined") updateData.slug = input.slug;
  if (typeof input.excerpt !== "undefined") updateData.excerpt = input.excerpt;
  if (typeof input.body !== "undefined") updateData.body = JSON.stringify(input.body);
  if (typeof input.coverImage !== "undefined") updateData.coverImage = input.coverImage;
  if (typeof input.author !== "undefined") updateData.author = input.author;
  if (typeof input.category !== "undefined") updateData.category = input.category;
  if (typeof input.tags !== "undefined") updateData.tags = input.tags;
  if (typeof input.metaTitle !== "undefined") updateData.metaTitle = input.metaTitle;
  if (typeof input.metaDescription !== "undefined") updateData.metaDescription = input.metaDescription;

  try {
    // Same batch (one D1 transaction): the UPDATE plus the old-slug redirect.
    await db.batch([
      db.update(guides).set(updateData).where(eq(guides.id, id)),
      ...buildSlugChangeStatements(db, {
        entityType: "guide",
        entityId: id,
        oldSlug: current.slug,
        newSlug: updateData.slug ?? current.slug,
        everPublished: current.publishedAt !== null,
        now,
      }),
    ]);
  } catch (error: unknown) {
    // Same race rule as create: only a lost slug-unique race converts to the
    // friendly domain error; unrelated DB errors propagate untouched.
    if (!isUniqueConstraintError(error)) throw error;
    // Verify the EXPECTED business-key conflict exists (a DIFFERENT guide
    // with this slug) before converting; otherwise rethrow the original.
    const conflict = await db
      .select()
      .from(guides)
      .where(and(eq(guides.slug, updateData.slug ?? input.slug ?? current.slug), ne(guides.id, id)))
      .get();
    if (!conflict) throw error;
    throw new AppError("conflict", `A guide with the slug "${input.slug}" already exists.`);
  }

  const updated = await getAdminGuideById(id);
  if (!updated) {
    throw new Error("Failed to retrieve updated guide");
  }
  return updated;
}

export async function publishGuide(id: string): Promise<Guide> {
  const db = await getDb();
  const current = await getAdminGuideById(id);
  if (!current) {
    throw new AppError("not_found", `Guide with id "${id}" not found`);
  }

  assertNotTrashed(current, "guide");
  assertGuideTransition(current.status, "publish");

  const now = new Date();
  await db
    .update(guides)
    .set(buildPublishUpdate({ publishedAt: current.publishedAt }, now))
    .where(eq(guides.id, id));

  return (await getAdminGuideById(id))!;
}

export async function unpublishGuide(id: string): Promise<Guide> {
  const db = await getDb();
  const current = await getAdminGuideById(id);
  if (!current) {
    throw new AppError("not_found", `Guide with id "${id}" not found`);
  }

  assertNotTrashed(current, "guide");
  assertGuideTransition(current.status, "unpublish");

  const now = new Date();
  await db
    .update(guides)
    .set(buildUnpublishUpdate(now))
    .where(eq(guides.id, id));

  return (await getAdminGuideById(id))!;
}

/**
 * Permanently discard a Guide that never left draft state.
 * Narrow internal primitive for Editorial AI compensation only: published or
 * archived content is never deleted through this path.
 */
export async function discardGuideDraft(id: string): Promise<void> {
  const db = await getDb();
  const current = await getAdminGuideById(id);
  if (!current) return;
  if (current.status !== "draft") {
    throw new AppError("conflict", `Cannot discard guide "${id}" in "${current.status}" status.`);
  }
  await db.delete(guides).where(and(eq(guides.id, id), eq(guides.status, "draft")));
}

export async function archiveGuide(id: string): Promise<Guide> {
  const db = await getDb();
  const current = await getAdminGuideById(id);
  if (!current) {
    throw new AppError("not_found", `Guide with id "${id}" not found`);
  }

  assertNotTrashed(current, "guide");
  assertGuideTransition(current.status, "archive");

  const now = new Date();
  await db
    .update(guides)
    .set(buildArchiveUpdate(now))
    .where(eq(guides.id, id));

  return (await getAdminGuideById(id))!;
}

/**
 * Restore from archive (§1 lifecycle): archived -> draft. Never straight
 * to published — the editor reviews before re-publishing.
 */
export async function restoreGuideFromArchive(id: string): Promise<Guide> {
  const db = await getDb();
  const current = await getAdminGuideById(id);
  if (!current) {
    throw new AppError("not_found", `Guide with id "${id}" not found`);
  }

  assertNotTrashed(current, "guide");
  assertGuideTransition(current.status, "restore");

  const now = new Date();
  await db
    .update(guides)
    .set(buildRestoreFromArchiveUpdate(now))
    .where(eq(guides.id, id));

  return (await getAdminGuideById(id))!;
}

/**
 * Move to Trash (§1 lifecycle). Allowed only from draft or archived; a
 * published guide must be unpublished/archived first. Hidden from every
 * normal Studio list and every public view; recoverable.
 */
export async function trashGuide(id: string): Promise<Guide> {
  const db = await getDb();
  const current = await getAdminGuideById(id);
  if (!current) {
    throw new AppError("not_found", `Guide with id "${id}" not found`);
  }

  const now = new Date();
  await db
    .update(guides)
    .set(buildTrashUpdate(current, now))
    .where(eq(guides.id, id));

  return (await getAdminGuideById(id))!;
}

/** Restore from Trash: clears the flag, status returns to trashedFromStatus. */
export async function restoreGuideFromTrash(id: string): Promise<Guide> {
  const db = await getDb();
  const current = await getAdminGuideById(id);
  if (!current) {
    throw new AppError("not_found", `Guide with id "${id}" not found`);
  }

  const now = new Date();
  await db
    .update(guides)
    .set(buildRestoreFromTrashUpdate(current, now))
    .where(eq(guides.id, id));

  return (await getAdminGuideById(id))!;
}

/**
 * Permanently delete a trashed guide (§1 lifecycle). Irreversible: removes
 * the row, slug redirects pointing at it, and R2 media (cover + embedded)
 * that no other content references. Slugs stay reserved until this runs.
 * Guides have no learner-data dependencies, so Trash membership is the only
 * gate — plus a typed-title confirmation the caller must verify. Returns a
 * snapshot for audit + cache revalidation.
 */
export async function deleteGuidePermanently(
  id: string,
  confirmTitle: string,
  audit?: { actorId: string; viaPurge?: boolean }
): Promise<{ title: string; slug: string; oldSlugs: string[] }> {
  const db = await getDb();
  const current = await getAdminGuideById(id);
  if (!current) {
    throw new AppError("not_found", `Guide with id "${id}" not found`);
  }
  if (current.trashedAt === null) {
    throw new AppError("invalid", "Only items in Trash can be deleted permanently. Move this guide to Trash first.");
  }
  if (confirmTitle.trim() !== current.title.trim()) {
    throw new AppError("invalid", "The typed title does not match. Type the exact title to confirm permanent deletion.");
  }

  const mediaKeys = [
    ...new Set([
      ...collectContentMediaKeys(current.coverImage, current.body),
      ...collectContentMediaKeys(current.ogImage, null),
    ]),
  ];
  const redirectRows = await db
    .select({ oldSlug: slugRedirects.oldSlug })
    .from(slugRedirects)
    .where(and(eq(slugRedirects.entityType, "guide"), eq(slugRedirects.entityId, id)));

  // One D1 transaction: redirects + row (+ audit when the actor is known, so
  // a permanent delete never lands without its audit row). R2/media-row
  // cleanup follows and is best-effort (an orphaned object is harmless; a
  // missing one no error).
  const statements: [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]] = [
    db
      .delete(slugRedirects)
      .where(and(eq(slugRedirects.entityType, "guide"), eq(slugRedirects.entityId, id))),
    db.delete(guides).where(eq(guides.id, id)),
  ];
  if (audit) {
    await batchWithChainedAudit(db, statements, {
      actorId: audit.actorId,
      action: "guide.delete",
      entityType: "guide",
      entityId: id,
      details: {
        title: current.title,
        slug: current.slug,
        permanent: true,
        ...(audit.viaPurge ? { via: "purge" as const } : {}),
      },
    });
  } else {
    await db.batch(statements);
  }

  await deleteMediaIfUnreferenced(mediaKeys, {
    table: "guides",
    id,
    coverImage: current.coverImage,
  });

  return { title: current.title, slug: current.slug, oldSlugs: redirectRows.map((r) => r.oldSlug) };
}
