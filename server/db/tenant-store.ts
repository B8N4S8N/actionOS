import type Database from "better-sqlite3";
import {
  isDashboardModuleKey,
  type DashboardLayoutItem,
  type DashboardModuleKey,
  type DashboardTemplateSummary,
  type UserModuleOverrideItem,
} from "../../shared/modules.js";
import type {
  UserAccessRecord,
  VerifiedClerkIdentity,
} from "../middleware/auth.js";
import type {
  NormalizedEntitlementUpdate,
  NormalizedOverrideUpdate,
} from "../validation/dashboard.js";
import type { PostgresDb } from "./postgres.js";
import { createPostgresTenantStore } from "./tenant-store-postgres.js";
import { createSqliteTenantStore } from "./tenant-store-sqlite.js";

export const DEFAULT_POSTGRES_ORG_ID = "00000000-0000-4000-8000-000000000001";
export const DEFAULT_POSTGRES_FACILITY_ID = "00000000-0000-4000-8000-000000000002";

export const CANONICAL_SYSTEM_ROLES: ReadonlyArray<{
  key: string;
  name: string;
  description: string;
  isMeta: boolean;
}> = [
  {
    key: "org_admin",
    name: "Organization Admin",
    description: "Full organization administration, billing, roles, and facility access.",
    isMeta: true,
  },
  {
    key: "admin",
    name: "Super Admin",
    description: "Full administrative access across organization facilities.",
    isMeta: true,
  },
  {
    key: "director",
    name: "Director",
    description: "Executive operational visibility and administrative capabilities.",
    isMeta: true,
  },
  {
    key: "case_manager",
    name: "Case Manager",
    description: "Caseload management, client files, intake lookup, and outreach.",
    isMeta: false,
  },
  {
    key: "facilities",
    name: "Facilities Manager",
    description: "Facility occupancy, room capacity, maintenance, and inventory.",
    isMeta: false,
  },
  {
    key: "hr",
    name: "HR Manager",
    description: "Staff directory, shifts, and compliance management.",
    isMeta: false,
  },
  {
    key: "outreach",
    name: "Outreach Worker",
    description: "Field outreach logging, client support, and incident alerts.",
    isMeta: false,
  },
  {
    key: "resident",
    name: "Resident",
    description: "Self-service resident portal access.",
    isMeta: false,
  },
];

export class TenantStoreDomainError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = "TenantStoreDomainError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface TenantUserRecord {
  id: string;
  clerkUserId: string | null;
  organizationId: string | null;
  email: string;
  firstName: string | null;
  lastName: string | null;
  status: string;
}

export interface TenantFacilityRecord {
  id: string;
  organization_id: string;
  name: string;
  address: string | null;
  type: string | null;
}

export interface TenantOrganizationSummary {
  id: string;
  name: string;
  slug: string;
  plan_tier: string;
  subscription_status: string;
  organization_type: string | null;
  timezone: string;
}

export interface TenantRoleRecord {
  id: string;
  name: string;
}

export interface TenantHydratedUserProfile {
  id: string;
  clerk_user_id: string;
  organization_id: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  status: string;
  needsOnboarding: false;
  roles: string[];
  capabilities: string[];
  facilities: Array<{
    id: string;
    name: string;
    type?: string | null;
    address?: string | null;
  }>;
  access: UserAccessRecord[];
  organization: TenantOrganizationSummary | null;
  entitlements: string[];
}

export interface TenantBootstrapAdminProvisionResult {
  user: TenantUserRecord;
  bootstrapped: boolean;
  accessAdded: boolean;
}

export type SyncUserResult =
  | {
      status: "ok";
      user: TenantUserRecord;
      profile: TenantHydratedUserProfile;
      access: UserAccessRecord[];
      bootstrapped: boolean;
    }
  | {
      status: "not_provisioned";
      needsOnboarding: boolean;
      error: string;
    }
  | {
      status: "disabled";
      error: string;
    };

