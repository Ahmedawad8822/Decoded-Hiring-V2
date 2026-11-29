import type { D1Database, D1PreparedStatement } from "@cloudflare/workers-types";
import { desc, eq, inArray, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { adminAuditLog, getDb, users, type AdminAuditLogRow, type Database } from "@/lib/db";
import { isUniqueConstraintError } from "@/lib/db/sqlite-errors";

// ============================================================================
// ADMIN AUDIT TRAIL (threat-model G4)
//
// WRITE STRATEGY: every admin mutation is performed by a feature service that
// does not know who the actor is (the session is resolved in the server
// action / route handler by `requireAdmin()`). High-risk mutations take the
// actor (or a full audit input) as an optional parameter and put the audit
// insert in the SAME `db.batch([...])` as the mutation via
// `batchWithChainedAudit`, so a mutation cannot land without its audit row.
// Lower-risk mutations keep the best-effort post-commit `recordAdminAudit`
// (awaited; logged, never thrown).
//
// TAMPER EVIDENCE: each row carries prev_hash (the row_hash of the previously
// appended row, "GENESIS" for the first chained row) and row_hash =
// SHA-256(prev_hash || canonical JSON of the immutable fields). Rows written
// before the cutover keep NULL hashes and form the genesis segment, which
// verification skips but still counts.
//
// CONCURRENCY: D1 cannot compute SHA-256 server-side, so the tip is read in
// JS immediately before the batch is assembled. The UNIQUE index on prev_hash
// is the linearisation backstop: two appends that read the same tip collide
// there, the loser's whole batch rolls back, and `batchWithChainedAudit`
// retries once with a fresh tip instead of silently forking the chain. This
// is optimistic single-writer behaviour without a lock row.
//
// RETENTION: rows older than AUDIT_RETENTION_DAYS are pruned in small batches
// by the 5-minute cron. Each prune appends a chained checkpoint row
// (action "audit.checkpoint", actor "system") recording the newest pruned
// row's hash, so verification can anchor the oldest surviving row.
// Checkpoint rows are never pruned.
// ============================================================================

export const AUDIT_ENTITY_TYPES = [
  "guide",
  "field_note",
  "page",
  "course",
  "certificate",
  "course_section",
  "lesson",
  "lesson_quiz",
  "lesson_resource",
  "media",
  "landing_page",
  "offer",
  "booking_type",
  "availability_window",
  "booking",
  "lead",
  "person",
  "lesson_question",
  "audit",
  "security",
] as const;

export type AuditEntityType = (typeof AUDIT_ENTITY_TYPES)[number];

export type AdminAuditInput = {
  actorId: string;
  /** "<entity>.<verb>", e.g. "guide.publish". */
  action: string;
  entityType: AuditEntityType;
  entityId: string;
  /** Small, flat, non-sensitive facts (old/new slug, status change). */
  details?: Record<string, string | number | boolean | null | undefined>;
  /**
   * Override the row timestamp (default: now). Only used by retention tests
   * to write old-but-valid chained rows; production callers omit it so the
   * timestamp always reflects the actual append.
   */
  createdAt?: Date;
};

/** Retention window for the audit trail. Pruned by the 5-minute cron. */
export const AUDIT_RETENTION_DAYS = 400;
/** Upper bound on audit rows pruned per cron run (Workers Free 10 ms CPU budget). */
export const AUDIT_PRUNE_BATCH_LIMIT = 50;
/** prev_hash value for the first chained row (no predecessor hash exists). */
export const GENESIS_PREV_HASH = "GENESIS";

/**
 * D1 stores timestamps with second precision (milliseconds are lost on the
 * round trip). Floor write-time stamps to whole seconds BEFORE hashing so
 * the stored row always recomputes to its stored hash.
 */
function floorToSeconds(date: Date): Date {
  return new Date(Math.floor(date.getTime() / 1000) * 1000);
}
/** Checkpoint action recorded on every retention prune. Exempt from pruning. */
export const AUDIT_CHECKPOINT_ACTION = "audit.checkpoint";

const MAX_DETAILS_LENGTH = 1000;

function serializeDetails(details: AdminAuditInput["details"]): string | null {
  if (!details) return null;
  const clean: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(details)) {
    if (v === undefined) continue;
    clean[k] = typeof v === "string" ? v.slice(0, 200) : v;
  }
  if (Object.keys(clean).length === 0) return null;
  const json = JSON.stringify(clean);
  return json.length > MAX_DETAILS_LENGTH ? json.slice(0, MAX_DETAILS_LENGTH) : json;
}

