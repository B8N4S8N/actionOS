# Action-OS: Unified Product and Development Master Plan

**Version:** 1.1 (Owner-Approved)
**Date:** 2026-11-28 (consolidated 2026-11-24; decisions `DEC-01`–`DEC-14` approved 2026-11-28)
**Status:** Authoritative planning document (Owner Approved — Ryan Fortin)
**Product:** Action-OS, a configurable, multi-tenant nonprofit operations SaaS
**Source documents reconciled:** `README.md`, `docs/archive/plan.md`, `docs/archive/production_plan.md`, `lessons.md`, `docs/compliance/HIPAA_COMPLIANCE_REQUIREMENTS.md`, `docs/compliance/HIPAA_TECHNICAL_IMPLEMENTATION_GUIDE.md`
**Evidence:** Static review and verified baseline audit of repository `main`. See [`PROGRESS.md`](./PROGRESS.md) for living build, test, and gate verification status.

> **Decision rule:** This document supersedes conflicting *planning assumptions* across historical plans. It does not supersede law, current code behavior, or verified test evidence. Historical plans are archived under `docs/archive/`, not deleted. Nothing here implies that planned features are already operational.

## 1. Executive summary

Action-OS is a commercial platform that helps nonprofit organizations
manage facilities, staff, inventory, residents and clients, outreach,
maintenance, donations, grants, and operational reporting. It should
serve organizations of different sizes and program types, not assume one
specific nonprofit's structure.

**North star:** One unified, configurable staff workspace, populated by
permission-aware modules. Organizations establish templates; facilities
and roles receive defaults; individual users can customize permitted
layouts. Residents use a separate, simpler, mobile-first experience
while sharing appropriate underlying services.

**Current reality:** A substantial React/TypeScript interface and
Express backend exist. Some workflows call real endpoints, others are
partial or intentionally aspirational mockups. Current backend identity,
authorization, tenant isolation, persistence, and safety signaling are
not sufficient for sensitive production use. No percentage-complete
claim is supported.

**Delivery strategy:** Preserve existing work; secure the foundation;
make a narrow, end-to-end operational workflow dependable; extract
reusable modules; then broaden to the full product vision.

## 2. Rules for interpreting status

- **Implemented, unverified:** Code exists, but runtime behavior and
  security have not been fully tested.
- **Partial / needs repair:** UI or endpoint exists, but there is a
  demonstrated integration, validation, access, or reliability gap.
- **Prototype / mockup:** Deliberate demonstration of intended
  behavior; not evidence of production capability.
- **Approved future:** An intended feature or architecture supported
  by the product direction, not yet delivered.
- **Idea / requires decision:** A proposal requiring scope, economics,
  legal, or implementation approval.
- **Blocked:** Must not be deployed for real sensitive or
  safety-critical operations until acceptance criteria pass.

A feature's status is not inferred from a landing-page claim, roadmap
checkbox, or existence of a component alone.

## 3. Product principles and decisions

1. **Commercial, multi-tenant SaaS.** Organizations, facilities, users,
   roles, and data must be scoped. Remove organization-specific
   defaults and branding from generic product paths.
2. **One modular staff workspace.** Role-specific dashboards in
   historical plans become *layout templates and module collections*,
   not separate dashboard architectures.
3. **Server-enforced permissions.** A hidden button is not
   authorization. Verify identity, membership, facility scope, resource
   ownership and sensitive-field access for every protected API
   operation.
4. **Human-approved consequential AI.** AI can extract, draft,
   classify, recommend and summarize. Official records, orders,
   notifications and sensitive decisions require explicit
   review/approval appropriate to the action.
5. **Honest operational state.** Never report an alert delivered, a
   document submitted, or a record saved until the backend confirms
   that outcome.
6. **Shared services, differentiated experiences.** Resident portal is
   simpler and mobile-first, with restricted self-service permissions;
   it does not expose staff workspace features.
7. **Data minimization and auditability.** Collect only what is needed;
   log access and changes appropriately; separate tenant data;
   establish retention, consent and security controls.
8. **Incremental evolution.** Reuse working components and designs;
   avoid a wholesale rewrite.

## 4. System architecture

### 4.1 Identity, tenancy and authorization

