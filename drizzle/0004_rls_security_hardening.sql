-- Security & performance hardening for PostgreSQL / Supabase RLS (follow-up to INFRA-01):
-- 1. Revoke default Supabase Data API (PostgREST) privileges from `anon` and `authenticated`
--    in schema `public` (and future default privileges), guarded by pg_roles existence checks
--    so this migration also succeeds cleanly on vanilla PostgreSQL outside Supabase.
-- 2. Enable and force RLS on `users`, `permissions`, and `role_permissions` so `anon` and
--    `authenticated` have zero access even if privileges were ever re-granted, while the
--    server-side `NOSUPERUSER NOBYPASSRLS` app role retains full access.
-- 3. Pin `SET search_path = ''` with schema-qualified references on trigger/helper functions.
-- 4. Wrap `current_setting(...)` calls in `(SELECT ...)` initplans across all RLS policies
--    to eliminate per-row re-evaluation (`auth_rls_initplan`) without weakening tenant isolation.

-- ---------------------------------------------------------------------------
-- 1. Lock down Supabase PostgREST roles (`anon`, `authenticated`) on `public`
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  target_role text;
BEGIN
  FOREACH target_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = target_role) THEN
      EXECUTE format('REVOKE ALL ON SCHEMA public FROM %I', target_role);
      EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %I', target_role);
      EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM %I', target_role);
      EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM %I', target_role);
      EXECUTE format(
        'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM %I',
        target_role
      );
      EXECUTE format(
        'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM %I',
        target_role
      );
      EXECUTE format(
        'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM %I',
        target_role
      );

      IF current_user <> 'postgres'
         AND EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'postgres')
         AND pg_catalog.pg_has_role(current_user, 'postgres', 'MEMBER') THEN
        EXECUTE format(
          'ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON TABLES FROM %I',
          target_role
        );
        EXECUTE format(
          'ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON SEQUENCES FROM %I',
          target_role
        );
        EXECUTE format(
          'ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM %I',
          target_role
        );
      END IF;

      IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'supabase_admin')
         AND pg_catalog.pg_has_role(current_user, 'supabase_admin', 'MEMBER') THEN
        EXECUTE format(
          'ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public REVOKE ALL ON TABLES FROM %I',
          target_role
        );
        EXECUTE format(
          'ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public REVOKE ALL ON SEQUENCES FROM %I',
          target_role
        );
        EXECUTE format(
          'ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM %I',
          target_role
        );
      END IF;
    END IF;
  END LOOP;
END $$;
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- 2. Enable & force RLS on global identity/RBAC tables (`users`, `permissions`,
--    `role_permissions`) — deny `anon`/`authenticated`, allow backend app role
-- ---------------------------------------------------------------------------
ALTER TABLE "public"."users" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "public"."users" FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "users_backend_access" ON "public"."users";
CREATE POLICY "users_backend_access" ON "public"."users"
  FOR ALL
  USING ((SELECT current_user) NOT IN ('anon', 'authenticated'))
  WITH CHECK ((SELECT current_user) NOT IN ('anon', 'authenticated'));
--> statement-breakpoint

ALTER TABLE "public"."permissions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "public"."permissions" FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "permissions_backend_access" ON "public"."permissions";
CREATE POLICY "permissions_backend_access" ON "public"."permissions"
  FOR ALL
  USING ((SELECT current_user) NOT IN ('anon', 'authenticated'))
  WITH CHECK ((SELECT current_user) NOT IN ('anon', 'authenticated'));
--> statement-breakpoint

ALTER TABLE "public"."role_permissions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "public"."role_permissions" FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "role_permissions_backend_access" ON "public"."role_permissions";
CREATE POLICY "role_permissions_backend_access" ON "public"."role_permissions"
  FOR ALL
  USING ((SELECT current_user) NOT IN ('anon', 'authenticated'))
  WITH CHECK ((SELECT current_user) NOT IN ('anon', 'authenticated'));
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- 3. Pin immutable `search_path = ''` on SQL/PLpgSQL functions
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION "public"."app_current_org_id"()
RETURNS uuid
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT NULLIF(pg_catalog.current_setting('app.current_org_id', true), '')::uuid;
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION "public"."prevent_audit_log_mutation"()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs is append-only: % operations are forbidden', TG_OP
    USING ERRCODE = '42501';
