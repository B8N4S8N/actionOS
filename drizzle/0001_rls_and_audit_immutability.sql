-- PostgreSQL Row-Level Security (RLS) tenant isolation policies and
-- append-only immutability enforcement for audit_logs.
--
-- Tenant scoping relies on transaction-local GUC `app.current_org_id` set via
-- `SELECT set_config('app.current_org_id', $1, true)` inside `withTenantContext()`.

-- Helper function that safely reads the current tenant UUID or returns NULL
CREATE OR REPLACE FUNCTION app_current_org_id()
RETURNS uuid
LANGUAGE sql
STABLE
AS $$
  SELECT NULLIF(current_setting('app.current_org_id', true), '')::uuid;
$$;
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- 1. Organizations (self-scoped by id = app.current_org_id)
-- ---------------------------------------------------------------------------
ALTER TABLE "organizations" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "organizations" FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "organizations_tenant_isolation" ON "organizations";
CREATE POLICY "organizations_tenant_isolation" ON "organizations"
  USING ("id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid)
  WITH CHECK ("id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid);
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- 2. Role definitions (system roles have NULL organization_id and are readable
--    by all tenants; org-specific roles are strictly isolated per tenant)
-- ---------------------------------------------------------------------------
ALTER TABLE "role_definitions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "role_definitions" FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "role_definitions_tenant_select" ON "role_definitions";
CREATE POLICY "role_definitions_tenant_select" ON "role_definitions"
  FOR SELECT
  USING (
    "organization_id" IS NULL
    OR "organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid
  );

DROP POLICY IF EXISTS "role_definitions_tenant_write" ON "role_definitions";
CREATE POLICY "role_definitions_tenant_write" ON "role_definitions"
  FOR ALL
  USING ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid);
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- 3. Tenant-scoped foundation & operational tables
-- ---------------------------------------------------------------------------
ALTER TABLE "facilities" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "facilities" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "facilities_tenant_isolation" ON "facilities";
CREATE POLICY "facilities_tenant_isolation" ON "facilities"
  USING ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid);
--> statement-breakpoint

ALTER TABLE "organization_memberships" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "organization_memberships" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "organization_memberships_tenant_isolation" ON "organization_memberships";
CREATE POLICY "organization_memberships_tenant_isolation" ON "organization_memberships"
  USING ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid);
--> statement-breakpoint

ALTER TABLE "membership_roles" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "membership_roles" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "membership_roles_tenant_isolation" ON "membership_roles";
CREATE POLICY "membership_roles_tenant_isolation" ON "membership_roles"
  USING ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid);
--> statement-breakpoint

ALTER TABLE "facility_assignments" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "facility_assignments" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "facility_assignments_tenant_isolation" ON "facility_assignments";
CREATE POLICY "facility_assignments_tenant_isolation" ON "facility_assignments"
  USING ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid);
--> statement-breakpoint

ALTER TABLE "module_entitlements" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "module_entitlements" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "module_entitlements_tenant_isolation" ON "module_entitlements";
CREATE POLICY "module_entitlements_tenant_isolation" ON "module_entitlements"
  USING ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid);
--> statement-breakpoint

ALTER TABLE "dashboard_templates" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "dashboard_templates" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "dashboard_templates_tenant_isolation" ON "dashboard_templates";
CREATE POLICY "dashboard_templates_tenant_isolation" ON "dashboard_templates"
  USING ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid);
--> statement-breakpoint

ALTER TABLE "dashboard_widget_grants" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "dashboard_widget_grants" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "dashboard_widget_grants_tenant_isolation" ON "dashboard_widget_grants";
CREATE POLICY "dashboard_widget_grants_tenant_isolation" ON "dashboard_widget_grants"
  USING ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid);
--> statement-breakpoint

ALTER TABLE "user_dashboard_layouts" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "user_dashboard_layouts" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "user_dashboard_layouts_tenant_isolation" ON "user_dashboard_layouts";
CREATE POLICY "user_dashboard_layouts_tenant_isolation" ON "user_dashboard_layouts"
  USING ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid);
--> statement-breakpoint

ALTER TABLE "staff" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "staff" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "staff_tenant_isolation" ON "staff";
CREATE POLICY "staff_tenant_isolation" ON "staff"
  USING ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid);
--> statement-breakpoint

ALTER TABLE "hr_documents" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "hr_documents" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "hr_documents_tenant_isolation" ON "hr_documents";
CREATE POLICY "hr_documents_tenant_isolation" ON "hr_documents"
  USING ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid);
--> statement-breakpoint

