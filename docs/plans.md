# Paid plans

Status (20 Dec 2026): limits, the billing core and Razorpay checkout are built. Checkout stays closed until the Razorpay keys, the two plans and the webhook are set up (see Razorpay setup). It has been tested against a faked Razorpay and a real Postgres, not yet against Razorpay itself: run the test-mode checklist below first.

Every metric is free on public repositories. Scanning private repositories is paid (decided 31 Dec 2026); otherwise plans only change how much you can do each day. Billing is monthly only, no annual price.

| | Free | Developer | Pro |
| --- | --- | --- | --- |
| Price per month | ₹0 | ₹199 | ₹499 |
| Private repositories (different ones, any 30 days) | 0 | 5 | 25 |
| Scans per day | 1 | 5 | 25 |
| AI explanations per day | 5 | 15 | 50 |
| Full reports kept | 5 | 25 | 25 |
| Repositories with email alerts | 1 | 5 | 15 |

A signed-out visitor gets the Free limits, counted per salted hash of the IP address (never the address itself). The numbers live in one place: `PLANS` in `api/_lib/plans.js`. The pricing page text and `scripts/plans.test.mjs` must match it.

## Where things are

| Piece | File |
| --- | --- |
| Plan numbers, who is on which plan, the daily meter | `api/_lib/plans.js` |
| `GET /api/scans/plan` (served by `api/scans/[scanId].js`, no new function) | `handlePlan` in `api/_lib/plans.js` |
| Meter on scans, file scans and AI explanations | `api/analyze.js`, `api/analyze-file.js`, `api/explain-finding.js` |
| Watch limit per plan | `api/_lib/watch.js` |
| Private-repo gate: asked after GitHub says the repo is private, before the download | `admitPrivateRepo` in `api/_lib/plans.js`, `fetchSource` in `api/analyze.js`, `supabase/migrations/20261231_private_repo_slots.sql` |
| Billing core: validate and apply one provider event | `api/_lib/billing.js` |
| Razorpay adapter: config, webhook signature, event mapping, subscription calls | `api/_lib/razorpay.js` |
| Checkout, cancel and the signed webhook (`POST /api/scans/checkout`, `/cancel-plan`, `/razorpay-webhook`, served by `api/scans/[scanId].js`) | `api/_lib/billingRoutes.js` |
| Razorpay Checkout window, cancel call | `frontend/src/lib/billing.ts` |
| Tables and SQL functions | `supabase/migrations/20261217_plans.sql`, `20261219_billing_core.sql`, `20261220_razorpay.sql` |
| Pricing page (subscribe buttons once checkout is open), "Your plan" box (every limit, used today, Cancel), quota message | `frontend/src/content/pages/pricing.html`, `PricingActions.tsx`, `PlanSummary.tsx`, `Scanner.tsx` |
| Usage meter under the scan button, Upgrade link on a spent explain limit | `QuotaNote.tsx`, `ReportView.tsx` |
| Cancellation and refund policy, terms, privacy | `frontend/src/content/pages/refund.html`, `terms.html`, `privacy.html` |

The GitHub Action and CLI run on the user's machine and are never counted. `analyze-diff` (patch verify) is not metered; it is bounded by its size limits (and by the Vercel Firewall rate limit, if you have set one).

## Switches

