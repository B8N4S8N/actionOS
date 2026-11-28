// ============================================================================
// Authoritative Modular Dashboard Catalog & Shared Contracts (WS-3A / DEC-02)
// ============================================================================

export const DASHBOARD_MODULE_KEYS = [
  "overview",
  "inventory",
  "facilities",
  "case-management",
  "outreach",
  "incidents",
  "hr",
  "admin",
] as const;

export type DashboardModuleKey = (typeof DASHBOARD_MODULE_KEYS)[number];

export type DashboardModuleCategory =
  | "operations"
  | "programs"
  | "safety"
  | "administration";

export type DashboardModuleWidth = "half" | "full";

export type ModuleOverrideEffect = "grant" | "revoke";
export type ModuleOverrideSetting = ModuleOverrideEffect | "inherit";

export interface DashboardModuleDefinition {
  key: DashboardModuleKey;
  title: string;
  shortTitle: string;
  description: string;
  category: DashboardModuleCategory;
  requiredCapabilities: readonly string[];
  entitlementKey: string;
  defaultWidth: DashboardModuleWidth;
  defaultOrder: number;
  lockedEntitlement?: boolean;
}

export const SERVER_MODULE_CATALOG: readonly DashboardModuleDefinition[] = [
  {
    key: "overview",
    title: "Operational Overview & Alerts",
    shortTitle: "Overview",
    description: "Real-time bed occupancy, open tasks, active incidents, and shift activity feed.",
    category: "operations",
    requiredCapabilities: ["operations:read"],
    entitlementKey: "operations",
    defaultWidth: "full",
    defaultOrder: 0,
  },
  {
    key: "inventory",
    title: "Inventory & AI Product Profile Maker",
    shortTitle: "Inventory",
    description: "Facility-scoped stock ledger, QR scanning, atomic transfers, and AI product profiling.",
    category: "operations",
    requiredCapabilities: ["inventory:read"],
    entitlementKey: "inventory",
    defaultWidth: "full",
    defaultOrder: 1,
  },
  {
    key: "facilities",
    title: "Facilities & Bed Occupancy",
    shortTitle: "Facilities",
    description: "Multi-bed room capacity tracking, check-in/out workflows, and maintenance requests.",
    category: "operations",
    requiredCapabilities: ["facility:read"],
    entitlementKey: "facilities",
    defaultWidth: "full",
    defaultOrder: 2,
  },
  {
    key: "case-management",
    title: "Case Management & Intake Lookup",
    shortTitle: "Case Mgmt",
    description: "Caseload-scoped client files, encrypted PHI notes, and minimal org-wide intake lookup.",
    category: "programs",
    requiredCapabilities: ["client:read"],
    entitlementKey: "case_management",
    defaultWidth: "full",
    defaultOrder: 3,
  },
  {
    key: "outreach",
    title: "Outreach & AI Drafts",
    shortTitle: "Outreach",
    description: "Field outreach logging with human-reviewed AI drafting and manual fallback.",
    category: "programs",
    requiredCapabilities: ["outreach:read"],
    entitlementKey: "outreach",
    defaultWidth: "half",
    defaultOrder: 4,
  },
  {
    key: "incidents",
    title: "SOS Incident Responder Console",
    shortTitle: "Incidents",
    description: "Verified emergency alert delivery receipts, acknowledgment, and resolution workflow.",
    category: "safety",
    requiredCapabilities: ["incidents:read"],
    entitlementKey: "incidents",
    defaultWidth: "half",
    defaultOrder: 5,
  },
  {
    key: "hr",
    title: "HR, Shifts & Compliance",
    shortTitle: "HR & Staff",
    description: "Staff directory, role assignments, and human-reviewed onboarding/shift plans.",
    category: "administration",
    requiredCapabilities: ["users:read"],
    entitlementKey: "hr",
    defaultWidth: "full",
    defaultOrder: 6,
  },
  {
    key: "admin",
    title: "Organization Admin, Invites & Audit",
    shortTitle: "Org Admin",
    description: "Tenant users, facilities, hashed-token invitations, and append-only audit trails.",
    category: "administration",
    requiredCapabilities: ["org:manage"],
    entitlementKey: "admin",
    defaultWidth: "full",
    defaultOrder: 7,
    lockedEntitlement: true,
  },
] as const;

export const MODULE_CATALOG_BY_KEY: Record<DashboardModuleKey, DashboardModuleDefinition> =
  SERVER_MODULE_CATALOG.reduce(
    (acc, mod) => {
      acc[mod.key] = mod;
      return acc;
    },
    {} as Record<DashboardModuleKey, DashboardModuleDefinition>
  );

export function isDashboardModuleKey(value: unknown): value is DashboardModuleKey {
  return (
    typeof value === "string" &&
    (DASHBOARD_MODULE_KEYS as readonly string[]).includes(value)
  );
}

/**
 * Resolves either a canonical dashboard module key (e.g. `case-management`)
 * or its underlying entitlement key (e.g. `case_management`, `operations`)
 * into a `DashboardModuleDefinition`.
 */
export function resolveModuleByKeyOrEntitlement(
  rawKey: string
): DashboardModuleDefinition | null {
  const normalized = rawKey.trim().toLowerCase();
  if (isDashboardModuleKey(normalized)) {
    return MODULE_CATALOG_BY_KEY[normalized];
  }
  return (
    SERVER_MODULE_CATALOG.find(
      (mod) => mod.entitlementKey.toLowerCase() === normalized
    ) ?? null
  );
}

