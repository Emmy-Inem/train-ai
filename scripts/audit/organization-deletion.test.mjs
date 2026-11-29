import fs from 'node:fs';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
const db=new PGlite({extensions:{pgcrypto}});
try {
 await db.exec(`create role anon; create role authenticated; create role service_role bypassrls; create role authenticator;
 create schema auth; create schema extensions; create schema storage; create extension pgcrypto with schema extensions;
 create table auth.users(id uuid primary key,email text,raw_user_meta_data jsonb default '{}',created_at timestamptz default now());
 create table auth.mfa_factors(user_id uuid,status text);
 create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
 create function auth.role() returns text language sql stable as $$select coalesce(nullif(current_setting('request.jwt.claim.role',true),''),'authenticated')$$;
 create function auth.jwt() returns jsonb language sql stable as $$select coalesce(nullif(current_setting('request.jwt.claims',true),'')::jsonb,'{}')$$;
 create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);
 create table storage.objects(id uuid primary key default gen_random_uuid(),bucket_id text,name text,metadata jsonb);
 alter table storage.objects enable row level security;
 grant usage on schema public,auth,storage to anon,authenticated,service_role;
 alter default privileges in schema public grant select,insert,update,delete on tables to authenticated;
 alter default privileges in schema public grant all on tables to service_role;
 alter default privileges in schema public grant usage,select on sequences to authenticated,service_role;`);

const skip=new Set(['202611200001_remove_demo_and_test_data.sql','202611280001_remove_demo_organizations.sql','202611280003_ensure_sara_foundation_organization.sql']);
for(const file of fs.readdirSync('supabase/migrations').filter(x=>x.endsWith('.sql')).sort()) {
 if(skip.has(file)) continue;
 let sql=fs.readFileSync('supabase/migrations/'+file,'utf8');
 if(file==='202611290001_strict_multi_tenant_isolation_and_sara_cleanup.sql') sql=sql.slice(sql.indexOf('CREATE OR REPLACE FUNCTION')).replace(/COMMIT;\s*$/, '');
 try {await db.exec(sql);} catch(e) {throw new Error(file+': '+e.message);}
}
console.log('Schema replay passed.');
const owner='30000000-0000-4000-8000-000000000001',admin='30000000-0000-4000-8000-000000000002',org='30000000-0000-4000-8000-000000000010',other='30000000-0000-4000-8000-000000000011';
for(const [id,email] of [[owner,'trainailtd@gmail.com'],[admin,'admin@example.invalid']]) {
 await db.query('insert into auth.users(id,email) values($1,$2)',[id,email]);
 await db.query('insert into user_profiles(id,display_name) values($1,$2) on conflict(id) do nothing',[id,id]);
}
await db.query("insert into user_roles(user_id,role) values($1,'super_admin'),($2,'admin') on conflict do nothing",[owner,admin]);
for(const id of [org,other]) await db.query('insert into organizations(id,name,slug) values($1,$2,$3)',[id,id,id]);
await db.query('update user_profiles set organization_id=$1 where id=$2',[org,admin]);
await db.query("insert into organization_members(organization_id,user_id,role,status) values($1,$2,'admin','active') on conflict do nothing",[org,admin]);
const actor=async uid=>{await db.exec('reset role');await db.query("select set_config('request.jwt.claim.sub',$1,false),set_config('request.jwt.claims',$2,false)",[uid,JSON.stringify({sub:uid,role:'authenticated',aal:'aal2'})]);await db.exec('set role authenticated');};
const del=async id=>(await db.query('select delete_organization($1) as result',[id])).rows[0].result;
await actor(admin);await assert.rejects(del(org),/Only the platform owner/);
await db.exec('reset role');
await db.query('update user_profiles set organization_id=$1 where id=$2',[other,owner]);
await actor(owner);await assert.rejects(del(other),/owner organization cannot be deleted/);
await db.exec('reset role');
await db.query('update user_profiles set organization_id=null where id=$1',[owner]);
await db.query("insert into auth.mfa_factors(user_id,status) values($1,'verified')",[owner]);
await actor(owner);await db.query("select set_config('request.jwt.claims',$1,false)",[JSON.stringify({sub:owner,role:'authenticated',aal:'aal1'})]);
await assert.rejects(del(org),/two-factor verification/);
await db.exec('reset role');
const hasSupport=(await db.query("select to_regclass('public.organization_support_access') is not null as present")).rows[0].present;
let supportId;
if(hasSupport){
 supportId=(await db.query("insert into organization_support_access(organization_id,organization_name,requested_by,requester_name,reason,access_mode,duration_minutes,status) values($1,'Deletion fixture',$2,'Platform owner','Preserve historical support audit','inspect',15,'requested') returning id",[org,owner])).rows[0].id;
 await actor(owner);await assert.rejects(del(org),/End or cancel open support visits/);
 await db.exec('reset role');
 await db.query("update organization_support_access set status='ended',ended_at=now() where id=$1",[supportId]);
 await db.query("insert into organization_support_events(access_id,organization_id,actor_name,event_type) values($1,$2,'Platform owner','ended')",[supportId,org]);
}
const course=(await db.query("insert into courses(title,organization_id) values('Delete fixture',$1) returning id",[org])).rows[0].id;
const cohort=(await db.query("insert into cohorts(name,organization_id,starts_at,ends_at) values('Delete fixture',$1,'2026-12-01','2026-12-31') returning id",[org])).rows[0].id;
await db.query("insert into cohort_sessions(cohort_id,title,starts_at,created_by,join_url) values($1,'Fixture session','2026-12-10T10:00:00Z',$2,'https://example.invalid/meeting')",[cohort,admin]);
await db.query("insert into assessments(course_id,title) values($1,'Fixture assessment')",[course]);
await db.query("insert into admin_audit_log(admin_user_id,organization_id,action_type,row_hash) values($1,$2,'existing-history','previous-hash')",[admin,org]);
await db.exec('create table deletion_rollback_fixture(organization_id uuid references organizations(id))');
await db.query('insert into deletion_rollback_fixture values($1)',[org]);
await actor(owner);await assert.rejects(del(org),/foreign key/);
await db.exec('reset role');
assert.equal((await db.query('select organization_id from user_profiles where id=$1',[admin])).rows[0].organization_id,org);
assert.equal((await db.query('select count(*)::int as n from cohort_sessions where cohort_id=$1',[cohort])).rows[0].n,1);
assert.equal((await db.query("select count(*)::int as n from admin_audit_log where action_type='organization_delete' and target_id=$1",[org])).rows[0].n,0);
await db.exec('drop table deletion_rollback_fixture');
await actor(owner);const result=await del(org);assert.equal(result.success,true);
await assert.rejects(del(org),/Organization not found/);
await db.exec('reset role');
assert.equal((await db.query('select count(*)::int as n from organizations where id=$1',[org])).rows[0].n,0);
assert.equal((await db.query('select count(*)::int as n from organizations where id=$1',[other])).rows[0].n,1);
assert.equal((await db.query('select organization_id from user_profiles where id=$1',[admin])).rows[0].organization_id,null);
assert.equal((await db.query('select count(*)::int as n from courses where id=$1',[course])).rows[0].n,0);
assert.equal((await db.query('select count(*)::int as n from cohort_sessions where cohort_id=$1',[cohort])).rows[0].n,0);
assert.equal((await db.query('select count(*)::int as n from admin_audit_log where organization_id=$1',[org])).rows[0].n,2);
if(hasSupport){
 assert.equal((await db.query('select count(*)::int as n from organization_support_events where access_id=$1',[supportId])).rows[0].n,1);
 assert.equal((await db.query('select count(*)::int as n from organization_support_access where id=$1',[supportId])).rows[0].n,1);
 await assert.rejects(db.query("delete from organization_support_events where access_id=$1",[supportId]),/append-only/);
}
assert.equal((await db.query("select has_function_privilege('anon','delete_organization(uuid)','execute') as allowed")).rows[0].allowed,false);
console.log('PASS: owner authorization, atomic rollback, assessment/session cleanup, personal accounts, audit retention, tenant isolation and anonymous denial.');

await db.exec('reset role');
for(const [id,name]of [['e7678e6c-1160-4580-ab61-60a638669c48','Demo Org - Starter'],['be5e348a-eae6-45b2-a703-92a83cda51ea','Demo Org - Growth'],['51989587-b37e-4d9d-9ee2-4216f3250ba0','Demo Org - Enterprise']]) await db.query('insert into organizations(id,name,slug) values($1,$2,$3) on conflict(id) do nothing',[id,name,id]);
const sampleCourse=(await db.query("select id from courses where title='Getting Started with Train AI (Demo Course)' limit 1")).rows[0].id;
let cleanup=fs.readFileSync('supabase/maintenance/20261129_remove_verified_demo_data.sql','utf8').replaceAll('56b386c7-26d3-48d6-9a0f-41b854952f04',sampleCourse);
await db.exec(cleanup);
assert.equal((await db.query("select count(*)::int as n from auth.users where id::text like 'd0000000-0000-0000-0000-%'")).rows[0].n,0);
assert.equal((await db.query("select count(*)::int as n from courses where title='Getting Started with Train AI (Demo Course)'")).rows[0].n,0);
assert.equal((await db.query('select count(*)::int as n from organizations where id=$1',[other])).rows[0].n,1);
console.log('PASS: exact-target cleanup removes the full seeded academy, sample course and sample login accounts; preserves real tenants.');
} catch(error) { console.error(error.message, error.detail || ""); process.exitCode=1; } finally {await db.close();}
