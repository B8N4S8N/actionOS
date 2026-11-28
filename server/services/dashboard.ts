import crypto from "crypto";
import type Database from "better-sqlite3";
import {
  BUILT_IN_DASHBOARD_TEMPLATES,
  MODULE_CATALOG_BY_KEY,
  SERVER_MODULE_CATALOG,
  type DashboardConfigResponse,
  type DashboardEntitlementItem,
  type DashboardLayoutItem,
  type DashboardModuleDefinition,
  type DashboardModuleKey,
  type DashboardTemplateSummary,
  type MemberGrantsSummary,
  type ModuleOverrideEffect,
  type UserModuleOverrideItem,
} from "../../shared/modules.js";
import {
  createTenantStore,
  TenantStoreDomainError,
  type TenantStore,
} from "../db/tenant-store.js";
import {
  deriveCapabilitiesForRoles,
  type AuthenticatedContext,
  type Capability,
} from "../middleware/auth.js";
import type {
  CreateTemplateInput,
  NormalizedEntitlementUpdate,
  NormalizedOverrideUpdate,
  UpdateTemplateInput,
} from "../validation/dashboard.js";

const ADMIN_ROLE_IDS = new Set(["admin", "director", "org_admin", "super_admin"]);
const RESIDENT_ROLE_IDS = new Set(["resident", "client"]);

export class DashboardServiceError extends Error {
  statusCode: number;
  code: string;
  extra?: Record<string, unknown>;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    extra?: Record<string, unknown>
  ) {
    super(message);
    this.name = "DashboardServiceError";
    this.statusCode = statusCode;
    this.code = code;
    this.extra = extra;
  }
}

function resolveTenantStore(storeOrDb: TenantStore | Database.Database): TenantStore {
  if (
    typeof storeOrDb === "object" &&
    storeOrDb !== null &&
    "backend" in storeOrDb &&
    typeof (storeOrDb as TenantStore).getOrgEntitlementRows === "function"
  ) {
    return storeOrDb as TenantStore;
  }
  return createTenantStore({ sqliteDb: storeOrDb as Database.Database });
}

function rethrowAsDashboardError(error: unknown): never {
  if (error instanceof DashboardServiceError) {
    throw error;
  }
  if (error instanceof TenantStoreDomainError) {
    throw new DashboardServiceError(
      error.statusCode,
      error.code,
      error.message
    );
  }
  throw error;
}

export function ensureDashboardTables(db: Database.Database): void {
  db.exec(`
  CREATE TABLE IF NOT EXISTS Module_Entitlements (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    module_key TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    config_json TEXT NOT NULL DEFAULT '{}',
    granted_by TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(organization_id, module_key),
    FOREIGN KEY (organization_id) REFERENCES Organizations(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS Dashboard_Templates (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    role_id TEXT,
    facility_id TEXT,
    layout_json TEXT NOT NULL DEFAULT '[]',
    is_default INTEGER NOT NULL DEFAULT 0,
    created_by TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (organization_id) REFERENCES Organizations(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS User_Dashboard_Layouts (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    facility_id TEXT,
    template_id TEXT,
    layout_json TEXT NOT NULL DEFAULT '[]',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(organization_id, user_id),
    FOREIGN KEY (organization_id) REFERENCES Organizations(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES Users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS User_Module_Overrides (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    module_key TEXT NOT NULL,
    effect TEXT NOT NULL CHECK (effect IN ('grant', 'revoke')),
    granted_by TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(organization_id, user_id, module_key),
    FOREIGN KEY (organization_id) REFERENCES Organizations(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES Users(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_dashboard_templates_org
    ON Dashboard_Templates(organization_id);
  CREATE INDEX IF NOT EXISTS idx_user_dashboard_layouts_org_user
    ON User_Dashboard_Layouts(organization_id, user_id);
  CREATE INDEX IF NOT EXISTS idx_user_module_overrides_org_user
    ON User_Module_Overrides(organization_id, user_id);
  `);
}

export function isStaffContext(authContext: AuthenticatedContext): boolean {
  const hasNonResidentCapability = authContext.capabilities.some(
    (cap) => cap !== "resident:self"
  );
  if (hasNonResidentCapability) return true;
  return authContext.roles.some((role) => !RESIDENT_ROLE_IDS.has(role.toLowerCase()));
}

