-- ============================================================================
-- Migration: Ensure Sara Foundation Africa Organization is Always Present
-- Guarantees the canonical Sara Foundation Africa organization is active and
-- intact in the database.
-- ============================================================================

begin;

insert into public.organizations (name, slug, status, subscription_tier, max_users, seats)
values ('Sara Foundation Africa', 'sara-foundation', 'active', 'enterprise', 350, 350)
on conflict (slug) do update set
  name = 'Sara Foundation Africa',
  status = 'active',
  subscription_tier = 'enterprise',
  max_users = coalesce(public.organizations.max_users, 350),
  seats = coalesce(public.organizations.seats, 350);

commit;