END;
$$;
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- 4. Wrap `current_setting(...)` calls in `(SELECT ...)` across all RLS policies
--    (clears `auth_rls_initplan` warnings without weakening tenant isolation)
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS "organizations_tenant_isolation" ON "public"."organizations";
CREATE POLICY "organizations_tenant_isolation" ON "public"."organizations"
  USING ("id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid)
  WITH CHECK ("id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid);
--> statement-breakpoint

DROP POLICY IF EXISTS "role_definitions_tenant_select" ON "public"."role_definitions";
CREATE POLICY "role_definitions_tenant_select" ON "public"."role_definitions"
  FOR SELECT
  USING (
    "organization_id" IS NULL
    OR "organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid
  );

DROP POLICY IF EXISTS "role_definitions_tenant_write" ON "public"."role_definitions";
CREATE POLICY "role_definitions_tenant_write" ON "public"."role_definitions"
  FOR ALL
  USING ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid);
--> statement-breakpoint

DROP POLICY IF EXISTS "facilities_tenant_isolation" ON "public"."facilities";
CREATE POLICY "facilities_tenant_isolation" ON "public"."facilities"
  USING ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid);
--> statement-breakpoint

DROP POLICY IF EXISTS "organization_memberships_tenant_isolation" ON "public"."organization_memberships";
CREATE POLICY "organization_memberships_tenant_isolation" ON "public"."organization_memberships"
  USING ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid);

DROP POLICY IF EXISTS "organization_memberships_self_select" ON "public"."organization_memberships";
CREATE POLICY "organization_memberships_self_select" ON "public"."organization_memberships"
  FOR SELECT
  USING ("user_id" = NULLIF((SELECT current_setting('app.current_user_id', true)), '')::uuid);
--> statement-breakpoint

DROP POLICY IF EXISTS "membership_roles_tenant_isolation" ON "public"."membership_roles";
CREATE POLICY "membership_roles_tenant_isolation" ON "public"."membership_roles"
  USING ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid);
--> statement-breakpoint

DROP POLICY IF EXISTS "facility_assignments_tenant_isolation" ON "public"."facility_assignments";
CREATE POLICY "facility_assignments_tenant_isolation" ON "public"."facility_assignments"
  USING ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid);
--> statement-breakpoint

DROP POLICY IF EXISTS "module_entitlements_tenant_isolation" ON "public"."module_entitlements";
CREATE POLICY "module_entitlements_tenant_isolation" ON "public"."module_entitlements"
  USING ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid);
--> statement-breakpoint

DROP POLICY IF EXISTS "organization_invitations_tenant_isolation" ON "public"."organization_invitations";
CREATE POLICY "organization_invitations_tenant_isolation" ON "public"."organization_invitations"
  USING ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid);

DROP POLICY IF EXISTS "organization_invitations_token_select" ON "public"."organization_invitations";
CREATE POLICY "organization_invitations_token_select" ON "public"."organization_invitations"
  FOR SELECT
  USING ("token_hash" = NULLIF((SELECT current_setting('app.invite_token_hash', true)), ''));
--> statement-breakpoint

DROP POLICY IF EXISTS "dashboard_templates_tenant_isolation" ON "public"."dashboard_templates";
CREATE POLICY "dashboard_templates_tenant_isolation" ON "public"."dashboard_templates"
  USING ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid);
--> statement-breakpoint

DROP POLICY IF EXISTS "dashboard_widget_grants_tenant_isolation" ON "public"."dashboard_widget_grants";
CREATE POLICY "dashboard_widget_grants_tenant_isolation" ON "public"."dashboard_widget_grants"
  USING ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid);
--> statement-breakpoint

DROP POLICY IF EXISTS "user_dashboard_layouts_tenant_isolation" ON "public"."user_dashboard_layouts";
CREATE POLICY "user_dashboard_layouts_tenant_isolation" ON "public"."user_dashboard_layouts"
  USING ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid);
--> statement-breakpoint