export function canManageDashboardAdmin(authContext: AuthenticatedContext): boolean {
  if (authContext.capabilities.includes("org:manage")) {
    return true;
  }
  return authContext.roles.some((role) => ADMIN_ROLE_IDS.has(role.toLowerCase()));
}

async function getOrgMeta(
  store: TenantStore,
  organizationId: string
): Promise<{ id: string; name: string; planTier: string }> {
  const summary = await store.getOrganizationSummary(organizationId);
  return {
    id: organizationId,
    name: summary?.name ?? "Workspace Organization",
    planTier: summary?.plan_tier ?? "free_full_access",
  };
}

export async function getOrgEntitlements(
  storeOrDb: TenantStore | Database.Database,
  organizationId: string,
  planTier?: string
): Promise<DashboardEntitlementItem[]> {
  const store = resolveTenantStore(storeOrDb);
  const effectivePlanTier = planTier ?? (await getOrgMeta(store, organizationId)).planTier;
  const rows = await store.getOrgEntitlementRows(organizationId);

  const rowMap = new Map<string, boolean>();
  for (const row of rows) {
    rowMap.set(row.moduleKey.toLowerCase(), row.enabled);
  }

  const defaultEnabled = effectivePlanTier === "free_full_access";

  return SERVER_MODULE_CATALOG.map((mod) => {
    const locked = Boolean(mod.lockedEntitlement);
    if (locked) {
      return {
        moduleKey: mod.key,
        entitlementKey: mod.entitlementKey,
        title: mod.title,
        enabled: true,
        locked: true,
      };
    }

    const byKey = rowMap.get(mod.key.toLowerCase());
    const byEntitlement = rowMap.get(mod.entitlementKey.toLowerCase());
    let enabled: boolean;
    if (byKey !== undefined && byEntitlement !== undefined) {
      enabled = byKey && byEntitlement;
    } else if (byEntitlement !== undefined) {
      enabled = byEntitlement;
    } else if (byKey !== undefined) {
      enabled = byKey;
    } else {
      enabled = defaultEnabled;
    }

    return {
      moduleKey: mod.key,
      entitlementKey: mod.entitlementKey,
      title: mod.title,
      enabled,
      locked: false,
    };
  });
}

export async function getUserModuleOverrides(
  storeOrDb: TenantStore | Database.Database,
  organizationId: string,
  userId: string
): Promise<UserModuleOverrideItem[]> {
  const store = resolveTenantStore(storeOrDb);
  return store.getUserModuleOverrides(organizationId, userId);
}

export async function computeAuthorizedModules(
  storeOrDb: TenantStore | Database.Database,
  organizationId: string,
  userId: string,
  roles: string[],
  capabilities: readonly Capability[],
  preloadedEntitlements?: DashboardEntitlementItem[]
): Promise<{
  authorizedModules: DashboardModuleDefinition[];
  entitlements: DashboardEntitlementItem[];
  overrides: UserModuleOverrideItem[];
}> {
  const entitlements =
    preloadedEntitlements ?? (await getOrgEntitlements(storeOrDb, organizationId));
  const entitlementByKey = new Map(entitlements.map((e) => [e.moduleKey, e]));

  const overrides = await getUserModuleOverrides(storeOrDb, organizationId, userId);
  const overrideMap = new Map<DashboardModuleKey, ModuleOverrideEffect>(
    overrides.map((o) => [o.moduleKey, o.effect])
  );

  const isAdmin =
    capabilities.includes("org:manage") ||
    roles.some((r) => ADMIN_ROLE_IDS.has(r.toLowerCase()));

  const authorizedModules: DashboardModuleDefinition[] = [];

  for (const mod of SERVER_MODULE_CATALOG) {
    const entitlement = entitlementByKey.get(mod.key);
    const isEntitled = mod.lockedEntitlement
      ? true
      : Boolean(entitlement?.enabled);

    // Org entitlements are a hard ceiling: per-user grants cannot exceed org entitlements.
    if (!isEntitled) {
      continue;
    }

    const override = overrideMap.get(mod.key);
    if (override === "revoke") {
      // Anti-lockout safety: keep admin module available for admins
      if (mod.key === "admin" && isAdmin) {
        authorizedModules.push(mod);
      }
      continue;
    }

    if (override === "grant") {
      authorizedModules.push(mod);
      continue;
    }

    const hasRequiredCaps = mod.requiredCapabilities.every((cap) =>
      capabilities.includes(cap as Capability)
    );
    if (hasRequiredCaps) {
      authorizedModules.push(mod);
    }
  }

  return { authorizedModules, entitlements, overrides };
}

