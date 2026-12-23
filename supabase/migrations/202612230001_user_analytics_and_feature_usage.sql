-- ============================================================================
-- Migration: User Activity Telemetry & Feature Adoption / Unused Features Analytics
-- Enables authenticated learner activity tracking in user_analytics +
-- user_activity_patterns, tightens multi-tenant RLS for analytics tables,
-- and provides get_user_feature_analytics() for Org Admins & Platform Owner.
-- ============================================================================

begin;

-- 1. Helpful indexes on user_analytics & user_activity_patterns
create index if not exists idx_user_analytics_user_created
  on public.user_analytics(user_id, created_at desc);

create index if not exists idx_user_analytics_activity_created
  on public.user_analytics(activity_type, created_at desc);

create index if not exists idx_user_analytics_feature
  on public.user_analytics((activity_data->>'feature'), created_at desc);

-- 2. Strict Multi-Tenant RLS Policies for user_analytics & user_activity_patterns
alter table public.user_analytics enable row level security;
alter table public.user_activity_patterns enable row level security;

drop policy if exists ua_select_own on public.user_analytics;
create policy ua_select_own on public.user_analytics for select
  using (user_id = auth.uid());

drop policy if exists ua_select_org_admin on public.user_analytics;
create policy ua_select_org_admin on public.user_analytics for select
  using (
    is_org_admin(auth.uid())
    and exists (
      select 1
      from public.user_profiles target_up
      join public.organization_members caller_om
        on caller_om.organization_id = target_up.organization_id
      where target_up.id = user_analytics.user_id
        and caller_om.user_id = auth.uid()
        and caller_om.status = 'active'
        and caller_om.role in ('owner', 'admin', 'analytics_viewer', 'people_manager')
    )
  );

drop policy if exists ua_select_super_admin on public.user_analytics;
create policy ua_select_super_admin on public.user_analytics for select
  using (is_super_admin(auth.uid()));

drop policy if exists ua_insert_own on public.user_analytics;
create policy ua_insert_own on public.user_analytics for insert
  with check (user_id = auth.uid());

drop policy if exists uap_select_own on public.user_activity_patterns;
create policy uap_select_own on public.user_activity_patterns for select
  using (user_id = auth.uid());

drop policy if exists uap_select_org_admin on public.user_activity_patterns;
create policy uap_select_org_admin on public.user_activity_patterns for select
  using (
    is_org_admin(auth.uid())
    and exists (
      select 1
      from public.user_profiles target_up
      join public.organization_members caller_om
        on caller_om.organization_id = target_up.organization_id
      where target_up.id = user_activity_patterns.user_id
        and caller_om.user_id = auth.uid()
        and caller_om.status = 'active'
        and caller_om.role in ('owner', 'admin', 'analytics_viewer', 'people_manager')
    )
  );

drop policy if exists uap_select_super_admin on public.user_activity_patterns;
create policy uap_select_super_admin on public.user_activity_patterns for select
  using (is_super_admin(auth.uid()));

-- 3. Upgrade track_user_activity to populate session_id, user_activity_patterns,
-- and user_profiles.last_active_at cleanly without failing callers.
create or replace function public.track_user_activity(
  p_activity_type text,
  p_activity_data jsonb default '{}'::jsonb
)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_now timestamptz := now();
  v_session_id text := nullif(trim(coalesce(p_activity_data->>'session_id', '')), '');
  v_hour int := extract(hour from v_now at time zone 'UTC')::int;
  v_last_active timestamptz;
  v_new_session int := 0;
