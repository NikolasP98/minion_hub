-- Shared mailbox subscriptions are created by the Hub server, which checks
-- eligibility first. Members keep reading and deleting their own rows.
drop policy idsub_self_insert on public.identity_subscriptions;
revoke insert, update on table public.identity_subscriptions from anon, authenticated;