**Proposed domain entities:** Organization; Facility; Program; User;
Membership; Role; Permission; RoleAssignment; ModuleEntitlement;
DashboardTemplate; UserDashboardLayout; Client/Resident; CaseAssignment;
InventoryItem; InventoryTransaction; Location/Shelf; MaintenanceRequest;
Incident; AuditEvent; Consent; Document; Notification.

A user may belong to multiple organizations and facilities with
different roles. The backend derives the actor from a verified Clerk
session/token, then resolves active organization, facility and permitted
resource scope. Every query must enforce tenant isolation; sensitive
records require finer-grained authorization.

**Acceptance tests:** unauthenticated calls denied; cross-organization
reads/writes denied; facility-limited staff cannot access other sites;
resident cannot access staff APIs; role changes take effect; audit
entries identify the actual actor.

### 4.2 Backend and data

Refactor the current large `server.ts` into coherent services/routes
incrementally: auth and memberships, inventory, clients/casework,
outreach, facilities, incident/notification, HR, documents, reporting,
and AI orchestration. Define shared request/response contracts with
validation and consistent errors.

Adopt a managed, persistent production database (Supabase PostgreSQL
with Drizzle ORM, per `DEC-05`) with versioned migrations, backups,
restore tests, transactional stock changes and scoped access. Use
protected object storage for documents and images. Keep SQLite only for
local/demo use if useful. The committed demo database was identified by
the owner as containing no real client records; still keep mutable
databases out of future version control.

### 4.3 Modular dashboard system

**Core contracts:**
- `ModuleDefinition`: stable key, version, title, category, required
  permissions, supported sizes, configuration schema, data contract.
- `ModuleInstance`: module key, instance ID, organization/facility
  context, user configuration.
- `DashboardTemplate`: organization/facility/role default layout and
  permitted modules.
- `UserDashboardLayout`: user-specific positions, sizes, visibility and
  preferences.
- `ModuleEntitlement`: feature availability by organization plan and
  authorization policy.

The workspace supports add/remove/reorder/resize where allowed, saving
layouts, resetting to defaults, and responsive mobile presentation.
Module data services enforce permissions independently of the layout.
Existing page components become modules over time, not discarded code.

**Initial module candidates:** occupancy and bed availability; recent
activity; tasks and maintenance queue; inventory stock and reorder list;
staff roster and shift coverage; outreach note capture/history; casework
caseload and notes; alerts/incidents; donations/outcomes; reporting
snapshots.

**Decision boundary:** The resident portal remains a separate
experience, with its own navigation and privacy constraints, while
reusing suitable backend workflows.

#### Phased Unified `/dashboard` Rollout (Compose → Grants → Customize, `DEC-02`)

To migrate cleanly from the legacy role-siloed routes (`/admin`, `/case-manager`, `/hr`, `/outreach`) without losing working UX, the canonical `/dashboard` workspace (`TenantDashboardShell`) rolls out in three incremental phases:

- **Phase A — Compose:** Introduce `TenantDashboardShell` and a typed `ModuleRegistry` (`src/dashboard/registry.ts`) mapping widget keys (`widget_key`) to lazy-loaded React components, required permission keys (`requiredPermission`), and default placement/size metadata. Wrap existing working views as composable widgets and update post-sync routing (`computePostSyncRoute`) so authenticated staff land on `/dashboard` (preserving `/client` exclusively for residents and redirecting legacy role URLs gracefully).
- **Phase B — Grants:** Add tenant module entitlements and admin-managed per-user widget overrides (`dashboard_widget_grants` table + admin API) so organization administrators can explicitly grant or revoke specific widgets beyond a role's baseline template without modifying code or creating bespoke roles. Widget APIs continue enforcing permissions server-side independently of UI grants.
- **Phase C — Customize:** Add drag-and-drop reordering, resizing, show/hide toggles, and reset-to-template defaults persisted per user and organization in `dashboard_layouts` via `GET /api/dashboard/layout` and `PUT /api/dashboard/layout`.

### 4.4 AI architecture

Use server-side model access only. Do not expose Gemini credentials
through frontend build definitions. Separate **propose → review/edit →
authorize → commit → audit** for AI-generated records and actions.
Attach source context and uncertainty where possible; allow manual
fallback when AI is unavailable. Apply privacy controls and vendor
agreements appropriate to actual data and legal applicability.

## 5. Consolidated feature catalog