begin
  if v_uid is null then
    return;
  end if;

  insert into public.user_analytics (user_id, session_id, activity_type, activity_data, created_at)
  values (
    v_uid,
    v_session_id,
    left(coalesce(nullif(trim(p_activity_type), ''), 'screen_view'), 120),
    coalesce(p_activity_data, '{}'::jsonb),
    v_now
  );

  select last_active_at into v_last_active
  from public.user_activity_patterns
  where user_id = v_uid;

  if v_last_active is null or v_last_active < (v_now - interval '30 minutes') or p_activity_type = 'session_start' then
    v_new_session := 1;
  end if;

  insert into public.user_activity_patterns (user_id, total_sessions, typical_hour_utc, last_active_at)
  values (v_uid, greatest(1, v_new_session), v_hour, v_now)
  on conflict (user_id) do update set
    total_sessions = coalesce(public.user_activity_patterns.total_sessions, 0) + v_new_session,
    typical_hour_utc = v_hour,
    last_active_at = v_now;

  update public.user_profiles
  set last_active_at = v_now
  where id = v_uid
    and (last_active_at is null or last_active_at < (v_now - interval '5 minutes'));
end;
$$;

revoke all on function public.track_user_activity(text, jsonb) from public, anon;
grant execute on function public.track_user_activity(text, jsonb) to authenticated;

