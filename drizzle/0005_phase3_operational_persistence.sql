-- Phase 3: Shared PostgreSQL operational persistence parity (INFRA-01, DEC-05, DEC-06, DEC-09, DEC-16)
-- Aligns existing operational tables with operational route contracts, adds Resident Portal tables,
-- enables & forces initplan-hardened RLS, and locks down PostgREST anon/authenticated privileges.

-- 1. Clients & Caseload metadata
ALTER TABLE "clients"
  ADD COLUMN IF NOT EXISTS "assigned_case_manager_id" uuid;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'clients_assigned_case_manager_id_users_id_fk'
  ) THEN
    ALTER TABLE "clients"
      ADD CONSTRAINT "clients_assigned_case_manager_id_users_id_fk"
      FOREIGN KEY ("assigned_case_manager_id") REFERENCES "public"."users"("id")
      ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "clients_assigned_cm_idx"
  ON "clients" USING btree ("assigned_case_manager_id");

ALTER TABLE "case_assignments"
  ADD COLUMN IF NOT EXISTS "assigned_by" uuid;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'case_assignments_assigned_by_users_id_fk'
  ) THEN
    ALTER TABLE "case_assignments"
      ADD CONSTRAINT "case_assignments_assigned_by_users_id_fk"
      FOREIGN KEY ("assigned_by") REFERENCES "public"."users"("id")
      ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
END $$;

-- 2. Occupancy: allow anonymous bed check-ins (client_id nullable)
ALTER TABLE "client_roster"
  ALTER COLUMN "client_id" DROP NOT NULL;

-- 3. Outreach: AI-assisted & human-confirmed metadata (DEC-08)
ALTER TABLE "outreach_interactions"
  ADD COLUMN IF NOT EXISTS "ai_assisted" boolean DEFAULT false NOT NULL,
  ADD COLUMN IF NOT EXISTS "confirmed_by" uuid,
  ADD COLUMN IF NOT EXISTS "confirmed_at" timestamp with time zone;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'outreach_interactions_confirmed_by_users_id_fk'
  ) THEN
    ALTER TABLE "outreach_interactions"
      ADD CONSTRAINT "outreach_interactions_confirmed_by_users_id_fk"
      FOREIGN KEY ("confirmed_by") REFERENCES "public"."users"("id")
      ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
END $$;

-- 4. Inventory: Product Profile Maker metadata (DEC-16)
ALTER TABLE "inventory_items"
  ADD COLUMN IF NOT EXISTS "brand" text,
  ADD COLUMN IF NOT EXISTS "sku_upc" text,
  ADD COLUMN IF NOT EXISTS "unit_size" text,
  ADD COLUMN IF NOT EXISTS "storage_notes" text,
  ADD COLUMN IF NOT EXISTS "description" text,
  ADD COLUMN IF NOT EXISTS "tags_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
  ADD COLUMN IF NOT EXISTS "profile_source" text DEFAULT 'manual' NOT NULL;

-- 5. Maintenance: optional room linkage
ALTER TABLE "maintenance_requests"
  ADD COLUMN IF NOT EXISTS "room_id" uuid;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'maintenance_requests_room_id_rooms_id_fk'
  ) THEN
    ALTER TABLE "maintenance_requests"
      ADD CONSTRAINT "maintenance_requests_room_id_rooms_id_fk"
      FOREIGN KEY ("room_id") REFERENCES "public"."rooms"("id")
      ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "maintenance_requests_room_idx"
  ON "maintenance_requests" USING btree ("room_id");

-- 6. SOS Incidents: allow org-wide alerts (facility_id nullable) and persist delivery receipts/notes
ALTER TABLE "sos_alerts"
  ALTER COLUMN "facility_id" DROP NOT NULL;

ALTER TABLE "sos_alerts"
  ADD COLUMN IF NOT EXISTS "description" text,
  ADD COLUMN IF NOT EXISTS "acknowledgment_note" text,
  ADD COLUMN IF NOT EXISTS "delivery_receipts_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
  ADD COLUMN IF NOT EXISTS "delivery_warning" text;

-- 7. Resident Portal tables
CREATE TABLE "portal_preferences" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "organization_id" uuid NOT NULL,
  "user_id" uuid NOT NULL,
  "language" text DEFAULT 'en' NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "portal_preferences_organization_id_organizations_id_fk"
    FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT "portal_preferences_user_id_users_id_fk"
    FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE ON UPDATE NO ACTION
);
CREATE INDEX "portal_preferences_org_idx" ON "portal_preferences" USING btree ("organization_id");
CREATE UNIQUE INDEX "portal_preferences_org_user_uq" ON "portal_preferences" USING btree ("organization_id", "user_id");

