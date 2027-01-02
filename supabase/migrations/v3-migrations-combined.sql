-- REPO-SIGHT V3: all migrations from supabase/migrations, in date order.
-- Every statement is idempotent (if not exists / drop ... if exists), so re-running is safe.
-- Paste into the Supabase SQL editor of ONE project at a time, then reload the API schema cache.

-- ===== 20261120_events.sql =====
-- Phase 0 (G0): usage events for the retention baseline.
-- Run once in the Supabase SQL editor of EACH project (production and preview).
--
-- Privacy: no IP address, user agent or browser identifier is stored. user_id is set only for
-- signed-in users; repo_key only for scans of PUBLIC repos ("owner/repo", lowercase).
-- Writes come from the serverless functions with the service-role key. RLS is on with no
-- policies, so the anon and authenticated roles cannot read or write this table.

create table if not exists public.events (
  id         bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  name       text not null check (name in ('scan_completed', 'badge_copied', 'sign_in')),
  user_id    uuid,
  repo_key   text check (repo_key is null or char_length(repo_key) <= 140),
  meta       jsonb not null default '{}'::jsonb check (pg_column_size(meta) <= 1024)
);

create index if not exists events_name_created_idx on public.events (name, created_at desc);
create index if not exists events_repo_created_idx on public.events (repo_key, created_at) where repo_key is not null;

alter table public.events enable row level security;

-- ===== 20261121_repo_latest.sql =====
-- Phase 1, item 1: latest PUBLIC scan per repository, so the README badge and the
-- scorecard follow the repo instead of freezing on one scan.
-- Run once in the Supabase SQL editor of EACH project (production and preview).
--
-- Only public-repo scans of the default branch are written (api/analyze.js). Private
-- repos never get a row, so the badge cannot reveal them. Writes use the service-role
-- key; RLS is on with no policies, so anon and authenticated roles cannot touch it.
-- To take a repo's badge and scorecard down on request:
--   update public.repo_latest set removed = true where repo_key = 'owner/repo';

create table if not exists public.repo_latest (
  repo_key     text primary key check (char_length(repo_key) <= 140 and repo_key = lower(repo_key)),
  scan_id      uuid not null,
  health_grade text not null check (health_grade in ('A', 'B', 'C', 'D', 'F')),
  health_score numeric not null check (health_score >= 0 and health_score <= 100),
  scanned_at   timestamptz not null default now(),
  removed      boolean not null default false
);

alter table public.repo_latest enable row level security;

-- ===== 20261127_scan_history.sql =====
-- Phase 2 item 5: compact per-scan history for trends. Run once in the Supabase SQL editor of
-- EACH project (production and preview), before the code that writes it is deployed.
--
-- One small row per scan of a signed-in user (about 200 bytes; no code, paths or findings), kept
-- after the full report is evicted from user_scans' five-scan window. Rows are removed with the
-- account. Writes come from the serverless functions with the service-role key; a signed-in user
-- can read only their own rows (for the trend chart). No client can insert, update or delete.

create table if not exists public.scan_history (
  id                    bigint generated always as identity primary key,
  user_id               uuid not null references auth.users (id) on delete cascade,
  repo_key              text not null check (char_length(repo_key) <= 140),
  scan_id               uuid not null unique,
  commit_sha            text check (commit_sha is null or commit_sha ~ '^[0-9a-f]{40}$'),
  branch                text check (branch is null or char_length(branch) <= 100),
  engine_version        text not null check (char_length(engine_version) <= 20),
  health_score          numeric(5, 2) not null check (health_score between 0 and 100),
  health_grade          text check (health_grade is null or char_length(health_grade) <= 2),
  score_complexity      numeric(5, 2) check (score_complexity is null or score_complexity between 0 and 100),
  score_function_length numeric(5, 2) check (score_function_length is null or score_function_length between 0 and 100),
  score_comments        numeric(5, 2) check (score_comments is null or score_comments between 0 and 100),
  score_todo            numeric(5, 2) check (score_todo is null or score_todo between 0 and 100),
  score_nesting         numeric(5, 2) check (score_nesting is null or score_nesting between 0 and 100),
  tier_critical         integer not null default 0 check (tier_critical >= 0),
  tier_high             integer not null default 0 check (tier_high >= 0),
  tier_medium           integer not null default 0 check (tier_medium >= 0),
  tier_low              integer not null default 0 check (tier_low >= 0),
  files_analyzed        integer not null default 0 check (files_analyzed >= 0),
  total_lines           integer not null default 0 check (total_lines >= 0),
  partial               boolean not null default false,
  scanned_at            timestamptz not null default now()
);

