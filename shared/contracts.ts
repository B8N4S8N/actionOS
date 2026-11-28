// ============================================================================
// Shared Typed API Contracts (WS-2B)
// Single source of truth for Facilities, Occupancy, Maintenance, HR,
// ActionButton Propose/Confirm, and Dashboard operational endpoints.
// ============================================================================

export type RoomStatus =
  | "available"
  | "partially_occupied"
  | "full"
  | "maintenance";

export type MaintenancePriority = "Low" | "Medium" | "High" | "Critical";

export type MaintenanceStatus =
  | "Open"
  | "In Progress"
  | "Completed"
  | "Cancelled";

export type TaskPriority = "Low" | "Medium" | "High" | "Critical";

export type TaskStatus = "Open" | "In Progress" | "Completed" | "Cancelled";

export type UserAccountStatus = "Active" | "Pending" | "Disabled";

export type ActionCommitSource = "ai_reviewed" | "manual";

export interface ApiValidationIssue {
  location?: string;
  path: string;
  message: string;
  code?: string;
}

export interface ApiErrorResponse {
  error: string;
  code?: string;
  details?: ApiValidationIssue[];
  manualFallbackAllowed?: boolean;
}

// ============================================================================
// Facilities, Rooms & Multi-Bed Occupancy (DATA-03)
// ============================================================================

export interface FacilityLocation {
  id: string;
  organization_id: string;
  name: string;
  address: string | null;
  type: string | null;
}

export interface RoomOccupant {
  roster_id: string;
  client_id: string | null;
  client_name: string | null;
  check_in_date: string;
}

export interface FacilityRoom {
  id: string;
  organization_id: string;
  location_id: string;
  room_number: string;
  capacity: number;
  occupied_beds: number;
  /** Backwards-compatible alias for occupied_beds. */
  current_occupancy: number;
  available_beds: number;
  status: RoomStatus;
  occupants: RoomOccupant[];
}

export interface CreateRoomRequest {
  room_number: string;
  capacity: number;
  status?: "available" | "maintenance";
}

export interface CreateRoomResponse {
  success: true;
  id: string;
  room: FacilityRoom;
}

export interface RoomCheckInRequest {
  client_id?: string | null;
  beds?: number;
  notes?: string | null;
}

export interface RoomCheckInResponse {
  success: true;
  roster_ids: string[];
  room: FacilityRoom;
}

export interface RoomCheckOutRequest {
  roster_id?: string | null;
  client_id?: string | null;
  beds?: number;
  notes?: string | null;
}

export interface RoomCheckOutResponse {
  success: true;
  checked_out_count: number;
  checked_out_roster_ids: string[];
  room: FacilityRoom;
}

export interface UpdateRoomStatusRequest {
  status: "available" | "maintenance";
}

export interface UpdateRoomStatusResponse {
  success: true;
  room: FacilityRoom;
}

export interface OccupancySummary {
  site_id: string | null;
  /** Operational bed capacity (sum of capacities for non-maintenance rooms). */
  total: number;
  /** Currently occupied beds. */
  occupied: number;
  /** Available operational beds. */
  available: number;
  total_beds: number;
  occupied_beds: number;
  available_beds: number;
  total_rooms: number;
  available_rooms: number;
  partially_occupied_rooms: number;
  full_rooms: number;
  maintenance_rooms: number;
}

// ============================================================================
// Maintenance Requests
// ============================================================================

export interface MaintenanceRequestItem {
  id: string;
  organization_id: string;
  location_id: string;
  location_name: string | null;
  room_id: string | null;
  room_number: string | null;
  requester_id: string;
  firstName: string | null;
  lastName: string | null;
  description: string;
  /** Legacy alias kept so older UI consumers continue rendering descriptions. */
  issue_description: string;
  status: MaintenanceStatus;
  priority: MaintenancePriority;
  created_at: string;
}

export interface CreateMaintenanceRequest {
  location_id?: string;
  room_id?: string | null;
  description: string;
  priority?: MaintenancePriority;
  status?: MaintenanceStatus;
}

export interface CreateMaintenanceResponse {
  success: true;
  id: string;
  request: MaintenanceRequestItem;
}

export interface UpdateMaintenanceRequest {
  description?: string;
  priority?: MaintenancePriority;
  status?: MaintenanceStatus;
  room_id?: string | null;
}

export interface UpdateMaintenanceResponse {
  success: true;
  request: MaintenanceRequestItem;
}

// ============================================================================
// Operations, Logs, Tasks & ActionButton Propose/Confirm (API-02, DEC-08)
// ============================================================================