export async function listOrgTemplates(
  storeOrDb: TenantStore | Database.Database,
  organizationId: string
): Promise<{
  customTemplates: DashboardTemplateSummary[];
  builtInPresets: DashboardTemplateSummary[];
  templates: DashboardTemplateSummary[];
}> {
  const store = resolveTenantStore(storeOrDb);
  const customTemplates = await store.listCustomTemplates(organizationId);
  const builtInPresets: DashboardTemplateSummary[] = BUILT_IN_DASHBOARD_TEMPLATES.map(
    (preset) => ({
      ...preset,
      layout: preset.layout.map((item) => ({ ...item })),
    })
  );

  return {
    customTemplates,
    builtInPresets,
    templates: [...customTemplates, ...builtInPresets],
  };
}

export async function resolveActiveTemplate(
  storeOrDb: TenantStore | Database.Database,
  organizationId: string,
  roles: string[]
): Promise<DashboardTemplateSummary> {
  const { customTemplates, builtInPresets } = await listOrgTemplates(
    storeOrDb,
    organizationId
  );
  const normalizedRoles = roles.map((r) => r.toLowerCase());

  // 1. Org custom default template for a specific role of this user
  const roleCustomDefault = customTemplates.find(
    (tpl) =>
      tpl.isDefault &&
      tpl.roleId !== null &&
      normalizedRoles.includes(tpl.roleId.toLowerCase())
  );
  if (roleCustomDefault) return roleCustomDefault;

  // 2. Org-wide custom default template
  const orgWideDefault = customTemplates.find(
    (tpl) => tpl.isDefault && tpl.roleId === null
  );
  if (orgWideDefault) return orgWideDefault;

  // 3. Built-in preset matching primary staff role
  if (normalizedRoles.some((r) => ADMIN_ROLE_IDS.has(r))) {
    return (
      builtInPresets.find((t) => t.id === "preset-executive-command") ??
      builtInPresets[0]
    );
  }
  if (
    normalizedRoles.includes("case_manager") ||
    normalizedRoles.includes("outreach")
  ) {
    return (
      builtInPresets.find((t) => t.id === "preset-case-management-outreach") ??
      builtInPresets[1]
    );
  }
  if (normalizedRoles.includes("facilities")) {
    return (
      builtInPresets.find((t) => t.id === "preset-facilities-supply") ??
      builtInPresets[1]
    );
  }

  return (
    builtInPresets.find((t) => t.id === "preset-frontline-operations") ??
    builtInPresets[0]
  );
}

export function reconcileLayoutWithAuthorizedModules(
  sourceLayout: DashboardLayoutItem[],
  authorizedModules: DashboardModuleDefinition[]
): DashboardLayoutItem[] {
  const authorizedByKey = new Map(authorizedModules.map((m) => [m.key, m]));
  const result: DashboardLayoutItem[] = [];
  const seen = new Set<DashboardModuleKey>();

  const sortedSource = [...sourceLayout].sort((a, b) => a.order - b.order);

  for (const item of sortedSource) {
    if (!authorizedByKey.has(item.moduleKey) || seen.has(item.moduleKey)) {
      continue;
    }
    seen.add(item.moduleKey);
    result.push({
      moduleKey: item.moduleKey,
      visible: item.visible,
      width: item.width === "half" ? "half" : "full",
      order: result.length,
    });
  }

  for (const mod of authorizedModules) {
    if (!seen.has(mod.key)) {
      seen.add(mod.key);
      result.push({
        moduleKey: mod.key,
        visible: true,
        width: mod.defaultWidth,
        order: result.length,
      });
    }
  }

  // Ensure at least one module is visible if authorized modules exist and none were visible in template
  if (result.length > 0 && !result.some((item) => item.visible)) {
    result[0] = { ...result[0], visible: true };
  }

  return result.map((item, idx) => ({ ...item, order: idx }));
}