export interface OnboardingInitialInviteInput {
  email: string;
  role: string;
  rawToken: string;
  tokenHash: string;
  inviteId: string;
}

export interface CreateOnboardedOrgParams {
  identity: VerifiedClerkIdentity;
  existingUser: TenantUserRecord | null;
  organizationId: string;
  organizationName: string;
  organizationType: string | null;
  timezone: string;
  settingsJson: Record<string, unknown>;
  highlightedModules: ReadonlySet<string>;
  facility: {
    id: string;
    name: string;
    address: string | null;
    type: string;
  };
  initialInvites: OnboardingInitialInviteInput[];
  createdAt: string;
  expiresAt: string;
}

export interface PreparedOnboardedInvite {
  id: string;
  email: string;
  role: string;
  roleName: string;
  rawToken: string;
  expiresAt: string;
  createdAt: string;
}

export interface CreateOnboardedOrgResult {
  organizationId: string;
  slug: string;
  facility: TenantFacilityRecord;
  user: TenantUserRecord;
  preparedInvites: PreparedOnboardedInvite[];
}

export interface TenantInvitationRecord {
  id: string;
  organization_id: string;
  email: string;
  role: string;
  role_name: string | null;
  facility_ids: string[];
  invited_by: string | null;
  status: "pending" | "accepted" | "revoked" | "expired";
  expires_at: string;
  accepted_at: string | null;
  created_at: string;
  organization_name: string | null;
}

export interface AcceptInvitationParams {
  invite: TenantInvitationRecord;
  identity: VerifiedClerkIdentity;
  targetFacilityIds: string[];
}

export interface CreateInvitationParams {
  id: string;
  organizationId: string;
  email: string;
  role: string;
  facilityIds: string[];
  tokenHash: string;
  invitedBy: string;
  expiresAt: string;
  createdAt: string;
}

export interface OrgMemberWithRoles {
  userId: string;
  clerkUserId: string | null;
  email: string;
  firstName: string | null;
  lastName: string | null;
  status: string;
  roles: string[];
  roleNames: string[];
}

export interface AdminUserListItem {
  id: string;
  organization_id: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  status: string;
  role_id: string | null;
  location_id: string | null;
  role_name: string | null;
  location_name: string | null;
}

export interface CreateCustomTemplateParams {
  id: string;
  organizationId: string;
  name: string;
  description: string | null;
  roleId: string | null;
  facilityId: string | null;
  layout: DashboardLayoutItem[];
  isDefault: boolean;
  createdBy: string;
  now: string;
}

export interface UpdateCustomTemplateParams {
  templateId: string;
  organizationId: string;
  name: string;
  description: string | null;
  roleId: string | null;
  facilityId: string | null;
  layout: DashboardLayoutItem[];
  isDefault: boolean;
  now: string;
}

export interface RepairOrgAdminOptions {
  dryRun?: boolean;
  includeDefaultOrg?: boolean;
}

export interface RepairedOrgAdminRecord {
  organizationId: string;
  organizationName: string;
  userId: string;
  email: string;
  facilityId: string;
  assignedRole: "org_admin";
  selectionReason: "created_by" | "earliest_non_invited_member";
  entitlementsRestored: number;
  applied: boolean;
}

export interface RepairOrgAdminResult {
  dryRun: boolean;
  scannedOrgs: number;
  skippedAlreadyHasAdmin: number;
  skippedNoEligibleOwner: number;
  repairedOrgs: RepairedOrgAdminRecord[];
}

export interface TenantStore {
  readonly backend: "postgres" | "sqlite";

  // Connectivity
  checkHealth(): Promise<void>;

