import { hasLearnerAccess } from "@/features/enrollments/access";
import { isAdmin2faRequired } from "@/lib/auth";
import type { Enrollment } from "@/lib/db";

// ============================================================================
// LESSON-RESOURCE DOWNLOAD AUTHORIZATION (protected R2 objects)
// ----------------------------------------------------------------------------
// Single shared authorization predicate for the lesson-resource download
// route — exported from a LIB module (NOT from the route file, because Next
// typed-routes generation rejects non-HTTP exports on route modules) so the
// security-hardening regression suite can assert the exact verdict matrix.
//
// ADMIN (satisfying the 2FA gate, same rule as requireAdmin):
//  - may retrieve lesson resources for authoring/review,
//    including draft-lesson resources (the lesson status check is skipped).
//  - an admin WITHOUT 2FA is not an admin here: they fall through to the
//    learner gates (the route answers 403 before this is even reached).
//
// NON-ADMIN:
//  - must have active/completed enrollment in the resource's course;
//  - the associated lesson MUST be published — draft/unpublished/archived
//    lessons answer "not-found" (404) so unpublished resources never leak
//    existence, exactly as before.
//
// NEVER weaken learner access: the learner path keeps every existing gate.
// ============================================================================

export type LessonResourceAccess =
  | { status: "allowed" }
  | { status: "not-found" }
  | { status: "forbidden" }
  | { status: "locked"; releaseAt: Date | null };

export function resolveLessonResourceAccess(opts: {
  role: string | null | undefined;
  /** Whether the caller's session satisfies the admin 2FA gate. Admins who do not are not admins here. */
  twoFactorEnabled?: boolean | null;
  /** null when the lesson row does not exist. */
  lessonStatus: string | null;
  enrollment: Enrollment | null;
  /** Batch J: set when the lesson's drip release is still in the future. */
  dripLocked?: boolean;
  dripReleaseAt?: Date | null;
  /** Learner polish: set when the sequential rule locks this lesson. */
  sequentialLocked?: boolean;
}): LessonResourceAccess {
  // Same 2FA rule as requireAdmin: an admin without 2FA is treated as a
  // non-admin (falls through to the learner gates, which answer 403).
  if (opts.role === "admin" && (!isAdmin2faRequired() || opts.twoFactorEnabled === true)) {
    return { status: "allowed" };
  }
  if (!opts.lessonStatus || opts.lessonStatus !== "published") {
    return { status: "not-found" };
  }
  // SECURITY (review correction C): cancelled enrollments download nothing —
  // same 403 as strangers, so revocation is real on every boundary.
  if (!hasLearnerAccess(opts.enrollment)) return { status: "forbidden" };
  // DRIP (Batch J): enrolled learners get a locked verdict — not a 404 — and
  // never the file bytes.
  if (opts.dripLocked) return { status: "locked", releaseAt: opts.dripReleaseAt ?? null };
  // SEQUENTIAL (learner polish): same locked verdict; the route answers with
  // the sequential message (no release date exists for this gate).
  if (opts.sequentialLocked) return { status: "locked", releaseAt: null };
  return { status: "allowed" };
}