-- Phase 2 (INFRA-01 / DEC-05): Shared Postgres persistence for auth,
-- organizations, memberships, roles, invitations, entitlements, and dashboards.

ALTER TABLE "organizations"
  ADD COLUMN IF NOT EXISTS "organization_type" text;
--> statement-breakpoint

ALTER TABLE "organizations"
  ADD COLUMN IF NOT EXISTS "timezone" text DEFAULT 'UTC' NOT NULL;
--> statement-breakpoint

ALTER TABLE "organizations"
  ADD COLUMN IF NOT EXISTS "created_by" uuid;
--> statement-breakpoint

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'organizations_created_by_users_id_fk'
  ) THEN
    ALTER TABLE "organizations"
      ADD CONSTRAINT "organizations_created_by_users_id_fk"
      FOREIGN KEY ("created_by") REFERENCES "public"."users"("id")
      ON DELETE set null ON UPDATE no action;
  END IF;
END $$;
--> statement-breakpoint

ALTER TABLE "dashboard_templates"
  ADD COLUMN IF NOT EXISTS "description" text;
--> statement-breakpoint

ALTER TABLE "dashboard_templates"
  ADD COLUMN IF NOT EXISTS "role_key" text;
--> statement-breakpoint

ALTER TABLE "dashboard_templates"
  ADD COLUMN IF NOT EXISTS "created_by" uuid;
--> statement-breakpoint

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'dashboard_templates_created_by_users_id_fk'
  ) THEN
    ALTER TABLE "dashboard_templates"
      ADD CONSTRAINT "dashboard_templates_created_by_users_id_fk"
      FOREIGN KEY ("created_by") REFERENCES "public"."users"("id")
      ON DELETE set null ON UPDATE no action;
  END IF;
END $$;
--> statement-breakpoint

CREATE UNIQUE INDEX IF NOT EXISTS "user_dashboard_layouts_org_user_uq"
  ON "user_dashboard_layouts" USING btree ("organization_id", "user_id");
--> statement-breakpoint

CREATE UNIQUE INDEX IF NOT EXISTS "role_definitions_system_key_uq"
  ON "role_definitions" USING btree ("key")
  WHERE "organization_id" IS NULL;
--> statement-breakpoint

-- Seed canonical system roles idempotently so org onboarding, invitation
-- acceptance, and RBAC hydration never fail on a fresh Postgres database.
INSERT INTO "role_definitions" ("organization_id", "key", "name", "description", "is_system", "is_meta")
VALUES
  (NULL, 'org_admin', 'Organization Admin', 'Full organization administration, billing, roles, and facility access.', true, true),
  (NULL, 'admin', 'Super Admin', 'Full administrative access across organization facilities.', true, true),
  (NULL, 'director', 'Director', 'Executive operational visibility and administrative capabilities.', true, true),
  (NULL, 'case_manager', 'Case Manager', 'Caseload management, client files, intake lookup, and outreach.', true, false),
  (NULL, 'facilities', 'Facilities Manager', 'Facility occupancy, room capacity, maintenance, and inventory.', true, false),
  (NULL, 'hr', 'HR Manager', 'Staff directory, shifts, and compliance management.', true, false),
  (NULL, 'outreach', 'Outreach Worker', 'Field outreach logging, client support, and incident alerts.', true, false),
  (NULL, 'resident', 'Resident', 'Self-service resident portal access.', true, false)
ON CONFLICT ("key") WHERE "organization_id" IS NULL DO NOTHING;
--> statement-breakpoint

-- Narrow, transaction-scoped SELECT-only RLS policies for pre-tenant bootstrap
-- lookups before app.current_org_id is resolved. All writes and all other reads
-- continue to enforce app.current_org_id strictly.

DROP POLICY IF EXISTS "organization_memberships_self_select" ON "organization_memberships";
CREATE POLICY "organization_memberships_self_select" ON "organization_memberships"
  FOR SELECT
  USING ("user_id" = NULLIF(current_setting('app.current_user_id', true), '')::uuid);
--> statement-breakpoint

DROP POLICY IF EXISTS "organization_invitations_token_select" ON "organization_invitations";
CREATE POLICY "organization_invitations_token_select" ON "organization_invitations"
  FOR SELECT
  USING ("token_hash" = NULLIF(current_setting('app.invite_token_hash', true), ''));