  // Auth, users, memberships, and facilities
  findUserByIdentity(
    clerkUserId: string,
    verifiedEmail?: string | null
  ): Promise<TenantUserRecord | null>;
  hasUnlinkedPlaceholderUsers(): Promise<boolean>;
  ensureBootstrapAdminProvisioned(
    identity: VerifiedClerkIdentity
  ): Promise<TenantBootstrapAdminProvisionResult | null>;
  getUserById(userId: string): Promise<TenantUserRecord | null>;
  listUserAccess(
    userId: string,
    fallbackOrgId?: string | null
  ): Promise<UserAccessRecord[]>;
  listOrgFacilities(
    organizationId: string,
    restrictFacilityIds?: string[]
  ): Promise<TenantFacilityRecord[]>;
  getFacilityAccessInfo(
    facilityId: string,
    organizationId: string
  ): Promise<{
    exists: boolean;
    inOrganization: boolean;
    facility: TenantFacilityRecord | null;
  }>;
  hydrateUserProfile(
    user: TenantUserRecord,
    clerkId: string,
    preferredOrgId?: string | null
  ): Promise<{ profile: TenantHydratedUserProfile; access: UserAccessRecord[] }>;
  syncAuthenticatedUser(params: {
    identity: VerifiedClerkIdentity;
    isBootstrapAdmin: boolean;
  }): Promise<SyncUserResult>;

  // Onboarding
  hasActiveOrganizationMembership(
    clerkUserId: string,
    normalizedEmail: string
  ): Promise<{ hasOrg: boolean; existingUser: TenantUserRecord | null }>;
  createOnboardedOrganization(
    params: CreateOnboardedOrgParams
  ): Promise<CreateOnboardedOrgResult>;

  // Invitations
  getInvitationByTokenHash(
    tokenHash: string
  ): Promise<TenantInvitationRecord | null>;
  expireInvitationIfPending(
    inviteId: string,
    organizationId: string
  ): Promise<void>;
  acceptInvitation(
    params: AcceptInvitationParams
  ): Promise<{ user: TenantUserRecord }>;
  listOrgInvitations(
    organizationId: string,
    nowIso: string
  ): Promise<TenantInvitationRecord[]>;
  getRoleByKey(roleKey: string): Promise<TenantRoleRecord | null>;
  getOrganizationSummary(
    organizationId: string
  ): Promise<TenantOrganizationSummary | null>;
  isEmailMemberOfOrg(
    organizationId: string,
    normalizedEmail: string
  ): Promise<boolean>;
  createInvitation(params: CreateInvitationParams): Promise<void>;
  revokeInvitation(
    organizationId: string,
    inviteId: string
  ): Promise<
    | { status: "revoked"; invitation: { id: string; email: string; role: string } }
    | { status: "not_found" }
    | { status: "not_revocable"; currentStatus: string }
  >;

  // Dashboard config, templates, entitlements, and per-user overrides
  getOrgEntitlementRows(
    organizationId: string
  ): Promise<Array<{ moduleKey: string; enabled: boolean }>>;
  upsertOrgEntitlements(
    organizationId: string,
    actorUserId: string,
    updates: NormalizedEntitlementUpdate[],
    now: string
  ): Promise<void>;
  getUserModuleOverrides(
    organizationId: string,
    userId: string
  ): Promise<UserModuleOverrideItem[]>;
  updateUserModuleOverrides(
    organizationId: string,
    actorUserId: string,
    targetUserId: string,
    overrides: NormalizedOverrideUpdate[],
    now: string
  ): Promise<void>;
  listCustomTemplates(organizationId: string): Promise<DashboardTemplateSummary[]>;
  getCustomTemplateById(
    organizationId: string,
    templateId: string
  ): Promise<
    | { status: "found"; template: DashboardTemplateSummary }
    | { status: "forbidden_tenant" }
    | { status: "not_found" }
  >;
  createCustomTemplate(
    params: CreateCustomTemplateParams
  ): Promise<DashboardTemplateSummary>;
  updateCustomTemplate(
    params: UpdateCustomTemplateParams
  ): Promise<DashboardTemplateSummary>;
  getUserDashboardLayout(
    organizationId: string,
    userId: string
  ): Promise<DashboardLayoutItem[] | null>;
  saveUserDashboardLayout(
    organizationId: string,
    userId: string,
    facilityId: string | null,
    layout: DashboardLayoutItem[],
    now: string
  ): Promise<void>;
  deleteUserDashboardLayout(
    organizationId: string,
    userId: string
  ): Promise<void>;
  listOrgMembersWithRoles(organizationId: string): Promise<OrgMemberWithRoles[]>;
  getOrgMemberWithRoles(
    organizationId: string,
    targetUserIdOrClerkId: string
  ): Promise<
    | { status: "found"; member: OrgMemberWithRoles }
    | { status: "not_found" }
    | { status: "forbidden_tenant" }
  >;

