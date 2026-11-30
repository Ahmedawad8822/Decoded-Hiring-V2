/**
 * CSP REPORT-ONLY collector types and report parsing.
 *
 * Browsers POST two shapes here:
 * - legacy `application/csp-report`: `{ "csp-report": { "blocked-uri",
 *   "effective-directive" | "violated-directive", "document-uri",
 *   "line-number", "column-number", ... } }`
 * - Reporting API `application/reports+json`: a single report or an array of
 *   reports shaped `{ "body": { "blockedURL", "effectiveDirective",
 *   "sourceFile", "lineNumber", "columnNumber" } }` (camelCase variants of
 *   the same fields), optionally with a top-level `url`.
 *
 * Parsing keeps only what the Studio summary needs and drops everything
 * else: the blocked-uri origin (never the full URL with its query string),
 * the effective directive, the document path (no query), and line/column.
 */

export type CspViolation = {
  effectiveDirective: string;
  blockedOrigin: string;
  documentPath: string;
  line: number | null;
  column: number | null;
};

/** Shared anonymous budget for the report collector (mirrors analytics). */
export const CSP_REPORT_BUDGET = {
  scopeKey: "csp:reports",
  windowMinutes: 15,
  maxCount: 50,
} as const;

const DIRECTIVE_RE = /^[a-z][a-z0-9-]*$/;
const MAX_DIRECTIVE_LEN = 64;
const MAX_PATH_LEN = 180;
const MAX_ORIGIN_LEN = 100;

/**
 * Known CSP directives (fetch, document, navigation and reporting). Unknown
 * directive names are junk from a malformed or hostile payload and are
 * dropped, so the ledger only holds real violation buckets.
 */
const KNOWN_DIRECTIVES = new Set([
  "default-src",
  "script-src",
  "script-src-elem",
  "script-src-attr",
  "style-src",
  "style-src-elem",
  "style-src-attr",
  "img-src",
  "font-src",
  "connect-src",
  "frame-src",
  "media-src",
  "object-src",
  "base-uri",
  "form-action",
  "frame-ancestors",
  "worker-src",
  "child-src",
  "manifest-src",
  "prefetch-src",
  "navigate-to",
  "report-uri",
  "report-to",
  "sandbox",
  "require-trusted-types-for",
  "trusted-types",
  "upgrade-insecure-requests",
]);

/** Blocked-uri values that are keywords, not URLs (kept verbatim). */
const BLOCKED_KEYWORDS = new Set([
  "self",
  "inline",
  "eval",
  "none",
  "data",
  "blob",
  "about",
]);

function cleanDirective(value: unknown): string | null {
  if (typeof value !== "string") return null;
  // violated-directive carries the full directive line ("script-src 'self'");
  // the effective directive is its first token.
  const first = value.trim().toLowerCase().split(/\s+/)[0] ?? "";
  if (!first || first.length > MAX_DIRECTIVE_LEN) return null;
  if (!DIRECTIVE_RE.test(first)) return null;
  if (!KNOWN_DIRECTIVES.has(first)) return null;
  return first;
}

function cleanOrigin(value: unknown): string {
  if (typeof value !== "string") return "other";
  const trimmed = value.trim().slice(0, 512);
  if (!trimmed || trimmed === "null") return "other";
  const lower = trimmed.toLowerCase();
  if (BLOCKED_KEYWORDS.has(lower)) return lower;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "other";
    // URL.origin is scheme + host + port only: query and path never stored.
    return url.origin.toLowerCase().slice(0, MAX_ORIGIN_LEN);
  } catch {
    return "other";
  }
}

/** Keeps the path of a same-payload document URL; never the query string. */
function cleanDocumentPath(value: unknown): string {
  if (typeof value !== "string") return "/";
  const trimmed = value.trim().slice(0, 512);
  if (!trimmed) return "/";
  try {
    const url = new URL(trimmed, "https://placeholder.invalid");
    const path = url.pathname || "/";
    return path.slice(0, MAX_PATH_LEN) || "/";
  } catch {
    return "/";
  }
}

function cleanLineColumn(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const n = Math.trunc(value);
  if (n < 0 || n > 1_000_000) return null;
  return n;
}

function parseOne(raw: unknown, fallbackUrl: unknown): CspViolation | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  // Reporting API nests the payload under `body`; legacy nests under
  // `csp-report`; a bare object is accepted for tolerance.
  const payload =
    record["csp-report"] && typeof record["csp-report"] === "object"
      ? (record["csp-report"] as Record<string, unknown>)
      : record["body"] && typeof record["body"] === "object"
        ? (record["body"] as Record<string, unknown>)
        : record;

  const directive = cleanDirective(
    payload["effective-directive"] ??
      payload["effectiveDirective"] ??
      payload["violated-directive"] ??
      payload["violatedDirective"],
  );
  if (!directive) return null;

  const blockedOrigin = cleanOrigin(
    payload["blocked-uri"] ?? payload["blockedURL"] ?? payload["blockedUri"],
  );
  const documentPath = cleanDocumentPath(
    payload["document-uri"] ??
      payload["documentURL"] ??
      payload["sourceFile"] ??
      payload["source-file"] ??
      record["url"] ??
      fallbackUrl,
  );
  return {
    effectiveDirective: directive,
    blockedOrigin,
    documentPath,
    line: cleanLineColumn(
      payload["line-number"] ?? payload["lineNumber"] ?? payload["line"],
    ),
    column: cleanLineColumn(
      payload["column-number"] ?? payload["columnNumber"] ?? payload["column"],
    ),
  };
}

/**
 * Parses one request body into at most one violation (the first valid
 * report). Browsers send one violation per POST; capping at one bounds D1
 * write work per request. Returns null for junk (unknown shape, missing or
 * invalid directive, wrong types) so the caller can drop it silently.
 */
export function parseCspReportBody(body: unknown): CspViolation | null {
  if (!body || typeof body !== "object") return null;
  const candidates: unknown[] = Array.isArray(body)
    ? (body as unknown[]).slice(0, 5)
    : [body];
  for (const candidate of candidates) {
    const parsed = parseOne(
      candidate,
      candidate && typeof candidate === "object"
        ? (candidate as Record<string, unknown>)["url"]
        : null,
    );
    if (parsed) return parsed;
  }
  return null;
}

export type CspTopViolation = {
  effectiveDirective: string;
  blockedOrigin: string;
  count: number;
};

export type CspViolationSummary = {
  windowDays: number;
  windowStart: string;
  generatedAt: string;
  total: number;
  items: CspTopViolation[];
};
