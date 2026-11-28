-- ============================================================================
-- Migration: Platform Owner Delete Organization Capability
-- Enables Platform Owner (super_admin) to permanently delete any organization
-- and safely cleans up foreign keys, subscriptions, and memberships.
-- ============================================================================

-- 1. Ensure RLS allows Platform Owner / Super Admin to delete from organizations
drop policy if exists org_delete_super_admin on public.organizations;
create policy org_delete_super_admin on public.organizations
  for delete using (is_super_admin(auth.uid()));

-- 2. Create the audited, security-definer RPC function
create or replace function public.delete_organization(p_org_id uuid)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org_name text;
  v_prev_hash text;
  v_row_hash text;
begin
  -- Platform Owner access control check
  if not is_super_admin(auth.uid()) then
    raise exception 'Only Platform Owner (super_admin) can delete an organization'
      using errcode = '42501';
  end if;

  -- Verify target organization exists
  select name into v_org_name from public.organizations where id = p_org_id;
  if v_org_name is null then
    return jsonb_build_object('success', false, 'error', 'Organization not found.');
  end if;

  -- 1. Unlink child organizations if any
  update public.organizations
  set parent_organization_id = null
  where parent_organization_id = p_org_id;

  -- 2. Unlink user_profiles belonging to this organization (preserve user accounts)
  update public.user_profiles
  set organization_id = null
  where organization_id = p_org_id;

  -- 3. Delete memberships and invitations
  delete from public.organization_members where organization_id = p_org_id;
  delete from public.user_invitations where organization_id = p_org_id;

  -- 4. Delete feature flag overrides and subscription / billing data
  delete from public.organization_feature_flags where organization_id = p_org_id;
  delete from public.organization_subscriptions where organization_id = p_org_id;
  delete from public.seat_purchases where organization_id = p_org_id;

  -- 5. Delete RBAC, teams, and departments
  delete from public.role_permissions where organization_id = p_org_id;
  delete from public.teams where organization_id = p_org_id;
  delete from public.departments where organization_id = p_org_id;

  -- 6. Clean up cohorts and cohort dependencies
  delete from public.cohort_members
  where cohort_id in (select id from public.cohorts where organization_id = p_org_id);

  delete from public.cohort_courses
  where cohort_id in (select id from public.cohorts where organization_id = p_org_id);

  if exists (select 1 from information_schema.tables where table_schema = 'public' and table_name = 'cohort_sessions') then
    execute 'delete from public.cohort_sessions where organization_id = $1 or cohort_id in (select id from public.cohorts where organization_id = $1)' using p_org_id;
  end if;

  delete from public.cohorts where organization_id = p_org_id;

  -- 7. Study groups, mentors, sessions, channels, certificates
  delete from public.study_groups where organization_id = p_org_id;
  delete from public.mentors where organization_id = p_org_id;
  delete from public.sessions where organization_id = p_org_id;
  delete from public.channels where organization_id = p_org_id;
  delete from public.certificates where organization_id = p_org_id;

  -- 8. AI usage, credit requests, and ledgers
  if exists (select 1 from information_schema.tables where table_schema = 'public' and table_name = 'ai_usage_events') then
    execute 'delete from public.ai_usage_events where organization_id = $1' using p_org_id;
  end if;
  if exists (select 1 from information_schema.tables where table_schema = 'public' and table_name = 'credit_requests') then
    execute 'delete from public.credit_requests where organization_id = $1' using p_org_id;
  end if;
  if exists (select 1 from information_schema.tables where table_schema = 'public' and table_name = 'ai_credit_ledger') then
    execute 'delete from public.ai_credit_ledger where organization_id = $1' using p_org_id;
  end if;

  -- 9. YouTube discovery tables (if present)
  if exists (select 1 from information_schema.tables where table_schema = 'public' and table_name = 'youtube_course_suggestions') then
    execute 'delete from public.youtube_course_suggestions where organization_id = $1' using p_org_id;
  end if;
  if exists (select 1 from information_schema.tables where table_schema = 'public' and table_name = 'youtube_course_searches') then
    execute 'delete from public.youtube_course_searches where organization_id = $1' using p_org_id;
  end if;
  if exists (select 1 from information_schema.tables where table_schema = 'public' and table_name = 'youtube_course_imports') then
    execute 'delete from public.youtube_course_imports where organization_id = $1' using p_org_id;
  end if;

  -- 10. Unlink courses and audit logs
  update public.courses set organization_id = null where organization_id = p_org_id;
  update public.admin_audit_log set organization_id = null where organization_id = p_org_id;

  -- 11. Finally delete the organization record
  delete from public.organizations where id = p_org_id;

  -- 12. Record in admin audit log
  select row_hash into v_prev_hash from public.admin_audit_log order by created_at desc limit 1;
  v_row_hash := encode(
    digest(coalesce(v_prev_hash, '') || 'organization_delete' || p_org_id::text || now()::text, 'sha256'),
    'hex'
  );
  insert into public.admin_audit_log (
    admin_user_id, action_type, target_type, target_id, target_identifier, metadata, prev_hash, row_hash
  )
  values (
    auth.uid(), 'organization_delete', 'organization', p_org_id, v_org_name,
    jsonb_build_object('deleted_at', now(), 'organization_name', v_org_name),
    v_prev_hash, v_row_hash
  );

  return jsonb_build_object(
    'success', true,
    'organization_id', p_org_id,
    'name', v_org_name
  );
end;
$$;

grant execute on function public.delete_organization(uuid) to authenticated;

comment on function public.delete_organization(uuid) is
  'Permanently deletes an organization and cleans up all dependent relations. Restricted to Platform Owner.';