  // Admin user and facility management
  listAdminUsers(organizationId: string): Promise<AdminUserListItem[]>;
  updateAdminUser(params: {
    organizationId: string;
    targetUserIdOrClerkId: string;
    roleId?: string;
    locationId?: string;
    status?: string;
  }): Promise<
    | { ok: true; resolvedUserId: string }
    | { ok: false; status: 404 | 403; code: string; error: string }
  >;
  createAdminUser(params: {
    id: string;
    organizationId: string;
    email: string;
    firstName: string | null;
    lastName: string | null;
    roleId?: string;
    locationId?: string;
  }): Promise<{ id: string }>;
  createFacility(params: {
    id: string;
    organizationId: string;
    name: string;
    address: string | null;
    type: string | null;
  }): Promise<{ id: string }>;

  // Startup / CLI maintenance
  repairOrphanedOrgAdmins(
    options?: RepairOrgAdminOptions
  ): Promise<RepairOrgAdminResult>;
}

export function slugifyOrgName(name: string): string {
  const base = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return base || "organization";
}

export function normalizeUserStatus(status: string | null | undefined): string {
  const lower = (status ?? "Active").trim().toLowerCase();
  if (lower === "disabled") return "Disabled";
  if (lower === "pending") return "Pending";
  return "Active";
}

export function isUserDisabled(status: string | null | undefined): boolean {
  return (status ?? "").trim().toLowerCase() === "disabled";
}

export function isLinkedToDifferentClerkUser(
  existingClerkOrUserId: string | null | undefined,
  clerkUserId: string
): boolean {
  const existing = (existingClerkOrUserId ?? "").trim();
  const target = clerkUserId.trim();
  return (
    existing.length > 0 &&
    existing !== target &&
    existing.startsWith("user_") &&
    !existing.includes("placeholder")
  );
}

export function parseLayoutItems(raw: unknown): DashboardLayoutItem[] {
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    if (!raw.trim()) return [];
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(parsed)) return [];
  const items: DashboardLayoutItem[] = [];
  const seen = new Set<DashboardModuleKey>();
  for (let i = 0; i < parsed.length; i += 1) {
    const entry = parsed[i] as Record<string, unknown> | null;
    if (!entry || !isDashboardModuleKey(entry.moduleKey)) continue;
    if (seen.has(entry.moduleKey)) continue;
    seen.add(entry.moduleKey);
    const width = entry.width === "half" ? "half" : "full";
    const visible = entry.visible !== false;
    const order =
      typeof entry.order === "number" && Number.isFinite(entry.order)
        ? entry.order
        : i;
    items.push({
      moduleKey: entry.moduleKey,
      visible,
      width,
      order,
    });
  }
  return items
    .sort((a, b) => a.order - b.order)
    .map((item, idx) => ({ ...item, order: idx }));
}

export function createTenantStore(options: {
  postgresDb?: PostgresDb | null;
  sqliteDb?: Database.Database | null;
}): TenantStore {
  if (options.postgresDb) {
    return createPostgresTenantStore(options.postgresDb);
  }
  if (options.sqliteDb) {
    return createSqliteTenantStore(options.sqliteDb);
  }
  throw new Error(
    "Cannot create TenantStore: neither PostgreSQL nor SQLite database instance was provided."
  );
}
