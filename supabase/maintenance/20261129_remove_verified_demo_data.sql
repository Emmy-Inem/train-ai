-- One-time cleanup of the exact seed inventory, after owner confirmation.
-- NOT an automatic migration. No name-pattern or email-domain deletion.
begin;
do $$
declare
  v_users uuid[]:=array[
    'd0000000-0000-0000-0000-000000000002','d0000000-0000-0000-0000-000000000003',
    'd0000000-0000-0000-0000-000000000004','d0000000-0000-0000-0000-000000000005',
    'd0000000-0000-0000-0000-000000000010','d0000000-0000-0000-0000-000000000011',
    'd0000000-0000-0000-0000-000000000012','d0000000-0000-0000-0000-000000000013',
    'd0000000-0000-0000-0000-000000000014','d0000000-0000-0000-0000-000000000015',
    'd0000000-0000-0000-0000-000000000016','d0000000-0000-0000-0000-000000000017']::uuid[];
  v_orgs uuid[]:=array['e7678e6c-1160-4580-ab61-60a638669c48','be5e348a-eae6-45b2-a703-92a83cda51ea',
    '51989587-b37e-4d9d-9ee2-4216f3250ba0','d0000000-0000-0000-0000-000000000001']::uuid[];
  v_course uuid:='56b386c7-26d3-48d6-9a0f-41b854952f04';
  v_before jsonb;
  v_prev text;
begin
  lock table public.organizations in share row exclusive mode;
  if exists(select 1 from public.organizations where id=any(v_orgs) and (id,name) not in (
    ('e7678e6c-1160-4580-ab61-60a638669c48'::uuid,'Demo Org - Starter'),
    ('be5e348a-eae6-45b2-a703-92a83cda51ea'::uuid,'Demo Org - Growth'),
    ('51989587-b37e-4d9d-9ee2-4216f3250ba0'::uuid,'Demo Org - Enterprise'),
    ('d0000000-0000-0000-0000-000000000001'::uuid,'Demo Academy (Sample Data)'))) then
    raise exception 'A demo target has changed identity. Recheck inventory.';
  end if;
  if exists(select 1 from public.organization_members where organization_id=any(v_orgs) and not(user_id=any(v_users)))
    or exists(select 1 from public.organization_members where user_id=any(v_users) and not(organization_id=any(v_orgs)))
    or exists(select 1 from public.user_profiles where organization_id=any(v_orgs) and not(id=any(v_users))) then
    raise exception 'Demo targets contain an unexpected member or membership. Nothing was deleted.';
  end if;
  if exists(select 1 from public.courses where id=v_course and title<>'Getting Started with Train AI (Demo Course)')
    or exists(select 1 from public.course_enrollments where course_id=v_course)
    or (select count(*) from public.courses where organization_id=any(v_orgs))>4
    or (select count(*) from public.cohorts where organization_id=any(v_orgs))>1 then
    raise exception 'Demo content inventory has changed. Nothing was deleted.';
  end if;
  v_before:=jsonb_build_object('organizations',(select jsonb_agg(jsonb_build_object('id',id,'name',name)) from public.organizations where id=any(v_orgs)),
    'sample_users',(select jsonb_agg(jsonb_build_object('id',id,'name',display_name)) from public.user_profiles where id=any(v_users)),
    'sample_course',v_course,'operator','Approved platform-owner database maintenance');
  delete from public.organizations where id=any(v_orgs);
  delete from public.courses where id=v_course and title='Getting Started with Train AI (Demo Course)';
  -- These exact auth ids were created by 0134_comprehensive_demo_data.sql.
  -- Foreign-key failures abort the ENTIRE cleanup, including organization deletion.
  delete from auth.users where id=any(v_users);
  select row_hash into v_prev from public.admin_audit_log order by created_at desc,id desc limit 1;
  insert into public.admin_audit_log(action_type,target_type,target_identifier,metadata,prev_hash,row_hash)
    values('verified_demo_cleanup','platform','Verified seeded sample records',v_before,v_prev,
      encode(extensions.digest(coalesce(v_prev,'')||v_before::text||clock_timestamp()::text,'sha256'),'hex'));
end $$;
commit;
