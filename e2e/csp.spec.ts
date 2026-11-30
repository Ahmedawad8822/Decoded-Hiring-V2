import { test, expect, type ConsoleMessage } from "@playwright/test";

// Verifies the static Content-Security-Policy header is present on every key
// surface and that real page loads trigger no CSP violations.
const routes = [
  "/",
  "/guides",
  "/field-notes",
  "/coaching",
  "/workshop",
  "/about",
  "/login",
  "/admin/login",
  "/learn", // redirects (to login) for anonymous visitors
];

type CspWindow = { __cspViolations: string[] };

for (const route of routes) {
  test(`CSP header present and no violations: ${route}`, async ({ page }) => {
    const consoleCsp: string[] = [];
    page.on("console", (msg: ConsoleMessage) => {
      const text = msg.text();
      // Report-only warnings ("[Report Only] ...") are expected noise from
      // the stricter twin; only enforced violations fail the spec.
      if (/report[ -]only/i.test(text)) return;
      if (/content security policy|violates the following/i.test(text)) {
        consoleCsp.push(text);
      }
    });
    await page.addInitScript(() => {
      (window as unknown as CspWindow).__cspViolations = [];
      document.addEventListener("securitypolicyviolation", (e) => {
        // The report-only twin deliberately bans inline scripts to learn
        // what a stricter policy would break; only enforced violations fail.
        if ((e as SecurityPolicyViolationEvent).disposition === "report") {
          return;
        }
        (window as unknown as CspWindow).__cspViolations.push(
          `${e.violatedDirective} blocked ${e.blockedURI}`,
        );
      });
    });

    const response = await page.goto(route);
    expect(response).not.toBeNull();
    const csp = response!.headers()["content-security-policy"];
    expect(csp, "CSP header").toBeTruthy();
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("frame-ancestors 'self'");
    expect(csp).toContain("frame-src https://www.youtube-nocookie.com");
    // Learner polish: the lesson player loads the YouTube IFrame API script.
    expect(csp).toContain("https://www.youtube.com");

    // Report-only twin: stricter script-src (no 'unsafe-inline') plus the
    // collector endpoints; enforced policy above stays exactly as before.
    const reportOnly =
      response!.headers()["content-security-policy-report-only"];
    expect(reportOnly, "report-only CSP header").toBeTruthy();
    expect(reportOnly).toContain("script-src 'self' https://www.youtube.com");
    // No 'unsafe-inline' in the script-src directive (style-src keeps its
    // own 'unsafe-inline' for React inline styles).
    const scriptSrc = reportOnly
      .split(";")
      .map((part) => part.trim())
      .find((part) => part.startsWith("script-src"));
    expect(scriptSrc, "report-only script-src").toBeTruthy();
    expect(scriptSrc).not.toContain("unsafe-inline");
    expect(reportOnly).toContain("object-src 'none'");
    expect(reportOnly).toContain("base-uri 'self'");
    expect(reportOnly).toContain("frame-ancestors 'none'");
    expect(reportOnly).toContain("form-action 'self'");
    expect(reportOnly).not.toContain("upgrade-insecure-requests"); // ignored in report-only
    expect(reportOnly).toContain("report-uri /api/csp-report");
    const endpoints = response!.headers()["reporting-endpoints"];
    expect(endpoints, "Reporting-Endpoints header").toBeTruthy();
    expect(endpoints).toContain("/api/csp-report");

    // page.goto already waited for "load"; networkidle is discouraged by Playwright
    // and flaky with dev-server HMR connections. Settle on a paint instead.
    await page.evaluate(
      () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))),
    );
    const violations = await page.evaluate(
      () => (window as unknown as CspWindow).__cspViolations,
    );
    expect(violations).toEqual([]);
    expect(consoleCsp).toEqual([]);
  });
}
