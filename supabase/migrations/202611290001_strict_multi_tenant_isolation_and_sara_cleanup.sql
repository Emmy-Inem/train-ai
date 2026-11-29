-- ============================================================================
-- Migration: 202611290001_strict_multi_tenant_isolation_and_sara_cleanup.sql
-- Description:
--   1. Clean up stale/suspended cross-tenant memberships in Digital Training Org
--      for users who are verified members of Sara Foundation Africa.
--   2. Align user_profiles.organization_id to the canonical Sara Foundation
--      Africa tenant (58ebdb4d-8209-4e08-9ab3-8c5eee87b278).
--   3. Align Platform Owner (trainailtd@gmail.com) profile to Train AI Platform
--      (c72aae89-e83e-4e9b-a89d-ca71a1fd2152).
--   4. Safely deduplicate any duplicate Sara Foundation organization records
--      by reassigning any orphaned cohorts, study groups, or members to canonical Sara.
--   5. Fix the RPC `list_organization_users` by removing the leaky UNION ALL
--      that pulled non-tenant accounts into Sara Foundation.
-- ============================================================================

BEGIN;

-- 1. Deduplicate & Clean up Cross-Tenant Contamination in organization_members:
-- Remove suspended or erroneous memberships in Digital Training Organization for users
-- who are legitimate members of Sara Foundation Africa.
DELETE FROM public.organization_members om
WHERE om.organization_id = 'bd1b4b0c-abdc-4175-87f8-878a3e22fe4b' -- Digital Training Organization
  AND om.status = 'suspended'
  AND EXISTS (
    SELECT 1 FROM public.organization_members sara_om
    WHERE sara_om.user_id = om.user_id
      AND sara_om.organization_id = '58ebdb4d-8209-4e08-9ab3-8c5eee87b278' -- Sara Foundation Africa
  );

-- Also remove any suspended membership in Digital Training Organization for users whose profile points to Sara
DELETE FROM public.organization_members om
WHERE om.organization_id = 'bd1b4b0c-abdc-4175-87f8-878a3e22fe4b'
  AND om.status = 'suspended'
  AND EXISTS (
    SELECT 1 FROM public.user_profiles up
    WHERE up.id = om.user_id
      AND up.organization_id = '58ebdb4d-8209-4e08-9ab3-8c5eee87b278'
  );

-- 2. Align user_profiles.organization_id for Sara Foundation members:
-- If a user has a membership in Sara Foundation Africa, align their profile pointer
UPDATE public.user_profiles up
SET organization_id = '58ebdb4d-8209-4e08-9ab3-8c5eee87b278'
FROM public.organization_members om
WHERE om.user_id = up.id
  AND om.organization_id = '58ebdb4d-8209-4e08-9ab3-8c5eee87b278'
  AND (up.organization_id IS NULL OR up.organization_id = 'bd1b4b0c-abdc-4175-87f8-878a3e22fe4b');

-- 3. Align Platform Owner profile pointer to Train AI Platform
UPDATE public.user_profiles up
SET organization_id = 'c72aae89-e83e-4e9b-a89d-ca71a1fd2152'
FROM auth.users au
WHERE au.id = up.id
  AND lower(au.email) = 'trainailtd@gmail.com';

-- 4. Clean up any duplicate Sara organizations if any exist
DO $$
DECLARE
  v_canonical_sara_id uuid := '58ebdb4d-8209-4e08-9ab3-8c5eee87b278';
  v_dup_org RECORD;
BEGIN
  FOR v_dup_org IN (
    SELECT id, name, slug FROM public.organizations
    WHERE id <> v_canonical_sara_id
      AND (
        lower(slug) IN ('sara-fellowship', 'sara-women', 'sara-org-2', 'sara-org-3')
        OR (lower(name) LIKE 'sara foundation%' AND id <> v_canonical_sara_id)
      )
  ) LOOP
    -- Move any cohorts to canonical Sara
    UPDATE public.cohorts SET organization_id = v_canonical_sara_id WHERE organization_id = v_dup_org.id;
    -- Move any study groups to canonical Sara
    UPDATE public.study_groups SET organization_id = v_canonical_sara_id WHERE organization_id = v_dup_org.id;
    -- Move any courses to canonical Sara
    UPDATE public.courses SET organization_id = v_canonical_sara_id WHERE organization_id = v_dup_org.id;
    -- Move organization_members (on conflict do update)
    INSERT INTO public.organization_members (organization_id, user_id, role, status, joined_at, join_source, referral_link)
    SELECT v_canonical_sara_id, om.user_id, om.role, om.status, om.joined_at, om.join_source, om.referral_link
    FROM public.organization_members om
    WHERE om.organization_id = v_dup_org.id
    ON CONFLICT (organization_id, user_id) DO UPDATE SET
      status = CASE WHEN organization_members.status = 'active' THEN 'active' ELSE EXCLUDED.status END;
    -- Delete the duplicate org members and org
    DELETE FROM public.organization_members WHERE organization_id = v_dup_org.id;
    DELETE FROM public.organizations WHERE id = v_dup_org.id;
  END LOOP;
END $$;

-- 5. Fix the RPC list_organization_users(p_organization_id)
-- Remove the leaky UNION ALL that fetched arbitrary external users.
-- Strictly isolate membership queries by p_organization_id.
CREATE OR REPLACE FUNCTION public.list_organization_users(p_organization_id uuid)
RETURNS TABLE (
  user_id uuid,
  display_name text,
  email text,
  role public.platform_role,
  organization_id uuid,
  member_status public.org_member_status,
  joined_at timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, auth
AS $$
BEGIN
  IF auth.uid() IS NULL OR NOT (
    public.is_super_admin(auth.uid())
    OR EXISTS (
      SELECT 1 FROM public.organization_members caller
      WHERE caller.organization_id = p_organization_id
        AND caller.user_id = auth.uid()
        AND caller.status = 'active'
        AND caller.role IN ('owner', 'admin', 'people_manager')
    )
  ) THEN
    RAISE EXCEPTION 'Not authorized to view this organization directory';
  END IF;

  RETURN QUERY
  SELECT
    up.id,
    COALESCE(NULLIF(TRIM(up.display_name), ''), split_part(au.email, '@', 1)),
    au.email::text,
    up.role,
    om.organization_id,
    om.status,
    COALESCE(om.joined_at, om.invited_at, up.created_at)
  FROM public.organization_members om
  JOIN public.user_profiles up ON up.id = om.user_id
  LEFT JOIN auth.users au ON au.id = om.user_id
  WHERE om.organization_id = p_organization_id
  ORDER BY 2, 3, 1;
END;
$$;

REVOKE ALL ON FUNCTION public.list_organization_users(uuid) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.list_organization_users(uuid) TO authenticated, service_role;

COMMIT;
