// ============================================================================
// SHARED PREVIEW AUTHORIZATION (Mission 05 extraction)
// ----------------------------------------------------------------------------
// Guides and Field Notes share one admin-preview rule: a non-published
// document is visible only when `?preview=true` is requested AND the
// requester holds an authenticated admin session that satisfies the 2FA gate
// (same rule as requireAdmin). Server-side checks remain
// authoritative — hidden buttons are never treated as authorization.
// No preview tokens.
// ============================================================================

import { isAdmin2faRequired } from "@/lib/auth";

export interface PreviewSession {
  user?: { id?: string; role?: string | null; twoFactorEnabled?: boolean | null } | null;
}

export function canPreviewAsAdmin(
  session: PreviewSession | null | undefined
): boolean {
  if (session?.user?.role !== "admin") return false;
  // Same 2FA rule as requireAdmin: an admin without 2FA previews nothing.
  if (isAdmin2faRequired() && session.user.twoFactorEnabled !== true) return false;
  return true;
}

export function resolvePreviewAccess(options?: {
  preview?: boolean;
  session?: PreviewSession | null;
}): boolean {
  if (!options?.preview) return false;
  return canPreviewAsAdmin(options.session);
}
