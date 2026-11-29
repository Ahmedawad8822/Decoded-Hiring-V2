// ============================================================================
// LAB PERFORMANCE CHECKS (`npm run perf:lighthouse`)
// ----------------------------------------------------------------------------
// Runs Lighthouse (mobile + desktop) against the public pages on a base URL
// (default: production from PREWARM_BASE_URL / NEXT_PUBLIC_SITE_URL) and
// checks the lab metrics against perf-budget.json. Writes a JSON + markdown
// summary to perf-reports/ (gitignored) and exits non-zero on breaches.
//
// Local use (headless Chrome via chrome-launcher; CHROME_PATH may point at
// Playwright's Chromium):
//   CHROME_PATH="$(node -e "console.log(require('playwright-core').chromium.executablePath())")" \
//     npm run perf:lighthouse -- --base-url https://decodedhiring.com
//
// CI (.github/workflows/lighthouse.yml) runs this weekly against production
// only — never on every PR, to save CI minutes.
// ============================================================================

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { baseOrigin } from "./prewarm";

export type FormFactor = "mobile" | "desktop";

export const DEFAULT_PATHS = ["/", "/courses", "/guides", "/coaching", "/workshop"] as const;

const PRODUCTION_ORIGIN = "https://decodedhiring.com";

const budgetSchema = z.object({
  performanceScoreMin: z.number().int().min(0).max(100),
  lcpMsMax: z.number().positive(),
  clsMax: z.number().nonnegative(),
  tbtMsMax: z.number().positive(),
  jsBytesMax: z.number().int().positive(),
});

export type Budget = z.infer<typeof budgetSchema>;

const budgetsFileSchema = z.object({ mobile: budgetSchema, desktop: budgetSchema });

export type Budgets = z.infer<typeof budgetsFileSchema>;

export type PageMetrics = {
  url: string;
  path: string;
  formFactor: FormFactor;
  /** 0-100 Lighthouse performance category score. */
  performanceScore: number;
  lcpMs?: number;
  cls?: number;
  tbtMs?: number;
  /** Lab INP value when Lighthouse reports it; otherwise the TBT column is the INP proxy. */
  inpMs?: number;
  totalBytes?: number;
  jsBytes?: number;
};

export type BudgetBreach = {
  url: string;
  formFactor: FormFactor;
  metric: "performanceScore" | "lcpMs" | "cls" | "tbtMs" | "jsBytes";
  actual: number;
  threshold: number;
};

// ---------------------------------------------------------------------------
// Pure helpers (covered by tests/lighthouse.test.ts)
// ---------------------------------------------------------------------------

export function resolveBaseUrl(
  args: string[] = process.argv.slice(2),
  env: Record<string, string | undefined> = process.env,
): string {
  let base: string | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--base-url") {
      if (!args[i + 1]) throw new Error("--base-url requires an origin");
      base = args[++i];
    } else if (!args[i].startsWith("-") && !base) {
      base = args[i];
    }
  }
  base ??= env.PREWARM_BASE_URL ?? env.NEXT_PUBLIC_SITE_URL ?? PRODUCTION_ORIGIN;
  return baseOrigin(base);
}

export function buildTargetUrls(baseUrl: string, guidePath?: string): string[] {
  const origin = baseOrigin(baseUrl);
  const paths = [...DEFAULT_PATHS];
  if (guidePath && !paths.includes(guidePath as (typeof DEFAULT_PATHS)[number])) {
    paths.push(guidePath as (typeof DEFAULT_PATHS)[number]);
  }
  return paths.map((path) => new URL(path, origin).href);
}

/** First published guide path in a sitemap, or undefined when there is none. */
export function extractFirstGuidePath(xml: string, origin: string): string | undefined {
  for (const entry of xml.matchAll(/<url(?:\s[^>]*)?>([\s\S]*?)<\/url>/g)) {
    const loc = entry[1].match(/<loc>([^<]*)<\/loc>/)?.[1];
    if (!loc) continue;
    let pathname: string;
    try {
      pathname = new URL(loc.trim(), origin).pathname;
    } catch {
      continue;
    }
    if (/^\/guides\/[a-zA-Z0-9_-]+$/.test(pathname)) return pathname;
  }
  return undefined;
}

