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
