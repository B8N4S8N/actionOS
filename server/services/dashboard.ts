import crypto from "crypto";
import type Database from "better-sqlite3";
import {
  BUILT_IN_DASHBOARD_TEMPLATES,
  MODULE_CATALOG_BY_KEY,
  SERVER_MODULE_CATALOG,
  isDashboardModuleKey,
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

interface OrgMeta {
  id: string;
  name: string;
  planTier: string;
}

function getOrgMeta(db: Database.Database, organizationId: string): OrgMeta {
  const row = db
    .prepare(
      `
      SELECT
        id,
        name,
        COALESCE(plan_tier, 'free_full_access') as plan_tier
      FROM Organizations
      WHERE id = ?
    `
    )
    .get(organizationId) as
    | { id: string; name: string; plan_tier: string }
    | undefined;

  return {
    id: organizationId,
    name: row?.name ?? "Workspace Organization",
    planTier: row?.plan_tier ?? "free_full_access",
  };
}

export function getOrgEntitlements(
  db: Database.Database,
  organizationId: string,
  planTier?: string
): DashboardEntitlementItem[] {
  const effectivePlanTier = planTier ?? getOrgMeta(db, organizationId).planTier;
  const rows = db
    .prepare(
      "SELECT module_key, enabled FROM Module_Entitlements WHERE organization_id = ?"
    )
    .all(organizationId) as Array<{ module_key: string; enabled: number }>;

  const rowMap = new Map<string, boolean>();
  for (const row of rows) {
    rowMap.set(row.module_key.toLowerCase(), row.enabled === 1);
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

export function getUserModuleOverrides(
  db: Database.Database,
  organizationId: string,
  userId: string
): UserModuleOverrideItem[] {
  const rows = db
    .prepare(
      `
      SELECT module_key, effect, granted_by, updated_at
      FROM User_Module_Overrides
      WHERE organization_id = ? AND user_id = ?
      ORDER BY module_key ASC
    `
    )
    .all(organizationId, userId) as Array<{
    module_key: string;
    effect: string;
    granted_by: string | null;
    updated_at: string | null;
  }>;

  const result: UserModuleOverrideItem[] = [];
  for (const row of rows) {
    if (
      isDashboardModuleKey(row.module_key) &&
      (row.effect === "grant" || row.effect === "revoke")
    ) {
      result.push({
        moduleKey: row.module_key,
        effect: row.effect,
        grantedBy: row.granted_by,
        updatedAt: row.updated_at,
      });
    }
  }
  return result;
}

export function computeAuthorizedModules(
  db: Database.Database,
  organizationId: string,
  userId: string,
  roles: string[],
  capabilities: readonly Capability[],
  preloadedEntitlements?: DashboardEntitlementItem[]
): {
  authorizedModules: DashboardModuleDefinition[];
  entitlements: DashboardEntitlementItem[];
  overrides: UserModuleOverrideItem[];
} {
  const entitlements =
    preloadedEntitlements ?? getOrgEntitlements(db, organizationId);
  const entitlementByKey = new Map(entitlements.map((e) => [e.moduleKey, e]));

  const overrides = getUserModuleOverrides(db, organizationId, userId);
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

function parseLayoutJson(raw: string | null | undefined): DashboardLayoutItem[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const items: DashboardLayoutItem[] = [];
    const seen = new Set<DashboardModuleKey>();
    for (let i = 0; i < parsed.length; i += 1) {
      const entry = parsed[i] as Record<string, unknown>;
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
  } catch {
    return [];
  }
}

interface SqliteTemplateRow {
  id: string;
  organization_id: string;
  name: string;
  description: string | null;
  role_id: string | null;
  facility_id: string | null;
  layout_json: string;
  is_default: number;
  created_at: string | null;
  updated_at: string | null;
}

function mapTemplateRow(row: SqliteTemplateRow): DashboardTemplateSummary {
  return {
    id: row.id,
    organizationId: row.organization_id,
    name: row.name,
    description: row.description ?? "",
    roleId: row.role_id ?? null,
    facilityId: row.facility_id ?? null,
    isDefault: row.is_default === 1,
    isBuiltIn: false,
    layout: parseLayoutJson(row.layout_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listOrgTemplates(
  db: Database.Database,
  organizationId: string
): {
  customTemplates: DashboardTemplateSummary[];
  builtInPresets: DashboardTemplateSummary[];
  templates: DashboardTemplateSummary[];
} {
  const rows = db
    .prepare(
      `
      SELECT id, organization_id, name, description, role_id, facility_id,
             layout_json, is_default, created_at, updated_at
      FROM Dashboard_Templates
      WHERE organization_id = ?
      ORDER BY is_default DESC, updated_at DESC, name ASC
    `
    )
    .all(organizationId) as SqliteTemplateRow[];

  const customTemplates = rows.map(mapTemplateRow);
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

export function resolveActiveTemplate(
  db: Database.Database,
  organizationId: string,
  roles: string[]
): DashboardTemplateSummary {
  const { customTemplates, builtInPresets } = listOrgTemplates(db, organizationId);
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
    return builtInPresets.find((t) => t.id === "preset-executive-command") ?? builtInPresets[0];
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

export function getDashboardConfig(
  db: Database.Database,
  authContext: AuthenticatedContext
): DashboardConfigResponse {
  const orgMeta = getOrgMeta(db, authContext.organizationId);
  const { authorizedModules, entitlements } = computeAuthorizedModules(
    db,
    authContext.organizationId,
    authContext.userId,
    authContext.roles,
    authContext.capabilities
  );

  const isAdmin = canManageDashboardAdmin(authContext);
  const { templates } = listOrgTemplates(db, authContext.organizationId);
  const activeTemplate = resolveActiveTemplate(
    db,
    authContext.organizationId,
    authContext.roles
  );

  const savedRow = db
    .prepare(
      `
      SELECT layout_json
      FROM User_Dashboard_Layouts
      WHERE organization_id = ? AND user_id = ?
    `
    )
    .get(authContext.organizationId, authContext.userId) as
    | { layout_json: string }
    | undefined;

  const savedItems = savedRow ? parseLayoutJson(savedRow.layout_json) : [];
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

export function saveUserLayout(
  db: Database.Database,
  authContext: AuthenticatedContext,
  submittedLayout: DashboardLayoutItem[]
): { layout: DashboardLayoutItem[]; customized: true } {
  const { authorizedModules } = computeAuthorizedModules(
    db,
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
  const serialized = JSON.stringify(normalized);

  const existing = db
    .prepare(
      "SELECT id FROM User_Dashboard_Layouts WHERE organization_id = ? AND user_id = ?"
    )
    .get(authContext.organizationId, authContext.userId) as
    | { id: string }
    | undefined;

  if (existing) {
    db.prepare(
      `
      UPDATE User_Dashboard_Layouts
      SET layout_json = ?, facility_id = ?, updated_at = ?
      WHERE id = ? AND organization_id = ?
    `
    ).run(
      serialized,
      authContext.facilityId,
      now,
      existing.id,
      authContext.organizationId
    );
  } else {
    db.prepare(
      `
      INSERT INTO User_Dashboard_Layouts
        (id, organization_id, user_id, facility_id, layout_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `
    ).run(
      crypto.randomUUID(),
      authContext.organizationId,
      authContext.userId,
      authContext.facilityId,
      serialized,
      now,
      now
    );
  }

  return { layout: normalized, customized: true };
}

export function resetUserLayout(
  db: Database.Database,
  authContext: AuthenticatedContext
): {
  layout: DashboardLayoutItem[];
  customized: false;
  activeTemplate: DashboardTemplateSummary;
} {
  db.prepare(
    "DELETE FROM User_Dashboard_Layouts WHERE organization_id = ? AND user_id = ?"
  ).run(authContext.organizationId, authContext.userId);

  const config = getDashboardConfig(db, authContext);
  return {
    layout: config.layout,
    customized: false,
    activeTemplate: config.activeTemplate,
  };
}

function validateFacilityInOrg(
  db: Database.Database,
  organizationId: string,
  facilityId: string | null | undefined
): string | null {
  if (!facilityId) return null;
  const loc = db
    .prepare("SELECT id, organization_id FROM Locations WHERE id = ?")
    .get(facilityId) as { id: string; organization_id: string } | undefined;
  if (!loc) {
    throw new DashboardServiceError(
      404,
      "FACILITY_NOT_FOUND",
      "Specified facility was not found."
    );
  }
  if (loc.organization_id !== organizationId) {
    throw new DashboardServiceError(
      403,
      "FORBIDDEN_TENANT",
      "Specified facility belongs to a different organization."
    );
  }
  return loc.id;
}

export function createTemplate(
  db: Database.Database,
  authContext: AuthenticatedContext,
  input: CreateTemplateInput
): DashboardTemplateSummary {
  const facilityId = validateFacilityInOrg(
    db,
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

  const id = crypto.randomUUID();
  const roleId = input.roleId ? input.roleId.trim() : null;
  const isDefault = Boolean(input.isDefault);
  const now = new Date().toISOString();

  db.transaction(() => {
    if (isDefault) {
      if (roleId) {
        db.prepare(
          "UPDATE Dashboard_Templates SET is_default = 0, updated_at = ? WHERE organization_id = ? AND role_id = ?"
        ).run(now, authContext.organizationId, roleId);
      } else {
        db.prepare(
          "UPDATE Dashboard_Templates SET is_default = 0, updated_at = ? WHERE organization_id = ? AND role_id IS NULL"
        ).run(now, authContext.organizationId);
      }
    }

    db.prepare(
      `
      INSERT INTO Dashboard_Templates
        (id, organization_id, name, description, role_id, facility_id, layout_json, is_default, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `
    ).run(
      id,
      authContext.organizationId,
      input.name.trim(),
      defaultDescription || null,
      roleId,
      facilityId,
      JSON.stringify(layoutItems),
      isDefault ? 1 : 0,
      authContext.userId,
      now,
      now
    );
  })();

  const created = db
    .prepare("SELECT * FROM Dashboard_Templates WHERE id = ?")
    .get(id) as SqliteTemplateRow;
  return mapTemplateRow(created);
}

export function updateTemplate(
  db: Database.Database,
  authContext: AuthenticatedContext,
  templateId: string,
  input: UpdateTemplateInput
): DashboardTemplateSummary {
  if (BUILT_IN_DASHBOARD_TEMPLATES.some((p) => p.id === templateId)) {
    throw new DashboardServiceError(
      400,
      "PRESET_IMMUTABLE",
      "Built-in preset templates cannot be modified directly. Create a custom organization template from the preset instead."
    );
  }

  const existing = db
    .prepare("SELECT * FROM Dashboard_Templates WHERE id = ?")
    .get(templateId) as SqliteTemplateRow | undefined;

  if (!existing) {
    throw new DashboardServiceError(
      404,
      "TEMPLATE_NOT_FOUND",
      "Dashboard template was not found."
    );
  }

  if (existing.organization_id !== authContext.organizationId) {
    throw new DashboardServiceError(
      403,
      "FORBIDDEN_TENANT",
      "Access denied: template belongs to a different organization."
    );
  }

  const nextName =
    input.name !== undefined ? input.name.trim() : existing.name;
  const nextDescription =
    input.description !== undefined ? input.description : existing.description;
  const nextRoleId =
    input.roleId !== undefined
      ? input.roleId
        ? input.roleId.trim()
        : null
      : existing.role_id;
  const nextFacilityId =
    input.facilityId !== undefined
      ? validateFacilityInOrg(db, authContext.organizationId, input.facilityId)
      : existing.facility_id;
  const nextIsDefault =
    input.isDefault !== undefined ? input.isDefault : existing.is_default === 1;
  const nextLayoutJson =
    input.layout !== undefined
      ? JSON.stringify(
          input.layout
            .slice()
            .sort((a, b) => a.order - b.order)
            .map((item, idx) => ({ ...item, order: idx }))
        )
      : existing.layout_json;

  const now = new Date().toISOString();

  db.transaction(() => {
    if (nextIsDefault) {
      if (nextRoleId) {
        db.prepare(
          "UPDATE Dashboard_Templates SET is_default = 0, updated_at = ? WHERE organization_id = ? AND role_id = ? AND id != ?"
        ).run(now, authContext.organizationId, nextRoleId, templateId);
      } else {
        db.prepare(
          "UPDATE Dashboard_Templates SET is_default = 0, updated_at = ? WHERE organization_id = ? AND role_id IS NULL AND id != ?"
        ).run(now, authContext.organizationId, templateId);
      }
    }

    db.prepare(
      `
      UPDATE Dashboard_Templates
      SET name = ?, description = ?, role_id = ?, facility_id = ?,
          layout_json = ?, is_default = ?, updated_at = ?
      WHERE id = ? AND organization_id = ?
    `
    ).run(
      nextName,
      nextDescription ?? null,
      nextRoleId,
      nextFacilityId,
      nextLayoutJson,
      nextIsDefault ? 1 : 0,
      now,
      templateId,
      authContext.organizationId
    );
  })();

  const updated = db
    .prepare("SELECT * FROM Dashboard_Templates WHERE id = ?")
    .get(templateId) as SqliteTemplateRow;
  return mapTemplateRow(updated);
}

export function updateOrgEntitlements(
  db: Database.Database,
  authContext: AuthenticatedContext,
  updates: NormalizedEntitlementUpdate[]
): DashboardEntitlementItem[] {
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

  const now = new Date().toISOString();

  db.transaction(() => {
    const upsertStmt = db.prepare(`
      INSERT INTO Module_Entitlements
        (id, organization_id, module_key, enabled, config_json, granted_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, '{}', ?, ?, ?)
      ON CONFLICT(organization_id, module_key)
      DO UPDATE SET enabled = excluded.enabled, granted_by = excluded.granted_by, updated_at = excluded.updated_at
    `);

    for (const update of updates) {
      const mod = MODULE_CATALOG_BY_KEY[update.moduleKey];
      const enabledInt = update.enabled ? 1 : 0;

      // Update canonical entitlement key
      upsertStmt.run(
        crypto.randomUUID(),
        authContext.organizationId,
        mod.entitlementKey,
        enabledInt,
        authContext.userId,
        now,
        now
      );

      // Keep alias row in sync if an alias key already exists in Module_Entitlements
      if (mod.key !== mod.entitlementKey) {
        const aliasExists = db
          .prepare(
            "SELECT id FROM Module_Entitlements WHERE organization_id = ? AND module_key = ?"
          )
          .get(authContext.organizationId, mod.key) as { id: string } | undefined;
        if (aliasExists) {
          upsertStmt.run(
            crypto.randomUUID(),
            authContext.organizationId,
            mod.key,
            enabledInt,
            authContext.userId,
            now,
            now
          );
        }
      }
    }
  })();

  return getOrgEntitlements(db, authContext.organizationId);
}

export function listMemberGrants(
  db: Database.Database,
  authContext: AuthenticatedContext
): MemberGrantsSummary[] {
  const orgId = authContext.organizationId;
  const entitlements = getOrgEntitlements(db, orgId);

  const userRows = db
    .prepare(
      `
      SELECT id, email, firstName, lastName, status
      FROM Users
      WHERE organization_id = ?
      ORDER BY LOWER(email) ASC
    `
    )
    .all(orgId) as Array<{
    id: string;
    email: string;
    firstName: string | null;
    lastName: string | null;
    status: string;
  }>;

  const accessRows = db
    .prepare(
      `
      SELECT ua.user_id, ua.role_id, r.name as role_name
      FROM User_Access ua
      JOIN Roles r ON ua.role_id = r.id
      WHERE ua.organization_id = ?
    `
    )
    .all(orgId) as Array<{
    user_id: string;
    role_id: string;
    role_name: string;
  }>;

  const rolesByUser = new Map<string, { ids: Set<string>; names: Set<string> }>();
  for (const row of accessRows) {
    let bucket = rolesByUser.get(row.user_id);
    if (!bucket) {
      bucket = { ids: new Set(), names: new Set() };
      rolesByUser.set(row.user_id, bucket);
    }
    bucket.ids.add(row.role_id);
    bucket.names.add(row.role_name);
  }

  return userRows.map((u) => {
    const bucket = rolesByUser.get(u.id);
    const roles = bucket ? Array.from(bucket.ids) : [];
    const roleNames = bucket ? Array.from(bucket.names) : [];
    const capabilities = deriveCapabilitiesForRoles(roles);
    const isResidentOnly =
      roles.length > 0 &&
      roles.every((r) => RESIDENT_ROLE_IDS.has(r.toLowerCase()));

    if (isResidentOnly) {
      return {
        userId: u.id,
        email: u.email,
        firstName: u.firstName,
        lastName: u.lastName,
        status: u.status,
        roles,
        roleNames,
        isResidentOnly: true,
        overrides: [],
        effectiveModules: [],
      };
    }

    const { authorizedModules, overrides } = computeAuthorizedModules(
      db,
      orgId,
      u.id,
      roles,
      capabilities,
      entitlements
    );

    return {
      userId: u.id,
      email: u.email,
      firstName: u.firstName,
      lastName: u.lastName,
      status: u.status,
      roles,
      roleNames,
      isResidentOnly: false,
      overrides,
      effectiveModules: authorizedModules.map((m) => m.key),
    };
  });
}

export function updateMemberGrants(
  db: Database.Database,
  authContext: AuthenticatedContext,
  targetUserId: string,
  overrides: NormalizedOverrideUpdate[]
): MemberGrantsSummary {
  const targetUser = db
    .prepare(
      "SELECT id, organization_id, email, firstName, lastName, status FROM Users WHERE id = ?"
    )
    .get(targetUserId) as
    | {
        id: string;
        organization_id: string | null;
        email: string;
        firstName: string | null;
        lastName: string | null;
        status: string;
      }
    | undefined;

  if (!targetUser) {
    throw new DashboardServiceError(
      404,
      "USER_NOT_FOUND",
      "Target user was not found."
    );
  }

  if (targetUser.organization_id !== authContext.organizationId) {
    throw new DashboardServiceError(
      403,
      "FORBIDDEN_TENANT",
      "Access denied: target user belongs to a different organization."
    );
  }

  const accessRows = db
    .prepare(
      `
      SELECT ua.role_id, r.name as role_name
      FROM User_Access ua
      JOIN Roles r ON ua.role_id = r.id
      WHERE ua.user_id = ? AND ua.organization_id = ?
    `
    )
    .all(targetUserId, authContext.organizationId) as Array<{
    role_id: string;
    role_name: string;
  }>;

  const targetRoles = Array.from(new Set(accessRows.map((r) => r.role_id)));
  const targetRoleNames = Array.from(new Set(accessRows.map((r) => r.role_name)));
  const isResidentOnly =
    targetRoles.length > 0 &&
    targetRoles.every((r) => RESIDENT_ROLE_IDS.has(r.toLowerCase()));

  if (isResidentOnly) {
    throw new DashboardServiceError(
      400,
      "RESIDENT_NOT_ELIGIBLE",
      "Resident accounts cannot be granted staff dashboard modules."
    );
  }

  if (
    targetUserId === authContext.userId &&
    overrides.some((o) => o.moduleKey === "admin" && o.effect === "revoke")
  ) {
    throw new DashboardServiceError(
      400,
      "ADMIN_LOCKOUT_PREVENTED",
      "Administrators cannot revoke their own admin module access."
    );
  }

  const now = new Date().toISOString();

  db.transaction(() => {
    const upsertStmt = db.prepare(`
      INSERT INTO User_Module_Overrides
        (id, organization_id, user_id, module_key, effect, granted_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(organization_id, user_id, module_key)
      DO UPDATE SET effect = excluded.effect, granted_by = excluded.granted_by, updated_at = excluded.updated_at
    `);
    const deleteStmt = db.prepare(`
      DELETE FROM User_Module_Overrides
      WHERE organization_id = ? AND user_id = ? AND module_key = ?
    `);

    for (const item of overrides) {
      if (item.effect === "inherit") {
        deleteStmt.run(authContext.organizationId, targetUserId, item.moduleKey);
      } else {
        upsertStmt.run(
          crypto.randomUUID(),
          authContext.organizationId,
          targetUserId,
          item.moduleKey,
          item.effect,
          authContext.userId,
          now,
          now
        );
      }
    }
  })();

  const capabilities = deriveCapabilitiesForRoles(targetRoles);
  const { authorizedModules, overrides: updatedOverrides } =
    computeAuthorizedModules(
      db,
      authContext.organizationId,
      targetUserId,
      targetRoles,
      capabilities
    );

  return {
    userId: targetUser.id,
    email: targetUser.email,
    firstName: targetUser.firstName,
    lastName: targetUser.lastName,
    status: targetUser.status,
    roles: targetRoles,
    roleNames: targetRoleNames,
    isResidentOnly: false,
    overrides: updatedOverrides,
    effectiveModules: authorizedModules.map((m) => m.key),
  };
}