export async function discoverGuidePath(
  baseUrl: string,
  get: typeof fetch = fetch,
): Promise<string | undefined> {
  const origin = baseOrigin(baseUrl);
  try {
    const response = await get(new URL("/sitemap.xml", origin).href, {
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) return undefined;
    return extractFirstGuidePath(await response.text(), origin);
  } catch {
    return undefined;
  }
}

export function loadBudgets(filePath: string): Budgets {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    throw new Error(`Cannot read budgets file: ${filePath}`);
  }
  const result = budgetsFileSchema.safeParse(parsed);
  if (!result.success) throw new Error(`Invalid budgets file ${filePath}: ${result.error.issues[0]?.message ?? "schema mismatch"}`);
  return result.data;
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

type AuditNode = { numericValue?: unknown; details?: { items?: Array<Record<string, unknown>> } };

function auditsOf(lhr: unknown): Record<string, AuditNode> {
  if (!lhr || typeof lhr !== "object") return {};
  const audits = (lhr as { audits?: unknown }).audits;
  if (!audits || typeof audits !== "object") return {};
  return audits as Record<string, AuditNode>;
}

/** Script transfer bytes, preferring the resource-summary rollup, else summing network requests. */
export function extractJsBytes(lhr: unknown): number | undefined {
  const audits = auditsOf(lhr);
  const summaryItems = audits["resource-summary"]?.details?.items;
  if (Array.isArray(summaryItems)) {
    for (const item of summaryItems) {
      if (item["resourceType"] === "script" || item["label"] === "Script") {
        const bytes = finite(item["transferSize"]) ?? finite(item["size"]);
        if (bytes !== undefined) return Math.round(bytes);
      }
    }
  }
  const requestItems = audits["network-requests"]?.details?.items;
  if (Array.isArray(requestItems)) {
    let total = 0;
    let found = false;
    for (const item of requestItems) {
      if (item["resourceType"] === "Script") {
        const bytes = finite(item["transferSize"]);
        if (bytes !== undefined) {
          total += bytes;
          found = true;
        }
      }
    }
    if (found) return Math.round(total);
  }
  return undefined;
}

export function extractMetricsFromLhr(url: string, formFactor: FormFactor, lhr: unknown): PageMetrics {
  const root = (lhr ?? {}) as { categories?: { performance?: { score?: unknown } } };
  const score = root.categories?.performance?.score;
  const audits = auditsOf(lhr);
  let path = "/";
  try {
    path = new URL(url).pathname;
  } catch {
    // keep the default; the url is still reported verbatim
  }
  return {
    url,
    path,
    formFactor,
    performanceScore: typeof score === "number" && Number.isFinite(score) ? Math.round(score * 100) : 0,
    lcpMs: finite(audits["largest-contentful-paint"]?.numericValue),
    cls:
      typeof audits["cumulative-layout-shift"]?.numericValue === "number" &&
      Number.isFinite(audits["cumulative-layout-shift"]?.numericValue)
        ? (audits["cumulative-layout-shift"]?.numericValue as number)
        : undefined,
    tbtMs: finite(audits["total-blocking-time"]?.numericValue),
    inpMs: finite(audits["interaction-to-next-paint"]?.numericValue),
    totalBytes:
      finite(audits["total-byte-weight"]?.numericValue) !== undefined
        ? Math.round(audits["total-byte-weight"]?.numericValue as number)
        : undefined,
    jsBytes: extractJsBytes(lhr),
  };
}

export function evaluateBudgets(results: PageMetrics[], budgets: Budgets): BudgetBreach[] {
  const breaches: BudgetBreach[] = [];
  for (const result of results) {
    const budget = budgets[result.formFactor];
    if (result.performanceScore < budget.performanceScoreMin) {
      breaches.push({ url: result.url, formFactor: result.formFactor, metric: "performanceScore", actual: result.performanceScore, threshold: budget.performanceScoreMin });
    }
    if (result.lcpMs !== undefined && result.lcpMs > budget.lcpMsMax) {
      breaches.push({ url: result.url, formFactor: result.formFactor, metric: "lcpMs", actual: Math.round(result.lcpMs), threshold: budget.lcpMsMax });
    }
    if (result.cls !== undefined && result.cls > budget.clsMax) {
      breaches.push({ url: result.url, formFactor: result.formFactor, metric: "cls", actual: Math.round(result.cls * 1000) / 1000, threshold: budget.clsMax });
    }
    if (result.tbtMs !== undefined && result.tbtMs > budget.tbtMsMax) {
      breaches.push({ url: result.url, formFactor: result.formFactor, metric: "tbtMs", actual: Math.round(result.tbtMs), threshold: budget.tbtMsMax });
    }
    if (result.jsBytes !== undefined && result.jsBytes > budget.jsBytesMax) {
      breaches.push({ url: result.url, formFactor: result.formFactor, metric: "jsBytes", actual: result.jsBytes, threshold: budget.jsBytesMax });
    }
  }
  return breaches.sort((a, b) => a.url.localeCompare(b.url) || a.formFactor.localeCompare(b.formFactor) || a.metric.localeCompare(b.metric));
}

export function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined) return "unknown";
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