CREATE TABLE "portal_requests" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "organization_id" uuid NOT NULL,
  "user_id" uuid NOT NULL,
  "facility_id" uuid,
  "category" text NOT NULL,
  "title" text NOT NULL,
  "description" text NOT NULL,
  "preferred_time" text,
  "priority" text DEFAULT 'normal' NOT NULL,
  "status" text DEFAULT 'submitted' NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "portal_requests_organization_id_organizations_id_fk"
    FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT "portal_requests_user_id_users_id_fk"
    FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT "portal_requests_facility_id_facilities_id_fk"
    FOREIGN KEY ("facility_id") REFERENCES "public"."facilities"("id") ON DELETE SET NULL ON UPDATE NO ACTION
);
CREATE INDEX "portal_requests_org_idx" ON "portal_requests" USING btree ("organization_id");
CREATE INDEX "portal_requests_user_idx" ON "portal_requests" USING btree ("organization_id", "user_id");

CREATE TABLE "portal_messages" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "organization_id" uuid NOT NULL,
  "user_id" uuid NOT NULL,
  "request_id" uuid,
  "sender_type" text NOT NULL,
  "sender_id" uuid,
  "subject" text,
  "body" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "portal_messages_organization_id_organizations_id_fk"
    FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT "portal_messages_user_id_users_id_fk"
    FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT "portal_messages_request_id_portal_requests_id_fk"
    FOREIGN KEY ("request_id") REFERENCES "public"."portal_requests"("id") ON DELETE SET NULL ON UPDATE NO ACTION,
  CONSTRAINT "portal_messages_sender_id_users_id_fk"
    FOREIGN KEY ("sender_id") REFERENCES "public"."users"("id") ON DELETE SET NULL ON UPDATE NO ACTION
);
CREATE INDEX "portal_messages_org_idx" ON "portal_messages" USING btree ("organization_id");
CREATE INDEX "portal_messages_user_idx" ON "portal_messages" USING btree ("organization_id", "user_id");

CREATE TABLE "portal_documents" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "organization_id" uuid NOT NULL,
  "user_id" uuid NOT NULL,
  "facility_id" uuid,
  "category" text DEFAULT 'general' NOT NULL,
  "contains_phi" boolean DEFAULT false NOT NULL,
  "file_name" text NOT NULL,
  "mime_type" text NOT NULL,
  "file_size_bytes" integer NOT NULL,
  "storage_bucket" text NOT NULL,
  "storage_key" text NOT NULL,
  "upload_status" text DEFAULT 'ready' NOT NULL,
  "notes" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "portal_documents_storage_key_unique" UNIQUE ("storage_key"),
  CONSTRAINT "portal_documents_organization_id_organizations_id_fk"
    FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT "portal_documents_user_id_users_id_fk"
    FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT "portal_documents_facility_id_facilities_id_fk"
    FOREIGN KEY ("facility_id") REFERENCES "public"."facilities"("id") ON DELETE SET NULL ON UPDATE NO ACTION
);
CREATE INDEX "portal_documents_org_idx" ON "portal_documents" USING btree ("organization_id");
CREATE INDEX "portal_documents_user_idx" ON "portal_documents" USING btree ("organization_id", "user_id");

-- 8. Enable & Force initplan-hardened RLS on the new Resident Portal tables
ALTER TABLE "portal_preferences" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "portal_preferences" FORCE ROW LEVEL SECURITY;
CREATE POLICY "portal_preferences_tenant_isolation" ON "portal_preferences"
  USING ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid);

ALTER TABLE "portal_requests" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "portal_requests" FORCE ROW LEVEL SECURITY;
CREATE POLICY "portal_requests_tenant_isolation" ON "portal_requests"
  USING ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid);

ALTER TABLE "portal_messages" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "portal_messages" FORCE ROW LEVEL SECURITY;
CREATE POLICY "portal_messages_tenant_isolation" ON "portal_messages"
  USING ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid);

ALTER TABLE "portal_documents" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "portal_documents" FORCE ROW LEVEL SECURITY;
CREATE POLICY "portal_documents_tenant_isolation" ON "portal_documents"
  USING ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF((SELECT current_setting('app.current_org_id', true)), '')::uuid);

-- 9. Revoke PostgREST anon/authenticated privileges on the new tables (guarded for vanilla Postgres)
DO $$
DECLARE
  r text;
  t text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated']
  LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = r) THEN
      FOREACH t IN ARRAY ARRAY['portal_preferences', 'portal_requests', 'portal_messages', 'portal_documents']
      LOOP
        EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', t, r);
      END LOOP;
    END IF;
  END LOOP;
END $$;