| Domain | Existing foundation | Current status | Next deliverable |
| --- | --- | --- | --- |
| Authentication | Clerk integration, AuthContext, RoleRouter | Partial; backend trust boundary blocked | Verified identity + tenant-scoped permissions |
| Staff workspace | Dashboard, AdminPanel, HR and case manager views | UI exists, mixed live/mock data | Unified module registry and templates after security |
| Inventory | QR scan, AI image flow, stock UI, reorder/history | Partial, meaningful foundation | Atomic transactions, validated identity, facility scope, approval |
| Facilities | Rooms, maintenance UI, occupancy endpoints | Partial | Bed-level occupancy, real assignments, work-order lifecycle |
| Case management | Client list, sensitive fields, AI resource UI | Partial; endpoint and scope gaps | Caseload isolation, notes, goals, referrals, consent |
| Outreach | AI-assisted note form and history endpoints | Partial | Review-before-commit, reliable errors, privacy |
| Resident portal | Bed, shower, appointment, document concepts | Prototype/mockup | Real self-service APIs, restricted records, secure uploads |
| HR | Staff directory and metrics | Partial; API shape mismatch | Repair contract, then shifts, onboarding and certifications |
| Action assistant | Text/voice/photo UI | Partial; response mismatch, voice/photo disabled as prototype | Typed API contract, real capture, approval |
| SOS / incident | Swipe UI and incident creation | Blocked for operational emergency use (labeled non-emergency prototype) | Verified delivery, acknowledgment, escalation and truthful status |
| Donations/outcomes | Product vision and admin concepts | Approved future | Donation ledger, outcomes, consented storytelling |
| Grants | Discovery/drafting concepts | Prototype/future | Opportunity pipeline and human-reviewed drafting |
| Reporting/analytics | Cards and proposed KPIs | Partial/future | Auditable metrics, filters, exports, tenant scope |
| Integrations | HMIS, communications, purchasing ideas | Future; provider-specific | Prioritize after secure core workflows |
| Agent ecosystem | Multi-agent orchestration vision | Future research | Start with narrow audited assistant tasks |

**Prioritization:** Authentication, tenant isolation, inventory
integrity, reliable deployment, and accurate operational states precede
expansion into grants, advanced autonomous agents, or enterprise
analytics.

## 6. Confirmed integrity backlog

### Release blockers (P0)

- **SEC-01:** Protected Express API routes lack consistent verified
  Clerk authentication.
- **SEC-02:** Role synchronization trusts caller-supplied identity
  fields; privilege escalation risk.
- **SEC-03:** Tenant/facility/resource authorization is not enforced
  consistently.
- **PRIV-01:** Sensitive client/case/medical information lacks
  demonstrated production safeguards and complete access auditing.
- **SAFE-01:** SOS interface claims staff notification without
  verified delivery/acknowledgment.
- **DATA-01:** Inventory adjustments require server-side atomic
  validation and concurrency safety.
- **INFRA-01:** Local SQLite under Vercel serverless does not provide
  dependable production persistence.
- **SECRET-01:** Vite build config exposes a potential path for
  embedding the Gemini key into client assets.

### High-priority integration and quality work (P1)

- **API-01:** HR dashboard expects `{users: []}` but backend returns
  an array.
- **API-02:** ActionButton expects `aiResult`; backend uses a
  different response contract.
- **API-03:** Case manager AI resources endpoint absent in reviewed
  backend; selected-client race.
- **DATA-02:** Audit logger insert/schema mismatch.
- **DATA-03:** Room count is not bed occupancy.
- **DEV-01:** `dev-server.mjs` imports `server.js` though source is
  `server.ts`, and does not mount API on the same app.
- **DEV-02:** Production start script/build process is not
  consistently defined.
- **UX-01:** Missing error states and refetch-on-context-change across
  multiple pages.
- **DOC-01:** README, roadmap, compliance and deployment claims do not
  match source.
- **TEST-01:** No executed test evidence has been established in this
  review.

### Planned features (P2), not defects

Real resident booking/upload workflows; voice transcription;
photo-to-action; HR scheduling; grant drafting; donations; configurable
dashboards; analytics; offline field operations; notifications and
integrations. Mockup status is acceptable in a demo as long as it is
labeled accurately.

## 7. Implementation roadmap and release gates

