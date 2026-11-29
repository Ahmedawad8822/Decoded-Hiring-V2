import "./helpers/env";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  buildTargetUrls,
  discoverGuidePath,
  evaluateBudgets,
  extractFirstGuidePath,
  extractJsBytes,
  extractMetricsFromLhr,
  formatBreach,
  formatBytes,
  formatMarkdownSummary,
  formatMs,
  loadBudgets,
  parseLighthouseArgs,
  resolveBaseUrl,
  type Budgets,
  type PageMetrics,
} from "../scripts/lighthouse";

const budgets: Budgets = {
  mobile: { performanceScoreMin: 85, lcpMsMax: 2500, clsMax: 0.1, tbtMsMax: 200, jsBytesMax: 204800 },
  desktop: { performanceScoreMin: 85, lcpMsMax: 2500, clsMax: 0.1, tbtMsMax: 200, jsBytesMax: 204800 },
};

const okResult: PageMetrics = {
  url: "https://site.example/",
  path: "/",
  formFactor: "mobile",
  performanceScore: 95,
  lcpMs: 1800,
  cls: 0.02,
  tbtMs: 120,
  inpMs: 150,
  totalBytes: 500000,
  jsBytes: 150000,
};

test("resolves the base URL from flags, positionals and env, defaulting to production", () => {
  assert.equal(resolveBaseUrl(["https://a.example"], {}), "https://a.example");
  assert.equal(resolveBaseUrl(["--base-url", "https://b.example/"], {}), "https://b.example");
  assert.equal(resolveBaseUrl([], { PREWARM_BASE_URL: "https://prewarm.example" }), "https://prewarm.example");
  assert.equal(resolveBaseUrl([], { NEXT_PUBLIC_SITE_URL: "https://site.example" }), "https://site.example");
  assert.equal(resolveBaseUrl([], {}), "https://decodedhiring.com");
  assert.throws(() => resolveBaseUrl(["--base-url"], {}), /requires an origin/);
  assert.throws(() => resolveBaseUrl(["https://user:pass@example.com"], {}), /origin/);
});

test("builds the default public URL list and appends one guide", () => {
  const urls = buildTargetUrls("https://site.example");
  assert.deepEqual(urls, [
    "https://site.example/",
    "https://site.example/courses",
    "https://site.example/guides",
    "https://site.example/coaching",
    "https://site.example/workshop",
  ]);
  const withGuide = buildTargetUrls("https://site.example", "/guides/my-slug");
  assert.ok(withGuide.includes("https://site.example/guides/my-slug"));
  assert.equal(withGuide.length, urls.length + 1);
  assert.equal(buildTargetUrls("https://site.example", "/guides").length, urls.length);
});

test("finds the first guide in a sitemap and tolerates discovery failures", async () => {
  const xml = `<urlset><url><loc>https://site.example/about</loc></url></urlset>`;
  assert.equal(extractFirstGuidePath(xml, "https://site.example"), undefined);
  const withGuide =
    `<urlset><url><loc>https://site.example/guides/second</loc></url>` +
    `<url><loc>https://site.example/guides/first</loc></url></urlset>`;
  assert.equal(extractFirstGuidePath(withGuide, "https://site.example"), "/guides/second");
  assert.equal(extractFirstGuidePath("not xml at all", "https://site.example"), undefined);

  const good: typeof fetch = async () =>
    new Response(`<urlset><url><loc>https://site.example/guides/hello</loc></url></urlset>`);
  assert.equal(await discoverGuidePath("https://site.example", good), "/guides/hello");
  const failing: typeof fetch = async () => {
    throw new Error("offline");
  };
  assert.equal(await discoverGuidePath("https://site.example", failing), undefined);
  const badStatus: typeof fetch = async () => new Response("nope", { status: 500 });
  assert.equal(await discoverGuidePath("https://site.example", badStatus), undefined);
});

test("extracts lab metrics from a Lighthouse result object", () => {
  const lhr = {
    categories: { performance: { score: 0.92 } },
    audits: {
      "largest-contentful-paint": { numericValue: 2100.4 },
      "cumulative-layout-shift": { numericValue: 0.03 },
      "total-blocking-time": { numericValue: 150.2 },
      "interaction-to-next-paint": { numericValue: 180 },
      "total-byte-weight": { numericValue: 600000.7 },
      "resource-summary": { details: { items: [{ label: "Script", transferSize: 150000.4 }] } },
    },
  };
  const metrics = extractMetricsFromLhr("https://site.example/coaching", "mobile", lhr);
  assert.equal(metrics.performanceScore, 92);
  assert.equal(metrics.path, "/coaching");
  assert.equal(metrics.lcpMs, 2100.4);
  assert.equal(metrics.cls, 0.03);
  assert.equal(metrics.tbtMs, 150.2);
  assert.equal(metrics.inpMs, 180);
  assert.equal(metrics.totalBytes, 600001);
  assert.equal(metrics.jsBytes, 150000);

  const networkOnly = {
    categories: { performance: { score: 0.5 } },
    audits: {
      "network-requests": {
        details: {
          items: [
            { resourceType: "Script", transferSize: 1000 },
            { resourceType: "Script", transferSize: 2000 },
            { resourceType: "Document", transferSize: 9000 },
          ],
        },
      },
    },
  };
  assert.equal(extractJsBytes(networkOnly), 3000);
  assert.equal(extractJsBytes({}), undefined);
  const empty = extractMetricsFromLhr("https://site.example/", "desktop", {});
  assert.equal(empty.performanceScore, 0);
  assert.equal(empty.lcpMs, undefined);
});

