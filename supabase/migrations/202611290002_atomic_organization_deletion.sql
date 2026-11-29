-- Explicit tenant deletion lifecycle. No existing organization is deleted here.
begin;

-- Keep historical identifiers intact in append-only audit records. They are
-- historical references, not live memberships; never rewrite or cascade them.
do $$
declare r record;
begin
  for r in select c.conrelid::regclass as relation, c.conname
    from pg_constraint c join pg_namespace n on n.oid=c.connamespace
    where c.contype='f' and n.nspname='public'
      and c.confrelid='public.organizations'::regclass
      and c.conrelid::regclass::text in ('admin_audit_log','organization_support_access','organization_support_events','integration_dispatch_log')
  loop
    execute format('alter table %s drop constraint %I',r.relation,r.conname);
  end loop;
end $$;

-- Only these reviewed ownership relationships cascade. Personal accounts,
-- mentor profiles and conversations survive with their optional link cleared.
do $$
declare r record; v_definition text;
begin
  for r in
    select c.conrelid::regclass as relation,c.conname,pg_get_constraintdef(c.oid) as definition,s.action
    from (values
      ('organizations','organizations','SET NULL'),
      ('user_profiles','organizations','SET NULL'),
      ('mentors','organizations','SET NULL'),
      ('user_invitations','organizations','CASCADE'),
      ('learning_paths','organizations','CASCADE'),
      ('external_resources','organizations','CASCADE'),
      ('study_groups','organizations','CASCADE'),
      ('courses','organizations','CASCADE'),
      ('cap_teams','organizations','CASCADE'),
      ('youtube_course_searches','organizations','CASCADE'),
      ('youtube_course_suggestions','organizations','CASCADE'),
      ('youtube_course_imports','organizations','CASCADE'),
      ('assessments','courses','CASCADE'),
      ('ai_conversations','courses','SET NULL'),
      ('mentor_learner_discussions','courses','SET NULL'),
      ('forums','courses','SET NULL'),
      ('study_groups','courses','SET NULL'),
      ('learning_analytics','courses','SET NULL'),
      ('file_uploads','courses','SET NULL'),
      ('youtube_course_suggestions','courses','SET NULL'),
      ('youtube_course_imports','courses','CASCADE'),
      ('mentorship_checkins','cohorts','CASCADE'),
      ('mentorship_checkins','cap_teams','CASCADE'),
      ('cap_learning_intentions','cohorts','CASCADE'),
      ('cap_skill_options','cohorts','CASCADE')
    ) s(child,parent,action)
    join pg_constraint c on c.conrelid=to_regclass('public.'||s.child)
      and c.confrelid=to_regclass('public.'||s.parent) and c.contype='f'
  loop
    v_definition:=regexp_replace(r.definition,' ON DELETE (NO ACTION|RESTRICT|CASCADE|SET NULL|SET DEFAULT)','');
    execute format('alter table %s drop constraint %I',r.relation,r.conname);
    execute format('alter table %s add constraint %I %s ON DELETE %s',r.relation,r.conname,v_definition,r.action);
  end loop;
end $$;

-- Remove the unaudited direct-delete route; the owner uses this RPC instead.
drop policy if exists org_delete_super_admin on public.organizations;

create or replace function public.delete_organization(p_org_id uuid)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare
  v_org public.organizations;
  v_snapshot jsonb;
  v_previous_hash text;
  v_audit_id uuid:=gen_random_uuid();
  v_created_at timestamptz:=clock_timestamp();
begin
  if auth.uid() is null or not public.is_super_admin(auth.uid()) or not exists(
    select 1 from public.user_roles r join auth.users u on u.id=r.user_id
    where r.user_id=auth.uid() and r.role::text='super_admin'
      and lower(trim(u.email)) in ('trainailtd@gmail.com','trainai@gmail.com')
  ) then
    raise exception 'Only the platform owner can delete an organization.' using errcode='42501';
  end if;
  if exists(select 1 from auth.mfa_factors where user_id=auth.uid() and status::text='verified')
    and coalesce(auth.jwt()->>'aal','')<>'aal2' then
    raise exception 'Complete two-factor verification before deleting an organization.' using errcode='42501';
  end if;
  select * into v_org from public.organizations where id=p_org_id for update;
  if not found then raise exception 'Organization not found. Refresh the organization list.' using errcode='P0002'; end if;
  if exists(select 1 from public.user_profiles p join auth.users u on u.id=p.id
    where p.organization_id=p_org_id and lower(trim(u.email)) in ('trainailtd@gmail.com','trainai@gmail.com')) then
    raise exception 'The platform owner organization cannot be deleted.' using errcode='42501';
  end if;
  if to_regclass('public.organization_support_access') is not null then
    if exists(select 1 from public.organization_support_access where organization_id=p_org_id
      and status in ('requested','approved','active')) then
      raise exception 'End or cancel open support visits before deleting this organization.';
    end if;
  end if;
  v_snapshot:=jsonb_build_object('organization',to_jsonb(v_org),
    'members',(select count(*) from public.organization_members where organization_id=p_org_id),
    'courses',(select count(*) from public.courses where organization_id=p_org_id),
    'cohorts',(select count(*) from public.cohorts where organization_id=p_org_id));

  -- Serialize this audit append and retain the original organization id/name.
  perform pg_advisory_xact_lock(hashtext('trainai.organization.delete.audit'));
  select row_hash into v_previous_hash from public.admin_audit_log order by created_at desc,id desc limit 1;
  insert into public.admin_audit_log(id,admin_user_id,organization_id,action_type,target_type,target_id,target_identifier,old_value,metadata,prev_hash,row_hash,created_at)
    values(v_audit_id,auth.uid(),p_org_id,'organization_delete','organization',p_org_id,v_org.name,v_snapshot,
      jsonb_build_object('accounts_preserved',true,'support_history_preserved',true),v_previous_hash,
      encode(extensions.digest(coalesce(v_previous_hash,'')||'organization_delete'||p_org_id::text||v_created_at::text,'sha256'),'hex'),v_created_at);

  -- PostgreSQL applies the reviewed FK lifecycle in this same transaction.
  -- Any constraint/trigger failure rolls back the audit AND every dependent row.
  delete from public.organizations where id=p_org_id;
  return jsonb_build_object('success',true,'organization_id',p_org_id,'name',v_org.name,'audit_id',v_audit_id);
end $$;
revoke all on function public.delete_organization(uuid) from public,anon;
grant execute on function public.delete_organization(uuid) to authenticated;
comment on function public.delete_organization(uuid) is 'Owner-only atomic tenant deletion. Preserves personal accounts and immutable support/audit history.';
commit;
