import type { NextConfig } from "next";
import { buildPagePreviewRewriteSource } from "./src/features/pages/reserved-slugs";

const isProd = process.env.NODE_ENV === "production";

// Static header CSP (no per-request nonce, so public routes stay prerendered /
// ISR and cache-first). Trade-off: Next's inline bootstrap scripts
// (self.__next_f.push flight data, runtime chunks) cannot be allow-listed by
// hash in a static header, so script-src needs 'unsafe-inline'.
// JSON-LD (<script type="application/ld+json">) is non-executable data and is
// not governed by script-src. Move to hashes/nonces later if the cost allows.
const contentSecurityPolicy = [
  // Fallback for any fetch directive not listed below.
  "default-src 'self'",
  // Self-hosted bundles + Next's inline bootstrap (see note above);
  // 'unsafe-eval' only in dev for React debugging / HMR.
  // https://www.youtube.com hosts ONLY the IFrame Player API loader
  // (src/components/learner/lesson-video-player.tsx); the video itself stays
  // in the privacy-enhanced frame-src origin below.
  `script-src 'self' 'unsafe-inline' https://www.youtube.com${isProd ? "" : " 'unsafe-eval'"}`,
  // Same-origin CSS; React style={{}} attributes and Next-inlined CSS need
  // 'unsafe-inline'.
  "style-src 'self' 'unsafe-inline'",
  // Own images, next/image (/_next/image), inline data: and blob: previews.
  "img-src 'self' data: blob:",
  // System fonts only (no next/font, no Google Fonts); data: for inlined assets.
  "font-src 'self' data:",
  // fetch/XHR/server actions to own origin (+ HMR websocket in dev).
  `connect-src 'self'${isProd ? "" : " ws: wss:"}`,
  // Lesson videos: only the privacy-enhanced YouTube embed origin used by
  // src/features/courses/youtube.ts.
  "frame-src https://www.youtube-nocookie.com",
  // No plugins / <object> / <embed>.
  "object-src 'none'",
  // Block <base> tag injection from rewriting relative URLs.
  "base-uri 'self'",
  // Forms (incl. login) may only post to this origin.
  "form-action 'self'",
  // Only same-origin framing; matches X-Frame-Options: SAMEORIGIN.
  "frame-ancestors 'self'",
  // Workers from own origin only (blob: for bundler-generated workers).
  "worker-src 'self' blob:",
  // Upgrade http subresources; production only so local http dev still works.
  ...(isProd ? ["upgrade-insecure-requests"] : []),
].join("; ");

// Report-only twin of the enforced policy with a stricter script-src (no
// 'unsafe-inline') so violations are observed without breaking the site.
// report-uri keeps legacy browsers reporting; Reporting-Endpoints is the
// modern channel. Both point at the same first-party collector.
const reportOnlyCsp = [
  "default-src 'self'",
  "script-src 'self' https://www.youtube.com",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "frame-src https://www.youtube-nocookie.com",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "worker-src 'self' blob:",
  "report-uri /api/csp-report",
  "report-to csp",
].join("; ");

const securityHeaders = [
  { key: "Content-Security-Policy", value: contentSecurityPolicy },
  { key: "Content-Security-Policy-Report-Only", value: reportOnlyCsp },
  { key: "Reporting-Endpoints", value: 'csp="/api/csp-report"' },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "SAMEORIGIN" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  {
    key: "Permissions-Policy",
    value:
      "camera=(), microphone=(), geolocation=(), browsing-topics=(), payment=(), usb=()",
  },
  { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
  { key: "Cross-Origin-Resource-Policy", value: "same-origin" },
  {
    key: "Strict-Transport-Security",
    value: "max-age=63072000; includeSubDomains; preload",
  },
];

const nextConfig: NextConfig = {
  poweredByHeader: false,
  // On Cloudflare Workers /_next/image returned originals unresized through an
  // extra Worker hop. A custom loader serves pre-generated static WebP variants
  // (npm run images:variants) so phones download phone-sized photos.
  images: {
    loader: "custom",
    loaderFile: "./src/lib/image-loader.ts",
    deviceSizes: [480, 768, 1080, 1440],
    imageSizes: [],
  },
  reactStrictMode: true,
  serverExternalPackages: ["wrangler", "miniflare", "esbuild"],
  // Static pages that read D1 at build time each start a local workerd on the
  // same SQLite file. Next spawns a second prerender worker once there are
  // more than 25 static pages (the default), and two workers racing on that
  // file fail the build with SQLITE_BUSY_RECOVERY. One worker is plenty for
  // this site's page count.
  experimental: {
    staticGenerationMinPagesPerWorker: 1000,
  },
  // Staff preview (?preview=true) must read the session, which would make the
  // public article routes dynamic. Rewrite it to dedicated dynamic routes so
  // /guides/[slug], /field-notes/[slug] and /go/[slug] stay static/ISR. The
  // browser URL is unchanged. beforeFiles so it wins over the dynamic segment.
  async rewrites() {
    return {
      beforeFiles: [
        // IndexNow key file: /<key>.txt proves domain ownership to search
        // engines (https://www.indexnow.org/documentation). The regex scope
        // (8-128 hex chars) keeps /robots.txt and every other route
        // untouched; the API route 404s unless the segment exactly equals
        // the configured INDEXNOW_KEY.
        {
          source: "/:key([0-9a-fA-F]{8,128})\\.txt",
          destination: "/api/indexnow-key/:key",
        },
        {
          source: "/guides/:slug",
          has: [{ type: "query" as const, key: "preview", value: "true" }],
          destination: "/preview/guides/:slug",
        },
        {
          source: "/field-notes/:slug",
          has: [{ type: "query" as const, key: "preview", value: "true" }],
          destination: "/preview/field-notes/:slug",
        },
        {
          source: "/go/:slug",
          has: [{ type: "query" as const, key: "preview", value: "true" }],
          destination: "/preview/landing-pages/:slug",
        },
        {
          // Constrained to non-reserved slugs (see reserved-slugs.ts, the
          // single source of truth): without the regex, this beforeFiles
          // rewrite would steal /admin, /api, /learn, /login, /signup,
          // /sitemap.xml, /robots.txt, ... whenever ?preview=true is set.
          source: buildPagePreviewRewriteSource(),
          has: [{ type: "query" as const, key: "preview", value: "true" }],
          destination: "/preview/pages/:slug",
        },
      ],
      afterFiles: [],
      fallback: [],
    };
  },
  async headers() {
    return [
      {
        source: "/certificates/:path*",
        headers: [{ key: "Cache-Control", value: "no-store" }],
      },
      // Batch G: auth-recovery pages and the internal email-drain route are
      // private, no-store (matching the certificates rule above).
      {
        source: "/forgot-password",
        headers: [{ key: "Cache-Control", value: "private, no-store" }],
      },
      {
        source: "/reset-password",
        headers: [{ key: "Cache-Control", value: "private, no-store" }],
      },
      {
        source: "/email-verified",
        headers: [{ key: "Cache-Control", value: "private, no-store" }],
      },
      // Batch I: Studio People pages carry private learner data.
      {
        source: "/admin/people/:path*",
        headers: [{ key: "Cache-Control", value: "private, no-store" }],
      },
      {
        source: "/api/cron/email-drain",
        headers: [{ key: "Cache-Control", value: "private, no-store" }],
      },
      // IndexNow drain is the same class of internal cron target.
      {
        source: "/api/cron/indexnow-drain",
        headers: [{ key: "Cache-Control", value: "private, no-store" }],
      },
      {
        source: "/:path*",
        headers: securityHeaders,
      },
    ];
  },
};

export default nextConfig;