create index if not exists scan_history_user_repo_time_idx
  on public.scan_history (user_id, repo_key, scanned_at desc);

alter table public.scan_history enable row level security;

drop policy if exists scan_history_select_own on public.scan_history;
create policy scan_history_select_own on public.scan_history
  for select to authenticated
  using (user_id = (select auth.uid()));

-- ===== 20261128_scan_baselines.sql =====
-- Phase 2 item 5.4: one baseline per user and repo, for "new since baseline". Run once in the
-- Supabase SQL editor of EACH project (production and preview), before the code that writes it is
-- deployed.
--
-- A baseline keeps no code, paths or messages: only finding GROUPS, i.e. for each finding
-- fingerprint hash (api/_lib/fingerprint.js) how many findings had it, e.g. {"<24 hex>": 3}. That is
-- all "is this finding new?" needs, and it stays small (at most 5000 groups, enforced in
-- api/_lib/baseline.js). It is kept separate from user_scans, whose full reports are evicted after
-- the user's fifth scan. Rows are removed with the account. Writes come only from api/baseline.js
-- with the service-role key; a signed-in user can read only their own row. No client can insert,
-- update or delete.

create table if not exists public.scan_baselines (
  user_id        uuid not null references auth.users (id) on delete cascade,
  repo_key       text not null check (char_length(repo_key) <= 140),
  scan_id        uuid not null,
  engine_version text check (engine_version is null or char_length(engine_version) <= 20),
  health_score   numeric(5, 2) check (health_score is null or health_score between 0 and 100),
  finding_count  integer not null default 0 check (finding_count >= 0),
  groups         jsonb not null default '{}'::jsonb check (jsonb_typeof(groups) = 'object'),
  scanned_at     timestamptz not null,
  set_at         timestamptz not null default now(),
  primary key (user_id, repo_key)
);

alter table public.scan_baselines enable row level security;

drop policy if exists scan_baselines_select_own on public.scan_baselines;
create policy scan_baselines_select_own on public.scan_baselines
  for select to authenticated
  using (user_id = (select auth.uid()));

-- ===== 20261129_repo_watches.sql =====
-- Phase 2 item 6: email alerts and the weekly digest for repos a user chooses to watch. Run once in
-- the Supabase SQL editor of EACH project (production and preview), before the code that writes it
-- is deployed.
--
-- Opt-in only: a row exists because the signed-in user pressed "Email me about this repo" on a PUBLIC
-- repo's report. Nothing is stored about the repo's code. Writes come only from the serverless
-- functions with the service-role key (api/_lib/watch.js, api/_lib/digest.js); a signed-in user can
-- read only their own rows (to show the switch). No client can insert, update or delete.
-- Rows are removed with the account, or by the one-click unsubscribe link in every email.