DROP POLICY IF EXISTS "staff_tenant_isolation" ON "public"."staff";
CREATE POLICY "staff_tenant_isolation" ON "public"."staff"
  USING ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid);
--> statement-breakpoint

DROP POLICY IF EXISTS "hr_documents_tenant_isolation" ON "public"."hr_documents";
CREATE POLICY "hr_documents_tenant_isolation" ON "public"."hr_documents"
  USING ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid);
--> statement-breakpoint

DROP POLICY IF EXISTS "clients_tenant_isolation" ON "public"."clients";
CREATE POLICY "clients_tenant_isolation" ON "public"."clients"
  USING ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid);
--> statement-breakpoint

DROP POLICY IF EXISTS "case_assignments_tenant_isolation" ON "public"."case_assignments";
CREATE POLICY "case_assignments_tenant_isolation" ON "public"."case_assignments"
  USING ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid);
--> statement-breakpoint

DROP POLICY IF EXISTS "rooms_tenant_isolation" ON "public"."rooms";
CREATE POLICY "rooms_tenant_isolation" ON "public"."rooms"
  USING ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid);
--> statement-breakpoint

DROP POLICY IF EXISTS "client_roster_tenant_isolation" ON "public"."client_roster";
CREATE POLICY "client_roster_tenant_isolation" ON "public"."client_roster"
  USING ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid);
--> statement-breakpoint

DROP POLICY IF EXISTS "case_notes_tenant_isolation" ON "public"."case_notes";
CREATE POLICY "case_notes_tenant_isolation" ON "public"."case_notes"
  USING ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid);
--> statement-breakpoint

DROP POLICY IF EXISTS "outreach_interactions_tenant_isolation" ON "public"."outreach_interactions";
CREATE POLICY "outreach_interactions_tenant_isolation" ON "public"."outreach_interactions"
  USING ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid);
--> statement-breakpoint

DROP POLICY IF EXISTS "inventory_items_tenant_isolation" ON "public"."inventory_items";
CREATE POLICY "inventory_items_tenant_isolation" ON "public"."inventory_items"
  USING ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid);
--> statement-breakpoint

DROP POLICY IF EXISTS "inventory_transactions_tenant_isolation" ON "public"."inventory_transactions";
CREATE POLICY "inventory_transactions_tenant_isolation" ON "public"."inventory_transactions"
  USING ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid);
--> statement-breakpoint

DROP POLICY IF EXISTS "maintenance_requests_tenant_isolation" ON "public"."maintenance_requests";
CREATE POLICY "maintenance_requests_tenant_isolation" ON "public"."maintenance_requests"
  USING ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid);
--> statement-breakpoint

DROP POLICY IF EXISTS "sos_alerts_tenant_isolation" ON "public"."sos_alerts";
CREATE POLICY "sos_alerts_tenant_isolation" ON "public"."sos_alerts"
  USING ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid);
--> statement-breakpoint

DROP POLICY IF EXISTS "activity_logs_tenant_isolation" ON "public"."activity_logs";
CREATE POLICY "activity_logs_tenant_isolation" ON "public"."activity_logs"
  USING ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid);
--> statement-breakpoint

DROP POLICY IF EXISTS "tasks_work_orders_tenant_isolation" ON "public"."tasks_work_orders";
CREATE POLICY "tasks_work_orders_tenant_isolation" ON "public"."tasks_work_orders"
  USING ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid);
--> statement-breakpoint

DROP POLICY IF EXISTS "hmis_records_tenant_isolation" ON "public"."hmis_records";
CREATE POLICY "hmis_records_tenant_isolation" ON "public"."hmis_records"
  USING ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid);
--> statement-breakpoint

DROP POLICY IF EXISTS "audit_logs_tenant_select" ON "public"."audit_logs";
CREATE POLICY "audit_logs_tenant_select" ON "public"."audit_logs"
  FOR SELECT
  USING ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid);

DROP POLICY IF EXISTS "audit_logs_tenant_insert" ON "public"."audit_logs";
CREATE POLICY "audit_logs_tenant_insert" ON "public"."audit_logs"
  FOR INSERT
  WITH CHECK (
    "organization_id" IS NULL
    OR "organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid
  );