export function formatMs(ms: number | undefined): string {
  if (ms === undefined) return "unknown";
  return `${Math.round(ms)} ms`;
}

export function formatBreach(breach: BudgetBreach): string {
  const describe = {
    performanceScore: `performance score ${breach.actual} < ${breach.threshold}`,
    lcpMs: `LCP ${breach.actual} ms > ${breach.threshold} ms`,
    cls: `CLS ${breach.actual} > ${breach.threshold}`,
    tbtMs: `TBT ${breach.actual} ms > ${breach.threshold} ms`,
    jsBytes: `JS ${formatBytes(breach.actual)} > ${formatBytes(breach.threshold)}`,
  }[breach.metric];
  return `FAIL ${breach.url} (${breach.formFactor}): ${describe}`;
}

export function formatMarkdownSummary(
  results: PageMetrics[],
  breaches: BudgetBreach[],
  meta: { baseUrl: string; generatedAt: string },
): string {
  const rows = [...results].sort((a, b) => a.url.localeCompare(b.url) || a.formFactor.localeCompare(b.formFactor));
  const breached = new Set(breaches.map((b) => `${b.url} ${b.formFactor}`));
  const lines = [
    `# Lighthouse speed check`,
    ``,
    `Base URL: ${meta.baseUrl} — generated ${meta.generatedAt}. Lab data only (simulated throttling); budgets from \`perf-budget.json\`.`,
    ``,
    `| Page | Form | Score | LCP | CLS | TBT | INP (lab) | Total | JS (gzip) | Status |`,
    `| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |`,
    ...rows.map((r) =>
      `| ${r.path} | ${r.formFactor} | ${r.performanceScore} | ${formatMs(r.lcpMs)} | ${r.cls ?? "unknown"} | ${formatMs(r.tbtMs)} | ${formatMs(r.inpMs)} | ${formatBytes(r.totalBytes)} | ${formatBytes(r.jsBytes)} | ${breached.has(`${r.url} ${r.formFactor}`) ? "**FAIL**" : "OK"} |`,
    ),
    ``,
    breaches.length
      ? `## Breaches (${breaches.length})\n\n${breaches.map((b) => `- ${formatBreach(b)}`).join("\n")}`
      : `## Breaches\n\nNone — all pages are within budget.`,
  ];
  return `${lines.join("\n")}\n`;
}

// ---------------------------------------------------------------------------
// Runner (headless Chrome + Lighthouse; not covered by unit tests)
// ---------------------------------------------------------------------------

export type LighthouseCliOptions = {
  baseUrl: string;
  budgetsPath: string;
  outDir: string;
  formFactors: FormFactor[];
  guidePath?: string;
  skipGuide: boolean;
  checkOnly: boolean;
};

export function parseLighthouseArgs(
  args: string[] = process.argv.slice(2),
  env: Record<string, string | undefined> = process.env,
): LighthouseCliOptions {
  let budgetsPath = resolve("perf-budget.json");
  let outDir = resolve("perf-reports");
  let mobileOnly = false;
  let desktopOnly = false;
  let guidePath: string | undefined;
  let skipGuide = false;
  let checkOnly = false;
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--base-url") {
      if (!args[i + 1]) throw new Error("--base-url requires an origin");
      positional.unshift(args[++i]);
    } else if (arg === "--budgets") {
      if (!args[i + 1]) throw new Error("--budgets requires a file path");
      budgetsPath = resolve(args[++i]);
    } else if (arg === "--out-dir") {
      if (!args[i + 1]) throw new Error("--out-dir requires a directory");
      outDir = resolve(args[++i]);
    } else if (arg === "--mobile-only") mobileOnly = true;
    else if (arg === "--desktop-only") desktopOnly = true;
    else if (arg === "--guide") {
      if (!args[i + 1]) throw new Error("--guide requires a path like /guides/my-slug");
      guidePath = args[++i];
      if (!/^\/guides\/[a-zA-Z0-9_-]+$/.test(guidePath)) throw new Error("--guide must be a single guide path like /guides/my-slug");
    } else if (arg === "--no-guide") skipGuide = true;
    else if (arg === "--check") checkOnly = true;
    else if (!arg.startsWith("-")) positional.push(arg);
    else throw new Error(`Unknown lighthouse argument: ${arg}`);
  }
  if (mobileOnly && desktopOnly) throw new Error("--mobile-only and --desktop-only are mutually exclusive");
  const baseUrl = resolveBaseUrl(positional, env);
  const formFactors: FormFactor[] = mobileOnly ? ["mobile"] : desktopOnly ? ["desktop"] : ["mobile", "desktop"];
  return { baseUrl, budgetsPath, outDir, formFactors, guidePath, skipGuide, checkOnly };
}