create table if not exists public.repo_watches (
  user_id         uuid not null references auth.users (id) on delete cascade,
  repo_key        text not null check (char_length(repo_key) <= 140 and repo_key = lower(repo_key)),
  created_at      timestamptz not null default now(),
  -- The score the repo is measured against ("did it get worse?"). It follows improvements upward,
  -- never downward, and moves down only when an alert is sent. Null until the first check.
  ref_score       numeric(5, 2) check (ref_score is null or ref_score between 0 and 100),
  ref_grade       text check (ref_grade is null or ref_grade in ('A', 'B', 'C', 'D', 'F')),
  -- Engine version of the scan that set ref_score. A different engine re-baselines silently, so an
  -- engine update is never reported as the repo getting worse.
  ref_engine      text check (ref_engine is null or char_length(ref_engine) <= 20),
  -- Score in the last digest email, to show "change since last week".
  digest_score    numeric(5, 2) check (digest_score is null or digest_score between 0 and 100),
  -- Weekly rescan bookkeeping (same value on every row of a repo).
  last_attempt_at timestamptz,
  fail_count      smallint not null default 0 check (fail_count >= 0),
  last_error      text check (last_error is null or char_length(last_error) <= 20),
  primary key (user_id, repo_key)
);

create index if not exists repo_watches_repo_idx on public.repo_watches (repo_key);

alter table public.repo_watches enable row level security;

drop policy if exists repo_watches_select_own on public.repo_watches;
create policy repo_watches_select_own on public.repo_watches
  for select to authenticated
  using (user_id = (select auth.uid()));

-- One row per user that ever watched a repo: the unsubscribe token and the time of the last digest.
-- The token is random and only ever leaves the server inside that user's own emails. No policies:
-- clients cannot read or write it.
create table if not exists public.digest_prefs (
  user_id        uuid primary key references auth.users (id) on delete cascade,
  unsub_token    uuid not null unique default gen_random_uuid(),
  last_digest_at timestamptz,
  created_at     timestamptz not null default now()
);

alter table public.digest_prefs enable row level security;

-- ===== 20261211_events_pro_interest.sql =====
-- Free demand test for a paid plan: count clicks on "Notify me about Pro" (V3 plan, section 10).
-- Run once in the Supabase SQL editor of EACH project (production and preview), after 20261120_events.sql.
--
-- Only widens the allow-list of event names. No new column, no email address, no personal data:
-- user_id is set only when the visitor is signed in (to count people, not clicks); meta holds
-- {"src": "report" | "digest"}.

alter table public.events drop constraint if exists events_name_check;
alter table public.events
  add constraint events_name_check
  check (name in ('scan_completed', 'badge_copied', 'sign_in', 'pro_interest'));

-- ===== 20261217_plans.sql =====
-- Paid plans and daily usage (V3 plan, section 10).
-- Run once in the Supabase SQL editor of EACH project (production and preview).
--
--   user_plans     who is on which plan. One row per paying user; no row means Free.
--                  Written only by the server (service role), from verified billing webhooks.
--   usage_daily    scans and AI explanations used per UTC day. subject is "u:<user id>" for a
--                  signed-in user, or "ip:<salted hash>" for a signed-out visitor (the address
--                  itself is never stored). Rows older than a week are deleted by /api/keepalive.
--   billing_events one row per processed billing webhook event, so a retried event is a no-op.
--
-- RLS is on and there are NO policies: the browser cannot read or write any of these tables.
-- The browser gets its plan and usage from GET /api/scans/plan.

create table if not exists public.user_plans (
  user_id                  uuid primary key references auth.users (id) on delete cascade,
  plan                     text not null default 'free' check (plan in ('free', 'developer', 'pro')),
  status                   text not null default 'active'
                             check (status in ('active', 'trialing', 'past_due', 'canceled', 'expired')),
  provider                 text,
  provider_customer_id     text,
  provider_subscription_id text,
  current_period_end       timestamptz,
  updated_at               timestamptz not null default now()
);
alter table public.user_plans enable row level security;
create index if not exists user_plans_subscription_idx
  on public.user_plans (provider, provider_subscription_id);

create table if not exists public.usage_daily (
  subject text    not null,
  day     date    not null,
  kind    text    not null check (kind in ('scan', 'explain')),
  n       integer not null default 0 check (n >= 0),
  primary key (subject, day, kind)
);
alter table public.usage_daily enable row level security;
create index if not exists usage_daily_day_idx on public.usage_daily (day);

create table if not exists public.billing_events (
  provider    text not null,
  event_id    text not null,
  type        text,
  received_at timestamptz not null default now(),
  primary key (provider, event_id)
);
alter table public.billing_events enable row level security;