export interface DashboardLayoutItem {
  moduleKey: DashboardModuleKey;
  visible: boolean;
  width: DashboardModuleWidth;
  order: number;
}

export interface DashboardTemplateSummary {
  id: string;
  organizationId: string | null;
  name: string;
  description: string;
  roleId: string | null;
  facilityId: string | null;
  isDefault: boolean;
  isBuiltIn: boolean;
  layout: DashboardLayoutItem[];
  createdAt?: string | null;
  updatedAt?: string | null;
}

export const BUILT_IN_DASHBOARD_TEMPLATES: readonly DashboardTemplateSummary[] = [
  {
    id: "preset-executive-command",
    organizationId: null,
    name: "Executive Command",
    description:
      "High-level operational visibility across facilities, inventory, incidents, HR, and organization administration.",
    roleId: "admin",
    facilityId: null,
    isDefault: false,
    isBuiltIn: true,
    layout: [
      { moduleKey: "overview", visible: true, width: "full", order: 0 },
      { moduleKey: "incidents", visible: true, width: "half", order: 1 },
      { moduleKey: "outreach", visible: true, width: "half", order: 2 },
      { moduleKey: "facilities", visible: true, width: "full", order: 3 },
      { moduleKey: "inventory", visible: true, width: "full", order: 4 },
      { moduleKey: "hr", visible: true, width: "full", order: 5 },
      { moduleKey: "admin", visible: true, width: "full", order: 6 },
      { moduleKey: "case-management", visible: false, width: "full", order: 7 },
    ],
  },
  {
    id: "preset-frontline-operations",
    organizationId: null,
    name: "Frontline Operations",
    description:
      "Daily shift workspace featuring operational overview, SOS incidents, outreach, facilities, and inventory.",
    roleId: null,
    facilityId: null,
    isDefault: false,
    isBuiltIn: true,
    layout: [
      { moduleKey: "overview", visible: true, width: "full", order: 0 },
      { moduleKey: "incidents", visible: true, width: "half", order: 1 },
      { moduleKey: "outreach", visible: true, width: "half", order: 2 },
      { moduleKey: "facilities", visible: true, width: "full", order: 3 },
      { moduleKey: "inventory", visible: true, width: "full", order: 4 },
      { moduleKey: "case-management", visible: true, width: "full", order: 5 },
      { moduleKey: "hr", visible: true, width: "full", order: 6 },
      { moduleKey: "admin", visible: false, width: "full", order: 7 },
    ],
  },
  {
    id: "preset-case-management-outreach",
    organizationId: null,
    name: "Case Management & Outreach",
    description:
      "Client-centered layout prioritizing caseload files, intake lookup, field outreach drafts, and shift alerts.",
    roleId: "case_manager",
    facilityId: null,
    isDefault: false,
    isBuiltIn: true,
    layout: [
      { moduleKey: "case-management", visible: true, width: "full", order: 0 },
      { moduleKey: "outreach", visible: true, width: "half", order: 1 },
      { moduleKey: "incidents", visible: true, width: "half", order: 2 },
      { moduleKey: "overview", visible: true, width: "full", order: 3 },
      { moduleKey: "facilities", visible: false, width: "full", order: 4 },
      { moduleKey: "inventory", visible: false, width: "full", order: 5 },
    ],
  },
  {
    id: "preset-facilities-supply",
    organizationId: null,
    name: "Facilities & Supply",
    description:
      "Focused on shelter bed occupancy, maintenance queues, facility-scoped inventory, and safety alerts.",
    roleId: "facilities",
    facilityId: null,
    isDefault: false,
    isBuiltIn: true,
    layout: [
      { moduleKey: "facilities", visible: true, width: "full", order: 0 },
      { moduleKey: "inventory", visible: true, width: "full", order: 1 },
      { moduleKey: "overview", visible: true, width: "half", order: 2 },
      { moduleKey: "incidents", visible: true, width: "half", order: 3 },
    ],
  },
] as const;

export interface DashboardEntitlementItem {
  moduleKey: DashboardModuleKey;
  entitlementKey: string;
  title: string;
  enabled: boolean;
  locked: boolean;
}

export interface UserModuleOverrideItem {
  moduleKey: DashboardModuleKey;
  effect: ModuleOverrideEffect;
  grantedBy: string | null;
  updatedAt: string | null;
}

export interface MemberGrantsSummary {
  userId: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  status: string;
  roles: string[];
  roleNames: string[];
  isResidentOnly: boolean;
  overrides: UserModuleOverrideItem[];
  effectiveModules: DashboardModuleKey[];
}

export interface DashboardConfigResponse {
  organizationId: string;
  organizationName: string;
  planTier: string;
  facilityId: string | null;
  roles: string[];
  capabilities: string[];
  authorizedModules: DashboardModuleDefinition[];
  authorizedModuleKeys: DashboardModuleKey[];
  layout: DashboardLayoutItem[];
  customized: boolean;
  activeTemplate: DashboardTemplateSummary;
  availableTemplates: DashboardTemplateSummary[];
  entitlements: DashboardEntitlementItem[];
  canManageTemplates: boolean;
  canManageGrants: boolean;
  canManageEntitlements: boolean;
}

export const LEGACY_ROUTE_TO_MODULE: Record<string, DashboardModuleKey> = {
  "/admin": "admin",
  "/case-manager": "case-management",
  "/outreach": "outreach",
  "/hr": "hr",
  "/inventory": "inventory",
  "/facilities": "facilities",
  "/incidents": "incidents",
};
