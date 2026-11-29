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