async function runLighthouseForUrl(url: string, formFactor: FormFactor): Promise<PageMetrics> {
  const [{ launch }, lighthouseModule] = await Promise.all([import("chrome-launcher"), import("lighthouse")]);
  const lighthouse = (lighthouseModule as { default?: unknown }).default ?? lighthouseModule;
  const chrome = await launch({
    chromeFlags: ["--headless", "--no-sandbox", "--disable-dev-shm-usage"],
    chromePath: process.env.CHROME_PATH || undefined,
  });
  try {
    const runner =
      typeof lighthouse === "function"
        ? (lighthouse as (url: string, flags: Record<string, unknown>) => Promise<{ lhr: unknown }>)
        : null;
    if (!runner) throw new Error("The lighthouse package did not export a runner function");
    const { lhr } = await runner(url, {
      port: chrome.port,
      output: "json",
      formFactor,
      onlyCategories: ["performance"],
      // Desktop needs matching screen emulation and desktop throttling;
      // mobile uses Lighthouse's defaults (Moto G-class, slow 4G).
      ...(formFactor === "desktop"
        ? {
            screenEmulation: { mobile: false, width: 1350, height: 940, deviceScaleFactor: 1, disabled: false },
            throttling: { rttMs: 40, throughputKbps: 10240, cpuSlowdownMultiplier: 1, requestLatencyMs: 0, downloadThroughputKbps: 0, uploadThroughputKbps: 0 },
          }
        : {}),
    });
    return extractMetricsFromLhr(url, formFactor, lhr);
  } finally {
    await chrome.kill();
  }
}

export async function main(args = process.argv.slice(2), env: Record<string, string | undefined> = process.env): Promise<void> {
  const options = parseLighthouseArgs(args, env);
  const budgets = loadBudgets(options.budgetsPath);
  if (options.checkOnly) {
    console.log(`Lighthouse config OK: base ${options.baseUrl}, budgets ${options.budgetsPath}, forms ${options.formFactors.join("+")} (no Chrome launched)`);
    return;
  }
  let guidePath = options.guidePath;
  if (!guidePath && !options.skipGuide) {
    guidePath = await discoverGuidePath(options.baseUrl);
  }
  const urls = buildTargetUrls(options.baseUrl, guidePath);
  console.log(`Running Lighthouse on ${urls.length} URL(s) x ${options.formFactors.join("+")} (base ${options.baseUrl})...`);
  const results: PageMetrics[] = [];
  for (const url of urls) {
    for (const formFactor of options.formFactors) {
      const metrics = await runLighthouseForUrl(url, formFactor);
      results.push(metrics);
      console.log(
        `${formFactor} ${url}: score=${metrics.performanceScore} lcp=${formatMs(metrics.lcpMs)} cls=${metrics.cls ?? "unknown"} tbt=${formatMs(metrics.tbtMs)} js=${formatBytes(metrics.jsBytes)}`,
      );
    }
  }
  const breaches = evaluateBudgets(results, budgets);
  const generatedAt = new Date().toISOString();
  const markdown = formatMarkdownSummary(results, breaches, { baseUrl: options.baseUrl, generatedAt });
  const stamp = generatedAt.replace(/[:.]/g, "-");
  mkdirSync(options.outDir, { recursive: true });
  const payload = JSON.stringify({ generatedAt, baseUrl: options.baseUrl, budgets: options.budgetsPath, results, breaches }, null, 2);
  writeFileSync(join(options.outDir, `lighthouse-${stamp}.json`), payload);
  writeFileSync(join(options.outDir, `lighthouse-${stamp}.md`), markdown);
  writeFileSync(join(options.outDir, "summary.json"), payload);
  writeFileSync(join(options.outDir, "summary.md"), markdown);
  console.log(`\nWrote ${options.outDir}/lighthouse-${stamp}.json + .md (and summary.json/md)`);
  if (breaches.length) {
    for (const breach of breaches) console.error(formatBreach(breach));
    console.error(`${breaches.length} budget breach(es) — see ${options.outDir}/summary.md`);
    process.exitCode = 1;
  } else {
    console.log("All pages are within budget.");
  }
}

if (/lighthouse\.[cm]?[jt]s$/.test(process.argv[1] ?? "")) {
  main().catch((error) => {
    console.error("Lighthouse check failed:", error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