export async function getDashboardConfig(
  storeOrDb: TenantStore | Database.Database,
  authContext: AuthenticatedContext
): Promise<DashboardConfigResponse> {
  const store = resolveTenantStore(storeOrDb);
  const orgMeta = await getOrgMeta(store, authContext.organizationId);
  const { authorizedModules, entitlements } = await computeAuthorizedModules(
    store,
    authContext.organizationId,
    authContext.userId,
    authContext.roles,
    authContext.capabilities
  );

  const isAdmin = canManageDashboardAdmin(authContext);
  const { templates } = await listOrgTemplates(store, authContext.organizationId);
  const activeTemplate = await resolveActiveTemplate(
    store,
    authContext.organizationId,
    authContext.roles
  );

  const savedItems =
    (await store.getUserDashboardLayout(
      authContext.organizationId,
      authContext.userId
    )) ?? [];
  const hasCustomized = savedItems.length > 0;

  const baseLayout = hasCustomized
    ? savedItems
    : activeTemplate.layout.length > 0
      ? activeTemplate.layout
      : authorizedModules.map((mod, idx) => ({
          moduleKey: mod.key,
          visible: true,
          width: mod.defaultWidth,
          order: idx,
        }));

  const layout = reconcileLayoutWithAuthorizedModules(
    baseLayout,
    authorizedModules
  );

  return {
    organizationId: authContext.organizationId,
    organizationName: orgMeta.name,
    planTier: orgMeta.planTier,
    facilityId: authContext.facilityId,
    roles: authContext.roles,
    capabilities: authContext.capabilities,
    authorizedModules,
    authorizedModuleKeys: authorizedModules.map((m) => m.key),
    layout,
    customized: hasCustomized,
    activeTemplate,
    availableTemplates: isAdmin ? templates : [],
    entitlements,
    canManageTemplates: isAdmin,
    canManageGrants: isAdmin,
    canManageEntitlements: isAdmin,
  };
}

export async function saveUserLayout(
  storeOrDb: TenantStore | Database.Database,
  authContext: AuthenticatedContext,
  submittedLayout: DashboardLayoutItem[]
): Promise<{ layout: DashboardLayoutItem[]; customized: true }> {
  const store = resolveTenantStore(storeOrDb);
  const { authorizedModules } = await computeAuthorizedModules(
    store,
    authContext.organizationId,
    authContext.userId,
    authContext.roles,
    authContext.capabilities
  );

  const authorizedSet = new Set(authorizedModules.map((m) => m.key));
  const unauthorized = submittedLayout
    .map((item) => item.moduleKey)
    .filter((key) => !authorizedSet.has(key));

  if (unauthorized.length > 0) {
    throw new DashboardServiceError(
      403,
      "MODULE_NOT_AUTHORIZED",
      `You are not authorized to add or configure module(s): ${unauthorized.join(", ")}.`,
      { unauthorizedModules: unauthorized }
    );
  }

  const normalized = reconcileLayoutWithAuthorizedModules(
    submittedLayout,
    authorizedModules
  );

  const now = new Date().toISOString();
  await store.saveUserDashboardLayout(
    authContext.organizationId,
    authContext.userId,
    authContext.facilityId,
    normalized,
    now
  );

  return { layout: normalized, customized: true };
}

export async function resetUserLayout(
  storeOrDb: TenantStore | Database.Database,
  authContext: AuthenticatedContext
): Promise<{
  layout: DashboardLayoutItem[];
  customized: false;
  activeTemplate: DashboardTemplateSummary;
}> {
  const store = resolveTenantStore(storeOrDb);
  await store.deleteUserDashboardLayout(authContext.organizationId, authContext.userId);

  const config = await getDashboardConfig(store, authContext);
  return {
    layout: config.layout,
    customized: false,
    activeTemplate: config.activeTemplate,
  };
}

async function validateFacilityInOrg(
  store: TenantStore,
  organizationId: string,
  facilityId: string | null | undefined
): Promise<string | null> {
  if (!facilityId) return null;
  const info = await store.getFacilityAccessInfo(facilityId, organizationId);
  if (!info.exists) {
    throw new DashboardServiceError(
      404,
      "FACILITY_NOT_FOUND",
      "Specified facility was not found."
    );
  }
  if (!info.inOrganization || !info.facility) {
    throw new DashboardServiceError(
      403,
      "FORBIDDEN_TENANT",
      "Specified facility belongs to a different organization."
    );
  }
  return info.facility.id;
}