| Variable | Effect |
| --- | --- |
| `DAILY_LIMITS=0` | Turns the daily limits off. Plans still decide history and watches. Keep it set in Production until checkout is live (otherwise today's free users drop to 1 scan a day with nothing to buy), and use it as the emergency off switch. `GET /api/scans/plan` reports `enforced: false` while it is set, and the browser then hides the "x of y used" meters. **To make the Free, Developer and Pro limits bite in Production, delete this variable and redeploy.** |
| `PRIVATE_GATE=0` | Keeps private-repo scans open to every plan. The gate is on only while checkout is open. Existing users scan private repos free today, so before opening checkout in Production, set this, announce the date, then delete it. |
| `USAGE_HASH_SALT` | Salt for the signed-out IP hash. Falls back to the service key, then to a fixed string. Set a long random value in Production. |

The meter fails open: a missing table or a Supabase error logs and lets the request through. A refund is given back for failures that did no real work (see `shouldRefund`). The private-repo gate refuses Free whatever the database says, and lets a paid user through if the slot table cannot be used. A scan that fails gives back a place it newly took.

The GitHub Action and CLI still scan private code for free on the user's own machine. What is sold is the hosted scan and what comes with it.

## SQL

Run `supabase/migrations/v3-migrations-combined.sql` in the Supabase SQL editor of each project (preview, then production). It is idempotent and in date order. Private repositories need the last section, `20261231_private_repo_slots.sql`; it can be run on its own if the rest is already applied. Tested on Postgres 16.

## Billing core contract

`applyBillingEvent(supabase, event)` in `api/_lib/billing.js` is everything that must not go wrong, in one SQL transaction (`public.apply_billing_event`, callable only by `service_role`):

| Result | Meaning | Answer the provider with |
| --- | --- | --- |
| `applied` | `user_plans` written | 200 |
| `duplicate` | event id already seen for that provider | 200 |
| `stale` | older than the last event applied to that user | 200 |
| `other_sub` | a cancel for a different subscription than the one the user is entitled on (a plan switch) | 200 |
| `no_user` | the user id is not an account; nothing recorded, logged | 200 |
| `invalid_event` | the adapter's mapping is wrong | 200 and logged (a 4xx makes Razorpay retry for a day, then switch the webhook off) |
| `storage_error` | nothing written | 500, so the provider retries |

Entitlements are written only here. `effectivePlan` reads them: `past_due` keeps the plan while the card is retried, and a plan stays 3 days after the paid period ends in case the renewal event is late.

## Razorpay

Razorpay is a payment gateway, not a merchant of record. REPO-SIGHT is the seller: invoices, GST and any tax abroad are the seller's duty, not Razorpay's. Settlement is in INR. Ask your CA before taking the first live payment.

How it works:

1. The signed-in user clicks Subscribe. `POST /api/scans/checkout` creates a Razorpay subscription on the server with the user id in `notes` (only our server can set it) and returns the public key id and the subscription id.
2. The browser opens Razorpay Checkout for that subscription. What Checkout reports back is not trusted and not used.
3. Razorpay sends signed webhooks to `POST /api/scans/razorpay-webhook`. The signature is checked over the raw bytes, the event is mapped (table below) and applied through the billing core. The plan changes only here. The page polls `GET /api/scans/plan` until it flips.
4. Cancel: `POST /api/scans/cancel-plan` asks Razorpay to stop at the end of the period (`cancel_at_cycle_end`) and sets `cancel_requested_at` (display only). The plan ends when Razorpay's cancelled event arrives.
5. Switching paid plans buys a new subscription whose `notes.replaces` names the old one. When the new one is active the webhook ends the old one immediately (before recording the new one, so a failure is retried), and the old one's later cancelled event is ignored (`other_sub`). Unused days are not refunded; the policy page says so.

| Razorpay event | Status applied |
| --- | --- |
| `subscription.activated`, `charged`, `resumed` | `active` |
| `subscription.pending` | `past_due` (the plan is kept while Razorpay retries the card) |
| `subscription.halted`, `completed`, `paused` | `expired` |
| `subscription.cancelled` | `canceled` |
| `subscription.updated` | from the entity's `status` |
| `authenticated`, `created`, anything else | ignored: nothing has been paid |

A subscription without `notes.user_id` (one made by hand in the Dashboard) or with an unknown plan id is ignored with a 200.

Body reading: the webhook reads the raw stream with `data` and `end` events and never touches `req.body`. Vercel's Node runtime reads the body up front and replays it to those listeners (checked in `@vercel/node` 42), so the bytes are the original ones. If the webhook ever answers 401 with the right secret, check this first. There is no `bodyParser` switch in that runtime, so none is used. All three routes live in `api/scans/[scanId].js`: no new function (the static site counts toward Hobby's 12, so `api/` stays at 11 files, which a test enforces).

### Razorpay setup (test mode first)

