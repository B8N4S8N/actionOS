import { lazy, type ComponentType, type LazyExoticComponent } from "react";
import {
  Building2,
  Compass,
  LayoutDashboard,
  Package,
  Settings,
  ShieldAlert,
  UserCog,
  Users,
  type LucideIcon,
} from "lucide-react";
import {
  MODULE_CATALOG_BY_KEY,
  SERVER_MODULE_CATALOG,
  type DashboardModuleDefinition,
  type DashboardModuleKey,
} from "../../shared/modules";

export interface DashboardModuleComponentProps {
  embedded?: boolean;
}

export interface RegisteredDashboardModule {
  definition: DashboardModuleDefinition;
  icon: LucideIcon;
  accentClasses: {
    badge: string;
    iconBg: string;
    iconText: string;
    activeNav: string;
  };
  component: LazyExoticComponent<ComponentType<DashboardModuleComponentProps>>;
}

const LazyOverview = lazy(() => import("../pages/Dashboard"));
const LazyInventory = lazy(() => import("../components/InventorySystem"));
const LazyFacilities = lazy(() => import("../pages/Facilities"));
const LazyCaseManagement = lazy(() => import("../pages/CaseManagerDashboard"));
const LazyOutreach = lazy(() => import("../pages/OutreachPanel"));
const LazyIncidents = lazy(() => import("../components/IncidentConsole"));
const LazyHr = lazy(() => import("../pages/HRDashboard"));
const LazyAdmin = lazy(() => import("../pages/AdminPanel"));

export const MODULE_REGISTRY: Record<DashboardModuleKey, RegisteredDashboardModule> = {
  overview: {
    definition: MODULE_CATALOG_BY_KEY.overview,
    icon: LayoutDashboard,
    accentClasses: {
      badge: "bg-blue-500/10 text-blue-300 border-blue-500/30",
      iconBg: "bg-blue-500/15",
      iconText: "text-blue-400",
      activeNav: "bg-blue-600/20 text-white border-blue-500/50",
    },
    component: LazyOverview,
  },
  inventory: {
    definition: MODULE_CATALOG_BY_KEY.inventory,
    icon: Package,
    accentClasses: {
      badge: "bg-emerald-500/10 text-emerald-300 border-emerald-500/30",
      iconBg: "bg-emerald-500/15",
      iconText: "text-emerald-400",
      activeNav: "bg-emerald-600/20 text-white border-emerald-500/50",
    },
    component: LazyInventory,
  },
  facilities: {
    definition: MODULE_CATALOG_BY_KEY.facilities,
    icon: Building2,
    accentClasses: {
      badge: "bg-cyan-500/10 text-cyan-300 border-cyan-500/30",
      iconBg: "bg-cyan-500/15",
      iconText: "text-cyan-400",
      activeNav: "bg-cyan-600/20 text-white border-cyan-500/50",
    },
    component: LazyFacilities,
  },
  "case-management": {
    definition: MODULE_CATALOG_BY_KEY["case-management"],
    icon: Users,
    accentClasses: {
      badge: "bg-purple-500/10 text-purple-300 border-purple-500/30",
      iconBg: "bg-purple-500/15",
      iconText: "text-purple-400",
      activeNav: "bg-purple-600/20 text-white border-purple-500/50",
    },
    component: LazyCaseManagement,
  },
  outreach: {
    definition: MODULE_CATALOG_BY_KEY.outreach,
    icon: Compass,
    accentClasses: {
      badge: "bg-amber-500/10 text-amber-300 border-amber-500/30",
      iconBg: "bg-amber-500/15",
      iconText: "text-amber-400",
      activeNav: "bg-amber-600/20 text-white border-amber-500/50",
    },
    component: LazyOutreach,
  },
  incidents: {
    definition: MODULE_CATALOG_BY_KEY.incidents,
    icon: ShieldAlert,
    accentClasses: {
      badge: "bg-red-500/10 text-red-300 border-red-500/30",
      iconBg: "bg-red-500/15",
      iconText: "text-red-400",
      activeNav: "bg-red-600/20 text-white border-red-500/50",
    },
    component: LazyIncidents,
  },
  hr: {
    definition: MODULE_CATALOG_BY_KEY.hr,
    icon: UserCog,
    accentClasses: {
      badge: "bg-indigo-500/10 text-indigo-300 border-indigo-500/30",
      iconBg: "bg-indigo-500/15",
      iconText: "text-indigo-400",
      activeNav: "bg-indigo-600/20 text-white border-indigo-500/50",
    },
    component: LazyHr,
  },
  admin: {
    definition: MODULE_CATALOG_BY_KEY.admin,
    icon: Settings,
    accentClasses: {
      badge: "bg-violet-500/10 text-violet-300 border-violet-500/30",
      iconBg: "bg-violet-500/15",
      iconText: "text-violet-400",
      activeNav: "bg-violet-600/20 text-white border-violet-500/50",
    },
    component: LazyAdmin,
  },
};

export function getRegisteredModule(
  moduleKey: DashboardModuleKey
): RegisteredDashboardModule {
  return MODULE_REGISTRY[moduleKey];
}

export { SERVER_MODULE_CATALOG };
