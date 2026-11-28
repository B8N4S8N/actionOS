-- DEC-15: Organization invitations (hashed token storage + RLS) and
-- free_full_access plan tier / subscription_status defaults on organizations.

ALTER TABLE "organizations"
  ALTER COLUMN "plan_tier" SET DEFAULT 'free_full_access';
--> statement-breakpoint

ALTER TABLE "organizations"
  ADD COLUMN IF NOT EXISTS "subscription_status" text DEFAULT 'active' NOT NULL;
--> statement-breakpoint

CREATE TABLE "organization_invitations" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "organization_id" uuid NOT NULL,
  "email" text NOT NULL,
  "role" text NOT NULL,
  "facility_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "token_hash" text NOT NULL,
  "invited_by" uuid,
  "status" text DEFAULT 'pending' NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "accepted_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "organization_invitations_status_chk" CHECK ("status" IN ('pending', 'accepted', 'revoked', 'expired'))
);
--> statement-breakpoint

ALTER TABLE "organization_invitations"
  ADD CONSTRAINT "organization_invitations_organization_id_organizations_id_fk"
  FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id")
  ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint

ALTER TABLE "organization_invitations"
  ADD CONSTRAINT "organization_invitations_invited_by_users_id_fk"
  FOREIGN KEY ("invited_by") REFERENCES "public"."users"("id")
  ON DELETE set null ON UPDATE no action;
--> statement-breakpoint

CREATE UNIQUE INDEX "org_invitations_token_hash_uq"
  ON "organization_invitations" USING btree ("token_hash");
--> statement-breakpoint

CREATE INDEX "org_invitations_org_idx"
  ON "organization_invitations" USING btree ("organization_id");
--> statement-breakpoint

CREATE INDEX "org_invitations_org_email_idx"
  ON "organization_invitations" USING btree ("organization_id", "email");
--> statement-breakpoint

CREATE INDEX "org_invitations_status_idx"
  ON "organization_invitations" USING btree ("status");
--> statement-breakpoint

ALTER TABLE "organization_invitations" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "organization_invitations" FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "organization_invitations_tenant_isolation" ON "organization_invitations";
CREATE POLICY "organization_invitations_tenant_isolation" ON "organization_invitations"
  USING ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid)
  WITH CHECK ("organization_id" = NULLIF(current_setting('app.current_org_id', true), '')::uuid);