### Phase 0: Stabilize the prototype

**Goal:** No misleading production/safety/compliance claims. Remove
client-side secret injection; label prototype actions; freeze use of
real sensitive data until controls are in place.

**Exit gate:** Public and operational surfaces accurately distinguish
demonstration from real transactions; secrets are not bundled
client-side.

### Phase 1: Security and tenancy foundation

**Goal:** Verified auth, organization/facility membership, backend
permission middleware, client/case access rules, reliable audit logging.

**Exit gate:** Automated tests prove unauthorized and cross-tenant
operations are denied, including sensitive fields.

### Phase 2: Durable data and deployment

**Goal:** Production database (Supabase Postgres + Drizzle), migrations,
transactions, backup/restore, file storage, corrected build/runtime and
persistent Node deployment configuration.

**Exit gate:** Clean staging deployment, repeatable migrations,
successful backup restore and smoke tests.

### Phase 3: Make one workflow truly dependable

**Goal:** Complete inventory as an initial flagship workflow:
add/pull/scan, quantity review, server attribution, audit history,
facility scoping, low-stock reporting.

**Exit gate:** End-to-end tests cover success, failures, concurrent
updates, bad input and cross-facility access.

### Phase 4: Fix current UI/backend contracts

**Goal:** HR, ActionButton, case manager, occupancy, outreach and
dashboard refresh/error handling.

**Exit gate:** Shared typed contracts, passing integration tests, no
false success states.

### Phase 5: Unified modular workspace

**Goal:** Module registry, default templates, per-user widget grants,
user layout persistence (Compose → Grants → Customize), permissions and
migration of existing dashboard cards/pages into modules.

**Exit gate:** Two organizations can configure different layouts; staff
can customize allowed modules without obtaining extra data access.

### Phase 6: Expand operational services

**Goal:** Resident self-service, case management, HR scheduling,
maintenance, donations, reports, communications and grants in dependency
order.

**Exit gate:** Each feature passes its own functional, privacy,
accessibility and audit criteria before being marked operational.

### Phase 7: Commercial and compliance readiness

**Goal:** Internal `/platform` operator SaaS (deferred here per `DEC-03`),
onboarding, billing, support, observability, accessibility, incident
response, vendor due diligence and legally applicable compliance program.

**Exit gate:** Pilot acceptance and external security/compliance review
as appropriate. No claim of HIPAA or SOC 2 certification solely from
documentation.

**Timing:** The historical six-week and six-to-nine-month schedules are
not commitments. Estimate after scoping, staffing and baseline
build/test verification.

## 8. Reconciliation of legacy documents

| Source | Retain | Supersede / correct | Destination |
| --- | --- | --- | --- |
| `README.md` | Product description, stack, endpoint overview | Incorrect env example filename; unverified Docker/deployment and compliance claims | Current-state `README.md` |
| `docs/archive/plan.md` | Inventory and UI gaps, phased thinking, testing ideas | 70% estimate; stale endpoint fixes; new auth/header tasks already present; weak security ordering | Archived; superseded by `MASTER_PLAN.md` + `PROGRESS.md` |
| `docs/archive/production_plan.md` | Multi-tenant architecture, role permissions, module ideas, service catalog, long-term agent vision | 85% estimate; separate dashboards as core architecture; speculative budget/timeline; broad feature scope presented as one release | Archived; superseded by `MASTER_PLAN.md` |
| `lessons.md` | API contracts, mockup discipline, hardcoded ID warning, error handling, manual AI fallback | Reword blanket ban on mockups: clearly labeled roadmap mockups are valid (`DEC-11`) | Historical `lessons.md` (with alignment note) |
| `docs/compliance/HIPAA_COMPLIANCE_REQUIREMENTS.md` | Data classification, safeguards, audit/consent topics, assessment checklists | Unverified categorical 2025 rule changes, blanket retention and vendor requirements, 90-day password rotation (`DEC-13`) | Non-legal compliance reference, after legal verification |
| `docs/compliance/HIPAA_TECHNICAL_IMPLEMENTATION_GUIDE.md` | Technical patterns and testing ideas | Sample code not drop-in; mismatched SQL placeholders/values (15 vs 16); `req.session` assumptions unlike current Clerk stack (`DEC-04`) | Annotated illustrative engineering reference |

