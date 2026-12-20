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
