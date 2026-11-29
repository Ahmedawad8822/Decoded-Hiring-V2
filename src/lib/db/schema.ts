import { index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import type { ContentStatus } from "@/features/publishing/types";
import type {
  LeadSubmissionKind,
  LeadSubmissionStatus,
} from "@/features/leads/types";

// ============================================================================
// IDENTITY DOMAIN (Better Auth + Admin Plugin)
// Generated & verified from Better Auth 1.7.5 configuration
// ============================================================================

export const users = sqliteTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: integer("email_verified", { mode: "boolean" }).notNull().default(false),
  image: text("image"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  // Correction 1: Normal users default to "user". Admin role is granted explicitly.
  role: text("role").notNull().default("user"),
  banned: integer("banned", { mode: "boolean" }).default(false),
  banReason: text("ban_reason"),
  banExpires: integer("ban_expires", { mode: "timestamp" }),
  // Better Auth twoFactor plugin (G3): true once a TOTP secret is verified.
  twoFactorEnabled: integer("two_factor_enabled", { mode: "boolean" }).default(false),
});

export const sessions = sqliteTable("session", {
  id: text("id").primaryKey(),
  expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
  token: text("token").notNull().unique(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  impersonatedBy: text("impersonated_by"),
});

export const accounts = sqliteTable("account", {
  id: text("id").primaryKey(),
  accountId: text("account_id").notNull(),
  providerId: text("provider_id").notNull(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  accessToken: text("access_token"),
  refreshToken: text("refresh_token"),
  idToken: text("id_token"),
  accessTokenExpiresAt: integer("access_token_expires_at", { mode: "timestamp" }),
  refreshTokenExpiresAt: integer("refresh_token_expires_at", { mode: "timestamp" }),
  scope: text("scope"),
  password: text("password"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

// Better Auth twoFactor plugin. `secret` and `backupCodes` are stored
// encrypted by the plugin (secret via BETTER_AUTH_SECRET, symmetric).
export const twoFactors = sqliteTable(
  "two_factor",
  {
    id: text("id").primaryKey(),
    secret: text("secret").notNull(),
    backupCodes: text("backup_codes").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    verified: integer("verified", { mode: "boolean" }).default(true),
    failedVerificationCount: integer("failed_verification_count").default(0),
    lockedUntil: integer("locked_until", { mode: "timestamp" }),
  },
  (t) => [index("two_factor_user_id_idx").on(t.userId), index("two_factor_secret_idx").on(t.secret)]
);

export const verifications = sqliteTable("verification", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }),
  updatedAt: integer("updated_at", { mode: "timestamp" }),
});

// ============================================================================
// CONTENT / PUBLISHING DOMAIN (Guides)
// ============================================================================

export type GuideStatus = ContentStatus;

export const guides = sqliteTable("guides", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  slug: text("slug").notNull().unique(),
  excerpt: text("excerpt"),
  body: text("body").notNull(), // JSON-stringified GuideBlock[]
  coverImage: text("cover_image"),
  author: text("author").notNull().default("Decoded Editorial"),
  category: text("category"),
  tags: text("tags"),
  status: text("status").$type<GuideStatus>().notNull().default("draft"),
  metaTitle: text("meta_title"),
  metaDescription: text("meta_description"),
  ogImage: text("og_image"),
  // Trash (§1 lifecycle): soft-delete flag. trashedFromStatus remembers the
  // state the row left (restored back on un-trash). NULL = not trashed.
  trashedAt: integer("trashed_at", { mode: "timestamp" }),
  trashedFromStatus: text("trashed_from_status").$type<GuideStatus>(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  publishedAt: integer("published_at", { mode: "timestamp" }),
},
  // Trash page + auto-purge scan (Workers Free 10 ms CPU budget).
  (table) => [index("guides_trashed_at_idx").on(table.trashedAt)]
);

// ============================================================================
// CONTENT / PUBLISHING DOMAIN (Field Notes — Mission 05)
// ----------------------------------------------------------------------------
// Dedicated table (not polymorphic with guides): Field Notes are shorter,
// timely, observation-led notes with no category taxonomy. They share the
// ContentStatus lifecycle, ContentBlock storage model, media boundary,
// preview rule, and cache strategy with Guides — but persist separately.
// Revision history preserves meaningful edit snapshots, especially for
// published content (publish + every update while published).
// ============================================================================

export type FieldNoteStatus = ContentStatus;

export const fieldNotes = sqliteTable("field_notes", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  slug: text("slug").notNull().unique(),
  excerpt: text("excerpt"),
  body: text("body").notNull(), // JSON-stringified ContentBlock[]
  coverImage: text("cover_image"),
  author: text("author").notNull().default("Decoded Editorial"),
  status: text("status").$type<FieldNoteStatus>().notNull().default("draft"),
  metaTitle: text("meta_title"),
  metaDescription: text("meta_description"),
  // Trash (§1 lifecycle): see guides.trashedAt.
  trashedAt: integer("trashed_at", { mode: "timestamp" }),
  trashedFromStatus: text("trashed_from_status").$type<FieldNoteStatus>(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  publishedAt: integer("published_at", { mode: "timestamp" }),
},
  // Trash page + auto-purge scan (Workers Free 10 ms CPU budget).
  (table) => [index("field_notes_trashed_at_idx").on(table.trashedAt)]
);

export type FieldNoteRevisionTrigger = "publish" | "update" | "unpublish" | "archive";

export const fieldNoteRevisions = sqliteTable(
  "field_note_revisions",
  {
    id: text("id").primaryKey(),
    fieldNoteId: text("field_note_id")
      .notNull()
      .references(() => fieldNotes.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    body: text("body").notNull(), // JSON-stringified ContentBlock[] snapshot
    status: text("status").$type<FieldNoteStatus>().notNull(),
    trigger: text("trigger").$type<FieldNoteRevisionTrigger>().notNull(),
    createdBy: text("created_by"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    index("field_note_revisions_note_idx").on(table.fieldNoteId),
  ]
);

// ============================================================================
// STANDARD PAGES (website content batch §3)
// ----------------------------------------------------------------------------
// Governed information pages (policy, FAQ, press...) served from /[slug]
// without code changes. Hand-built pages (About, legal, contact) stay as
// they are. Shares the ContentStatus lifecycle, ContentBlock storage model,
// media boundary, preview rule and cache strategy with Field Notes.
// Trash is built in from the start: `trashedAt` + `trashedFromStatus`
// (§1 lifecycle). Slugs of trashed rows stay reserved until permanent
// delete. `noindex` keeps a page public but out of the sitemap and search
// indexes.
// Revision history mirrors Field Notes: a snapshot is recorded on publish
// and on every update applied while published, plus unpublish/archive —
// so the history shows what actually went live and what changed it.
// ============================================================================

export type PageStatus = ContentStatus;

export const pages = sqliteTable(
  "pages",
  {
    id: text("id").primaryKey(),
    title: text("title").notNull(),
    slug: text("slug").notNull().unique(),
    summary: text("summary"),
    body: text("body").notNull(), // JSON-stringified ContentBlock[]
    coverImage: text("cover_image"),
    status: text("status").$type<PageStatus>().notNull().default("draft"),
    metaTitle: text("meta_title"),
    metaDescription: text("meta_description"),
    noindex: integer("noindex", { mode: "boolean" }).notNull().default(false),
    trashedAt: integer("trashed_at", { mode: "timestamp" }),
    trashedFromStatus: text("trashed_from_status").$type<PageStatus>(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
    publishedAt: integer("published_at", { mode: "timestamp" }),
  },
  (table) => [
    // Studio list filters by status; the Trash registry and purge scan by
    // trashed_at. Each is an indexed access path, never a whole-table scan per request.
    index("pages_status_idx").on(table.status),
    index("pages_trashed_at_idx").on(table.trashedAt),
  ]
);

export type PageRevisionTrigger = "publish" | "update" | "unpublish" | "archive" | "restore";

export const pageRevisions = sqliteTable(
  "page_revisions",
  {
    id: text("id").primaryKey(),
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    body: text("body").notNull(), // JSON-stringified ContentBlock[] snapshot
    status: text("status").$type<PageStatus>().notNull(),
    trigger: text("trigger").$type<PageRevisionTrigger>().notNull(),
    createdBy: text("created_by"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    index("page_revisions_page_idx").on(table.pageId),
  ]
);

// ============================================================================
// MEDIA DOMAIN (Cloudflare R2 Metadata)
// ============================================================================

export const media = sqliteTable("media", {
  id: text("id").primaryKey(),
  key: text("key").notNull().unique(),
  filename: text("filename").notNull(),
  contentType: text("content_type").notNull(),
  size: integer("size").notNull(),
  uploadedBy: text("uploaded_by"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
});

export type User = typeof users.$inferSelect;
export type Session = typeof sessions.$inferSelect;
export type Guide = typeof guides.$inferSelect;
export type FieldNote = typeof fieldNotes.$inferSelect;
export type FieldNoteRevision = typeof fieldNoteRevisions.$inferSelect;
export type Page = typeof pages.$inferSelect;
export type PageRevision = typeof pageRevisions.$inferSelect;
export type Media = typeof media.$inferSelect;

// ============================================================================
// LEADS / ENQUIRIES DOMAIN (Mission 08.6 fallback remediation)
// ----------------------------------------------------------------------------
// Public product/contact forms persist durable business truth in D1. Delivery
// providers and the future Studio lead inbox are separate concerns.
// ============================================================================

export const leadSubmissions = sqliteTable(
  "lead_submissions",
  {
    id: text("id").primaryKey(),
    idempotencyKey: text("idempotency_key").notNull().unique(),
    kind: text("kind").$type<LeadSubmissionKind>().notNull(),
    status: text("status").$type<LeadSubmissionStatus>().notNull().default("NEW"),
    fullName: text("full_name").notNull(),
    email: text("email").notNull(),
    positionTitle: text("position_title"),
    companyName: text("company_name"),
    countryCode: text("country_code").notNull(),
    phoneE164: text("phone_e164"),
    problemSummary: text("problem_summary"),
    desiredOutcome: text("desired_outcome"),
    timing: text("timing"),
    teamSize: integer("team_size"),
    deliveryPreference: text("delivery_preference"),
    aiUseLevel: text("ai_use_level"),
    workflowToImprove: text("workflow_to_improve"),
    sourceRoute: text("source_route").notNull(),
    audiencePath: text("audience_path"),
    // Landing-page attribution (§4 PAGE-TYPE-SPECS): the /go/[slug] lead form
    // posts through the same intake. landing_page_id is the landing_pages.id
    // (plain text, no FK, so leads outlive the campaign); utm_params is a
    // small JSON object of the incoming utm_* query values. Both nullable so
    // every pre-existing form keeps working unchanged.
    landingPageId: text("landing_page_id"),
    utmParams: text("utm_params"),
    privacyAcknowledged: integer("privacy_acknowledged", { mode: "boolean" })
      .notNull(),
    researchAccepted: integer("research_accepted", { mode: "boolean" })
      .notNull()
      .default(false),
    emailMarketing: integer("email_marketing", { mode: "boolean" })
      .notNull()
      .default(false),
    whatsapp: integer("whatsapp", { mode: "boolean" })
      .notNull()
      .default(false),
    calls: integer("calls", { mode: "boolean" })
      .notNull()
      .default(false),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    index("lead_submissions_kind_created_idx").on(table.kind, table.createdAt),
    index("lead_submissions_email_created_idx").on(table.email, table.createdAt),
    index("lead_submissions_status_idx").on(table.status),
    index("lead_submissions_landing_page_idx").on(table.landingPageId),
  ],
);

export type LeadSubmission = typeof leadSubmissions.$inferSelect;

// ============================================================================
// MARKETING LANDING PAGES (§4 PAGE-TYPE-SPECS, website-and-content batch)
// ----------------------------------------------------------------------------
// Campaign conversion pages at /go/[slug]. Approved section blocks only
// (validated by zod in src/features/landing-pages/types.ts). Target is
// exactly one of offer / course / guide and drives the primary CTA.
// Lifecycle follows §1: draft -> published -> archived plus a Trash flag
// (trashed_at + trashed_from_status). Slugs of trashed rows stay reserved
// until permanent delete (UNIQUE slug). No revisions (unlike Field Notes),
// no slug-redirect participation: campaign slugs are never renamed for SEO.
// ============================================================================

export type LandingPageStatus = ContentStatus;
export type LandingPageTargetKind = "offer" | "course" | "guide";

export const landingPages = sqliteTable(
  "landing_pages",
  {
    id: text("id").primaryKey(),
    title: text("title").notNull(),
    slug: text("slug").notNull().unique(),
    campaignName: text("campaign_name").notNull(),
    targetKind: text("target_kind").$type<LandingPageTargetKind>().notNull(),
    targetOfferId: text("target_offer_id").references(() => offers.id),
    targetCourseId: text("target_course_id").references(() => courses.id),
    targetGuideId: text("target_guide_id").references(() => guides.id),
    ctaLabel: text("cta_label").notNull(),
    sections: text("sections").notNull(), // JSON-stringified LandingPageSection[]
    seoTitle: text("seo_title"),
    seoDescription: text("seo_description"),
    noindex: integer("noindex", { mode: "boolean" }).notNull().default(true),
    status: text("status").$type<LandingPageStatus>().notNull().default("draft"),
    startsAt: integer("starts_at", { mode: "timestamp" }),
    endsAt: integer("ends_at", { mode: "timestamp" }),
    trashedAt: integer("trashed_at", { mode: "timestamp" }),
    trashedFromStatus: text("trashed_from_status").$type<LandingPageStatus>(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
    publishedAt: integer("published_at", { mode: "timestamp" }),
  },
  (table) => [
    index("landing_pages_status_idx").on(table.status),
    index("landing_pages_trashed_at_idx").on(table.trashedAt),
    index("landing_pages_starts_at_idx").on(table.startsAt),
    index("landing_pages_ends_at_idx").on(table.endsAt),
    index("landing_pages_target_offer_idx").on(table.targetOfferId),
    index("landing_pages_target_course_idx").on(table.targetCourseId),
    index("landing_pages_target_guide_idx").on(table.targetGuideId),
  ],
);

export type LandingPage = typeof landingPages.$inferSelect;

// ============================================================================
// PUBLIC INTAKE RATE LIMITS (Mission 08.6 remediation)
// ----------------------------------------------------------------------------
// Fixed-window counters provide an atomic D1 admission boundary for anonymous
// scheduling and lead-intake mutations. scopeKey contains only server-owned
// identifiers or hashed identities; raw email addresses are not stored here.
// ============================================================================

export const publicRateLimits = sqliteTable(
  "public_rate_limits",
  {
    scopeKey: text("scope_key").primaryKey(),
    windowStart: integer("window_start").notNull(),
    count: integer("count").notNull().default(0),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  // Serves expired-row pruning (src/features/public-intake/rate-limit.ts):
  // an ordered range scan on window_start instead of a full table scan.
  (table) => [index("public_rate_limits_window_start_idx").on(table.windowStart)],
);

export type PublicRateLimit = typeof publicRateLimits.$inferSelect;

// ============================================================================
// LEARNING PLATFORM DOMAIN (Mission 06 — vertical slice)
// ----------------------------------------------------------------------------
// Dedicated course tables. Archived courses: no NEW enrollments, but existing
// enrolled learners retain access (explicit decision, documented in
// Docs/CONTENT-MODEL.md).
// Access modes are provider-neutral from day one; only FREE auto-enrolls.
// No permanent delete exposed in Mission 06.
// ============================================================================

export type CourseStatus = "draft" | "published" | "archived";
export type CourseAccessMode = "FREE" | "PAID_ONE_TIME" | "MANUAL_INVOICE" | "PAYMENT_DISABLED";
export type LessonStatus = "draft" | "published" | "archived";
export type EnrollmentStatus = "active" | "completed" | "cancelled";

// ============================================================================
// DRIP RELEASE (Batch J)
// ----------------------------------------------------------------------------
// `release_mode` per section AND per lesson; the effective release instant is
// the LATER of the two rules. 'immediate' = released now, 'date' = released at
// `release_at`, 'drip' = released `drip_days` after the enrollment's
// `enrolled_at`. Re-enrolment never resets enrolledAt (see enrollments
// service), so drip always counts from the learner's ORIGINAL start.
// Preview lessons are always released; admins bypass drip everywhere.
// ============================================================================

export type ReleaseMode = "immediate" | "date" | "drip";

export const courses = sqliteTable("courses", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  slug: text("slug").notNull().unique(),
  description: text("description"),
  outcomes: text("outcomes"), // JSON string[]
  audience: text("audience"),
  faq: text("faq"), // JSON { q, a }[]
  instructorName: text("instructor_name"),
  instructorBio: text("instructor_bio"),
  certificateEnabled: integer("certificate_enabled", { mode: "boolean" }).notNull().default(false),
  // Batch J learner automations (all OFF by default; per-course toggles in
  // Studio course settings). coaching_path is a same-site path ("/...") used
  // as the CTA in nudges; empty falls back to /contact.
  notifyUnlocks: integer("notify_unlocks", { mode: "boolean" }).notNull().default(false),
  nudgeCompleted: integer("nudge_completed", { mode: "boolean" }).notNull().default(false),
  nudgeInactive: integer("nudge_inactive", { mode: "boolean" }).notNull().default(false),
  nudgeQuizFailed: integer("nudge_quiz_failed", { mode: "boolean" }).notNull().default(false),
  // Learner polish: when true, a lesson stays locked until every earlier
  // REQUIRED lesson (course order: section position, then lesson position)
  // is complete. Free-preview lessons stay readable regardless.
  sequential: integer("sequential", { mode: "boolean" }).notNull().default(false),
  coachingPath: text("coaching_path"),
  status: text("status").$type<CourseStatus>().notNull().default("draft"),
  accessMode: text("access_mode").$type<CourseAccessMode>().notNull().default("FREE"),
  coverImage: text("cover_image"),
  // Trash (§1 lifecycle): see guides.trashedAt.
  trashedAt: integer("trashed_at", { mode: "timestamp" }),
  trashedFromStatus: text("trashed_from_status").$type<CourseStatus>(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  publishedAt: integer("published_at", { mode: "timestamp" }),
},
  // Trash page + auto-purge scan (Workers Free 10 ms CPU budget).
  (table) => [index("courses_trashed_at_idx").on(table.trashedAt)]
);

export const courseSections = sqliteTable(
  "course_sections",
  {
    id: text("id").primaryKey(),
    courseId: text("course_id")
      .notNull()
      .references(() => courses.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    position: integer("position").notNull().default(0),
    // Batch J drip release (see ReleaseMode above).
    releaseMode: text("release_mode").$type<ReleaseMode>().notNull().default("immediate"),
    releaseAt: integer("release_at", { mode: "timestamp" }),
    dripDays: integer("drip_days"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [index("course_sections_course_idx").on(table.courseId)]
);

export const lessons = sqliteTable(
  "lessons",
  {
    id: text("id").primaryKey(),
    courseId: text("course_id")
      .notNull()
      .references(() => courses.id, { onDelete: "cascade" }),
    sectionId: text("section_id")
      .notNull()
      .references(() => courseSections.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    slug: text("slug").notNull(),
    body: text("body").notNull().default("[]"), // JSON-stringified ContentBlock[]
    videoUrl: text("video_url"),
    isPreview: integer("is_preview", { mode: "boolean" }).notNull().default(false),
    durationMinutes: integer("duration_minutes"),
    required: integer("required", { mode: "boolean" }).notNull().default(true),
    position: integer("position").notNull().default(0),
    // Batch J drip release (see ReleaseMode above).
    releaseMode: text("release_mode").$type<ReleaseMode>().notNull().default("immediate"),
    releaseAt: integer("release_at", { mode: "timestamp" }),
    dripDays: integer("drip_days"),
    status: text("status").$type<LessonStatus>().notNull().default("draft"),
    // Trash (§1 lifecycle): see guides.trashedAt.
    trashedAt: integer("trashed_at", { mode: "timestamp" }),
    trashedFromStatus: text("trashed_from_status").$type<LessonStatus>(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
    publishedAt: integer("published_at", { mode: "timestamp" }),
  },
  (table) => [
    index("lessons_course_idx").on(table.courseId),
    index("lessons_section_idx").on(table.sectionId),
    uniqueIndex("lessons_course_slug_unique").on(table.courseId, table.slug),
    // Trash page + auto-purge scan per type (Workers Free 10 ms CPU budget).
    index("lessons_trashed_at_idx").on(table.trashedAt),
  ]
);

export const lessonResources = sqliteTable(
  "lesson_resources",
  {
    id: text("id").primaryKey(),
    courseId: text("course_id")
      .notNull()
      .references(() => courses.id, { onDelete: "cascade" }),
    lessonId: text("lesson_id")
      .notNull()
      .references(() => lessons.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    storageKey: text("storage_key").notNull().unique(),
    filename: text("filename").notNull(),
    contentType: text("content_type").notNull(),
    size: integer("size").notNull(),
    position: integer("position").notNull().default(0),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [index("lesson_resources_lesson_idx").on(table.lessonId)]
);

export const enrollments = sqliteTable(
  "enrollments",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    courseId: text("course_id")
      .notNull()
      .references(() => courses.id, { onDelete: "cascade" }),
    status: text("status").$type<EnrollmentStatus>().notNull().default("active"),
    accessSource: text("access_source").notNull().default("free"),
    enrolledAt: integer("enrolled_at", { mode: "timestamp" }).notNull(),
    completedAt: integer("completed_at", { mode: "timestamp" }),
    // Batch F: learner-initiated cancellation timestamp. Rows are never
    // deleted on leave; progress, quiz attempts, notes and certificates stay.
    // Cleared on re-enrollment (reactivation).
    cancelledAt: integer("cancelled_at", { mode: "timestamp" }),
  },
  (table) => [
    uniqueIndex("enrollments_user_course_unique").on(table.userId, table.courseId),
    index("enrollments_course_idx").on(table.courseId),
    // Batch H: Studio learner reads filter/sort by completion recency.
    index("enrollments_completed_at_idx").on(table.completedAt),
  ]
);

export const certificates = sqliteTable("certificates", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  courseId: text("course_id").notNull().references(() => courses.id, { onDelete: "cascade" }),
  enrollmentId: text("enrollment_id").notNull().references(() => enrollments.id, { onDelete: "cascade" }),
  recipientName: text("recipient_name").notNull(),
  courseTitle: text("course_title").notNull(),
  issuedAt: integer("issued_at", { mode: "timestamp" }).notNull(),
  revokedAt: integer("revoked_at", { mode: "timestamp" }),
  revokedReason: text("revoked_reason"),
}, (table) => [
  uniqueIndex("certificates_user_course_unique").on(table.userId, table.courseId),
  index("certificates_course_idx").on(table.courseId),
]);

export type Certificate = typeof certificates.$inferSelect;

export const lessonProgress = sqliteTable(
  "lesson_progress",
  {
    id: text("id").primaryKey(),
    enrollmentId: text("enrollment_id")
      .notNull()
      .references(() => enrollments.id, { onDelete: "cascade" }),
    lessonId: text("lesson_id")
      .notNull()
      .references(() => lessons.id, { onDelete: "cascade" }),
    completedAt: integer("completed_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [uniqueIndex("lesson_progress_enrollment_lesson_unique").on(table.enrollmentId, table.lessonId)]
);

// ============================================================================
// LESSON QUIZZES (optional per-lesson knowledge check)
// ----------------------------------------------------------------------------
// One quiz per lesson. `questions` is JSON text validated by the quiz domain
// schemas (src/features/quizzes/types.ts). Answers (correctOptionIds +
// explanations) live ONLY in this column and are never projected to learners
// before a submission. Attempts are immutable evidence used for grading,
// throttling, best-score display and the requirePass completion gate.
// ============================================================================

export const lessonQuizzes = sqliteTable(
  "lesson_quizzes",
  {
    id: text("id").primaryKey(),
    courseId: text("course_id")
      .notNull()
      .references(() => courses.id, { onDelete: "cascade" }),
    lessonId: text("lesson_id")
      .notNull()
      .references(() => lessons.id, { onDelete: "cascade" }),
    questions: text("questions").notNull(), // JSON QuizQuestion[]
    passPercent: integer("pass_percent").notNull().default(70),
    requirePass: integer("require_pass", { mode: "boolean" }).notNull().default(false),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    uniqueIndex("lesson_quizzes_lesson_unique").on(table.lessonId),
    index("lesson_quizzes_course_idx").on(table.courseId),
  ]
);

export const quizAttempts = sqliteTable(
  "quiz_attempts",
  {
    id: text("id").primaryKey(),
    quizId: text("quiz_id")
      .notNull()
      .references(() => lessonQuizzes.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    enrollmentId: text("enrollment_id")
      .notNull()
      .references(() => enrollments.id, { onDelete: "cascade" }),
    lessonId: text("lesson_id").notNull(),
    answers: text("answers").notNull(), // JSON { [questionId]: optionId[] }
    scorePercent: integer("score_percent").notNull(),
    correctCount: integer("correct_count").notNull(),
    totalCount: integer("total_count").notNull(),
    passed: integer("passed", { mode: "boolean" }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    index("quiz_attempts_user_quiz_created_idx").on(table.userId, table.quizId, table.createdAt),
    // Batch H: Studio learner reads aggregate latest attempts per enrollment.
    index("quiz_attempts_enrollment_created_idx").on(table.enrollmentId, table.createdAt),
  ]
);

// ============================================================================
// LESSON VIDEO POSITIONS (per-learner resume + 90% auto-complete)
// ----------------------------------------------------------------------------
// One row per (learner, lesson): the furthest watched position the player
// reported, plus the video duration when known. Owner-only: every write is
// scoped by the authenticated user id and requires an active/completed
// enrollment checked server-side in the video-positions service. Cleared
// when the learner restarts the course. Cascades remove rows with the
// lesson or user.
// ============================================================================

export const lessonVideoPositions = sqliteTable(
  "lesson_video_positions",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    lessonId: text("lesson_id")
      .notNull()
      .references(() => lessons.id, { onDelete: "cascade" }),
    positionSeconds: real("position_seconds").notNull(),
    durationSeconds: real("duration_seconds"),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.lessonId] }),
    index("lesson_video_positions_user_idx").on(table.userId),
  ]
);

// ============================================================================
// LESSON NOTES (private per-learner notes, one per lesson)
// ----------------------------------------------------------------------------
// Owner-only: every read/write is scoped by the authenticated user id. There is
// deliberately no admin, Studio, export or audit surface for note content.
// UNIQUE (user_id, lesson_id) makes the upsert idempotent. Cancelling an
// enrollment keeps the rows; access checks in the notes service hide them until
// the learner is enrolled again. Cascades remove notes with the lesson, course
// or user.
// ============================================================================

export const lessonNotes = sqliteTable(
  "lesson_notes",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    courseId: text("course_id")
      .notNull()
      .references(() => courses.id, { onDelete: "cascade" }),
    lessonId: text("lesson_id")
      .notNull()
      .references(() => lessons.id, { onDelete: "cascade" }),
    body: text("body").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    uniqueIndex("lesson_notes_user_lesson_unique").on(table.userId, table.lessonId),
    index("lesson_notes_user_course_updated_idx").on(
      table.userId,
      table.courseId,
      table.updatedAt,
    ),
  ],
);

export type Course = typeof courses.$inferSelect;
export type CourseSection = typeof courseSections.$inferSelect;
export type Lesson = typeof lessons.$inferSelect;
export type LessonResource = typeof lessonResources.$inferSelect;
export type Enrollment = typeof enrollments.$inferSelect;
export type LessonProgress = typeof lessonProgress.$inferSelect;
export type LessonQuiz = typeof lessonQuizzes.$inferSelect;
export type QuizAttempt = typeof quizAttempts.$inferSelect;
export type LessonNote = typeof lessonNotes.$inferSelect;
export type LessonVideoPosition = typeof lessonVideoPositions.$inferSelect;

// ============================================================================
// LESSON QUESTIONS (private learner -> instructor Q&A, optionally published)
// ----------------------------------------------------------------------------
// A learner enrolled in a course can ask a question on a lesson. Questions
// are private by default: the learner sees only their own rows, other
// learners see only answered + public rows with no identity attached, and the
// instructor answers in the Studio inbox. Leaving a course keeps the rows;
// the notes-style enrollment gate hides them until re-enrollment.
// `idempotency_key` is a client-generated per-submit key (UNIQUE) so a
// double submit or retry returns the original row instead of a duplicate.
// Daily ask budget (10/learner/day) is enforced by counting rows in the
// service against the (user_id, created_at) index.
// ============================================================================

export type LessonQuestionStatus = "open" | "answered" | "closed";

export const lessonQuestions = sqliteTable(
  "lesson_questions",
  {
    id: text("id").primaryKey(),
    lessonId: text("lesson_id")
      .notNull()
      .references(() => lessons.id, { onDelete: "cascade" }),
    courseId: text("course_id")
      .notNull()
      .references(() => courses.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    body: text("body").notNull(),
    status: text("status").$type<LessonQuestionStatus>().notNull().default("open"),
    answerBody: text("answer_body"),
    answeredAt: integer("answered_at", { mode: "timestamp" }),
    answeredBy: text("answered_by"),
    isPublic: integer("is_public", { mode: "boolean" }).notNull().default(false),
    idempotencyKey: text("idempotency_key").notNull().unique(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    // One learner's questions on one lesson (owner reads).
    index("lesson_questions_user_lesson_idx").on(table.userId, table.lessonId, table.createdAt),
    // Daily ask-budget count (user_id + created_at range).
    index("lesson_questions_user_created_idx").on(table.userId, table.createdAt),
    // Studio inbox by status, newest first.
    index("lesson_questions_status_created_idx").on(table.status, table.createdAt),
    // Public answered Q&A per lesson (no identity projected).
    index("lesson_questions_public_lesson_idx").on(table.lessonId, table.status, table.isPublic),
  ],
);

export type LessonQuestion = typeof lessonQuestions.$inferSelect;

// ============================================================================
// EDITORIAL AI DOMAIN (Mission 07 — website editorial AI foundation)
// ----------------------------------------------------------------------------
// Knowledge library (private, admin-only), editorial memory, structured draft
// lifecycle, source provenance, and a narrow audit trail. FTS5 virtual table
// (knowledge_chunks_fts) is created via custom SQL migration — see migration
// 0006 — because Drizzle does not manage SQLite virtual-table semantics.
// ============================================================================

export type KnowledgeSourceStatus = "UPLOADED" | "INGESTING" | "READY" | "FAILED" | "ARCHIVED";
export type KnowledgeSourceType = "text" | "markdown";

export const knowledge_sources = sqliteTable(
  "knowledge_sources",
  {
    id: text("id").primaryKey(),
    title: text("title").notNull(),
    sourceType: text("source_type").notNull(), // text | markdown
    mimeType: text("mime_type").notNull(),
    originalFilename: text("original_filename").notNull(),
    // Server-generated R2 key. Never client-supplied.
    r2Key: text("r2_key").notNull().unique(),
    author: text("author"),
    sourceLabel: text("source_label"),
    notes: text("notes"),
    status: text("status").notNull().default("UPLOADED"),
    checksum: text("checksum").notNull(), // SHA-256 of original bytes
    byteSize: integer("byte_size").notNull(),
    chunkCount: integer("chunk_count").notNull().default(0),
    createdBy: text("created_by").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
    ingestedAt: integer("ingested_at", { mode: "timestamp" }),
    error: text("error"),
    archivedAt: integer("archived_at", { mode: "timestamp" }),
  },
  (table) => [
    index("knowledge_sources_status_idx").on(table.status),
    // UNIQUE (was a plain index) — concurrent identical uploads collide here;
    // see storage.ts which converts this into the friendly duplicate error.
    uniqueIndex("knowledge_sources_checksum_unique").on(table.checksum),
  ]
);

export const knowledge_chunks = sqliteTable(
  "knowledge_chunks",
  {
    id: text("id").primaryKey(),
    sourceId: text("source_id")
      .notNull()
      .references(() => knowledge_sources.id, { onDelete: "cascade" }),
    ordinal: integer("ordinal").notNull(),
    heading: text("heading"),
    content: text("content").notNull(),
    contentHash: text("content_hash").notNull(),
    characterCount: integer("character_count").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    index("knowledge_chunks_source_idx").on(table.sourceId),
    // Deterministic per-source ordering backstop at the DB level.
    uniqueIndex("knowledge_chunks_source_ordinal_unique").on(table.sourceId, table.ordinal),
  ]
);

// NOTE: GCC_CONTEXT was removed from EditorialMemoryCategory during Mission 07
// remediation — the compiler/toolchain vertical leaked into the editorial
// memory seed and does not belong to the general website editorial AI. See
// migration 0007.
export type EditorialMemoryCategory =
  | "POSITIONING"
  | "VOICE"
  | "AUDIENCE"
  | "METHODOLOGY"
  | "EDITORIAL_RULE"
  | "AVOID"
  | "EDITORIAL_NOTE";

export const editorial_memory = sqliteTable(
  "editorial_memory",
  {
    id: text("id").primaryKey(),
    category: text("category").notNull(), // EditorialMemoryCategory
    content: text("content").notNull(),
    active: integer("active", { mode: "boolean" }).notNull().default(true),
    createdBy: text("created_by").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
    archivedAt: integer("archived_at", { mode: "timestamp" }),
  },
  (table) => [
    index("editorial_memory_category_idx").on(table.category),
    index("editorial_memory_active_idx").on(table.active),
  ]
);

export type DraftContentType = "GUIDE" | "FIELD_NOTE";
export type DraftStatus = "DRAFT" | "IN_REVIEW" | "APPROVED" | "REJECTED" | "PUBLISHED";

export const editorial_drafts = sqliteTable(
  "editorial_drafts",
  {
    id: text("id").primaryKey(),
    contentType: text("content_type").notNull(), // GUIDE | FIELD_NOTE
    title: text("title").notNull(),
    slug: text("slug").notNull(),
    excerpt: text("excerpt"),
    body: text("body").notNull(), // JSON-stringified ContentBlock[]
    metaTitle: text("meta_title"),
    metaDescription: text("meta_description"),
    status: text("status").notNull().default("DRAFT"),
    skillId: text("skill_id").notNull(),
    skillVersion: text("skill_version").notNull(),
    provider: text("provider"),
    model: text("model"),
    createdBy: text("created_by").notNull(),
    reviewedBy: text("reviewed_by"),
    approvedBy: text("approved_by"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
    submittedAt: integer("submitted_at", { mode: "timestamp" }),
    approvedAt: integer("approved_at", { mode: "timestamp" }),
    rejectedAt: integer("rejected_at", { mode: "timestamp" }),
    publishedAt: integer("published_at", { mode: "timestamp" }),
    publishedEntityId: text("published_entity_id"),
    publishedEntityType: text("published_entity_type"),
  },
  (table) => [
    // Idempotency backstop: one published entity per draft (UNIQUE on
    // published_entity_id when NOT NULL). A second publish attempt against the
    // same target raises a real DB error.
    uniqueIndex("editorial_drafts_published_entity_unique").on(table.publishedEntityId),
    index("editorial_drafts_status_idx").on(table.status),
    index("editorial_drafts_content_type_idx").on(table.contentType),
  ]
);

export const editorial_draft_sources = sqliteTable(
  "editorial_draft_sources",
  {
    id: text("id").primaryKey(),
    draftId: text("draft_id")
      .notNull()
      .references(() => editorial_drafts.id, { onDelete: "cascade" }),
    sourceId: text("source_id")
      .notNull()
      .references(() => knowledge_sources.id),
    chunkId: text("chunk_id")
      .notNull()
      .references(() => knowledge_chunks.id),
    rank: integer("rank").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    index("editorial_draft_sources_draft_idx").on(table.draftId),
    index("editorial_draft_sources_chunk_idx").on(table.chunkId),
  ]
);

// ============================================================================
// EDITORIAL AI — PUBLICATION RECORD (Mission 07 §6)
// ----------------------------------------------------------------------------
// Authoritative, draft-owned link between an APPROVED editorial draft and the
// Guide/Field Note it produced. This is the single source of truth for
// "has this draft been published and to which target?", replacing the old
// slug-based relinking heuristic (which could not distinguish a draft's OWN
// retry from an unrelated guide sharing a slug).
//
// Invariants:
//  - One draft -> at most one publication record (UNIQUE draftId).
//  - One finalized target -> at most one publication record (UNIQUE entityId;
//    SQLite permits multiple NULL entityId rows, which is what lets a draft
//    hold an in-flight CREATING reservation without colliding with other
//    drafts' reservations).
//  - An editorial draft is only marked PUBLISHED once its target is verified
//    publicly visible.
// ============================================================================

export const editorial_publications = sqliteTable(
  "editorial_publications",
  {
    id: text("id").primaryKey(),
    // UNIQUE: one publication record per draft (prevents double-publish).
    draftId: text("draft_id").notNull().unique(),
    entityType: text("entity_type").notNull(), // 'guide' | 'field_note'
    // NULL while a publish reservation is in flight (CREATING state);
    // set to the target entity id once finalized (PUBLISHED).
    entityId: text("entity_id"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    // One finalized target per publication record (backstop against two
    // drafts both claiming the same guide/field-note).
    uniqueIndex("editorial_publications_entity_unique").on(table.entityId),
  ]
);

export type EditorialAuditAction =
  | "knowledge_ingested"
  | "knowledge_failed"
  | "draft_generated"
  | "draft_edited"
  | "draft_submitted"
  | "draft_approved"
  | "draft_rejected"
  | "draft_published";

export const editorial_audit_log = sqliteTable(
  "editorial_audit_log",
  {
    id: text("id").primaryKey(),
    actor: text("actor").notNull(), // user id of the admin performing the action
    entityType: text("entity_type").notNull(), // 'knowledge_source' | 'knowledge_chunk' | 'editorial_draft' | 'guide' | 'field_note'
    entityId: text("entity_id").notNull(),
    action: text("action").notNull(), // EditorialAuditAction
    detail: text("detail"), // optional JSON with extra context
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    index("editorial_audit_log_entity_idx").on(table.entityType, table.entityId),
    index("editorial_audit_log_actor_idx").on(table.actor),
  ]
);

export type KnowledgeSource = typeof knowledge_sources.$inferSelect;
export type KnowledgeChunk = typeof knowledge_chunks.$inferSelect;
export type EditorialMemory = typeof editorial_memory.$inferSelect;
export type EditorialDraft = typeof editorial_drafts.$inferSelect;
export type EditorialDraftSource = typeof editorial_draft_sources.$inferSelect;
export type EditorialPublication = typeof editorial_publications.$inferSelect;
export type EditorialAuditLog = typeof editorial_audit_log.$inferSelect;

// ============================================================================
// SCHEDULING DOMAIN (Mission 08.1 — Booking Types, Availability, Slot Holds)
// ----------------------------------------------------------------------------
// Booking types define a service's availability policy: duration, buffers,
// notice/horizon windows, a presentation timezone, confirmation/access/meeting
// policies, and weekly availability windows.
//
// Slots are canonical (deterministic identity). A short-lived "hold" lease
// reserves one canonical slot for a single owning token at a time.
// ============================================================================

export type ConfirmationPolicy = "AUTO_CONFIRM" | "AHMED_APPROVAL" | "REQUEST_ONLY";
export type BookingAccessMode = "FREE" | "PAID_SESSION" | "MANUAL_INVOICE" | "PAYMENT_DISABLED";
export type MeetingMethod = "GOOGLE_MEET" | "EXTERNAL_LINK" | "PHONE" | "IN_PERSON" | "TO_BE_CONFIRMED";
export type SlotHoldStatus = "HELD" | "CONSUMED" | "RELEASED";

export const bookingTypes = sqliteTable(
  "booking_types",
  {
    id: text("id").primaryKey(),
    slug: text("slug").notNull().unique(),
    title: text("title").notNull(),
    description: text("description"),
    durationMinutes: integer("duration_minutes").notNull(),
    bufferBeforeMinutes: integer("buffer_before_minutes").notNull().default(0),
    bufferAfterMinutes: integer("buffer_after_minutes").notNull().default(0),
    minimumNoticeMinutes: integer("minimum_notice_minutes").notNull().default(0),
    bookingHorizonDays: integer("booking_horizon_days").notNull(),
    timezone: text("timezone").notNull(),
    confirmationPolicy: text("confirmation_policy")
      .$type<ConfirmationPolicy>()
      .notNull()
      .default("AUTO_CONFIRM"),
    accessMode: text("access_mode")
      .$type<BookingAccessMode>()
      .notNull()
      .default("FREE"),
    meetingMethod: text("meeting_method")
      .$type<MeetingMethod>()
      .notNull()
      .default("TO_BE_CONFIRMED"),
    attendeeLimit: integer("attendee_limit").notNull().default(1),
    active: integer("active", { mode: "boolean" }).notNull().default(true),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [index("idx_booking_types_active").on(table.active)]
);

export const bookingAvailabilityWindows = sqliteTable(
  "booking_availability_windows",
  {
    id: text("id").primaryKey(),
    bookingTypeId: text("booking_type_id")
      .notNull()
      .references(() => bookingTypes.id, { onDelete: "cascade" }),
    weekday: integer("weekday").notNull(),
    startMinute: integer("start_minute").notNull(),
    endMinute: integer("end_minute").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    index("idx_booking_windows_type").on(table.bookingTypeId),
    uniqueIndex("idx_booking_windows_unique").on(
      table.bookingTypeId,
      table.weekday,
      table.startMinute,
      table.endMinute,
    ),
  ]
);

export const slotHolds = sqliteTable(
  "slot_holds",
  {
    id: text("id").primaryKey(),
    bookingTypeId: text("booking_type_id")
      .notNull()
      .references(() => bookingTypes.id, { onDelete: "cascade" }),
    slotKey: text("slot_key").notNull().unique(),
    startAt: integer("start_at", { mode: "timestamp" }).notNull(),
    endAt: integer("end_at", { mode: "timestamp" }).notNull(),
    ownerToken: text("owner_token").notNull(),
    /**
     * Server-issued idempotency identity for the logical booking attempt that
     * owns the lease. Nullable for backward compatibility with holds created
     * before this column existed — those are treated as unique attempts.
     */
    acquisitionKey: text("acquisition_key"),
    status: text("status").$type<SlotHoldStatus>().notNull().default("HELD"),
    expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
    consumedAt: integer("consumed_at", { mode: "timestamp" }),
    releasedAt: integer("released_at", { mode: "timestamp" }),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    index("idx_slot_holds_booking_type").on(table.bookingTypeId),
    index("idx_slot_holds_expires_at").on(table.expiresAt),
    index("idx_slot_holds_owner").on(table.ownerToken),
  ]
);

export type BookingType = typeof bookingTypes.$inferSelect;
export type BookingAvailabilityWindow = typeof bookingAvailabilityWindows.$inferSelect;
export type SlotHold = typeof slotHolds.$inferSelect;

// ============================================================================
// BOOKING LIFECYCLE DOMAIN (Mission 08.2)
// ----------------------------------------------------------------------------
// A booking is bound to one generation of a slot-hold lease via the pair
// (holdId, holdAcquisitionKey). slot_holds rows are reclaimed in place, so
// holdId alone is not a durable ownership identity.
//
// version is a CAS token for server-authoritative transitions. booking_history
// is append-only business audit; reschedules preserve the previous slot in
// history rather than silently erasing it.
// ============================================================================

export type BookingStatus =
  | "REQUESTED"
  | "PENDING_APPROVAL"
  | "CONFIRMED"
  | "COMPLETED"
  | "CANCELLED"
  | "DECLINED";

export type BookingHistoryAction =
  | "REQUESTED"
  | "AUTO_CONFIRMED"
  | "APPROVED"
  | "CONFIRMED"
  | "DECLINED"
  | "CANCELLED"
  | "COMPLETED"
  | "RESCHEDULED";

export const bookings = sqliteTable(
  "bookings",
  {
    id: text("id").primaryKey(),
    bookingTypeId: text("booking_type_id")
      .notNull()
      .references(() => bookingTypes.id),
    holdId: text("hold_id")
      .notNull()
      .references(() => slotHolds.id),
    holdAcquisitionKey: text("hold_acquisition_key").notNull(),
    requestKey: text("request_key").notNull().unique(),
    requesterName: text("requester_name").notNull(),
    requesterEmail: text("requester_email").notNull(),
    requesterPhone: text("requester_phone"),
    notes: text("notes"),
    slotKey: text("slot_key").notNull(),
    startAt: integer("start_at", { mode: "timestamp" }).notNull(),
    endAt: integer("end_at", { mode: "timestamp" }).notNull(),
    timezone: text("timezone").notNull(),
    status: text("status").$type<BookingStatus>().notNull().default("REQUESTED"),
    version: integer("version").notNull().default(1),
    transitionKey: text("transition_key"),
    approvedBy: text("approved_by"),
    approvedAt: integer("approved_at", { mode: "timestamp" }),
    confirmedAt: integer("confirmed_at", { mode: "timestamp" }),
    completedAt: integer("completed_at", { mode: "timestamp" }),
    cancelledBy: text("cancelled_by"),
    cancelledAt: integer("cancelled_at", { mode: "timestamp" }),
    declinedBy: text("declined_by"),
    declinedAt: integer("declined_at", { mode: "timestamp" }),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    uniqueIndex("bookings_hold_generation_unique").on(
      table.holdId,
      table.holdAcquisitionKey,
    ),
    index("bookings_booking_type_idx").on(table.bookingTypeId),
    index("bookings_status_idx").on(table.status),
    index("bookings_start_at_idx").on(table.startAt),
    index("bookings_requester_email_idx").on(table.requesterEmail),
  ]
);

export const bookingHistory = sqliteTable(
  "booking_history",
  {
    id: text("id").primaryKey(),
    bookingId: text("booking_id")
      .notNull()
      .references(() => bookings.id),
    action: text("action").$type<BookingHistoryAction>().notNull(),
    fromStatus: text("from_status").$type<BookingStatus>(),
    toStatus: text("to_status").$type<BookingStatus>().notNull(),
    actorId: text("actor_id"),
    detail: text("detail"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    index("booking_history_booking_idx").on(table.bookingId),
    index("booking_history_created_at_idx").on(table.createdAt),
    // Created by migration 0018 (business-event reconciliation).
    index("booking_history_action_created_idx").on(table.action, table.createdAt),
  ]
);

export type Booking = typeof bookings.$inferSelect;
export type BookingHistory = typeof bookingHistory.$inferSelect;

// ============================================================================
// OFFER / ACCESS DOMAIN (Mission 08.3)
// ----------------------------------------------------------------------------
// Offer is the commercial/public presentation layer. It may point to a course
// or booking type, while learner entitlement and booking state remain owned by
// their respective domains. Existing Mission 06 course.accessMode remains a
// compatibility fallback until a course receives its first linked Offer.
//
// One course or booking type has at most one primary Offer in this slice.
// SQLite allows multiple NULL values in these unique indexes, so standalone
// PRODUCT offers remain unrestricted.
// ============================================================================

export type OfferKind = "COURSE" | "COACHING" | "WORKSHOP" | "PRODUCT";
export type OfferAccessMode =
  | "FREE"
  | "PAID_ONE_TIME"
  | "PAID_SESSION"
  | "MANUAL_INVOICE"
  | "PAYMENT_DISABLED"
  | "COMING_SOON";

export const offers = sqliteTable(
  "offers",
  {
    id: text("id").primaryKey(),
    kind: text("kind").$type<OfferKind>().notNull(),
    courseId: text("course_id").references(() => courses.id),
    bookingTypeId: text("booking_type_id").references(() => bookingTypes.id),
    title: text("title").notNull(),
    slug: text("slug").notNull().unique(),
    accessMode: text("access_mode").$type<OfferAccessMode>().notNull(),
    currency: text("currency"),
    amountMinor: integer("amount_minor"),
    alternativeCtaLabel: text("alternative_cta_label"),
    alternativeCtaUrl: text("alternative_cta_url"),
    active: integer("active", { mode: "boolean" }).notNull().default(true),
    // Offer limits: null seatLimit means unlimited places, null closesAt means
    // the offer never closes. Seats taken are derived (enrollments/bookings/
    // holds/orders), never stored, so lowering a limit never revokes access.
    seatLimit: integer("seat_limit"),
    closesAt: integer("closes_at", { mode: "timestamp" }),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    index("offers_kind_idx").on(table.kind),
    index("offers_active_idx").on(table.active),
    uniqueIndex("offers_course_unique").on(table.courseId),
    uniqueIndex("offers_booking_type_unique").on(table.bookingTypeId),
  ],
);

export type Offer = typeof offers.$inferSelect;

// ============================================================================
// ORDER / PAYMENT + DURABLE ORCHESTRATION DOMAIN (Mission 08.5)
// ----------------------------------------------------------------------------
// Orders are Decoded Hiring business truth. Provider ids are metadata only.
// Payment providers may prove PAID/FAILED/etc., but FULFILLED is an internal
// transition owned by Decoded Hiring after durable business effects succeed.
//
// orchestration_effects is a D1-backed outbox/lease queue. Every effect has one
// stable idempotency key reused across retries. orchestration_history is
// append-only audit of enqueue/claim/success/failure/recovery.
// ============================================================================

export type OrderStatus =
  | "PENDING"
  | "REQUIRES_ACTION"
  | "PAID"
  | "FULFILLED"
  | "CANCELLED"
  | "FAILED"
  | "REFUNDED";

export type PaymentState =
  | "PENDING"
  | "REQUIRES_ACTION"
  | "PAID"
  | "CANCELLED"
  | "FAILED"
  | "REFUNDED";

export type OrderHistorySource = "SYSTEM" | "ADMIN" | "PAYMENT_CALLBACK" | "PAYMENT_WEBHOOK";

export const orders = sqliteTable(
  "orders",
  {
    id: text("id").primaryKey(),
    offerId: text("offer_id")
      .notNull()
      .references(() => offers.id),
    offerKind: text("offer_kind").$type<OfferKind>().notNull(),
    accessMode: text("access_mode").$type<OfferAccessMode>().notNull(),
    courseId: text("course_id").references(() => courses.id),
    bookingTypeId: text("booking_type_id").references(() => bookingTypes.id),
    bookingId: text("booking_id").references(() => bookings.id),
    userId: text("user_id").references(() => users.id),
    requestKey: text("request_key").notNull().unique(),
    customerEmail: text("customer_email").notNull(),
    quantity: integer("quantity").notNull().default(1),
    amountMinor: integer("amount_minor"),
    currency: text("currency"),
    status: text("status").$type<OrderStatus>().notNull().default("PENDING"),
    version: integer("version").notNull().default(1),
    transitionKey: text("transition_key"),
    providerCheckoutId: text("provider_checkout_id"),
    providerPaymentId: text("provider_payment_id"),
    paidAt: integer("paid_at", { mode: "timestamp" }),
    fulfilledAt: integer("fulfilled_at", { mode: "timestamp" }),
    cancelledAt: integer("cancelled_at", { mode: "timestamp" }),
    failedAt: integer("failed_at", { mode: "timestamp" }),
    refundedAt: integer("refunded_at", { mode: "timestamp" }),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    index("orders_offer_idx").on(table.offerId),
    index("orders_course_idx").on(table.courseId),
    index("orders_booking_type_idx").on(table.bookingTypeId),
    index("orders_booking_idx").on(table.bookingId),
    index("orders_user_idx").on(table.userId),
    index("orders_status_idx").on(table.status),
    index("orders_customer_email_idx").on(table.customerEmail),
  ],
);

export const orderHistory = sqliteTable(
  "order_history",
  {
    id: text("id").primaryKey(),
    orderId: text("order_id")
      .notNull()
      .references(() => orders.id),
    fromStatus: text("from_status").$type<OrderStatus>(),
    toStatus: text("to_status").$type<OrderStatus>().notNull(),
    source: text("source").$type<OrderHistorySource>().notNull(),
    actorId: text("actor_id"),
    detail: text("detail"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    index("order_history_order_idx").on(table.orderId),
    index("order_history_created_idx").on(table.createdAt),
    // Created by migration 0018 (business-event reconciliation).
    index("order_history_status_created_idx").on(table.toStatus, table.createdAt),
  ],
);

export const paymentEvents = sqliteTable(
  "payment_events",
  {
    id: text("id").primaryKey(),
    orderId: text("order_id")
      .notNull()
      .references(() => orders.id),
    callbackKey: text("callback_key").notNull().unique(),
    source: text("source").$type<"CALLBACK" | "WEBHOOK">().notNull(),
    provider: text("provider"),
    providerEventId: text("provider_event_id"),
    providerCheckoutId: text("provider_checkout_id"),
    providerPaymentId: text("provider_payment_id"),
    state: text("state").$type<PaymentState>().notNull(),
    amountMinor: integer("amount_minor"),
    currency: text("currency"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    index("payment_events_order_idx").on(table.orderId),
    uniqueIndex("payment_events_provider_event_unique").on(
      table.provider,
      table.providerEventId,
    ),
  ],
);

export type OrchestrationSubjectType = "ORDER" | "BOOKING";
export type OrchestrationProviderKind =
  | "internal"
  | "payment"
  | "calendar"
  | "mailbox"
  | "meeting";
export type OrchestrationEffectType =
  | "PAYMENT_CHECKOUT_CREATE"
  | "ORDER_FULFILL"
  | "ORDER_REFUND_RECONCILE"
  | "CALENDAR_CREATE"
  | "CALENDAR_UPDATE"
  | "CALENDAR_CANCEL"
  | "MAIL_CONFIRMATION"
  | "MAIL_RESCHEDULE"
  | "MAIL_CANCELLATION"
  | "MAIL_REMINDER";
export type OrchestrationEffectStatus =
  | "PENDING"
  | "PROCESSING"
  | "SUCCEEDED"
  | "RETRYABLE_FAILURE"
  | "BLOCKED"
  | "TERMINAL_FAILURE";
export type OrchestrationHistoryAction =
  | "ENQUEUED"
  | "CLAIMED"
  | "SUCCEEDED"
  | "RETRYABLE_FAILURE"
  | "BLOCKED"
  | "TERMINAL_FAILURE"
  | "LEASE_RECOVERED"
  | "RESET";

export const orchestrationEffects = sqliteTable(
  "orchestration_effects",
  {
    id: text("id").primaryKey(),
    subjectType: text("subject_type").$type<OrchestrationSubjectType>().notNull(),
    subjectId: text("subject_id").notNull(),
    effectType: text("effect_type").$type<OrchestrationEffectType>().notNull(),
    providerKind: text("provider_kind").$type<OrchestrationProviderKind>().notNull(),
    idempotencyKey: text("idempotency_key").notNull().unique(),
    dependsOnEffectId: text("depends_on_effect_id"),
    payload: text("payload").notNull(),
    status: text("status").$type<OrchestrationEffectStatus>().notNull().default("PENDING"),
    attemptCount: integer("attempt_count").notNull().default(0),
    claimToken: text("claim_token"),
    transitionKey: text("transition_key"),
    leaseExpiresAt: integer("lease_expires_at", { mode: "timestamp" }),
    nextAttemptAt: integer("next_attempt_at", { mode: "timestamp" }),
    providerRef: text("provider_ref"),
    lastErrorCode: text("last_error_code"),
    lastErrorMessage: text("last_error_message"),
    lastAttemptAt: integer("last_attempt_at", { mode: "timestamp" }),
    succeededAt: integer("succeeded_at", { mode: "timestamp" }),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    index("orchestration_effects_subject_idx").on(table.subjectType, table.subjectId),
    index("orchestration_effects_status_idx").on(table.status),
    index("orchestration_effects_dependency_idx").on(table.dependsOnEffectId),
    index("orchestration_effects_next_attempt_idx").on(table.nextAttemptAt),
  ],
);

export const orchestrationHistory = sqliteTable(
  "orchestration_history",
  {
    id: text("id").primaryKey(),
    effectId: text("effect_id")
      .notNull()
      .references(() => orchestrationEffects.id),
    action: text("action").$type<OrchestrationHistoryAction>().notNull(),
    fromStatus: text("from_status").$type<OrchestrationEffectStatus>(),
    toStatus: text("to_status").$type<OrchestrationEffectStatus>().notNull(),
    detail: text("detail"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    index("orchestration_history_effect_idx").on(table.effectId),
    index("orchestration_history_created_idx").on(table.createdAt),
  ],
);

export type Order = typeof orders.$inferSelect;
export type OrderHistory = typeof orderHistory.$inferSelect;
export type PaymentEvent = typeof paymentEvents.$inferSelect;
export type OrchestrationEffect = typeof orchestrationEffects.$inferSelect;
export type OrchestrationHistory = typeof orchestrationHistory.$inferSelect;

// ============================================================================
// SLUG REDIRECTS
// ----------------------------------------------------------------------------
// Old slug of a once-published Guide / Field Note / Course / Lesson -> entity_id.
// The destination is resolved at request time, so A -> B -> C lands on C.
// scope = course id for lessons, "" otherwise. A live entity taking a slug
// deletes the redirect row for it (live entity wins).
// ============================================================================

export type SlugRedirectEntityType = "guide" | "field_note" | "course" | "lesson" | "page";

export const slugRedirects = sqliteTable(
  "slug_redirects",
  {
    id: text("id").primaryKey(),
    entityType: text("entity_type").$type<SlugRedirectEntityType>().notNull(),
    scope: text("scope").notNull().default(""),
    oldSlug: text("old_slug").notNull(),
    entityId: text("entity_id").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    uniqueIndex("slug_redirects_lookup_unique").on(table.entityType, table.scope, table.oldSlug),
    index("slug_redirects_entity_idx").on(table.entityType, table.entityId),
  ]
);

// ============================================================================
// ADMIN AUDIT LOG (threat-model G4)
// ----------------------------------------------------------------------------
// Uniform, append-only trail of admin mutations across Guides, Field Notes,
// Courses, Lessons, media, Offers and Booking Types. `details` is a small JSON
// object (old/new slug, status change...) and never holds secrets or PII.
// `actor_id` is a plain text user id (no FK) so the trail outlives the user.
// The editorial AI audit stays in `editorial_audit_log`.
// ============================================================================

export const adminAuditLog = sqliteTable(
  "admin_audit_log",
  {
    id: text("id").primaryKey(),
    actorId: text("actor_id").notNull(),
    action: text("action").notNull(), // e.g. "guide.publish"
    entityType: text("entity_type").notNull(), // e.g. "guide"
    entityId: text("entity_id").notNull(),
    details: text("details"), // small JSON object, nullable
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    // Tamper-evident hash chain (audit hardening): prev_hash is the row_hash
    // of the previously appended row ("GENESIS" for the first chained row);
    // row_hash = SHA-256(prev_hash || canonical JSON of the immutable
    // fields). Rows written before the cutover keep NULL hashes and form the
    // genesis segment — verification skips their hashes but still reports
    // them. The UNIQUE index on prev_hash is the concurrency backstop: two
    // concurrent appends that read the same tip collide here, so the loser's
    // whole batch rolls back and retries with a fresh tip instead of
    // silently forking the chain. SQLite allows multiple NULLs in a UNIQUE
    // index, so genesis rows coexist.
    prevHash: text("prev_hash"),
    rowHash: text("row_hash"),
  },
  (table) => [
    index("admin_audit_log_entity_idx").on(table.entityType, table.entityId),
    index("admin_audit_log_created_idx").on(table.createdAt),
    uniqueIndex("admin_audit_log_prev_hash_unique").on(table.prevHash),
  ]
);

export type AdminAuditLogRow = typeof adminAuditLog.$inferSelect;

// ============================================================================
// BUSINESS EVENT LEDGER (Mission 08.8, src/features/analytics)
// ----------------------------------------------------------------------------
// First-party observability projection; business truth stays in bookings,
// orders and their *_history tables. The table was created by hand-written
// migration 0018; this definition mirrors it exactly. occurred_at gets a
// standalone index in 0023 to serve retention pruning.
// ============================================================================

export const businessEvents = sqliteTable(
  "business_events",
  {
    id: text("id").primaryKey(),
    dedupeKey: text("dedupe_key").notNull(),
    eventName: text("event_name").notNull(),
    subjectType: text("subject_type"),
    subjectId: text("subject_id"),
    offerId: text("offer_id"),
    bookingTypeId: text("booking_type_id"),
    bookingId: text("booking_id"),
    orderId: text("order_id"),
    route: text("route"),
    surface: text("surface"),
    metadata: text("metadata").notNull().default("{}"),
    occurredAt: integer("occurred_at").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("business_events_dedupe_unique").on(table.dedupeKey),
    index("business_events_name_occurred_idx").on(table.eventName, table.occurredAt),
    index("business_events_booking_idx").on(table.bookingId),
    index("business_events_order_idx").on(table.orderId),
    index("business_events_offer_idx").on(table.offerId),
    // Serves retention pruning (ordered range scan on occurred_at); 0023.
    index("business_events_occurred_idx").on(table.occurredAt),
  ],
);

export type BusinessEventRow = typeof businessEvents.$inferSelect;

// ============================================================================
// TRANSACTIONAL EMAIL OUTBOX (Batch G)
// ----------------------------------------------------------------------------
// Durable D1-backed queue for the five transactional emails. Rows are queued
// during requests (cheap indexed inserts) and sent by drainOutbox from
// waitUntil continuations and the 5-minute cron backstop — sending never
// blocks a user's request. Once a row reaches sent/failed/expired its bodies
// are cleared so reset/verification links never sit in the database.
// dedupeKey (UNIQUE) prevents duplicate welcome/completion/left events.
// ============================================================================

export type EmailOutboxKind =
  | "password_reset"
  | "email_verification"
  | "enrollment_welcome"
  | "course_completed"
  | "course_left"
  | "course_restarted"
  | "lesson_unlocked"
  | "nudge_completed"
  | "nudge_inactive"
  | "nudge_quiz_failed"
  | "question_answered";

export type EmailOutboxStatus = "pending" | "sending" | "sent" | "failed" | "expired";

export const emailOutbox = sqliteTable(
  "email_outbox",
  {
    id: text("id").primaryKey(),
    kind: text("kind").$type<EmailOutboxKind>().notNull(),
    toAddress: text("to_address").notNull(),
    subject: text("subject").notNull(),
    textBody: text("text_body").notNull(),
    htmlBody: text("html_body"),
    status: text("status").$type<EmailOutboxStatus>().notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: integer("next_attempt_at", { mode: "timestamp" }).notNull(),
    leaseUntil: integer("lease_until", { mode: "timestamp" }),
    lastError: text("last_error"),
    expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
    dedupeKey: text("dedupe_key").unique(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    sentAt: integer("sent_at", { mode: "timestamp" }),
  },
  (table) => [
    index("email_outbox_status_next_idx").on(table.status, table.nextAttemptAt),
    index("email_outbox_sent_idx").on(table.sentAt),
  ]
);

export type EmailOutboxRow = typeof emailOutbox.$inferSelect;

// ============================================================================
// PEOPLE DOMAIN (Batch I — Studio person profiles + quiz-answer tags)
// ----------------------------------------------------------------------------
// learner_tags: sticky labels on a person. Quizzes set them automatically
// (source 'quiz', with the originating quiz id for provenance); admins set
// them by hand (source 'admin'). UNIQUE (user_id, tag) makes quiz
// re-submissions idempotent and lets an admin tag win over a later quiz tag
// (INSERT ... ON CONFLICT DO NOTHING preserves the first writer).
// admin_person_notes: one private admin note per person. Body length is
// validated in the service (max 5000). Lesson notes stay owner-only and are
// never read here.
// ============================================================================

export type LearnerTagSource = "quiz" | "admin";

export const learnerTags = sqliteTable(
  "learner_tags",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tag: text("tag").notNull(),
    source: text("source").$type<LearnerTagSource>().notNull(),
    sourceQuizId: text("source_quiz_id"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    uniqueIndex("learner_tags_user_tag_unique").on(table.userId, table.tag),
    index("learner_tags_tag_user_idx").on(table.tag, table.userId),
  ],
);

export const adminPersonNotes = sqliteTable("admin_person_notes", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  body: text("body").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  updatedBy: text("updated_by").notNull(),
});

export type LearnerTag = typeof learnerTags.$inferSelect;
export type AdminPersonNote = typeof adminPersonNotes.$inferSelect;

// ============================================================================
// LEARNER EMAIL PREFERENCES (Batch J — course nudge opt-out)
// ----------------------------------------------------------------------------
// One row per learner. Absent row = default opted IN (course_nudges true).
// Unsubscribe (`/email/unsubscribe`) upserts course_nudges=false without
// sign-in via an HMAC token; the learner settings toggle (when present)
// flips it back. Unlock + nudge automations skip opted-out users.
// ============================================================================

export const emailPreferences = sqliteTable("email_preferences", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  courseNudges: integer("course_nudges", { mode: "boolean" }).notNull().default(true),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

export type EmailPreferences = typeof emailPreferences.$inferSelect;

// ============================================================================
// INDEXNOW QUEUE (search-engine ping on public content changes)
// ----------------------------------------------------------------------------
// Durable D1-backed queue of absolute canonical URLs to notify via IndexNow
// (https://www.indexnow.org/documentation). Requests only enqueue rows (cheap
// INSERT ... ON CONFLICT DO NOTHING keyed on the url primary key, so repeat
// publishes dedupe); the 5-minute cron backstop POSTs them in one batch and
// deletes what the endpoint accepts. `attempts` counts failed drain tries so
// poison rows are dropped after INDEXNOW_MAX_ATTEMPTS instead of retried
// forever. Never holds secrets: rows are public canonical URLs only.
// ============================================================================

export const indexnowQueue = sqliteTable(
  "indexnow_queue",
  {
    url: text("url").primaryKey(),
    attempts: integer("attempts").notNull().default(0),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    // Drain reads oldest-first in bounded batches (Workers Free 10 ms CPU).
    index("indexnow_queue_created_at_idx").on(table.createdAt),
  ],
);

export type IndexNowQueueRow = typeof indexnowQueue.$inferSelect;
