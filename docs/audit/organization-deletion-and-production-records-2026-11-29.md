# Organization deletion and production records — 29 November 2026

## Repaired

- Production had no `delete_organization(uuid)` RPC. Its pending implementation referenced nonexistent relations/columns. The browser fallback could unlink profiles and delete memberships before failing to delete the organization.
- Installed an owner-only transaction with MFA step-up when configured, owner-workspace protection, open-support-visit protection, and an audit snapshot. An unexpected dependency rolls back every change. Personal accounts survive ordinary organization deletion. Organization-owned courses are deleted rather than becoming unscoped public courses.
- Historical support visits/events, admin audits and integration dispatch logs retain their original organization identifiers. Append-only event protections remain enabled.
- The confirmation dialog now prevents repeat submissions and displays failures inside the dialog. Empty/malformed RPC responses cannot report success. Direct browser cleanup is removed.
- Organization lists no longer recreate canonical organizations or invent 1,420 users after failed reads. Missing organization IDs no longer fall through to another tenant.
- Removed the production sample dataset, sample directory organizations, fake learner/cohort/workforce metrics, sample quiz/mentor records, demo settings controls, and fabricated learning-track fallback. Missing database connections cannot announce successful saves of sample records.
- Certificate issuance/revocation require server confirmation. Certificate lists never merge browser-generated credentials, and their course relation requests the existing `title` column. Startup removes the obsolete certificate cache and mock storage keys.
- Query state clears by default between dependency changes, preventing the preceding account/organization's records from surviving a failed switch.

## Confirmed live cleanup

The owner explicitly approved the irreversible cleanup in chat immediately before execution. Ran only `supabase/maintenance/20261129_remove_verified_demo_data.sql`, with exact IDs, identity checks and guards against unexpected memberships/content. It is not an automatically executed migration.

- Deleted Demo Org – Starter, Growth, Enterprise and Demo Academy (Sample Data).
- Deleted the academy's 12 seeded login accounts/profiles, 4 courses, 1 cohort and related sample activity.
- Deleted the separately seeded “Getting Started with Train AI (Demo Course)”, which had zero enrollments.
- Added an administrative cleanup audit containing the exact target inventory.
- Verified afterward: **3 organizations, 904 profiles, 53 courses, zero reserved sample profiles/logins**.
- Sara Foundation Africa: **856 memberships, 53 courses**. Digital Training Organization: **8 memberships**. Train AI Platform: **1 membership**. These memberships were unchanged.
- Verified the delete RPC exists and anonymous execution is denied.

## Validation and limits

- Production build passed; all 74 page renders passed.
- Existing 47 regression tests and 4 mobile session tests passed.
- Added 4 client/record regressions covering strict deletion confirmation, failure handling, organization resurrection, and forged certificate caches.
- Isolated PostgreSQL replay/regressions passed: owner/admin/anonymous authorization, MFA, protected owner workspace, open-visit blocking, complete rollback, nested assessment/session cleanup, original audit identifiers, immutable support history, account preservation, tenant isolation and complete exact-target sample cleanup.
- Browser confirmed the live SQL repair and cleanup result. The available Train AI browser session was signed out; no new real organization was deleted through an authenticated browser session.
- The regression replay intentionally excludes three older data-only cleanup/restore scripts and the data-reassignment portion of the November 29 migration. Historical cleanup scripts contain broad name-based deletions and a course/assessment ordering failure; do not bulk-run pending historical data migrations against production. This release applied only the new deletion lifecycle migration and the owner-confirmed exact-target maintenance script.
- Existing unrelated untracked support/media work was preserved and excluded from this release.