**Notable conflict resolution:**
- Separate role dashboards → unified staff workspace (`/dashboard`) with role-based templates and modular components (`DEC-02`).
- Internal MWVCAA/ARCHES application → general commercial multi-tenant SaaS; existing branding becomes opt-in seed/sample content only (`DEC-12`).
- "Already HIPAA/SOC 2 ready" → unverified; no compliance claim until applicable controls and assessments are complete (`DEC-06`).
- AI commits official notes automatically → draft/review/approve/commit with audit (`DEC-08`).
- 70%/85% completion → remove percentage; track verified milestone gates in `PROGRESS.md`.
- "Build every feature" → secure core, deliver one reliable workflow (Inventory), then expand (`DEC-07`).
- "No mock data ever" → explicitly labeled prototype mockups with disabled persistence are acceptable in demos; disguised mocks are forbidden (`DEC-11`).

## 9. Compliance and legal accuracy

The two HIPAA documents under `docs/compliance/` are planning references,
**not legal determinations**. Whether a nonprofit, Action-OS, or a vendor
is a covered entity or business associate depends on actual roles,
services, data flows and contracts. Proposed regulatory amendments must
not be labeled final without current official verification. Six-year
HIPAA documentation retention should not automatically be described as a
universal six-year retention period for every data record and log.
Confirm retention and safeguarding obligations by data category and
applicable program, state and federal law.

Technical examples in the guide are illustrative. They need dependency
checks, secure design review and tests before use. The current sample
audit SQL shows 15 placeholders with 16 supplied values. Session
examples assume `req.session` while the application currently integrates
Clerk. Do not copy these snippets into production unchanged.

## 10. Documentation governance: stop plan proliferation

**Single authority:** This master plan controls product intent,
architectural decisions and priority order. Code and tests determine
implemented behavior. A separate compliance register records verified
legal obligations.

**Change workflow:**
1. Submit new idea or requirement with a short problem statement and target user.
2. Search the module catalog and roadmap for overlap.
3. Update the existing feature entry; do not create another competing `plan.md`.
4. Record the decision, date, reason, alternatives and superseded requirement in the Approved Decision Log below.
5. Assign status and dependencies; add acceptance tests.
6. Update `README.md` only when implemented and verified.
7. Move historical material to `/docs/archive/` without deleting useful design research.

**Repository documentation structure:**
- `README.md`: verified present-day setup, scripts, and capabilities.
- `MASTER_PLAN.md`: this document — authoritative vision, architecture, roadmap, feature catalog, and Approved Decision Log.
- `PROGRESS.md`: living, evidence-backed gate and defect status tracker.
- `lessons.md`: historical engineering lessons (aligned with `DEC-11`).
- `docs/compliance/`: non-legal compliance planning references and annotated technical control guides.
- `docs/archive/`: original `plan.md`, `production_plan.md`, and superseded drafts preserved intact.

**Decision log format:**
`ID | Date | Topic | Status | Approved Decision | Reason / Replaces | Owner`.
**Requirement format:**
`ID | User problem | Feature/module | Status | Dependencies | Acceptance criteria | Source`.

## 11. Resolved Owner Decisions (Summary)

All six original confirmation items from v1.0 were resolved and formally approved on **2026-11-28** by project owner Ryan Fortin and recorded as `DEC-01` through `DEC-14` in Section 13 below.

## 12. Immediate next actions

1. Preserve original Markdown files unchanged in git history under `docs/archive/` and `docs/compliance/`. *(Done in Wave 0 / WS-0A)*
2. Promote this consolidated plan with the Approved Decision Log to `/MASTER_PLAN.md` and synchronize `/PROGRESS.md`. *(Done in Wave 0 / WS-0A)*
3. Complete Wave 0 safety, truthful UI/docs, secret removal (`WS-0A`), TypeScript/dependency/test/CI baseline (`WS-0B`). *(In Progress)*
4. Execute Wave 1 (`WS-1A`, `WS-1B`): modularize Express backend, stand up Supabase Postgres + Drizzle migrations + RLS, fix audit logging, and enforce verified Clerk JWT authentication + tenant RBAC.
5. Execute Wave 2 (`WS-2A`–`WS-2D`): flagship Inventory workflow, operational API contract repairs, caseload/PHI safeguards, and verified SOS delivery/acknowledgment.
6. Execute Wave 3 (`WS-3A`–`WS-3B`): unified `/dashboard` modular shell (Compose → Grants → Customize) and real Resident Portal APIs.