1. In the Dashboard, switch to Test mode. Turn on Subscriptions. Plans are in INR, so Indian cards, UPI AutoPay and eMandate can pay them. Whether a card issued outside India can pay an INR subscription is not checked here: ask Razorpay support before promoting if you want customers outside India.
2. Create two monthly plans in INR: Developer 199 and Pro 499 (the Dashboard takes rupees; the API uses paise: 19900 and 49900). Copy the two `plan_...` ids.
3. Create API keys (key id `rzp_test_...` and its secret).
4. Add a webhook: URL `https://<preview or production domain>/api/scans/razorpay-webhook`, a secret you choose, and the events `subscription.activated`, `charged`, `pending`, `halted`, `cancelled`, `completed`, `paused`, `resumed`, `updated`.
5. In Vercel set (Preview scope for test mode, Production scope for live; never put test keys in Production):

| Variable | Value |
| --- | --- |
| `RAZORPAY_KEY_ID` | `rzp_test_...` or `rzp_live_...` |
| `RAZORPAY_KEY_SECRET` | the key secret (server only) |
| `RAZORPAY_WEBHOOK_SECRET` | the webhook secret from step 4 |
| `RAZORPAY_PLAN_DEVELOPER` | `plan_...` |
| `RAZORPAY_PLAN_PRO` | `plan_...` |
| `RAZORPAY_TOTAL_COUNT` | optional, billing cycles per subscription, 1 to 120 (default 120) |

Checkout opens only when all five are valid: `GET /api/scans/plan` then answers `checkout: true` and the pricing page shows Subscribe buttons. Remove any one and it falls back to counting interest.

### Before testing on a preview

- **Webhook access.** Preview deployments sit behind Vercel Authentication, so Razorpay cannot reach them as they are. Create a Protection Bypass for Automation secret (Vercel project, Settings, Deployment Protection) and add `?x-vercel-protection-bypass=<secret>` to the test-mode webhook URL. Use the branch URL, which does not change between deployments.
- **Which database.** Checked 22 Dec 2026: the preview API queried the production Supabase project, which did not yet have the plan tables, so checkout answers 500. Either run the SQL there (and delete test rows from `user_plans` and `billing_events` before going live), or give Preview its own project: set `SUPABASE_URL`, the server key, `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY` together, because the browser otherwise signs in to production.

### Test-mode checklist (preview deployment, Razorpay test card)

1. Run the SQL (`v3-migrations-combined.sql`) in the Supabase project the preview uses.
2. Sign in, open the pricing page, subscribe to Developer with a test card. Expect: the payment window opens, then "You are on Developer now" within about a minute; `user_plans` has one row; Razorpay's webhook log shows 200.
3. Account box shows the next payment date. Click Cancel plan: the box says it ends on that date; Razorpay shows the subscription cancelling at cycle end.
4. Subscribe to Pro while on Developer: the old subscription is cancelled in Razorpay, the new one is active, the plan is Pro.
5. Use Razorpay's "resend webhook" on one event: the log shows 200 and `billing_events` still has one row for it (duplicate).
6. Check that `total_count` 120 is accepted. If Razorpay rejects it, set `RAZORPAY_TOTAL_COUNT` lower.
7. Private repos: on a Free account a private scan answers "on the Developer and Pro plans"; on Developer it works, and a sixth different private repo is refused. A public repo scanned with the Private box ticked stays free.
8. Only then: live keys, live plans and a live webhook in Production scope, a real card for the lowest plan, and a refund of it to prove the policy works.

Not built: refunds are done by hand in the Razorpay Dashboard; plan changes at the end of the cycle (Razorpay's `schedule_change_at`) are not used because the entity's plan id during a scheduled change is not documented; there is no invoice or tax handling.

## One-time purchases (`RAZORPAY_ONE_TIME=1`)

Sells 30 days of a plan as a single Razorpay order: no mandate, no auto-renewal. Add the `order.paid` event to the Razorpay webhook. Unset the variable to go back to subscriptions. The terms and refund pages still describe subscriptions; update them before using this in production.