/**
 * Canonical JSON of a row's immutable fields. The array shape fixes key
 * order, so the same row always hashes the same way at write and verify
 * time. Computed over the STORED details string (post-serialization), which
 * is canonical by construction.
 */
function canonicalAuditJson(row: {
  id: string;
  actorId: string;
  action: string;
  entityType: string;
  entityId: string;
  details: string | null;
  createdAtMs: number;
  prevHash: string;
}): string {
  return JSON.stringify([
    row.id,
    row.actorId,
    row.action,
    row.entityType,
    row.entityId,
    row.details ?? "",
    row.createdAtMs,
    row.prevHash,
  ]);
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Latest chained tip (row_hash of the most recently appended CHAINED row,
 * rowid order). Genesis rows (NULL hash) are skipped: a NULL tip means no
 * chained row exists yet, which is the only case that maps to GENESIS.
 * Mapping a NULL tip to GENESIS while chained rows exist would reuse the
 * first row's prev_hash and collide on the UNIQUE backstop.
 */
async function readAuditTip(db: Database): Promise<string | null> {
  const [tip] = await db
    .select({ rowHash: adminAuditLog.rowHash })
    .from(adminAuditLog)
    .where(sql`${adminAuditLog.rowHash} IS NOT NULL`)
    .orderBy(sql`admin_audit_log.rowid DESC`)
    .limit(1);
  return tip?.rowHash ?? null;
}

function buildRow(input: AdminAuditInput) {
  return {
    id: `aud_${crypto.randomUUID()}`,
    actorId: input.actorId,
    action: input.action,
    entityType: input.entityType,
    entityId: input.entityId,
    details: serializeDetails(input.details),
    createdAt: input.createdAt ?? new Date(),
  };
}

function toChainedValues(base: ReturnType<typeof buildRow>, prevHash: string, rowHash: string) {
  return { ...base, prevHash, rowHash };
}

export type ChainedAuditValues = {
  id: string;
  actorId: string;
  action: string;
  entityType: AuditEntityType;
  entityId: string;
  details: string | null;
  createdAt: Date;
  createdAtMs: number;
  prevHash: string;
  rowHash: string;
};

/**
 * Compute one chained audit row's values (tip read + hashes) against the
 * shared canonical form. Drizzle callers use `buildAdminAuditStatement`;
 * raw-D1 callers (scheduling) bind these values into a conditional
 * INSERT ... SELECT so the row only lands when the guarded transition
 * commits.
 */
export async function computeChainedAuditValues(
  db: Database,
  input: AdminAuditInput,
): Promise<ChainedAuditValues> {
  const base = buildRow(input);
  base.createdAt = floorToSeconds(base.createdAt);
  const prevHash = (await readAuditTip(db)) ?? GENESIS_PREV_HASH;
  const createdAtMs = base.createdAt.getTime();
  const rowHash = await sha256Hex(
    prevHash +
      canonicalAuditJson({
        id: base.id,
        actorId: base.actorId,
        action: base.action,
        entityType: base.entityType,
        entityId: base.entityId,
        details: base.details,
        createdAtMs,
        prevHash,
      }),
  );
  return { ...base, createdAtMs, prevHash, rowHash };
}

/**
 * Un-run chained insert for inclusion in an existing `db.batch([...])`.
 * MUST stay synchronous: Drizzle builders are thenable, so returning one
 * from an `async` function (or awaiting it) would execute the insert
 * immediately instead of batching it. Compute values first with
 * `computeChainedAuditValues`, then pass them here without awaiting the
 * result. The caller MUST run the returned statement in the same batch as
 * the mutation; on a prev_hash UNIQUE collision the whole batch rolls back
 * (see `batchWithChainedAudit` for the retry wrapper).
 */
export function buildAdminAuditStatement(db: Database, values: ChainedAuditValues) {
  return db.insert(adminAuditLog).values(toChainedValues(values, values.prevHash, values.rowHash));
}

/**
 * Conditional chained insert for raw-D1 batches (scheduling, leads): the
 * audit row is inserted via INSERT ... SELECT with the caller's guard, so it
 * only lands when the guarded transition actually committed — a lost
 * optimistic-concurrency race writes neither the mutation nor the audit row.
 * Values share the canonical form with the Drizzle path above, so
 * verification cannot tell them apart.
 */
export async function buildConditionalAuditInsert(
  d1: D1Database,
  db: Database,
  input: AdminAuditInput,
  guard: { sql: string; params: unknown[] },
): Promise<D1PreparedStatement> {
  const values = await computeChainedAuditValues(db, input);
  return d1.prepare(
    `INSERT INTO admin_audit_log
       (id, actor_id, action, entity_type, entity_id, details, created_at, prev_hash, row_hash)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
     WHERE ${guard.sql}`,
  ).bind(
    values.id,
    values.actorId,
    values.action,
    values.entityType,
    values.entityId,
    values.details,
    // Raw D1 binds bypass Drizzle's timestamp mapping (seconds): the column
    // stores whole seconds, so bind whole seconds to match what a read-back
    // recomputes (createdAtMs is already floored; this only changes units).
    Math.floor(values.createdAtMs / 1000),
    values.prevHash,
    values.rowHash,
    ...guard.params,
  );
}

/** True when a batch failed on the audit chain's UNIQUE(prev_hash) backstop. */
export function isAuditChainConflict(error: unknown): boolean {
  const message = (error as { message?: unknown })?.message;
  const cause = (error as { cause?: unknown })?.cause;
  const causeMessage = (cause as { message?: unknown } | undefined)?.message;
  const haystack = `${typeof message === "string" ? message : ""} ${typeof causeMessage === "string" ? causeMessage : ""}`;
  return haystack.includes("prev_hash");
}

/**
 * Run mutation statements plus the chained audit insert as ONE D1 batch. On
 * an audit-chain collision (a concurrent append read the same tip) the batch
 * is retried (up to 3 times) with a fresh tip; any other failure propagates unchanged
 * and nothing is committed — the mutation never lands without its audit row.
 */
export async function batchWithChainedAudit(
  db: Database,
  statements: [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]],
  input: AdminAuditInput,
  opts?: { retries?: number },
): Promise<void> {
  const retries = opts?.retries ?? 3;
  let attempt = 0;
  for (;;) {
    const values = await computeChainedAuditValues(db, input);
    const auditStatement = buildAdminAuditStatement(db, values);
    try {
      await db.batch([...statements, auditStatement]);
      return;
    } catch (error: unknown) {
      const chainConflict = isAuditChainConflict(error) || isUniqueConstraintError(error);
      if (chainConflict && attempt < retries) {
        attempt += 1;
        continue;
      }
      throw error;
    }
  }
}

