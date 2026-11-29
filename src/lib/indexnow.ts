// ============================================================================
// INDEXNOW PINGS ON PUBLIC CONTENT CHANGES
// ----------------------------------------------------------------------------
// When public content changes (publish, edit, unpublish, trash, permanent
// delete), search engines should re-crawl the affected URLs quickly. IndexNow
// (https://www.indexnow.org/documentation) is a single POST per batch — but
// the POST must never run inside a user's request: Studio actions only append
// rows to the durable `indexnow_queue` D1 table (cheap indexed inserts, URL
// primary key so repeat publishes dedupe), and the 5-minute cron backstop
// (`/api/cron/indexnow-drain`, wired from worker.ts `scheduled()`) sends one
// batch per run and deletes what the endpoint accepts.
//
// Key provisioning: `INDEXNOW_KEY` is 8-128 hex chars. The key file is served
// at `/<key>.txt` (see `src/app/api/indexnow-key/[key]/route.ts` plus the
// rewrite in `next.config.ts`). When the key is unset or invalid, every entry
// point below is a silent no-op so local dev and tests never ping anything.
//
// Cost: queue inserts are chunked to stay within the D1 100-bound-parameters
// limit; the drain sends at most INDEXNOW_BATCH_LIMIT URLs per cron run and
// reads oldest-first off the created_at index (Workers Free 10 ms CPU).
// ============================================================================

