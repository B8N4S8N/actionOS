# Action-OS Living Progress Tracker

**Last Updated:** 2026-11-28 (PST)
**Verified Baseline Commit:** `main` @ `a66a16a` (React 19 + Vite 6.2 + Express `server.ts` + SQLite `actionos.db` + Clerk + Gemini)
**Status Vocabulary (`MASTER_PLAN.md` §2):** `Verified` | `Implemented, unverified` | `Partial` | `Prototype` | `Blocked` | `Queued` | `Approved future`

> No arbitrary completion percentages are tracked here. Every gate advances only on merged PRs with passing unit/integration tests and verified evidence.

---

## 1. Current Gate Status

| Gate / Wave | Objective | Status | Blocking Dependency | Evidence |
|---|---|---|---|---|
| **Baseline & Audit** | Audit repo vs Master Plan & historical docs; organize dependency-aware tasks | **Verified** | None | Baseline & Remediation Plan published 2026-11-28 |
| **Owner Decision Gate** | Resolve `DEC-01` through `DEC-14` (canonical codebase, `/dashboard` shell, `/platform` deferral, Clerk, Supabase Postgres + Drizzle + persistent Node host, non-PHI pilot first) | **Verified** | None | Ryan Fortin approved `DEC-01`–`DEC-14` (2026-11-28); recorded in `MASTER_PLAN.md` §13 |
| **Wave 0 (Phase 0)** | Safety, secret removal, truthful UI/docs (`WS-0A`); TS fixes, deps upgrade, test/CI harness (`WS-0B`) | **Verified** | None | `WS-0B` PR #39 & `WS-0A` PR #40 merged to `main` (`a86f71f`) |
| **Wave 1 (Phase 1–2)** | Modular server, Supabase Postgres + Drizzle migrations + RLS, fixed audit log (`WS-1A`); verified Clerk auth + tenant RBAC (`WS-1B`) | **Implemented (pending PR merge)** | Merge of `WS-1B` PR | `WS-1A` PR #42 merged to `main`; `WS-1B` implemented & verified (48/48 tests, 0 lint errors, client+server build green) |
| **Wave 2 (Phase 3–4)** | Flagship Inventory, ops API contracts, caseload/PHI safety, verified SOS delivery (`WS-2A`–`WS-2D`) | **Queued** | Wave 1, `DEC-06`, `DEC-08`, `DEC-09`, `DEC-10` | Not started |
| **Wave 3 (Phase 5–6)** | Unified modular `/dashboard` shell Compose/Grants/Customize (`WS-3A`), real Resident Portal (`WS-3B`) | **Queued** | Wave 2, `DEC-02` | Not started |
| **Phase 7 (Commercial & Compliance)** | Internal `/platform` operator SaaS (`DEC-03`), billing, observability, legal/BAA & compliance readiness | **Approved future** | Wave 3, `DEC-03`, `DEC-06`, `DEC-13` | Deferred per `DEC-03` |

---

## 2. Verified Baseline Build & Quality Snapshot (`main` @ `a66a16a`)