-- Atomic "use one, unless the limit is reached". Two requests at the same instant cannot both pass.
create or replace function public.consume_usage(p_subject text, p_kind text, p_limit integer)
returns table (allowed boolean, used integer)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_day date := (now() at time zone 'utc')::date;
  v_n   integer;
begin
  if p_limit is null or p_limit <= 0 then
    return query select false, 0;
    return;
  end if;

  insert into public.usage_daily as u (subject, day, kind, n)
  values (p_subject, v_day, p_kind, 1)
  on conflict (subject, day, kind)
  do update set n = u.n + 1 where u.n < p_limit
  returning u.n into v_n;

  if v_n is null then
    select u.n into v_n from public.usage_daily u
     where u.subject = p_subject and u.day = v_day and u.kind = p_kind;
    return query select false, coalesce(v_n, 0);
  else
    return query select true, v_n;
  end if;
end;
$$;

-- Gives one back when a request failed before it did real work.
create or replace function public.release_usage(p_subject text, p_kind text)
returns void
language sql
security definer
set search_path = public
as $$
  update public.usage_daily
     set n = greatest(n - 1, 0)
   where subject = p_subject and kind = p_kind and day = (now() at time zone 'utc')::date;
$$;

revoke all on function public.consume_usage(text, text, integer) from public, anon, authenticated;
revoke all on function public.release_usage(text, text) from public, anon, authenticated;
grant execute on function public.consume_usage(text, text, integer) to service_role;
grant execute on function public.release_usage(text, text) to service_role;

-- PostgREST: refresh the schema cache so the new tables and functions are visible (avoids PGRST205).
notify pgrst, 'reload schema';

-- ===== 20261219_billing_core.sql =====
-- Billing core (V3 plan, section 10): one atomic, provider-neutral way to change who is on which plan.
-- Run once in the Supabase SQL editor of EACH project (production and preview), AFTER 20261217_plans.sql.
--
-- The billing provider is not chosen yet. Whichever one is, its webhook handler verifies the signature,
-- turns the event into the normalized shape in api/_lib/billing.js and calls this function through
-- applyBillingEvent(). Everything that must never go wrong lives here, in one transaction:
--
--   * duplicate  an event id already seen for the provider is a no-op (providers retry).
--   * stale      an event older than the last one applied to that user is recorded but changes nothing
--                (webhooks arrive out of order).
--   * other_sub  a canceled/expired event for a DIFFERENT subscription than the one the user is
--                currently entitled on is recorded but changes nothing (a plan switch cancels the old
--                subscription and must not downgrade the new one).
--   * no_user    the user id is not an account: nothing is recorded, the caller logs it.
--   * applied    user_plans was written.
--
-- Only service_role can run it. The browser never writes entitlements.

alter table public.user_plans add column if not exists last_event_at timestamptz;

create or replace function public.apply_billing_event(
  p_provider        text,
  p_event_id        text,
  p_type            text,
  p_occurred_at     timestamptz,
  p_user_id         uuid,
  p_plan            text,
  p_status          text,
  p_customer_id     text,
  p_subscription_id text,
  p_period_end      timestamptz
)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row     public.user_plans%rowtype;
  v_entitled constant text[] := array['active', 'trialing', 'past_due'];
  v_inserted integer;