test("flags every budget breach and passes clean results", () => {
  assert.deepEqual(evaluateBudgets([okResult], budgets), []);
  const bad: PageMetrics = {
    ...okResult,
    url: "https://site.example/coaching",
    path: "/coaching",
    performanceScore: 70,
    lcpMs: 3200,
    cls: 0.25,
    tbtMs: 450,
    jsBytes: 300000,
  };
  const breaches = evaluateBudgets([okResult, bad], budgets);
  assert.equal(breaches.length, 5);
  assert.deepEqual(
    breaches.map((b) => b.metric),
    ["cls", "jsBytes", "lcpMs", "performanceScore", "tbtMs"],
  );
  // Unknown (missing) lab values never breach; desktop uses its own budget.
  const unknown: PageMetrics = { url: "https://site.example/", path: "/", formFactor: "desktop", performanceScore: 90 };
  assert.deepEqual(evaluateBudgets([unknown], budgets), []);
});

test("formats breaches and the markdown summary for humans", () => {
  assert.match(formatBreach({ url: "https://site.example/", formFactor: "mobile", metric: "lcpMs", actual: 3200, threshold: 2500 }), /LCP 3200 ms > 2500 ms/);
  assert.match(formatBreach({ url: "https://site.example/", formFactor: "mobile", metric: "performanceScore", actual: 70, threshold: 85 }), /70 < 85/);
  assert.equal(formatBytes(undefined), "unknown");
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(204800), "200.0 KiB");
  assert.equal(formatMs(undefined), "unknown");

  const bad: PageMetrics = { ...okResult, url: "https://site.example/coaching", path: "/coaching", performanceScore: 60 };
  const breaches = evaluateBudgets([okResult, bad], budgets);
  const md = formatMarkdownSummary([okResult, bad], breaches, { baseUrl: "https://site.example", generatedAt: "2026-01-01T00:00:00.000Z" });
  assert.match(md, /# Lighthouse speed check/);
  assert.match(md, /\| \/coaching \| mobile \| 60 \|/);
  assert.match(md, /\*\*FAIL\*\*/);
  assert.match(md, /## Breaches \(1\)/);
  const clean = formatMarkdownSummary([okResult], [], { baseUrl: "https://site.example", generatedAt: "x" });
  assert.match(clean, /None — all pages are within budget/);
});

test("parses CLI flags and loads the checked-in budget file", () => {
  const options = parseLighthouseArgs(["--base-url", "https://site.example", "--mobile-only", "--no-guide"], {});
  assert.equal(options.baseUrl, "https://site.example");
  assert.deepEqual(options.formFactors, ["mobile"]);
  assert.equal(options.skipGuide, true);
  assert.throws(() => parseLighthouseArgs(["--mobile-only", "--desktop-only"], {}), /mutually exclusive/);
  assert.throws(() => parseLighthouseArgs(["--mystery"], {}), /Unknown/);
  assert.throws(() => parseLighthouseArgs(["--guide", "/about"], {}), /guide path/);

  const loaded = loadBudgets(join(process.cwd(), "perf-budget.json"));
  assert.equal(loaded.mobile.performanceScoreMin, 85);
  assert.equal(loaded.mobile.lcpMsMax, 2500);
  assert.equal(loaded.mobile.clsMax, 0.1);
  assert.equal(loaded.mobile.tbtMsMax, 200);
  assert.equal(loaded.mobile.jsBytesMax, 204800);

  const dir = mkdtempSync(join(tmpdir(), "lh-budgets-"));
  const file = join(dir, "budgets.json");
  writeFileSync(file, JSON.stringify({ mobile: budgets.mobile }));
  assert.throws(() => loadBudgets(file), /Invalid budgets file/);
  assert.throws(() => loadBudgets(join(dir, "missing.json")), /Cannot read budgets file/);
  assert.ok(readFileSync(file, "utf8").length > 0);
});