-- 4. Server-side Learner Activity & Feature Adoption / Unused Features RPC
create or replace function public.get_user_feature_analytics(
  p_organization_id uuid default null,
  p_days int default 30
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, auth, pg_temp
as $$
declare
  v_caller uuid := auth.uid();
  v_is_owner boolean := false;
  v_days int := case when p_days is null or p_days <= 0 then 3650 else least(p_days, 3650) end;
  v_cutoff timestamptz := case when p_days is null or p_days <= 0 then '1970-01-01'::timestamptz else now() - make_interval(days => least(p_days, 3650)) end;
  v_trend_days int := case when p_days is null or p_days <= 0 then 30 else least(greatest(p_days, 7), 30) end;
  v_user_ids uuid[];
  v_total_users int := 0;
  v_dau int := 0;
  v_wau int := 0;
  v_mau int := 0;
  v_dormant int := 0;
  v_total_events int := 0;
  v_total_learning_minutes numeric := 0;
  v_features jsonb;
  v_daily_trend jsonb;
  v_hourly_activity jsonb;
  v_learners jsonb;
  v_recent_events jsonb;
begin
  if v_caller is null then
    raise exception 'Authentication required' using errcode = '42501';
  end if;

  v_is_owner := public.is_super_admin(v_caller);

  if p_organization_id is null then
    if not v_is_owner then
      raise exception 'Only Platform Owner can query platform-wide user analytics' using errcode = '42501';
    end if;
  else
    if not (
      v_is_owner
      or exists (
        select 1
        from public.organization_members om
        where om.organization_id = p_organization_id
          and om.user_id = v_caller
          and om.status = 'active'
          and om.role in ('owner', 'admin', 'analytics_viewer', 'people_manager')
      )
      or (
        public.effective_has_permission(v_caller, 'view_analytics')
        and public.get_user_organization_id(v_caller) = p_organization_id
      )
    ) then
      raise exception 'Not authorized to view user analytics for this organization' using errcode = '42501';
    end if;
  end if;

  -- Scope user IDs cleanly without cross-tenant contamination
  if p_organization_id is null then
    select coalesce(array_agg(up.id), '{}'::uuid[])
    into v_user_ids
    from public.user_profiles up;
  else
    select coalesce(array_agg(distinct t.uid), '{}'::uuid[])
    into v_user_ids
    from (
      select om.user_id as uid
      from public.organization_members om
      where om.organization_id = p_organization_id
        and om.status = 'active'
      union
      select up.id as uid
      from public.user_profiles up
      where up.organization_id = p_organization_id
        and not exists (
          select 1 from public.organization_members om2
          where om2.organization_id = p_organization_id
            and om2.user_id = up.id
            and om2.status = 'suspended'
        )
    ) t;
  end if;

  v_total_users := coalesce(array_length(v_user_ids, 1), 0);

  select
    count(*) filter (where last_act >= now() - interval '1 day'),
    count(*) filter (where last_act >= now() - interval '7 days'),
    count(*) filter (where last_act >= now() - interval '30 days'),
    count(*) filter (where last_act is null or last_act < now() - interval '14 days')
  into v_dau, v_wau, v_mau, v_dormant
  from (
    select
      up.id,
      greatest(up.last_active_at, uap.last_active_at) as last_act
    from public.user_profiles up
    left join public.user_activity_patterns uap on uap.user_id = up.id
    where up.id = any(v_user_ids)
  ) activity_summary;

  select count(*)
  into v_total_events
  from public.user_analytics ua
  where ua.user_id = any(v_user_ids)
    and ua.created_at >= v_cutoff;

  select coalesce(sum(lp.time_spent_minutes), 0)
  into v_total_learning_minutes
  from public.lesson_progress lp
  where lp.user_id = any(v_user_ids);

  -- Compute real feature usage + unused feature adoption against canonical feature catalog
  with catalog(feature_key, label, category, description) as (
    values
      ('courses_catalog', 'Courses Catalog & Enrollments', 'Core Learning', 'Browsing courses and enrolling into training programs'),
      ('lesson_player', 'Video Lessons & Completions', 'Core Learning', 'Watching lessons and marking modules complete'),
      ('ai_coach', 'AI Coach Tutor', 'AI Tools', '1-on-1 conversational tutoring with Train AI Coach'),
      ('ai_quiz_generator', 'AI Quiz Generator', 'AI Tools', 'Generating and completing AI practice quizzes'),
      ('learning_paths', 'Structured Learning Paths', 'Core Learning', 'Following multi-course career pathway tracks'),
      ('cohorts', 'Cohort Hub & Sessions', 'Community & Peer', 'Participating in cohort updates, schedule, and live sessions'),
      ('community_feed', 'Community Feed & Posts', 'Community & Peer', 'Publishing updates, questions, comments, and reactions'),
      ('study_groups', 'Peer Study Groups', 'Community & Peer', 'Joining study groups and posting group study messages'),
      ('mentorship_sessions', '1-on-1 Mentorship Booking', 'Community & Peer', 'Requesting and attending sessions with instructors/mentors'),
      ('direct_messages', 'Direct Messaging', 'Community & Peer', 'One-on-one chat messages with instructors and peers'),
      ('course_assessments', 'Course Assessments & Exams', 'Assessments & Credentials', 'Completing graded end-of-course assessments'),
      ('certificates', 'Certificates & Credentials', 'Assessments & Credentials', 'Earning, viewing, or requesting verified completion certificates'),
      ('course_notes', 'Course & Lesson Notes', 'Core Learning', 'Saving study notes inside courses or timestamped video lessons'),
      ('course_reviews', 'Course Ratings & Reviews', 'Assessments & Credentials', 'Submitting star ratings and course reviews'),
      ('bookmarks', 'Saved Course Bookmarks', 'Core Learning', 'Bookmarking courses for later study'),
      ('daily_rewards', 'Daily Login Rewards', 'Retention & Account', 'Claiming daily login streak rewards'),
      ('leaderboard', 'Leaderboard & Ranks', 'Retention & Account', 'Checking XP rankings against cohort/org peers'),
      ('forums', 'Discussion Forums & Q&A', 'Community & Peer', 'Posting threads and replies inside topic forums'),
      ('notifications', 'Notifications Center', 'Retention & Account', 'Checking in-app activity alerts and announcements'),
      ('learning_goals', 'Weekly Study Goals & Profile', 'Retention & Account', 'Setting weekly learning targets and profile preferences')
  ),
  domain_events as (
    select 'courses_catalog'::text as fk, user_id, enrolled_at as ts from public.course_enrollments where user_id = any(v_user_ids)
    union all
    select 'lesson_player'::text, user_id, completed_at from public.lesson_progress where user_id = any(v_user_ids) and is_completed = true
    union all
    select 'ai_coach'::text, user_id, created_at from public.ai_conversations where user_id = any(v_user_ids)
    union all
    select 'ai_coach'::text, user_id, created_at from public.ai_usage_events where user_id = any(v_user_ids) and feature = 'ai_coach'
    union all
    select 'ai_quiz_generator'::text, user_id, coalesce(completed_at, started_at) from public.quiz_attempts where user_id = any(v_user_ids)
    union all
    select 'ai_quiz_generator'::text, user_id, created_at from public.ai_usage_events where user_id = any(v_user_ids) and feature in ('ai_quiz', 'quiz_generator')
    union all
    select 'learning_paths'::text, user_id, enrolled_at from public.learning_path_enrollments where user_id = any(v_user_ids)
    union all
    select 'cohorts'::text, user_id, added_at from public.cohort_members where user_id = any(v_user_ids)
    union all
    select 'cohorts'::text, author_id, created_at from public.cohort_posts where author_id = any(v_user_ids)
    union all
    select 'community_feed'::text, user_id, created_at from public.community_posts where user_id = any(v_user_ids)
    union all
    select 'study_groups'::text, user_id, joined_at from public.study_group_members where user_id = any(v_user_ids)
    union all
    select 'study_groups'::text, sender_id, created_at from public.study_group_messages where sender_id = any(v_user_ids)
    union all
    select 'mentorship_sessions'::text, learner_id, scheduled_at from public.mentorship_sessions where learner_id = any(v_user_ids)
    union all
    select 'mentorship_sessions'::text, learner_id, created_at from public.session_requests where learner_id = any(v_user_ids)
    union all
    select 'direct_messages'::text, sender_id, created_at from public.mentor_messages where sender_id = any(v_user_ids)
    union all
    select 'course_assessments'::text, user_id, completed_at from public.assessment_attempts where user_id = any(v_user_ids)
    union all
    select 'certificates'::text, user_id, issued_at from public.certificates where user_id = any(v_user_ids)
    union all
    select 'course_notes'::text, user_id, updated_at from public.course_notes where user_id = any(v_user_ids)
    union all
    select 'course_notes'::text, user_id, null::timestamptz from public.lesson_notes where user_id = any(v_user_ids)
    union all
    select 'course_reviews'::text, user_id, created_at from public.course_reviews where user_id = any(v_user_ids)
    union all
    select 'bookmarks'::text, user_id, null::timestamptz from public.bookmarks where user_id = any(v_user_ids)
    union all
    select 'daily_rewards'::text, user_id, claimed_date::timestamptz from public.daily_login_rewards where user_id = any(v_user_ids)
    union all
    select 'forums'::text, author_id, created_at from public.forum_posts where author_id = any(v_user_ids)
    union all
    select 'learning_goals'::text, user_id, null::timestamptz from public.learning_goals where user_id = any(v_user_ids)
  ),
  tracked_events as (
    select
      coalesce(
        nullif(trim(ua.activity_data->>'feature'), ''),
        case ua.activity_type
          when 'course_enroll' then 'courses_catalog'
          when 'lesson_complete' then 'lesson_player'
          when 'ai_coach_message' then 'ai_coach'
          when 'ai_quiz_attempt' then 'ai_quiz_generator'
          when 'assessment_submit' then 'course_assessments'
          when 'certificate_request' then 'certificates'
          when 'bookmark_toggle' then 'bookmarks'
          when 'daily_reward_claim' then 'daily_rewards'
          when 'mentor_message_sent' then 'direct_messages'
          else ua.activity_type
        end
      ) as fk,
      ua.user_id,
      ua.created_at as ts,
      ua.activity_type
    from public.user_analytics ua
    where ua.user_id = any(v_user_ids)
  ),
  combined as (
    select fk, user_id, ts from domain_events
    union all
    select fk, user_id, ts from tracked_events
  ),
  per_feature as (
    select
      c.feature_key,
      c.label,
      c.category,
      c.description,
      count(distinct comb.user_id)::int as unique_users,
      count(comb.fk)::int as total_uses,
      count(comb.fk) filter (where comb.ts is not null and comb.ts >= v_cutoff)::int as recent_uses,
      max(comb.ts) as last_used_at
    from catalog c
    left join combined comb on comb.fk = c.feature_key
    group by c.feature_key, c.label, c.category, c.description
  )
  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'key', pf.feature_key,
        'label', pf.label,
        'category', pf.category,
        'description', pf.description,
        'uniqueUsers', pf.unique_users,
        'totalUses', pf.total_uses,
        'recentUses', pf.recent_uses,
        'adoptionRate', case when v_total_users > 0 then round((pf.unique_users::numeric / v_total_users::numeric) * 100, 1) else 0 end,
        'lastUsedAt', pf.last_used_at,
        'status', case
          when pf.unique_users = 0 and pf.total_uses = 0 then 'unused'
          when v_total_users > 0 and (pf.unique_users::numeric / v_total_users::numeric) < 0.10 then 'underutilized'
          when v_total_users > 0 and (pf.unique_users::numeric / v_total_users::numeric) < 0.40 then 'moderate'
          else 'popular'
        end
      )
      order by pf.unique_users asc, pf.total_uses asc, pf.label asc
    ),
    '[]'::jsonb
  )
  into v_features
  from per_feature pf;

  -- Daily activity trend over the last v_trend_days days
  with days as (
    select generate_series(
      (current_date - (v_trend_days - 1)),
      current_date,
      interval '1 day'
    )::date as d
  ),
  daily_actions as (
    select ua.created_at::date as d, ua.user_id from public.user_analytics ua where ua.user_id = any(v_user_ids) and ua.created_at >= (current_date - v_trend_days)
    union all
    select ce.enrolled_at::date, ce.user_id from public.course_enrollments ce where ce.user_id = any(v_user_ids) and ce.enrolled_at >= (current_date - v_trend_days)
    union all
    select lp.completed_at::date, lp.user_id from public.lesson_progress lp where lp.user_id = any(v_user_ids) and lp.completed_at is not null and lp.completed_at >= (current_date - v_trend_days)
    union all
    select qa.started_at::date, qa.user_id from public.quiz_attempts qa where qa.user_id = any(v_user_ids) and qa.started_at >= (current_date - v_trend_days)
    union all
    select cp.created_at::date, cp.user_id from public.community_posts cp where cp.user_id = any(v_user_ids) and cp.created_at >= (current_date - v_trend_days)
  ),
  daily_agg as (
    select
      days.d,
      count(distinct da.user_id)::int as active_users,
      count(da.user_id)::int as events
    from days
    left join daily_actions da on da.d = days.d
    group by days.d
    order by days.d asc
  )
  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'date', da.d,
        'label', to_char(da.d, 'Mon DD'),
        'activeUsers', da.active_users,
        'events', da.events
      )
      order by da.d asc
    ),
    '[]'::jsonb
  )
  into v_daily_trend
  from daily_agg da;

  -- Hourly activity distribution (0-23 UTC)
  with hours as (
    select generate_series(0, 23) as h
  ),
  ua_hours as (
    select extract(hour from ua.created_at at time zone 'UTC')::int as h, count(*)::int as cnt
    from public.user_analytics ua
    where ua.user_id = any(v_user_ids)
      and ua.created_at >= v_cutoff
    group by 1
  )
  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'hour', hrs.h,
        'events', coalesce(uh.cnt, 0)
      )
      order by hrs.h asc
    ),
    '[]'::jsonb
  )
  into v_hourly_activity
  from hours hrs
  left join ua_hours uh on uh.h = hrs.h;

  -- Top & dormant learners activity breakdown (up to 40 users)
  with learner_stats as (
    select
      up.id,
      coalesce(nullif(trim(up.display_name), ''), split_part(au.email, '@', 1), 'Learner') as name,
      au.email::text as email,
      up.role::text as role,
      greatest(up.last_active_at, uap.last_active_at) as last_active_at,
      coalesce(uap.total_sessions, 0)::int as sessions,
      (select count(*)::int from public.course_enrollments ce where ce.user_id = up.id) as enrollments_count,
      (select count(*)::int from public.lesson_progress lp where lp.user_id = up.id and lp.is_completed = true) as lessons_completed,
      (select count(*)::int from public.user_analytics ua where ua.user_id = up.id and ua.created_at >= v_cutoff) as tracked_events,
      (
        select coalesce(nullif(trim(ua.activity_data->>'feature'), ''), ua.activity_type)
        from public.user_analytics ua
        where ua.user_id = up.id
        group by 1
        order by count(*) desc
        limit 1
      ) as top_feature
    from public.user_profiles up
    left join auth.users au on au.id = up.id
    left join public.user_activity_patterns uap on uap.user_id = up.id
    where up.id = any(v_user_ids)
  ),
  active_sample as (
    select *
    from learner_stats
    order by (tracked_events + lessons_completed + enrollments_count) desc, last_active_at desc nulls last
    limit 35
  ),
  dormant_sample as (
    select *
    from learner_stats ls
    where (ls.last_active_at is null or ls.last_active_at < now() - interval '14 days')
      and not exists (select 1 from active_sample a where a.id = ls.id)
    order by ls.last_active_at asc nulls first
    limit 25
  ),
  combined_learners as (
    select * from active_sample
    union all
    select * from dormant_sample
  )
  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', ls.id,
        'name', ls.name,
        'email', ls.email,
        'role', ls.role,
        'lastActiveAt', ls.last_active_at,
        'sessions', ls.sessions,
        'enrollments', ls.enrollments_count,
        'lessonsCompleted', ls.lessons_completed,
        'trackedEvents', ls.tracked_events,
        'topFeature', ls.top_feature,
        'isDormant', (ls.last_active_at is null or ls.last_active_at < now() - interval '14 days')
      )
      order by (ls.tracked_events + ls.lessons_completed + ls.enrollments_count) desc, ls.last_active_at desc nulls last
    ),
    '[]'::jsonb
  )
  into v_learners
  from combined_learners ls;

  -- Recent live user_analytics events
  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', r.id,
        'userName', r.user_name,
        'activityType', r.activity_type,
        'feature', r.feature,
        'createdAt', r.created_at
      )
      order by r.created_at desc
    ),
    '[]'::jsonb
  )
  into v_recent_events
  from (
    select
      ua.id,
      coalesce(nullif(trim(up.display_name), ''), split_part(au.email, '@', 1), 'Learner') as user_name,
      ua.activity_type,
      coalesce(nullif(trim(ua.activity_data->>'feature'), ''), ua.activity_type) as feature,
      ua.created_at
    from public.user_analytics ua
    join public.user_profiles up on up.id = ua.user_id
    left join auth.users au on au.id = ua.user_id
    where ua.user_id = any(v_user_ids)
    order by ua.created_at desc
    limit 20
  ) r;

  return jsonb_build_object(
    'summary', jsonb_build_object(
      'totalLearners', v_total_users,
      'dau', v_dau,
      'wau', v_wau,
      'mau', v_mau,
      'dormantUsers', v_dormant,
      'totalEvents', v_total_events,
      'totalLearningMinutes', round(v_total_learning_minutes, 1),
      'windowDays', v_days
    ),
    'features', v_features,
    'dailyTrend', v_daily_trend,
    'hourlyActivity', v_hourly_activity,
    'learners', v_learners,
    'recentEvents', v_recent_events
  );
end;
$$;

revoke all on function public.get_user_feature_analytics(uuid, int) from public, anon;
grant execute on function public.get_user_feature_analytics(uuid, int) to authenticated;

comment on function public.get_user_feature_analytics(uuid, int) is
  'Returns multi-tenant-scoped learner activity, retention pulses, feature adoption rankings, and unused features for Org Admins and Platform Owner.';

commit;