begin
  if p_plan not in ('developer', 'pro') then
    raise exception 'apply_billing_event: plan must be developer or pro' using errcode = '22023';
  end if;
  if p_status not in ('active', 'trialing', 'past_due', 'canceled', 'expired') then
    raise exception 'apply_billing_event: unknown status' using errcode = '22023';
  end if;

  if not exists (select 1 from auth.users where id = p_user_id) then
    return 'no_user';
  end if;

  insert into public.billing_events (provider, event_id, type)
  values (p_provider, p_event_id, p_type)
  on conflict (provider, event_id) do nothing;
  get diagnostics v_inserted = row_count;
  if v_inserted = 0 then
    return 'duplicate';
  end if;

  -- Lock the user's row so two events for the same user cannot interleave.
  select * into v_row from public.user_plans where user_id = p_user_id for update;

  if found then
    if v_row.last_event_at is not null and p_occurred_at < v_row.last_event_at then
      return 'stale';
    end if;
    if p_status <> all (v_entitled)
       and v_row.status = any (v_entitled)
       and v_row.provider_subscription_id is not null
       and v_row.provider_subscription_id is distinct from p_subscription_id then
      return 'other_sub';
    end if;
  end if;

  insert into public.user_plans as up
    (user_id, plan, status, provider, provider_customer_id, provider_subscription_id,
     current_period_end, last_event_at, updated_at)
  values
    (p_user_id, p_plan, p_status, p_provider, p_customer_id, p_subscription_id,
     p_period_end, p_occurred_at, now())
  on conflict (user_id) do update set
    plan                     = excluded.plan,
    status                   = excluded.status,
    provider                 = excluded.provider,
    provider_customer_id     = excluded.provider_customer_id,
    provider_subscription_id = excluded.provider_subscription_id,
    current_period_end       = excluded.current_period_end,
    last_event_at            = excluded.last_event_at,
    updated_at               = now();

  return 'applied';
end;
$$;