- `npm ci`: **Pass** (exit 0; `@clerk/clerk-react@5.61.3` deprecated — addressed in `WS-0B`)
- `npm run lint` (`tsc --noEmit`): **Fail** on `main` (exit 2; 7 errors in `server.ts` — addressed in `WS-0B`; 0 errors in `src/` and `vite.config.ts` on `WS-0A`)
- `npm run build` (`vite build`): **Pass** on `WS-0A` (exit 0; `GEMINI_API_KEY` and hardcoded `pk_test_dmFzdC...` verified absent from `dist/`)
- `npm test`: **Fail** on `main` (addressed with test harness + CI in `WS-0B` PR #39)
- `npm audit`: **Fail** on `main` (25 vulnerabilities — addressed in `WS-0B` PR #39)
- Runtime boot without `GEMINI_API_KEY`: **Fail** on `main` (addressed in `WS-0B` PR #39)

---

## 3. Confirmed Code Integrity Backlog

### P0 Release Blockers

| ID | Issue | Status | Workstream | Verification Evidence |
|---|---|---|---|---|
| `SEC-01` | All 32 `/api/*` routes lack verified Clerk auth | **Fixed in `WS-1B` (pending merge)** | `WS-1B` | `@clerk/express` `clerkMiddleware` + `requireAuth` enforced across every protected `/api/*` route (`/api/health` stays public; `401 UNAUTHENTICATED` / `503 AUTH_NOT_CONFIGURED`) |
| `SEC-02` | `POST /api/auth/sync` trusts `req.body` + hardcoded super-admin emails | **Fixed in `WS-1B` (pending merge)** | `WS-1B` | `/api/auth/sync` derives identity & verified email solely from Clerk JWT + `clerkClient.users.getUser`; `BOOTSTRAP_ADMIN_EMAILS` requires verified email; returns `needsOnboarding: true` on `403 ACCESS_NOT_PROVISIONED`; client spoof fields ignored |
| `SEC-03` | Zero multi-tenancy (`org_id`), IDORs everywhere, no frontend route RBAC | **Fixed in `WS-1A` + `WS-1B` (pending merge)** | `WS-1A`, `WS-1B` | `WS-1A` Postgres schema/RLS + `WS-1B` DB-backed `requireTenant`, `requireCapability`, `requireFacilityAccess`, `organization_id` SQLite scoping, `apiFetch` Bearer tokens, and `<ProtectedRoute>` guards (48/48 tests) |
| `PRIV-01` | Plaintext PHI in SQLite, Base64 HMIS, raw PHI sent to Gemini, no PHI read audit | Partial (`WS-0A` truthfulness done; storage/encryption in `WS-2C`) | `WS-0A`, `WS-2C` | `WS-0A` removed false "No PII stored in plaintext" & HIPAA claims; real PHI gated per `DEC-06` |
| `SAFE-01` | `SOSSwipe` falsely claims staff notification with zero delivery/ack | Mitigated in Wave 0 (`WS-0A`); verified delivery in `WS-2D` | `WS-0A`, `WS-2D` | `WS-0A` added non-emergency prototype warnings, 911 notice, removed false notification claim & removed from `/client` |
| `DATA-01` | Inventory transactions allow negative deltas/stock & non-atomic overwrites | Open (Confirmed) | `WS-2A` | Pending Wave 2 |
| `INFRA-01` | Committed local SQLite + incompatible `vercel.json` / non-exported `app` | **Mitigated in `WS-1A` (pending merge)** | `WS-1A` | Modularized `server/` with clean `server.ts` exports, Supabase Postgres + Drizzle schema/migrations (`drizzle/`), `db:migrate` & `db:seed:demo` scripts (`DEC-05`) |
| `SECRET-01` | `vite.config.ts` defines client-side `process.env.GEMINI_API_KEY` | **Verified** | `WS-0A` | Merged in PR #40; `GEMINI_API_KEY` absent from `dist/` |

### P1 Integration, Reliability & Quality Items

| ID | Issue | Status | Workstream | Verification Evidence |
|---|---|---|---|---|
| `API-01` | `HRDashboard` expects `{users: []}` vs array + wrong `role` field | Open (Confirmed) | `WS-2B` | Pending Wave 2 |
| `API-02` | `ActionButton` expects `data.aiResult`; auto-commits without human review | Open (Confirmed) | `WS-2B` | Pending Wave 2 (`WS-0A` disabled fake voice/photo prototype modes) |
| `API-03` | `POST /api/ai/resources` missing; selected-client fetch race | Open (Confirmed) | `WS-2C` | Pending Wave 2 |
| `DATA-02` | `logAction` writes nonexistent `Audit_Logs.details` causing HTTP 500 after partial write | **Fixed in `WS-1A` (pending merge)** | `WS-1A` | Centralized append-only `AuditService` (`server/services/audit.ts`), Postgres `BEFORE UPDATE OR DELETE` trigger (`drizzle/0001_rls_and_audit_immutability.sql`), SQLite immutability triggers, transactional admin writes & Vitest coverage |
| `DATA-03` | `GET /api/occupancy` counts rooms instead of beds; room checkout/capacity bugs | Open (Confirmed) | `WS-2B` | Pending Wave 2 |
| `DEV-01` | `dev-server.mjs` imports nonexistent `./server.js` and never listens | Fixed in `WS-0B` PR #39 (pending merge) | `WS-0B` | PR #39 CI green |
| `DEV-02` | `build` skips backend; `start` runs `node server.ts` without `NODE_ENV=production` | Fixed in `WS-0B` PR #39 (pending merge) | `WS-0B` | PR #39 CI green |
| `UX-01` | Missing error states & missing `siteId` refetch dependency on `Dashboard` | Open (Confirmed) | `WS-2B` | Pending Wave 2 |
| `DOC-01` | `README.md` and `LandingPage.tsx` contain false compliance/scale/setup claims | **Fixed in `WS-0A` (pending merge)** | `WS-0A` | Rewrote `README.md`, cleaned `LandingPage.tsx`, promoted `MASTER_PLAN.md` & `PROGRESS.md`, archived legacy plans |
| `TEST-01` | Zero automated tests and no CI workflow | Fixed in `WS-0B` PR #39 (pending merge) | `WS-0B` | PR #39 CI green (3/3 checks, 5/5 tests) |

### Newly Discovered Critical/High Defects

| ID | Issue | Status | Workstream | Verification Evidence |
|---|---|---|---|---|
| `NEW-01` | 25 npm audit vulnerabilities (2 Critical in `@clerk/shared` & `proxy-addr`, 13 High) | Fixed in `WS-0B` PR #39 (pending merge) | `WS-0B` | PR #39 (0 Critical/High prod vulns) |
| `NEW-02` | Synchronous startup crash when `GEMINI_API_KEY` is unset (`server.ts:284`) | Fixed in `WS-0B` PR #39 (pending merge) | `WS-0B` | PR #39 |
| `NEW-03` | Hardcoded Clerk `pk_test_...` fallback baked into production bundle (`src/main.tsx:11`) | **Fixed in `WS-0A` (pending merge)** | `WS-0A` | Removed hardcoded fallback; renders config error UI when env var missing; verified absent in `dist/` |
| `NEW-04` | Staff `<ActionButton />` and `<SOSSwipe />` mounted globally on `/client` (`src/App.tsx`) | **Fixed in `WS-0A` (pending merge)** | `WS-0A` | Scoped `<StaffControls />` strictly to internal staff routes; excluded `/client` |
| `NEW-05` | `AdminPanel` Maintenance renders `issue_description` instead of `description` (blank rows) | Open | `WS-2B` | Pending Wave 2 |
| `NEW-06` | `SOSSwipe` sends `severity_level` while backend reads `severity` | Open | `WS-2D` | Pending Wave 2 |
| `NEW-07` | `POST /api/outreach/ai-log` auto-mutates `Clients` via naive `firstName + lastName` match | Open | `WS-2C` | Pending Wave 2 |
| `NEW-08` | `PRAGMA foreign_keys` never enabled; weak `Math.random()` IDs; 50 MB unauth JSON limit | **Fixed in `WS-1A` + `WS-1B` (pending merge)** | `WS-1A`, `WS-1B` | `WS-1A` enabled FK constraints, UUID IDs, 10 MB JSON limit; `WS-1B` added `helmet`, `express-rate-limit` (`api`/`auth`/`ai` tiers), `trust proxy`, and centralized Zod request validation (`400 VALIDATION_ERROR`) |
| `NEW-09` | Disguised mocks (`ClientPortal` `setTimeout`, `ActionButton` voice/photo, `AdminPanel` Grant Drafter & dead buttons) | **Mitigated in `WS-0A` (pending merge)**; real portal APIs in `WS-3B` | `WS-0A`, `WS-3B` | Replaced disguised mocks with honest prototype banners, disabled states, and live counts |

---

## 4. Changelog

- **2026-11-28 (PST):** Completed strictly read-only repository baseline audit and historical documentation reconciliation; created living progress document and dependency-aware task roadmap.
- **2026-11-28 (PST):** Ryan Fortin approved `DEC-01` through `DEC-14` (`main` incremental evolution + close PR #38, Supabase Postgres + Drizzle + persistent Node host, non-PHI pilot first, defer `/platform` to Phase 7, unified `/dashboard` Compose/Grants/Customize, Clerk JWT auth, Inventory flagship first); closed PR #38; opened PR #39 (`WS-0B`) with CI green.
- **2026-11-28 (PST):** Completed `WS-0A` (safety & secret removal, truthful UI across `SOSSwipe`, `ActionButton`, `ClientPortal`, `AdminPanel`, `LandingPage`, staff overlay isolation off `/client`, non-destructive archival of legacy plans to `docs/archive/`, compliance reference banners under `docs/compliance/`, promoted `/MASTER_PLAN.md`, `/PROGRESS.md`, and truthful `/README.md`).
- **2026-11-28 (PST):** Completed `WS-1A` (modularized `server.ts` into `server/{config,db,middleware,routes,services,app.ts}` while preserving PR #41 serverless handler/fallback exports and hardened `/api/auth/sync`; added Supabase PostgreSQL + Drizzle 29-table multi-tenant schema, versioned migrations `drizzle/0000_init_multi_tenant_schema.sql` & `drizzle/0001_rls_and_audit_immutability.sql`, RLS policies via `app.current_org_id` + `withTenantContext()`, append-only `AuditService` with DB-level immutability triggers fixing `DATA-02`, opt-in `db:seed:demo`, and 35 passing Vitest tests).
- **2026-11-28 (PST):** Completed `WS-1B` (wired `@clerk/express` JWT verification strictly for authentication while keeping organizations, memberships, and capability RBAC in Action-OS DB tables; hardened `/api/auth/sync` to verify Clerk identity & email without trusting `req.body` and return `needsOnboarding: true` on `403 ACCESS_NOT_PROVISIONED`; added `requireAuth`, `requireTenant`, `requireCapability`, `requireFacilityAccess`, `organization_id` tenant scoping across all routes, centralized Zod validation, `helmet`, `express-rate-limit` with `trust proxy`, frontend `apiFetch` Bearer token injection, `<ProtectedRoute>` guards across staff and `/client` routes, and 48 passing Vitest tests).