ALTER TABLE "clients" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "clients" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "clients_tenant_isolation" ON "clients";
CREATE POLICY "clients_tenant_isolation" ON "clients"
  USING ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid);
--> statement-breakpoint

ALTER TABLE "case_assignments" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "case_assignments" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "case_assignments_tenant_isolation" ON "case_assignments";
CREATE POLICY "case_assignments_tenant_isolation" ON "case_assignments"
  USING ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid);
--> statement-breakpoint

ALTER TABLE "rooms" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "rooms" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "rooms_tenant_isolation" ON "rooms";
CREATE POLICY "rooms_tenant_isolation" ON "rooms"
  USING ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid);
--> statement-breakpoint

ALTER TABLE "client_roster" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "client_roster" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "client_roster_tenant_isolation" ON "client_roster";
CREATE POLICY "client_roster_tenant_isolation" ON "client_roster"
  USING ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid);
--> statement-breakpoint

ALTER TABLE "case_notes" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "case_notes" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "case_notes_tenant_isolation" ON "case_notes";
CREATE POLICY "case_notes_tenant_isolation" ON "case_notes"
  USING ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid);
--> statement-breakpoint

ALTER TABLE "outreach_interactions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "outreach_interactions" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "outreach_interactions_tenant_isolation" ON "outreach_interactions";
CREATE POLICY "outreach_interactions_tenant_isolation" ON "outreach_interactions"
  USING ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid);
--> statement-breakpoint

ALTER TABLE "inventory_items" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "inventory_items" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "inventory_items_tenant_isolation" ON "inventory_items";
CREATE POLICY "inventory_items_tenant_isolation" ON "inventory_items"
  USING ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid);
--> statement-breakpoint

ALTER TABLE "inventory_transactions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "inventory_transactions" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "inventory_transactions_tenant_isolation" ON "inventory_transactions";
CREATE POLICY "inventory_transactions_tenant_isolation" ON "inventory_transactions"
  USING ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid);
--> statement-breakpoint

ALTER TABLE "maintenance_requests" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "maintenance_requests" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "maintenance_requests_tenant_isolation" ON "maintenance_requests";
CREATE POLICY "maintenance_requests_tenant_isolation" ON "maintenance_requests"
  USING ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid);
--> statement-breakpoint

ALTER TABLE "sos_alerts" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "sos_alerts" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "sos_alerts_tenant_isolation" ON "sos_alerts";
CREATE POLICY "sos_alerts_tenant_isolation" ON "sos_alerts"
  USING ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid);
--> statement-breakpoint

ALTER TABLE "activity_logs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "activity_logs" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "activity_logs_tenant_isolation" ON "activity_logs";
CREATE POLICY "activity_logs_tenant_isolation" ON "activity_logs"
  USING ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid);
--> statement-breakpoint

ALTER TABLE "tasks_work_orders" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "tasks_work_orders" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tasks_work_orders_tenant_isolation" ON "tasks_work_orders";
CREATE POLICY "tasks_work_orders_tenant_isolation" ON "tasks_work_orders"
  USING ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid);
--> statement-breakpoint

ALTER TABLE "hmis_records" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "hmis_records" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "hmis_records_tenant_isolation" ON "hmis_records";
CREATE POLICY "hmis_records_tenant_isolation" ON "hmis_records"
  USING ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid);
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- 4. Append-Only Audit Logs: Tenant RLS + Immutability Trigger (DATA-02)
-- ---------------------------------------------------------------------------
ALTER TABLE "audit_logs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "audit_logs" FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "audit_logs_tenant_select" ON "audit_logs";
CREATE POLICY "audit_logs_tenant_select" ON "audit_logs"
  FOR SELECT
  USING ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid);

DROP POLICY IF EXISTS "audit_logs_tenant_insert" ON "audit_logs";
CREATE POLICY "audit_logs_tenant_insert" ON "audit_logs"
  FOR INSERT
  WITH CHECK (
    "organization_id" IS NULL
    OR "organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid
  );
--> statement-breakpoint

CREATE OR REPLACE FUNCTION prevent_audit_log_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs is append-only: % operations are forbidden', TG_OP
    USING ERRCODE = '42501';
END;
$$;
--> statement-breakpoint

DROP TRIGGER IF EXISTS trg_audit_logs_immutable ON "audit_logs";
CREATE TRIGGER trg_audit_logs_immutable
  BEFORE UPDATE OR DELETE ON "audit_logs"
  FOR EACH ROW
  EXECUTE FUNCTION prevent_audit_log_mutation();