revoke all on function public.apply_billing_event(text, text, text, timestamptz, uuid, text, text, text, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.apply_billing_event(text, text, text, timestamptz, uuid, text, text, text, text, timestamptz)
  to service_role;

notify pgrst, 'reload schema';

-- ===== 20261220_razorpay.sql =====
-- Razorpay integration (V3 plan, section 10). Run once in the Supabase SQL editor of EACH project
-- (preview and production), AFTER 20261219_billing_core.sql. Idempotent. It is also in v3-migrations-combined.sql.
--
-- cancel_requested_at: set by POST /api/billing/cancel when the customer asks to stop at the end of the paid
-- period. It is display state only ("ends on 19 Jan"), never an entitlement: the plan itself still only changes
-- when a verified billing event is applied. apply_billing_event clears it when the user's subscription changes
-- (a new subscription replaces the old one).

alter table public.user_plans add column if not exists cancel_requested_at timestamptz;

create or replace function public.apply_billing_event(
  p_provider        text,
  p_event_id        text,
  p_type            text,
  p_occurred_at     timestamptz,
  p_user_id         uuid,
  p_plan            text,
  p_status          text,
  p_customer_id     text,
  p_subscription_id text,
  p_period_end      timestamptz
)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row     public.user_plans%rowtype;
  v_entitled constant text[] := array['active', 'trialing', 'past_due'];
  v_inserted integer;
begin
  if p_plan not in ('developer', 'pro') then
    raise exception 'apply_billing_event: plan must be developer or pro' using errcode = '22023';
  end if;
  if p_status not in ('active', 'trialing', 'past_due', 'canceled', 'expired') then
    raise exception 'apply_billing_event: unknown status' using errcode = '22023';
  end if;

  if not exists (select 1 from auth.users where id = p_user_id) then
    return 'no_user';
  end if;

  insert into public.billing_events (provider, event_id, type)
  values (p_provider, p_event_id, p_type)
  on conflict (provider, event_id) do nothing;
  get diagnostics v_inserted = row_count;
  if v_inserted = 0 then
    return 'duplicate';
  end if;

  select * into v_row from public.user_plans where user_id = p_user_id for update;

  if found then
    if v_row.last_event_at is not null and p_occurred_at < v_row.last_event_at then
      return 'stale';
    end if;
    if p_status <> all (v_entitled)
       and v_row.status = any (v_entitled)
       and v_row.provider_subscription_id is not null
       and v_row.provider_subscription_id is distinct from p_subscription_id then
      return 'other_sub';
    end if;
  end if;

  insert into public.user_plans as up
    (user_id, plan, status, provider, provider_customer_id, provider_subscription_id,
     current_period_end, last_event_at, cancel_requested_at, updated_at)
  values
    (p_user_id, p_plan, p_status, p_provider, p_customer_id, p_subscription_id,
     p_period_end, p_occurred_at, null, now())
  on conflict (user_id) do update set
    plan                     = excluded.plan,
    status                   = excluded.status,
    provider                 = excluded.provider,
    provider_customer_id     = excluded.provider_customer_id,
    provider_subscription_id = excluded.provider_subscription_id,
    current_period_end       = excluded.current_period_end,
    last_event_at            = excluded.last_event_at,
    cancel_requested_at      = case
                                 when up.provider_subscription_id is not distinct from excluded.provider_subscription_id
                                 then up.cancel_requested_at
                                 else null
                               end,
    updated_at               = now();

  return 'applied';
end;
$$;

revoke all on function public.apply_billing_event(text, text, text, timestamptz, uuid, text, text, text, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.apply_billing_event(text, text, text, timestamptz, uuid, text, text, text, text, timestamptz)
  to service_role;

notify pgrst, 'reload schema';

-- PostgREST: refresh the schema cache so the new tables are visible (avoids PGRST205).
notify pgrst, 'reload schema';

-- ===== 20261231_private_repo_slots.sql =====
-- Private repositories are a paid feature (V3 plan, section 10).
-- Run once in the Supabase SQL editor of EACH project (production and preview).
--
--   private_repo_slots  the private repositories a user has scanned in the last 30 days. A plan covers
--                       a number of different ones (PLANS[plan].privateRepos in api/_lib/plans.js);
--                       scanning the same one again takes no extra place.
--
-- RLS is on and there are NO policies: only the server (service role) reads or writes this table.

create table if not exists public.private_repo_slots (
  user_id      uuid        not null references auth.users (id) on delete cascade,
  repo_key     text        not null,
  added_at     timestamptz not null default clock_timestamp(),
  last_scan_at timestamptz not null default now(),
  primary key (user_id, repo_key)
);
alter table public.private_repo_slots enable row level security;

-- Atomic "use a place, unless the plan's limit is reached".
--   allowed  false = refused
--   added    true  = this call took a new place (the server deletes it again if the scan fails)
-- A repo already listed is allowed only while it is among the first p_limit places, so a user who moves
-- from Pro down to Developer keeps the oldest 5, not all 25.
create or replace function public.claim_private_repo(p_user_id uuid, p_repo_key text, p_limit integer)
returns table (allowed boolean, added boolean)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_added timestamptz;
  v_ahead integer;
begin
  if p_limit is null or p_limit <= 0 then
    return query select false, false;
    return;
  end if;

  -- One claim at a time per user, so parallel requests cannot pass the limit together.
  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text, 0));

  delete from public.private_repo_slots s
   where s.user_id = p_user_id and s.last_scan_at < now() - interval '30 days';

  select s.added_at into v_added from public.private_repo_slots s
   where s.user_id = p_user_id and s.repo_key = p_repo_key;

  if found then
    select count(*) into v_ahead from public.private_repo_slots s
     where s.user_id = p_user_id and (s.added_at, s.repo_key) < (v_added, p_repo_key);
    if v_ahead >= p_limit then
      return query select false, false;
      return;
    end if;
    update public.private_repo_slots s set last_scan_at = now()
     where s.user_id = p_user_id and s.repo_key = p_repo_key;
    return query select true, false;
    return;
  end if;

  select count(*) into v_ahead from public.private_repo_slots s where s.user_id = p_user_id;
  if v_ahead >= p_limit then
    return query select false, false;
    return;
  end if;

  insert into public.private_repo_slots (user_id, repo_key) values (p_user_id, p_repo_key);
  return query select true, true;
end;
$$;

revoke all on function public.claim_private_repo(uuid, text, integer) from public, anon, authenticated;
grant execute on function public.claim_private_repo(uuid, text, integer) to service_role;

-- PostgREST: refresh the schema cache so the new table and function are visible (avoids PGRST205).
notify pgrst, 'reload schema';
