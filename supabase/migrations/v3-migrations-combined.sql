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

-- PostgREST: refresh the schema cache so the new tables are visible (avoids PGRST205).
notify pgrst, 'reload schema';