export async function createTemplate(
  storeOrDb: TenantStore | Database.Database,
  authContext: AuthenticatedContext,
  input: CreateTemplateInput
): Promise<DashboardTemplateSummary> {
  const store = resolveTenantStore(storeOrDb);
  try {
    const facilityId = await validateFacilityInOrg(
      store,
      authContext.organizationId,
      input.facilityId
    );

    let layoutItems: DashboardLayoutItem[];
    let defaultDescription = input.description ?? "";

    if (input.presetId) {
      const preset = BUILT_IN_DASHBOARD_TEMPLATES.find(
        (p) => p.id === input.presetId
      );
      if (!preset) {
        throw new DashboardServiceError(
          404,
          "PRESET_NOT_FOUND",
          `Built-in preset "${input.presetId}" was not found.`
        );
      }
      layoutItems =
        input.layout && input.layout.length > 0
          ? input.layout.map((item, idx) => ({ ...item, order: idx }))
          : preset.layout.map((item, idx) => ({ ...item, order: idx }));
      if (!defaultDescription) {
        defaultDescription = preset.description;
      }
    } else {
      layoutItems = (input.layout ?? [])
        .slice()
        .sort((a, b) => a.order - b.order)
        .map((item, idx) => ({ ...item, order: idx }));
    }

    const now = new Date().toISOString();
    return await store.createCustomTemplate({
      id: crypto.randomUUID(),
      organizationId: authContext.organizationId,
      name: input.name.trim(),
      description: defaultDescription || null,
      roleId: input.roleId ? input.roleId.trim() : null,
      facilityId,
      layout: layoutItems,
      isDefault: Boolean(input.isDefault),
      createdBy: authContext.userId,
      now,
    });
  } catch (error) {
    rethrowAsDashboardError(error);
  }
}

export async function updateTemplate(
  storeOrDb: TenantStore | Database.Database,
  authContext: AuthenticatedContext,
  templateId: string,
  input: UpdateTemplateInput
): Promise<DashboardTemplateSummary> {
  if (BUILT_IN_DASHBOARD_TEMPLATES.some((p) => p.id === templateId)) {
    throw new DashboardServiceError(
      400,
      "PRESET_IMMUTABLE",
      "Built-in preset templates cannot be modified directly. Create a custom organization template from the preset instead."
    );
  }

  const store = resolveTenantStore(storeOrDb);
  try {
    const lookup = await store.getCustomTemplateById(
      authContext.organizationId,
      templateId
    );
    if (lookup.status === "not_found") {
      throw new DashboardServiceError(
        404,
        "TEMPLATE_NOT_FOUND",
        "Dashboard template was not found."
      );
    }
    if (lookup.status === "forbidden_tenant") {
      throw new DashboardServiceError(
        403,
        "FORBIDDEN_TENANT",
        "Access denied: template belongs to a different organization."
      );
    }

    const existing = lookup.template;
    const nextName =
      input.name !== undefined ? input.name.trim() : existing.name;
    const nextDescription =
      input.description !== undefined ? input.description : existing.description;
    const nextRoleId =
      input.roleId !== undefined
        ? input.roleId
          ? input.roleId.trim()
          : null
        : existing.roleId;
    const nextFacilityId =
      input.facilityId !== undefined
        ? await validateFacilityInOrg(store, authContext.organizationId, input.facilityId)
        : existing.facilityId;
    const nextIsDefault =
      input.isDefault !== undefined ? input.isDefault : existing.isDefault;
    const nextLayout =
      input.layout !== undefined
        ? input.layout
            .slice()
            .sort((a, b) => a.order - b.order)
            .map((item, idx) => ({ ...item, order: idx }))
        : existing.layout;

    const now = new Date().toISOString();
    return await store.updateCustomTemplate({
      organizationId: authContext.organizationId,
      templateId,
      name: nextName,
      description: nextDescription || null,
      roleId: nextRoleId,
      facilityId: nextFacilityId,
      layout: nextLayout,
      isDefault: nextIsDefault,
      now,
    });
  } catch (error) {
    rethrowAsDashboardError(error);
  }
}

export async function updateOrgEntitlements(
  storeOrDb: TenantStore | Database.Database,
  authContext: AuthenticatedContext,
  updates: NormalizedEntitlementUpdate[]
): Promise<DashboardEntitlementItem[]> {
  for (const update of updates) {
    const mod = MODULE_CATALOG_BY_KEY[update.moduleKey];
    if (mod?.lockedEntitlement && !update.enabled) {
      throw new DashboardServiceError(
        400,
        "ADMIN_LOCKOUT_PREVENTED",
        "The admin module cannot be disabled to prevent administrator lockout."
      );
    }
  }

  const store = resolveTenantStore(storeOrDb);
  const now = new Date().toISOString();
  await store.upsertOrgEntitlements(
    authContext.organizationId,
    authContext.userId,
    updates,
    now
  );

  return getOrgEntitlements(store, authContext.organizationId);
}

