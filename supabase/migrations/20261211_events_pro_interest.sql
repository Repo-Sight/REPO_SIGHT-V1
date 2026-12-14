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
