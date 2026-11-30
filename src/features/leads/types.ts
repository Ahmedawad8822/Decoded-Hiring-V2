export const LEAD_SUBMISSION_KINDS = [
  "workshop",
  "coaching",
  "ai_os",
  "contact",
] as const;

export type LeadSubmissionKind =
  (typeof LEAD_SUBMISSION_KINDS)[number];

export const LEAD_SUBMISSION_STATUSES = [
  "NEW",
  "REVIEWED",
  "CLOSED",
] as const;

export type LeadSubmissionStatus =
  (typeof LEAD_SUBMISSION_STATUSES)[number];

/**
 * Lead form result. The envelope follows ActionResult
 * (`{ ok: true, data } | { ok: false, error }`); the failure branch also
 * carries the form extras the UI and tests rely on: the support `requestId`
 * and per-field `fieldErrors` from server validation.
 */
export type SubmitLeadResult =
  | { ok: true; data: { message: string } }
  | {
      ok: false;
      error: string;
      requestId: string;
      fieldErrors?: Record<string, string[] | undefined>;
    };

/** Backwards-compatible alias for the lead form `useActionState` state. */
export type LeadActionState = SubmitLeadResult | undefined;
