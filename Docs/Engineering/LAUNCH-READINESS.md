# Launch readiness

Acceptance results, rollback runbook and staging review for the production site. Re-run the acceptance checks before any launch announcement and after major releases. Code wins when it drifts; update this file with the code.

## 1. Acceptance run (2026-11-29, production)

| Area | Check | Result |
|---|---|---|
| Public routes | `/`, `/about`, `/courses`, `/guides`, `/field-notes`, `/coaching`, `/workshop`, `/mission-01`, `/ai-recruiter-os`, `/contact`, `/privacy`, `/terms`, `/cookies`, `/login`, `/signup`, `/forgot-password`, `/robots.txt`, `/sitemap.xml` | All 200. Server time to first byte ~0.25–0.4 s. |
| Gated routes | `/learn`, `/admin` | 307 to sign-in, `private, no-store`. |
| Not found | unknown path | 404, `no-store`. |
| Canonical host | `www.` | 308 to the apex. |
| **HTTPS** | `http://` | **Gap: served over plain HTTP (200), no redirect.** HSTS is set (2 years, preload), so returning browsers upgrade, but first visits and crawlers can land on HTTP. Fix: turn on Cloudflare **Always Use HTTPS** for the zone (owner action) or redirect in the Worker. |
| Security headers | HSTS, CSP, `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy` | Present. |
| Sitemap | `/sitemap.xml` | 14 URLs; drafts, trashed and noindex content excluded. |
| Migrations | `wrangler d1 migrations list DB --env production --remote` | Up to date (43 files, none pending). |
| Secrets | names only | Auth secret, SMTP credentials and sender, IndexNow key present. |
| Background jobs | email outbox, IndexNow queue, trash purge, audit pruning (5-minute cron) | Outbox: all sent, none failed. IndexNow queue empty. |
| Edge health | `npm run edge:health -- --env production` (24 h) | 0 errors. CPU p50 ~11 ms, p99 ~400 ms. The script reports FAIL only because 8 requests ended as `clientDisconnected` (visitors leaving mid-load), not errors. |
| Performance | `npm run perf:lighthouse` (lab) | Desktop 98–100. Mobile 89–98; LCP over the 2.5 s budget on home, coaching, workshop and guides (hero image). See `PERFORMANCE-BUDGET.md`. |

Note on intermittent slow requests seen from one test machine: the delay was entirely in the TCP connect to one Cloudflare anycast address (~12.5 s), with normal server timing. It is a client network path issue, not the site; re-check from another network if it recurs.

### Risks to watch

- **CPU on Workers Free:** median ~11 ms against the 10 ms Free limit, with no errors so far. Watch `edge:health` as traffic grows; the paid plan removes the limit.
- **Mobile LCP:** fix the hero image path first (largest mobile win).

## 2. Rollback runbook

Migrations are additive by rule, so rolling the code back never needs a schema rollback.

1. **Find the last good version:** `npx wrangler deployments list --env production` (or `npx wrangler versions list --env production`).
2. **Roll the Worker back:** `npx wrangler rollback <version-id> --env production`. Takes effect in seconds. Verify with the acceptance routes above.
3. **Data (only if a release corrupted data):** D1 Time Travel restores the database to any point in the last 30 days.
   - Get a bookmark before risky changes: `npx wrangler d1 time-travel info DB --env production`.
   - Restore: `npx wrangler d1 time-travel restore DB --env production --bookmark=<bookmark>` (or `--timestamp=<unix>`). This overwrites current data; take a fresh bookmark first so the restore can itself be undone.
4. **Cache:** after a rollback, run `npm run prewarm` so cached pages are rebuilt by the restored version.
5. **Email:** if a release sends bad email, remove `SMTP_PASSWORD` (`npx wrangler secret delete SMTP_PASSWORD --env production`) to stop delivery; queued mail waits in the outbox and resumes when the secret is restored.
6. **DNS / domain:** Cloudflare DNS changes are instant to revert in the dashboard; DNSSEC is on, so registrar changes need the DS record kept in sync.

Who decides: production rollbacks are an owner call except during an outage, when restoring the last good version first and explaining after is the expected behaviour.

## 3. Staging review

- **What exists:** `dh-cputest` on workers.dev, with its own D1 database and R2 buckets (`wrangler.jsonc` env `cputest`). It was several releases behind until 2026-11-30, when it was redeployed from `main` (migrations already current). Workers Builds should keep it in sync from `main`, but its build history isn't visible to the CLI token; check the dashboard if it falls behind again.
- **Release step:** `npm run deploy:staging` now deploys the same commit to staging first (see `DEPLOYMENT.md`).
- **Recommendation:** before each production deploy, apply migrations and deploy the same commit to `cputest`, run the acceptance routes and the Worker e2e against it, then deploy production. This catches environment-only problems (bindings, secrets, cron) that local CI can't.
