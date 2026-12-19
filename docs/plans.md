# Paid plans

Status (19 Dec 2026): limits and the billing core are built. Checkout is not: the billing provider (merchant of record) is not chosen yet.

Everything free today stays free. Plans only change how much you can do each day. Billing is monthly only, no annual price.

| | Free | Developer | Pro |
| --- | --- | --- | --- |
| Price per month | $0 | $5.99 | $12.99 |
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
| Billing core: validate and apply one provider event | `api/_lib/billing.js` |
| Tables and SQL functions | `supabase/migrations/20261217_plans.sql`, `20261219_billing_core.sql` |
| Pricing page, "Your plan" box, quota message | `frontend/src/content/pages/pricing.html`, `PricingActions.tsx`, `PlanSummary.tsx`, `Scanner.tsx` |

The GitHub Action and CLI run on the user's machine and are never counted. `analyze-diff` (patch verify) is not metered; it is bounded by its size limits (and by the Vercel Firewall rate limit, if you have set one).

## Switches

| Variable | Effect |
| --- | --- |
| `DAILY_LIMITS=0` | Turns the daily limits off. Plans still decide history and watches. Keep it set in Production until checkout is live (otherwise today's free users drop to 1 scan a day with nothing to buy), and use it as the emergency off switch. |
| `USAGE_HASH_SALT` | Salt for the signed-out IP hash. Falls back to the service key, then to a fixed string. Set a long random value in Production. |

The meter fails open: a missing table or a Supabase error logs and lets the request through. A refund is given back for failures that did no real work (see `shouldRefund`).

## SQL

Run `supabase/migrations/v3-migrations-combined.sql` in the Supabase SQL editor of each project (preview, then production). It is idempotent and in date order. The two plan migrations are the last two sections. Tested on Postgres 16, twice in a row.

## Billing core contract

`applyBillingEvent(supabase, event)` in `api/_lib/billing.js` is everything that must not go wrong, in one SQL transaction (`public.apply_billing_event`, callable only by `service_role`):

| Result | Meaning | Answer the provider with |
| --- | --- | --- |
| `applied` | `user_plans` written | 200 |
| `duplicate` | event id already seen for that provider | 200 |
| `stale` | older than the last event applied to that user | 200 |
| `other_sub` | a cancel for a different subscription than the one the user is entitled on (a plan switch) | 200 |
| `no_user` | the user id is not an account; nothing recorded, logged | 200 |
| `invalid_event` | the adapter's mapping is wrong | 400 |
| `storage_error` | nothing written | 500, so the provider retries |

An adapter does only the provider-specific work:

1. Read the raw body and verify the signature with the provider's secret. Unsigned or wrong signature: 401, nothing else runs.
2. Map the event to: `provider`, `eventId`, `type`, `occurredAt`, `userId`, `plan` (`developer` or `pro`), `status` (`active`, `trialing`, `past_due`, `canceled`, `expired`), `subscriptionId`, optional `customerId` and `currentPeriodEnd`.
3. `userId` comes from custom data set at checkout from the signed-in session, never from an email address.
4. Map the provider's product or price ids to `developer` and `pro` from environment variables, not from code.
5. Call `applyBillingEvent`, answer as in the table.

Entitlements are written only here. `effectivePlan` reads them: `past_due` keeps the plan while the card is retried, and a plan stays 3 days after the paid period ends in case the renewal event is late.

## Not built: depends on the provider

Checkout button and return page, the webhook route and its signature check, the customer portal link, cancel and refund wording, terms and privacy changes, the live pricing buttons (today they only count interest). The webhook needs the last free function slot (11 of 12 are used on Hobby) or a branch inside `api/scans/[scanId].js`.

When the provider is chosen, confirm before writing any code:

1. Pays out to India, in what currency, fees, payout threshold, KYC for an individual or sole proprietor.
2. Acts as seller of record for tax (VAT, GST, US sales tax) and handles invoices.
3. Monthly subscriptions in USD at $5.99 and $12.99, plan switch with proration, cancel at period end.
4. Webhooks: signed, retried, carry a unique event id and a time, and carry custom data from checkout.
5. Hosted customer portal (update card, cancel, invoices).
6. Sandbox for end-to-end tests, refund rules and chargeback fees.
7. Allows a developer-tool SaaS and has no minimum volume.

Changes then needed outside the adapter: `terms.html` (section 5 says "free of charge", add paid-plan, refund and seller terms), `privacy.html` (name the provider; "we do not collect payment information" stays true only if card data never reaches REPO-SIGHT), `pricing.html` (replace "Paid plans are not open yet"), and the `/api/event` `pro_interest` buttons.