export interface ActivityLogItem {
  id: string;
  organization_id: string;
  user_id: string;
  site_id: string | null;
  raw_content: string;
  ai_summary: string | null;
  tags: string;
  needs_sync: number;
  created_at: string;
}

export interface WorkOrderTaskItem {
  id: string;
  organization_id: string;
  created_at: string;
  created_by: string | null;
  assigned_to: string | null;
  assigned_to_role: string | null;
  site_id: string | null;
  category: string | null;
  priority: TaskPriority;
  title: string | null;
  description: string;
  status: TaskStatus;
  due_date: string | null;
  completed_at: string | null;
  linked_client_id: string | null;
  linked_log_id: string | null;
}

export interface IncidentSosItem {
  id: string;
  organization_id: string;
  triggered_at: string;
  resolved_at: string | null;
  triggered_by: string;
  site_id: string | null;
  severity: string;
  location_description: string | null;
  status: string;
  response_notes: string | null;
}

export interface LogsResponse {
  logs: ActivityLogItem[];
}

export interface TasksResponse {
  tasks: WorkOrderTaskItem[];
}

export interface IncidentsResponse {
  incidents: IncidentSosItem[];
}

export interface ProposedActionTask {
  title?: string;
  description: string;
  assigned_to_role: string;
  priority: TaskPriority;
  category?: string;
}

export interface ActionProposal {
  proposal_id: string;
  raw_content: string;
  site_id: string | null;
  summary: string;
  tags: string[];
  tasks: ProposedActionTask[];
  source: "ai";
  requires_confirmation: true;
}

export interface ActionProposeRequest {
  text: string;
  site_id?: string | null;
}

export interface ActionProposeResponse {
  success: true;
  proposal: ActionProposal;
}

export interface ActionCommitRequest {
  site_id?: string | null;
  raw_content: string;
  summary: string;
  tags?: string[];
  source: ActionCommitSource;
  proposal_id?: string | null;
  tasks?: ProposedActionTask[];
}

export interface ActionCommitResponse {
  success: true;
  log_id: string;
  log: ActivityLogItem;
  tasks: WorkOrderTaskItem[];
  task_count: number;
}

// ============================================================================
// HR Staff Directory & Propose/Confirm Onboarding Actions (API-01, DEC-08)
// ============================================================================

export interface HrStaffAssignment {
  role_id: string;
  role_name: string;
  location_id: string;
  location_name: string;
}

export interface HrStaffMember {
  id: string;
  organization_id: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  status: UserAccountStatus | string;
  role_id: string | null;
  role_name: string | null;
  location_id: string | null;
  location_name: string | null;
  assignments: HrStaffAssignment[];
}

export interface HrStaffStats {
  activeStaff: number;
  pendingUsers: number;
  disabledUsers: number;
  totalUsers: number;
}

export interface HrStaffResponse {
  users: HrStaffMember[];
  stats: HrStaffStats;
  organization_id: string;
}

export interface HrProposalRequest {
  prompt: string;
  staff_user_id?: string | null;
  site_id?: string | null;
}

export interface HrProposal {
  proposal_id: string;
  prompt: string;
  site_id: string | null;
  staff_user_id: string | null;
  staff_member_name: string | null;
  summary: string;
  tasks: ProposedActionTask[];
  source: "ai";
  requires_confirmation: true;
}

export interface HrProposalResponse {
  success: true;
  proposal: HrProposal;
}

export interface HrProposalCommitRequest {
  raw_content: string;
  summary: string;
  site_id?: string | null;
  staff_user_id?: string | null;
  source: ActionCommitSource;
  proposal_id?: string | null;
  tasks?: ProposedActionTask[];
}

export interface HrProposalCommitResponse {
  success: true;
  log_id: string;
  log: ActivityLogItem;
  tasks: WorkOrderTaskItem[];
  task_count: number;
}

// ============================================================================
// Shared Status Helpers
// ============================================================================

export function computeRoomStatus(
  rawStatus: string | null | undefined,
  occupiedBeds: number,
  capacity: number
): RoomStatus {
  if (typeof rawStatus === "string" && rawStatus.trim().toLowerCase() === "maintenance") {
    return "maintenance";
  }
  const safeOccupied = Math.max(0, occupiedBeds);
  const safeCapacity = Math.max(1, capacity);
  if (safeOccupied <= 0) {
    return "available";
  }
  if (safeOccupied < safeCapacity) {
    return "partially_occupied";
  }
  return "full";
}
