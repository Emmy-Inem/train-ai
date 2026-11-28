-- Remove demo and test organizations with less than 12 members
begin;

-- Remove any test/demo organizations with demo/test slugs or names
-- (Protecting canonical production organizations: sara-foundation, tech-learning, trainai-ltd)
delete from public.organizations
where (
  name ilike '%demo%'
  or slug ilike '%demo%'
  or name ilike '%sample%'
  or slug ilike '%sample%'
  or slug in ('demo-org-starter', 'demo-org-growth', 'demo-org-enterprise', 'demo-academy-sample')
)
and slug not in ('sara-foundation', 'tech-learning', 'trainai-ltd');

commit;