---

## 13. Approved Decision Log (`DEC-01` through `DEC-16`)

All decisions below were reviewed and approved on **2026-11-28** by **Ryan Fortin** (Project Owner).

| ID | Date | Topic | Status | Approved Decision | Replaces / Rationale | Owner |
| --- | --- | --- | --- | --- | --- | --- |
| `DEC-01` | 2026-11-28 | Canonical codebase (`main` vs unpushed `server.supabase.ts` vs PR #38) | **Approved** | Evolve `main` incrementally (Vite + Express → Supabase Postgres/Drizzle + Clerk) and close PR #38. | Avoids wholesale rewrite; preserves working UI and git continuity while systematically closing P0/P1 defects. | Ryan Fortin |
| `DEC-02` | 2026-11-28 | Unified `/dashboard` shell & `/admin` integration | **Approved** | Canonical `/dashboard` modular shell (`TenantDashboardShell`) rolled out in three phases — **Phase A: Compose** (registry + role templates + `computePostSyncRoute` → `/dashboard`), **Phase B: Grants** (entitlements + admin per-user `dashboard_widget_grants`), **Phase C: Customize** (drag-and-drop layout persistence via `dashboard_layouts` and `GET`/`PUT /api/dashboard/layout`) — alongside a separate, simpler `/client` resident portal. | Supersedes separate hardcoded per-role dashboard architectures in archived `production_plan.md`. | Ryan Fortin |
| `DEC-03` | 2026-11-28 | Internal `/platform` operator SaaS + Stripe Connect + WoM referrals | **Approved** | Defer `/platform` operator SaaS to **Phase 7** until the multi-tenant operational core is production-ready. | Keeps Wave 0–3 focused on tenant security, durability, flagship Inventory, and unified `/dashboard`. | Ryan Fortin |
| `DEC-04` | 2026-11-28 | Identity provider (Clerk vs Better Auth) | **Approved** | Keep **Clerk** with verified `@clerk/express` JWT checks on all protected routes (verify BAA before enabling PHI); reject custom `req.session` auth snippets. | Aligns with existing Clerk integration and removes ambiguity from archived HIPAA guide `req.session` examples. | Ryan Fortin |
| `DEC-05` | 2026-11-28 | Production DB & hosting target | **Approved** | **Supabase Postgres + Drizzle ORM** with a **persistent Node host** for Express (replacing committed local SQLite and Vercel serverless hosting). | Resolves `INFRA-01`; enables real ACID transactions, Row-Level Security (RLS), migrations, and backup/restore tests. | Ryan Fortin |
| `DEC-06` | 2026-11-28 | First pilot PHI gate | **Approved** | Launch a **non-PHI operational pilot first** (inventory, facilities, shift logs, bed counts); gate production PHI behind field-level encryption, tamper-evident audit logging, legal applicability review, and executed vendor BAAs. | Prevents premature regulatory exposure while delivering immediate operational value. | Ryan Fortin |
| `DEC-07` | 2026-11-28 | First commercial flagship workflow | **Approved** | Complete **Inventory** first (Phase 3: atomic stock deltas, QR scan, facility scoping, server attribution, audit trail), then repair remaining operational API contracts (Phase 4). | Establishes one thoroughly tested, commercial-grade workflow before broad expansion. | Ryan Fortin |
| `DEC-08` | 2026-11-28 | AI autonomy vs human confirmation | **Approved** | Enforce **strict human confirmation** before all AI-initiated writes and external actions (`propose → review/edit → authorize → commit → audit`), with manual fallbacks when AI is unavailable. | Replaces auto-commit AI paths that risk silent record corruption or unauthorized mutations. | Ryan Fortin |
| `DEC-09` | 2026-11-28 | Client cross-site lookup vs caseload isolation | **Approved** | **Tiered client visibility**: permission-gated minimal org-wide intake lookup combined with strict caseload-scoped access for PHI, medical alerts, and case notes. | Balances shelter intake coordination with least-privilege privacy protection. | Ryan Fortin |
| `DEC-10` | 2026-11-28 | SOS safety disposition (`SAFE-01`) | **Approved** | Relabel/warn on the SOS prototype in Wave 0 (never claim staff notification; explicitly direct users to call 911) and remove `<SOSSwipe />` from `/client`; build verified delivery, acknowledgment, and escalation in Wave 2. | Eliminates life-safety misrepresentation risk immediately (`SAFE-01`, `NEW-04`). | Ryan Fortin |
| `DEC-11` | 2026-11-28 | Mock data policy | **Approved** | **Zero disguised mocks** (`setTimeout` fake submits or hardcoded numbers posing as live data); explicitly badged prototypes with disabled persistence are permitted in demos. | Reconciles `lessons.md` blanket ban with transparent demo/prototype iteration. | Ryan Fortin |
| `DEC-12` | 2026-11-28 | MWVCAA/ARCHES hardcoding removal | **Approved** | Strip all MWVCAA/ARCHES organization hardcoding from runtime UI and server code; move sample agency data to an opt-in seed script. | Required for commercial multi-tenant SaaS positioning. | Ryan Fortin |
| `DEC-13` | 2026-11-28 | HIPAA doc internal contradictions | **Approved** | Adopt **NIST SP 800-63B** password guidance (no mandatory 90-day password rotation); require qualified legal review on proposed 2025 HIPAA Security Rule provisions and per-category retention schedules. | Resolves internal contradictions in `docs/compliance/HIPAA_COMPLIANCE_REQUIREMENTS.md`. | Ryan Fortin |
| `DEC-14` | 2026-11-28 | v1 paid bundle & legacy doc archival | **Approved** | Focus v1 paid release on the core operational bundle; archive historical plans non-destructively via `git mv` to `docs/archive/`, move compliance references to `docs/compliance/`, and promote `/MASTER_PLAN.md` + `/PROGRESS.md`. | Establishes single-authority documentation governance and stops plan proliferation. | Ryan Fortin |
| `DEC-15` | 2026-11-28 | Self-Serve Organization Setup Wizard, Free Full Access & Email Invitations | **Approved** | Keep **Clerk strictly for authentication only** (zero Clerk Organizations). All organizations, memberships, roles, `module_entitlements`, and `organization_invitations` (SHA-256 hashed 32-byte tokens, 7-day expiry, RLS-isolated) live in Action-OS's own DB. New self-serve orgs launch via the guided 5-step Setup Wizard (`/onboarding`) with contextual Help Balloons on `plan_tier = 'free_full_access'` (`subscription_status = 'active'`, all core modules enabled via `module_entitlements` so future Stripe plans gate modules without reworking RBAC). Invitations send via a pluggable transactional email adapter (Resend HTTP API / SMTP) with truthful delivery status and copyable `/invite/:token` fallback, enforcing case-insensitive verified email match on acceptance. | Eliminates Clerk Organizations vendor lock-in and paid seat tax, unblocks unprovisioned users (`needsOnboarding: true`), and enables self-serve onboarding with free full access to explore. | Ryan Fortin |
| `DEC-16` | 2026-11-28 | Camera Inventory AI Agentic Product Profile Maker | **Approved** | Camera/Vision inventory operates as an **AI agentic product profile maker**: photographing or uploading items runs a multi-stage propose-only pipeline (`POST /api/inventory/profile/propose`: Stage 1 vision extraction → Stage 2 profile enrichment & catalog deduplication) synthesizing structured product profiles (`name`, `brand`, `category`, `sku_upc`, `unit_size`, `suggested_min_threshold`, `storage_notes`, `description`, `tags`, `estimated_quantity`, `confidence`, `agent_reasoning`) with human review/edit prior to atomic commit (`POST /api/inventory/profile/commit`, enforcing `DEC-08` and server-derived actor/tenant scoping) and graceful `503 AI_UNAVAILABLE` manual fallback (`manualFallbackAllowed: true` with pre-seeded/barcode-matched drafts). | Elevates camera inventory beyond basic pile counting into fast, accurate, commercial-grade catalog creation and restocking while preserving strict human-in-the-loop data integrity and offline/no-key usability. | Ryan Fortin |

---

**Consolidation note:** This is the approved, decision-oriented master plan derived from the reviewed repository and six historical Markdown documents. Historical source documents remain preserved intact under `docs/archive/` and `docs/compliance/` for reference.