import { asc, inArray, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { getDb, indexnowQueue } from "./db";
import { getSiteUrl } from "./seo";

export const INDEXNOW_ENDPOINT = "https://api.indexnow.org/indexnow";

/** Max URLs per IndexNow call (the protocol allows 10,000; we send at most 100). */
export const INDEXNOW_BATCH_LIMIT = 100;

/** Failed drain attempts before a queued URL is dropped. */
export const INDEXNOW_MAX_ATTEMPTS = 5;

// D1 allows at most 100 bound parameters per statement; one queued row binds
// three (url, attempts, created_at).
const QUEUE_INSERT_CHUNK_SIZE = 25;

/** Path prefixes that are never public-indexable (mirror robots.ts). */
const EXCLUDED_PATH_PREFIXES = [
  "/admin",
  "/learn",
  "/preview",
  "/api",
  "/login",
  "/signup",
  "/forgot-password",
  "/reset-password",
  "/email-verified",
  "/review",
  "/prototypes",
];

/**
 * The configured IndexNow key, or null when unset/invalid. Validation (8-128
 * hex chars) runs on every read so tests can swap `process.env.INDEXNOW_KEY`
 * without a restart and a misconfigured value fails closed to a no-op.
 */
export function getIndexNowKey(): string | null {
  const raw = (process.env.INDEXNOW_KEY ?? "").trim();
  if (!/^[0-9a-fA-F]{8,128}$/.test(raw)) return null;
  return raw;
}

/** Absolute URL of the key file search engines fetch to verify ownership. */
export function getIndexNowKeyLocation(): string | null {
  const key = getIndexNowKey();
  if (!key) return null;
  return new URL(`/${key}.txt`, getSiteUrl()).toString();
}

/**
 * True when the pathname is a crawlable public surface. Rejects the private
 * Studio/classroom/API/preview prefixes (robots disallows them too). Callers
 * gate drafts, noindex rows and off-schedule campaigns on the row itself —
 * this only sees the path.
 */
export function isIndexablePublicPath(pathname: string): boolean {
  if (!pathname.startsWith("/")) return false;
  for (const prefix of EXCLUDED_PATH_PREFIXES) {
    if (pathname === prefix || pathname.startsWith(`${prefix}/`)) return false;
  }
  return true;
}

/**
 * Normalize candidate URLs to absolute canonical URLs, keeping only http(s)
 * URLs on the canonical host with an indexable path and no query/fragment.
 * Anything else (admin/learn/api links, external hosts, drafts-by-URL) is
 * dropped. Pure — safe to unit test without a database.
 */
export function filterIndexNowUrls(urls: string[]): string[] {
  let origin: URL;
  try {
    origin = getSiteUrl();
  } catch {
    return [];
  }
  const kept: string[] = [];
  const seen = new Set<string>();
  for (const candidate of urls) {
    if (typeof candidate !== "string") continue;
    const trimmed = candidate.trim();
    if (!trimmed || trimmed.length > 2000 || seen.has(trimmed)) continue;
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      continue;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
    if (parsed.host !== origin.host) continue;
    if (parsed.search !== "" || parsed.hash !== "") continue;
    if (!isIndexablePublicPath(parsed.pathname)) continue;
    // Canonical form uses the site's configured protocol (https in
    // production) so http/https variants of one page dedupe.
    parsed.protocol = origin.protocol;
    const normalized = parsed.toString();
    if (!seen.has(normalized)) {
      seen.add(normalized);
      kept.push(normalized);
    }
  }
  return kept;
}

/** Build absolute canonical URLs from site-relative paths ("/guides/<slug>"). */
export function absolutePublicUrls(paths: string[]): string[] {
  let origin: URL;
  try {
    origin = getSiteUrl();
  } catch {
    return [];
  }
  return paths
    .filter((p) => typeof p === "string" && p.startsWith("/"))
    .map((p) => {
      try {
        return new URL(p, origin).toString();
      } catch {
        return null;
      }
    })
    .filter((u): u is string => u !== null);
}

/**
 * Record URLs to ping. Best-effort and never throws: a queue failure must not
 * fail the Studio action that triggered it. Returns the number of candidate
 * URLs accepted (0 when the key is unset — local dev and tests).
 */
export async function queueIndexNow(urls: string[]): Promise<number> {
  try {
    if (!getIndexNowKey()) return 0;
    const filtered = filterIndexNowUrls(urls);
    if (filtered.length === 0) return 0;
    const now = new Date();
    const db = await getDb();
    for (let i = 0; i < filtered.length; i += QUEUE_INSERT_CHUNK_SIZE) {
      const chunk = filtered.slice(i, i + QUEUE_INSERT_CHUNK_SIZE);
      await db
        .insert(indexnowQueue)
        .values(
          chunk.map((url) => ({ url, attempts: 0, createdAt: now })),
        )
        .onConflictDoNothing()
        .run();
    }
    return filtered.length;
  } catch (error) {
    console.error(
      "[indexnow] queue failed:",
      error instanceof Error ? error.message : String(error),
    );
    return 0;
  }
}

/** Queue site-relative public paths ("/guides/<slug>", "/courses", ...). */
export async function queueIndexNowPaths(paths: string[]): Promise<number> {
  return queueIndexNow(absolutePublicUrls(paths));
}

// ------------------------------------------------- per-type public URL sets
//
// One canonical place for the public URLs each content type owns, so every
// lifecycle hook (Studio actions, Trash registry, cron purge) pings the same
// set: the list page plus the detail page, and the old slug on renames (the
// old URL 308s or 404s, both of which crawlers must revisit).

/** Guide URLs: the /guides list plus the article (and the old slug on rename). */
export function guidePaths(slug: string, oldSlugs: string[] = []): string[] {
  const paths = ["/guides", `/guides/${slug}`];
  for (const old of oldSlugs) {
    if (old && old !== slug) paths.push(`/guides/${old}`);
  }
  return paths;
}

/** Field-note URLs: the /field-notes list plus the note (old slug on rename). */
export function fieldNotePaths(slug: string, oldSlugs: string[] = []): string[] {
  const paths = ["/field-notes", `/field-notes/${slug}`];
  for (const old of oldSlugs) {
    if (old && old !== slug) paths.push(`/field-notes/${old}`);
  }
  return paths;
}

/** Standard-page URLs: /<slug> (and the old slug on rename). */
export function pagePaths(slug: string, oldSlugs: string[] = []): string[] {
  const paths = [`/${slug}`];
  for (const old of oldSlugs) {
    if (old && old !== slug) paths.push(`/${old}`);
  }
  return paths;
}

/** Landing-page URLs: /go/<slug> (campaigns have no list page; old slug on rename). */
export function landingPagePaths(slug: string, oldSlugs: string[] = []): string[] {
  const paths = [`/go/${slug}`];
  for (const old of oldSlugs) {
    if (old && old !== slug) paths.push(`/go/${old}`);
  }
  return paths;
}

/** Course sales URLs: the /courses list plus the detail page (old on rename). */
export function coursePaths(slug: string, oldSlugs: string[] = []): string[] {
  const paths = ["/courses", `/courses/${slug}`];
  for (const old of oldSlugs) {
    if (old && old !== slug) paths.push(`/courses/${old}`);
  }
  return paths;
}

/**
 * Revalidate ISR paths and queue the same pages for IndexNow in one call.
 * Prefer this in admin lifecycle hooks so cache expiry and crawl hints stay
 * in sync. Queueing is best-effort (never throws); revalidation keeps its
 * existing throw-on-misuse semantics.
 */
export async function revalidateAndQueueIndexNow(
  paths: string | string[],
): Promise<void> {
  const list = Array.isArray(paths) ? paths : [paths];
  for (const path of list) revalidatePath(path);
  await queueIndexNowPaths(list);
}

// ------------------------------------------------------------------ draining

export interface IndexNowDrainCounts {
  checked: number;
  sent: number;
  failed: number;
  dropped: number;
  skipped: boolean;
}

const ZERO_DRAIN_COUNTS: IndexNowDrainCounts = {
  checked: 0,
  sent: 0,
  failed: 0,
  dropped: 0,
  skipped: false,
};

export type IndexNowFetchFn = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<{ status: number; text: () => Promise<string> }>;

export interface DrainIndexNowOptions {
  limit?: number;
  fetchFn?: IndexNowFetchFn;
}

function defaultFetch(url: string, init: { method: string; headers: Record<string, string>; body: string }) {
  return fetch(url, init);
}

/**
 * Send one IndexNow batch (oldest-first, at most `limit` URLs). 200/202
 * deletes the batch; any other outcome increments attempt counts and drops
 * rows past INDEXNOW_MAX_ATTEMPTS. Logs status/counts only — never the key.
 * Injectable `fetchFn` keeps unit tests off the network.
 */
export async function drainIndexNowQueue(
  options: DrainIndexNowOptions = {},
): Promise<IndexNowDrainCounts> {
  const key = getIndexNowKey();
  if (!key) return { ...ZERO_DRAIN_COUNTS, skipped: true };
  const limit = Math.max(
    1,
    Math.min(INDEXNOW_BATCH_LIMIT, Math.trunc(options.limit ?? INDEXNOW_BATCH_LIMIT)),
  );
  const fetchFn = options.fetchFn ?? defaultFetch;

  const db = await getDb();
  const rows = await db
    .select()
    .from(indexnowQueue)
    .orderBy(asc(indexnowQueue.createdAt))
    .limit(limit);
  if (rows.length === 0) return { ...ZERO_DRAIN_COUNTS };
  const urlList = rows.map((row) => row.url);

  const origin = getSiteUrl();
  const body = JSON.stringify({
    host: origin.host,
    key,
    keyLocation: new URL(`/${key}.txt`, origin).toString(),
    urlList,
  });

  let status = 0;
  try {
    const response = await fetchFn(INDEXNOW_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body,
    });
    status = response.status;
    // Consume the body so the Workers fetch does not leak the connection.
    await response.text();
  } catch (error) {
    console.error(
      `[indexnow] drain request failed for ${urlList.length} urls:`,
      error instanceof Error ? error.message : String(error),
    );
    await bumpIndexNowAttempts(urlList);
    return { checked: urlList.length, sent: 0, failed: urlList.length, dropped: 0, skipped: false };
  }

  if (status === 200 || status === 202) {
    // Bounded by INDEXNOW_BATCH_LIMIT (<=100 values), within D1 limits.
    await db.delete(indexnowQueue).where(inArray(indexnowQueue.url, urlList)).run();
    console.log(`[indexnow] sent ${urlList.length} urls (status ${status})`);
    return { checked: urlList.length, sent: urlList.length, failed: 0, dropped: 0, skipped: false };
  }

  console.error(`[indexnow] drain rejected ${urlList.length} urls (status ${status})`);
  const dropped = await bumpIndexNowAttempts(urlList);
  return { checked: urlList.length, sent: 0, failed: urlList.length, dropped, skipped: false };
}

/** Increment attempt counts; drop rows past the retry budget. Returns dropped count. */
async function bumpIndexNowAttempts(urlList: string[]): Promise<number> {
  const db = await getDb();
  await db
    .update(indexnowQueue)
    .set({ attempts: sql`${indexnowQueue.attempts} + 1` })
    .where(inArray(indexnowQueue.url, urlList))
    .run();
  const stale = await db
    .select({ url: indexnowQueue.url })
    .from(indexnowQueue)
    .where(sql`${indexnowQueue.attempts} >= ${INDEXNOW_MAX_ATTEMPTS}`);
  const staleUrls = stale.map((row) => row.url).filter((url) => urlList.includes(url));
  if (staleUrls.length > 0) {
    await db.delete(indexnowQueue).where(inArray(indexnowQueue.url, staleUrls)).run();
    console.error(`[indexnow] dropped ${staleUrls.length} urls after ${INDEXNOW_MAX_ATTEMPTS} attempts`);
  }
  return staleUrls.length;
}