export async function listMemberGrants(
  storeOrDb: TenantStore | Database.Database,
  authContext: AuthenticatedContext
): Promise<MemberGrantsSummary[]> {
  const store = resolveTenantStore(storeOrDb);
  const orgId = authContext.organizationId;
  const entitlements = await getOrgEntitlements(store, orgId);
  const orgMembers = await store.listOrgMembersWithRoles(orgId);

  const results: MemberGrantsSummary[] = [];
  for (const member of orgMembers) {
    const capabilities = deriveCapabilitiesForRoles(member.roles);
    const isResidentOnly =
      member.roles.length > 0 &&
      member.roles.every((r) => RESIDENT_ROLE_IDS.has(r.toLowerCase()));

    if (isResidentOnly) {
      results.push({
        userId: member.userId,
        email: member.email,
        firstName: member.firstName,
        lastName: member.lastName,
        status: member.status,
        roles: member.roles,
        roleNames: member.roleNames,
        isResidentOnly: true,
        overrides: [],
        effectiveModules: [],
      });
      continue;
    }

    const { authorizedModules, overrides } = await computeAuthorizedModules(
      store,
      orgId,
      member.userId,
      member.roles,
      capabilities,
      entitlements
    );

    results.push({
      userId: member.userId,
      email: member.email,
      firstName: member.firstName,
      lastName: member.lastName,
      status: member.status,
      roles: member.roles,
      roleNames: member.roleNames,
      isResidentOnly: false,
      overrides,
      effectiveModules: authorizedModules.map((m) => m.key),
    });
  }

  return results;
}

export async function updateMemberGrants(
  storeOrDb: TenantStore | Database.Database,
  authContext: AuthenticatedContext,
  targetUserId: string,
  overrides: NormalizedOverrideUpdate[]
): Promise<MemberGrantsSummary> {
  const store = resolveTenantStore(storeOrDb);
  try {
    const lookup = await store.getOrgMemberWithRoles(
      authContext.organizationId,
      targetUserId
    );
    if (lookup.status === "not_found") {
      throw new DashboardServiceError(
        404,
        "USER_NOT_FOUND",
        "Target user was not found."
      );
    }
    if (lookup.status === "forbidden_tenant") {
      throw new DashboardServiceError(
        403,
        "FORBIDDEN_TENANT",
        "Access denied: target user belongs to a different organization."
      );
    }

    const targetMember = lookup.member;
    const isResidentOnly =
      targetMember.roles.length > 0 &&
      targetMember.roles.every((r) => RESIDENT_ROLE_IDS.has(r.toLowerCase()));

    if (isResidentOnly) {
      throw new DashboardServiceError(
        400,
        "RESIDENT_NOT_ELIGIBLE",
        "Resident accounts cannot be granted staff dashboard modules."
      );
    }

    if (
      (targetMember.userId === authContext.userId ||
        targetUserId === authContext.userId ||
        targetUserId === authContext.clerkUserId) &&
      overrides.some((o) => o.moduleKey === "admin" && o.effect === "revoke")
    ) {
      throw new DashboardServiceError(
        400,
        "ADMIN_LOCKOUT_PREVENTED",
        "Administrators cannot revoke their own admin module access."
      );
    }

    const now = new Date().toISOString();
    await store.updateUserModuleOverrides(
      authContext.organizationId,
      authContext.userId,
      targetMember.userId,
      overrides,
      now
    );

    const capabilities = deriveCapabilitiesForRoles(targetMember.roles);
    const { authorizedModules, overrides: updatedOverrides } =
      await computeAuthorizedModules(
        store,
        authContext.organizationId,
        targetMember.userId,
        targetMember.roles,
        capabilities
      );

    return {
      userId: targetMember.userId,
      email: targetMember.email,
      firstName: targetMember.firstName,
      lastName: targetMember.lastName,
      status: targetMember.status,
      roles: targetMember.roles,
      roleNames: targetMember.roleNames,
      isResidentOnly: false,
      overrides: updatedOverrides,
      effectiveModules: authorizedModules.map((m) => m.key),
    };
  } catch (error) {
    rethrowAsDashboardError(error);
  }
}
