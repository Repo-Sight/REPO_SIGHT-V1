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