/**
 * Record an admin audit row. Never throws: on failure it logs and returns
 * false so a committed mutation is not reported as failed. Chained like the
 * batched path; concurrent-append collisions are retried before giving up.
 */
export async function recordAdminAudit(input: AdminAuditInput): Promise<boolean> {
  try {
    const db = await getDb();
    // A concurrent append can take the same tip; retry with a fresh one so
    // the row is not dropped.
    for (let attempt = 0; ; attempt += 1) {
      const values = await computeChainedAuditValues(db, input);
      try {
        await db.batch([buildAdminAuditStatement(db, values) as BatchItem<"sqlite">]);
        return true;
      } catch (error) {
        if (attempt < 4 && isAuditChainConflict(error)) continue;
        throw error;
      }
    }
  } catch (error) {
    console.error("admin_audit_write_failed", {
      action: input.action,
      entityType: input.entityType,
      entityId: input.entityId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/** Actor id from a session-like value (the commerce guard returns `unknown`). */
export function actorIdFromSession(session: unknown): string | null {
  const id = (session as { user?: { id?: unknown } } | null | undefined)?.user?.id;
  return typeof id === "string" && id ? id : null;
}

export const AUDIT_PAGE_SIZE = 25;

export type AdminAuditEntry = AdminAuditLogRow & { actorEmail: string | null };

export async function listAdminAudit(opts: {
  entityType?: string | null;
  page?: number;
  pageSize?: number;
}): Promise<{ entries: AdminAuditEntry[]; total: number; page: number; pageCount: number }> {
  const db = await getDb();
  const pageSize = opts.pageSize ?? AUDIT_PAGE_SIZE;
  const entityType =
    opts.entityType && (AUDIT_ENTITY_TYPES as readonly string[]).includes(opts.entityType)
      ? opts.entityType
      : null;
  const where = entityType ? eq(adminAuditLog.entityType, entityType) : undefined;

  const [{ total }] = await db
    .select({ total: sql<number>`count(*)` })
    .from(adminAuditLog)
    .where(where);
  const pageCount = Math.max(1, Math.ceil(Number(total) / pageSize));
  const page = Math.min(Math.max(1, Math.floor(opts.page ?? 1) || 1), pageCount);

  const rows = await db
    .select({ row: adminAuditLog, actorEmail: users.email })
    .from(adminAuditLog)
    .leftJoin(users, eq(users.id, adminAuditLog.actorId))
    .where(where)
    .orderBy(desc(adminAuditLog.createdAt), desc(adminAuditLog.id))
    .limit(pageSize)
    .offset((page - 1) * pageSize);

  return {
    entries: rows.map((r) => ({ ...r.row, actorEmail: r.actorEmail })),
    total: Number(total),
    page,
    pageCount,
  };
}

/** Rows fetched per verification page (oldest first, insertion order). */
export const AUDIT_VERIFY_PAGE_SIZE = 500;
/** Safety cap on rows walked by one verification (reported via `capped`). */
export const AUDIT_VERIFY_MAX_ROWS = 100_000;

export type AuditChainVerification =
  | { ok: true; checked: number; genesisSkipped: number; capped: boolean }
  | {
      ok: false;
      checked: number;
      genesisSkipped: number;
      capped: boolean;
      brokenRowId: string;
      reason: string;
    };

/**
 * Verify the tamper-evident chain anchored at the OLDEST retained row and
 * walking forward to the newest, paging oldest-first in
 * AUDIT_VERIFY_PAGE_SIZE-row pages. Every chained row's stored row_hash must
 * recompute. Linkage: each chained row's prev_hash must match the previous
 * chained row — except where retention pruning removed rows, in which case
 * prev_hash must match a checkpoint tip recorded by the prune that removed
 * them (a gap with no checkpoint fails). Genesis rows (NULL hashes, written
 * before the cutover) are transparent to linkage and only counted. The
 * oldest chained row must start at GENESIS or at a checkpoint tip. At most
 * `limit` (default AUDIT_VERIFY_MAX_ROWS) oldest rows are walked; when the
 * table holds more, `capped` is true and only that oldest prefix was
 * checked.
 */
export async function verifyAuditChain(opts?: { limit?: number }): Promise<AuditChainVerification> {
  const cap = Math.max(
    1,
    Math.min(
      AUDIT_VERIFY_MAX_ROWS,
      Math.floor(opts?.limit ?? AUDIT_VERIFY_MAX_ROWS) || AUDIT_VERIFY_MAX_ROWS,
    ),
  );
  const db = await getDb();
  const rows: AdminAuditLogRow[] = [];
  for (let offset = 0; rows.length < cap; offset += AUDIT_VERIFY_PAGE_SIZE) {
    const page = await db
      .select()
      .from(adminAuditLog)
      .orderBy(sql`admin_audit_log.rowid ASC`)
      .limit(Math.min(AUDIT_VERIFY_PAGE_SIZE, cap - rows.length))
      .offset(offset);
    rows.push(...page);
    if (page.length < AUDIT_VERIFY_PAGE_SIZE) break;
  }
  let capped = false;
  if (rows.length >= cap) {
    const extra = await db
      .select({ id: adminAuditLog.id })
      .from(adminAuditLog)
      .orderBy(sql`admin_audit_log.rowid ASC`)
      .limit(1)
      .offset(cap);
    capped = extra.length > 0;
  }

  const checkpointTips = new Set<string>();
  for (const row of rows) {
    if (row.action === AUDIT_CHECKPOINT_ACTION && row.details) {
      try {
        const parsed = JSON.parse(row.details) as { tipHash?: unknown };
        if (typeof parsed.tipHash === "string" && parsed.tipHash) checkpointTips.add(parsed.tipHash);
      } catch {
        // Malformed checkpoint details: the row's own hash check still applies.
      }
    }
  }

  // Genesis rows are transparent to linkage: each chained row must link to
  // the nearest preceding CHAINED row (genesis rows carry no hash to link).
  // The oldest chained row must start at GENESIS or at a retention
  // checkpoint tip.
  let genesisSkipped = 0;
  let verified = 0;
  let prevHash: string | null = null;
  for (const row of rows) {
    if (row.rowHash == null || row.prevHash == null) {
      genesisSkipped += 1;
      continue;
    }
    const expected = await sha256Hex(
      row.prevHash +
        canonicalAuditJson({
          id: row.id,
          actorId: row.actorId,
          action: row.action,
          entityType: row.entityType,
          entityId: row.entityId,
          details: row.details,
          createdAtMs: new Date(row.createdAt).getTime(),
          prevHash: row.prevHash,
        }),
    );
    if (expected !== row.rowHash) {
      return {
        ok: false,
        checked: verified,
        genesisSkipped,
        capped,
        brokenRowId: row.id,
        reason: "Row content does not match its stored hash.",
      };
    }
    // Retention removes rows by age, which is not always a rowid prefix
    // (backdated writes, clock skew), so a pruned gap can sit mid-chain. A
    // gap is legitimate exactly when the dangling prev matches a checkpoint
    // tip recorded by the prune that removed those rows. Anything else —
    // a deleted row with no checkpoint — fails here.
    if (!checkpointTips.has(row.prevHash)) {
      if (prevHash == null) {
        if (row.prevHash !== GENESIS_PREV_HASH) {
          return {
            ok: false,
            checked: verified,
            genesisSkipped,
            capped,
            brokenRowId: row.id,
            reason: "Oldest audit row links to neither the genesis nor a retention checkpoint.",
          };
        }
      } else if (row.prevHash !== prevHash) {
        return {
          ok: false,
          checked: verified,
          genesisSkipped,
          capped,
          brokenRowId: row.id,
          reason: "Row does not link to the previous audit row.",
        };
      }
    }
    prevHash = row.rowHash;
    verified += 1;
  }
  return { ok: true, checked: rows.length, genesisSkipped, capped };
}

export type AuditPruneResult = { pruned: number; checkpointId: string | null };

/**
 * Delete audit rows older than AUDIT_RETENTION_DAYS (checkpoint rows
 * exempt), oldest first, bounded per run. Appends a chained checkpoint row
 * recording the newest pruned row's hash so verification stays anchored.
 * The deletes and the checkpoint commit as ONE D1 batch (a single
 * transaction, retried on chain conflicts), so the trail is never left
 * pruned without its checkpoint.
 */
export async function pruneAuditLog(
  now: Date = new Date(),
  limit: number = AUDIT_PRUNE_BATCH_LIMIT,
): Promise<AuditPruneResult> {
  const bounded = Math.max(1, Math.min(100, Math.floor(limit) || AUDIT_PRUNE_BATCH_LIMIT));
  const cutoff = new Date(now.getTime() - AUDIT_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const db = await getDb();
  // created_at is stored as whole seconds (Drizzle timestamp mapping), so
  // the cutoff must be in seconds too — comparing stored seconds against a
  // millisecond cutoff would match every row.
  const cutoffSec = Math.floor(cutoff.getTime() / 1000);
  const candidates = await db
    .select({ id: adminAuditLog.id, rowHash: adminAuditLog.rowHash })
    .from(adminAuditLog)
    .where(
      sql`${adminAuditLog.createdAt} < ${cutoffSec} AND ${adminAuditLog.action} != ${AUDIT_CHECKPOINT_ACTION}`,
    )
    .orderBy(sql`admin_audit_log.rowid ASC`)
    .limit(bounded);
  if (candidates.length === 0) return { pruned: 0, checkpointId: null };

  let tipHash: string = GENESIS_PREV_HASH;
  for (const row of candidates) {
    if (row.rowHash) tipHash = row.rowHash;
  }
  const ids = candidates.map((r) => r.id);

  // Deletes and the checkpoint MUST commit together: they run as ONE D1
  // batch (a single transaction), so a concurrent append that takes the tip
  // first collides on UNIQUE(prev_hash), the whole batch rolls back, and the
  // next attempt re-reads the tip — deletes are never left committed without
  // their checkpoint. Retried up to 3 times on a chain conflict.
  const checkpointId = `aud_${crypto.randomUUID()}`;
  const createdAt = floorToSeconds(new Date());
  const details = JSON.stringify({
    pruned: candidates.length,
    prunedThrough: cutoff.toISOString(),
    tipHash,
  });
  const buildDeletes = () => {
    const statements: BatchItem<"sqlite">[] = [];
    for (let i = 0; i < ids.length; i += 90) {
      statements.push(
        db.delete(adminAuditLog).where(inArray(adminAuditLog.id, ids.slice(i, i + 90))) as BatchItem<"sqlite">,
      );
    }
    return statements;
  };
  for (let attempt = 0; ; attempt += 1) {
    const prevHash = (await readAuditTip(db)) ?? GENESIS_PREV_HASH;
    const rowHash = await sha256Hex(
      prevHash +
        canonicalAuditJson({
          id: checkpointId,
          actorId: "system",
          action: AUDIT_CHECKPOINT_ACTION,
          entityType: "audit",
          entityId: "retention",
          details,
          createdAtMs: createdAt.getTime(),
          prevHash,
        }),
    );
    const checkpointInsert = db.insert(adminAuditLog).values({
      id: checkpointId,
      actorId: "system",
      action: AUDIT_CHECKPOINT_ACTION,
      entityType: "audit",
      entityId: "retention",
      details,
      createdAt,
      prevHash,
      rowHash,
    }) as BatchItem<"sqlite">;
    try {
      // Non-empty at runtime: at least one delete chunk (candidates is
      // non-empty) plus the checkpoint insert.
      const statements = [...buildDeletes(), checkpointInsert] as unknown as [
        BatchItem<"sqlite">,
        ...BatchItem<"sqlite">[],
      ];
      await db.batch(statements);
      return { pruned: candidates.length, checkpointId };
    } catch (error: unknown) {
      if ((isAuditChainConflict(error) || isUniqueConstraintError(error)) && attempt < 3) continue;
      throw error;
    }
  }
}
