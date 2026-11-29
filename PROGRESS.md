# Action-OS Living Progress Tracker

**Last Updated:** 2026-11-28 (PST)
**Verified Base Commit:** `main` @ `58a91f8` (PRs #39–#53 merged) + Phase 2 `INFRA-01` Postgres Auth & Tenant Persistence (pending PR merge)
**Status Vocabulary (`MASTER_PLAN.md` §2):** `Verified` | `Implemented, unverified` | `Partial` | `Prototype` | `Blocked` | `Queued` | `Approved future`

> No arbitrary completion percentages or unverified compliance claims are tracked here. Every gate advances only on merged PRs with passing unit/integration tests and verified build evidence. Formal HIPAA/SOC 2/BAA/external penetration testing remain Phase 7 prerequisites and are **not** claimed complete.

---

## 1. Current Gate Status

| Gate / Wave | Objective | Status | Blocking Dependency | Evidence |
|---|---|---|---|---|
| **Baseline & Audit** | Audit repo vs Master Plan & historical docs; organize dependency-aware tasks | **Verified** | None | Baseline & Remediation Plan published 2026-11-28 |
| **Owner Decision Gate** | Resolve `DEC-01`–`DEC-16` (canonical codebase, `/dashboard` shell, `/platform` deferral, Clerk, Supabase Postgres + Drizzle + persistent Node host, non-PHI pilot first, self-serve onboarding `DEC-15`, AI inventory profile maker `DEC-16`) | **Verified** | None | Recorded in `MASTER_PLAN.md` §13 |
| **Wave 0 (Phase 0)** | Safety, secret removal, truthful UI/docs (`WS-0A`); TS fixes, deps upgrade, test/CI harness (`WS-0B`); Vercel serverless handler & auth sign-out recovery | **Verified** | None | PRs #39 (`WS-0B`), #40 (`WS-0A`), #41 merged to `main` |
| **Wave 1 (Phase 1–2)** | Modular server, Supabase Postgres + Drizzle migrations + RLS, append-only audit log (`WS-1A`); verified Clerk auth + tenant RBAC + Zod validation (`WS-1B`); self-serve org onboarding & email invites (`DEC-15`) | **Verified** | None | PRs #42 (`WS-1A`), #43 (`WS-1B`), #45 (`DEC-15`) merged to `main` |
| **Wave 2 (Phase 3–4)** | Atomic facility-scoped Inventory (`WS-2A`) & AI Camera Product Profile Maker (`DEC-16`); ops API contracts, multi-bed occupancy & error handling (`WS-2B`); AES-256-GCM PHI encryption, caseload isolation & human-reviewed outreach AI (`WS-2C`); verified SOS delivery & `IncidentConsole` (`WS-2D`) | **Verified** | None | PRs #44 (`WS-2A`), #46 (`WS-2B`), #47 (`WS-2D`), #49 (`DEC-16`), #50 (`WS-2C`) merged to `main` |
| **Wave 3 (Phase 5–6)** | Real Resident Self-Service Portal APIs (`WS-3B`) + Unified customizable, permission-aware `/dashboard` staff shell Compose/Grants/Customize (`WS-3A` / `ACT-12`) + Org Creator `org_admin` Guarantee | **Verified** | None | PRs #48 (`WS-3B`), #51 (`WS-3A`), and #52 (`org_admin` fix & repair) merged to `main` |
| **Phase 2 Durable Persistence (`INFRA-01`, `DEC-05`)** | Move auth, org, facility, membership, role, invitation, entitlement, dashboard config, and admin user/location storage off per-container SQLite onto shared Supabase Postgres via Drizzle (`DATABASE_URL`) | **Implemented, awaiting live Postgres migration & PR merge** | Run `npm run db:migrate` against live Supabase Postgres, set `DATABASE_URL` on Vercel, merge PR | Unified `TenantStore` (`server/db/tenant-store*.ts`), Drizzle migration `0003_auth_tenant_dashboard_persistence.sql`, and Postgres persistence test suite (verified locally against stateful Drizzle/Postgres test double; live Supabase Postgres migration not yet executed) |
| **Phase 7 (Commercial & Compliance)** | Internal `/platform` operator SaaS (`DEC-03`), billing, observability, legal/BAA & compliance readiness | **Approved future** | Wave 3 merge, `DEC-03`, `DEC-06`, `DEC-13` | Deferred per `DEC-03` |

---

## 2. Current Build & Quality Snapshot (`cursor/phase2-postgres-auth-tenant-storage` merged with `main` @ `58a91f8`)

- `npm run lint` (`tsc --noEmit && eslint .`): **Pass** (exit 0; 0 errors)
- `npm test` (`vitest run`): **Pass** (exit 0; **28 test files / 158 tests passing**, including PR #53 cold-start bootstrap auth tests on SQLite and Postgres parity + cross-instance serverless persistence tests run against an in-memory Drizzle/Postgres SQL test double because no local Postgres server is installed in the sandbox)
- `npm run build` (`vite build && tsc -p tsconfig.server.json`): **Pass** (exit 0; client + server bundles compiled cleanly with Vercel serverless export preserved)

---

## 3. Confirmed Code Integrity Backlog

### P0 Release Blockers

| ID | Issue | Status | Workstream | Verification Evidence |
|---|---|---|---|---|
| `SEC-01` | All `/api/*` routes lacked verified Clerk auth | **Verified** | `WS-1B` | PR #43 (`@clerk/express` + `requireAuth` enforced across protected `/api/*` routes; `/api/health` stays public) |
| `SEC-02` | `POST /api/auth/sync` trusted `req.body` + hardcoded super-admin emails | **Verified** | `WS-1B` | PR #43 (identity & verified email derived solely from Clerk JWT; `needsOnboarding: true` on `403 ACCESS_NOT_PROVISIONED`) |
| `SEC-03` | Zero multi-tenancy (`org_id`), IDORs everywhere, no frontend route RBAC | **Verified** | `WS-1A`, `WS-1B`, `WS-3A` | PRs #42, #43, plus `WS-3A` server-enforced module authorization (`GET /api/dashboard/config`, `403 MODULE_NOT_AUTHORIZED`) |
| `PRIV-01` | Plaintext PHI in SQLite, Base64 HMIS, raw PHI sent to Gemini, no PHI read audit | **Verified (technical controls)** | `WS-0A`, `WS-2C` | PRs #40 & #50 (AES-256-GCM field encryption, caseload scoping, PII redaction before AI, read audit logging). Formal HIPAA legal/BAA program remains Phase 7 (`DEC-06`). |
| `SAFE-01` | `SOSSwipe` falsely claimed staff notification with zero delivery/ack | **Verified** | `WS-0A`, `WS-2D` | PRs #40 & #47 (truthful non-emergency guidance, verified delivery statuses, lifecycle workflow & `IncidentConsole`) |
| `DATA-01` | Inventory transactions allowed negative deltas/stock & non-atomic overwrites | **Verified** | `WS-2A` | PR #44 (atomic facility-scoped transactions, positive quantity enforcement, non-negative stock guards) |
| `INFRA-01` | Committed local SQLite + incompatible `vercel.json` / non-exported `app` + per-container SQLite auth/tenant persistence on Vercel | **Implemented (auth/tenant/dashboard/audit on shared Postgres via `DATABASE_URL`; Phase 3 operational tables queued; live Supabase migration pending)** | `WS-1A`, PR #41, Phase 2 `INFRA-01` | PRs #41 & #42 + unified `TenantStore` (`server/db/tenant-store-postgres.ts`), migration `0003_auth_tenant_dashboard_persistence.sql`, zero-SQLite serverless startup & `503 DATABASE_UNREACHABLE` guard (verified against Drizzle/Postgres test double; live `npm run db:migrate` not yet run) |
| `SECRET-01` | `vite.config.ts` defined client-side `process.env.GEMINI_API_KEY` | **Verified** | `WS-0A` | PR #40 (`GEMINI_API_KEY` absent from `dist/`) |

### P1 Integration, Reliability & Quality Items

| ID | Issue | Status | Workstream | Verification Evidence |
|---|---|---|---|---|
| `API-01` | `HRDashboard` expected `{users: []}` vs array + wrong `role` field | **Verified** | `WS-2B` | PR #46 |
| `API-02` | `ActionButton` expected `data.aiResult`; auto-committed without human review | **Verified** | `WS-2B` | PR #46 (propose-then-confirm workflow) |
| `API-03` | `POST /api/ai/resources` missing; selected-client fetch race | **Verified** | `WS-2C` | PR #50 |
| `DATA-02` | `logAction` wrote nonexistent `Audit_Logs.details` causing HTTP 500 after partial write | **Verified** | `WS-1A` | PR #42 (centralized append-only `AuditService` + immutability triggers) |
| `DATA-03` | `GET /api/occupancy` counted rooms instead of beds; room checkout/capacity bugs | **Verified** | `WS-2B` | PR #46 |
| `DEV-01` | `dev-server.mjs` imported nonexistent `./server.js` and never listened | **Verified** | `WS-0B` | PR #39 |
| `DEV-02` | `build` skipped backend; `start` ran `node server.ts` without `NODE_ENV=production` | **Verified** | `WS-0B` | PR #39 |
| `UX-01` | Missing error states & missing `siteId` refetch dependency on `Dashboard` | **Verified** | `WS-2B` | PR #46 (preserved inside `WS-3A` unified shell `overview` module) |
| `DOC-01` | `README.md` and `LandingPage.tsx` contained false compliance/scale/setup claims | **Verified** | `WS-0A` | PR #40 |
| `TEST-01` | Zero automated tests and no CI workflow | **Verified** | `WS-0B`–`WS-3A` | 25 test files / 132 tests passing in CI |

### Newly Discovered Critical/High Defects

| ID | Issue | Status | Workstream | Verification Evidence |
|---|---|---|---|---|
| `NEW-01` | 25 npm audit vulnerabilities (2 Critical, 13 High) | **Verified** | `WS-0B` | PR #39 |
| `NEW-02` | Synchronous startup crash when `GEMINI_API_KEY` is unset | **Verified** | `WS-0B` | PR #39 |
| `NEW-03` | Hardcoded Clerk `pk_test_...` fallback baked into production bundle | **Verified** | `WS-0A` | PR #40 |
| `NEW-04` | Staff `<ActionButton />` and `<SOSSwipe />` mounted globally on `/client` | **Verified** | `WS-0A`, `WS-3A` | PR #40 + `WS-3A` (capability-gated staff overlays live exclusively inside `TenantDashboardShell`) |
| `NEW-05` | `AdminPanel` Maintenance rendered `issue_description` instead of `description` | **Verified** | `WS-2B` | PR #46 |
| `NEW-06` | `SOSSwipe` sent `severity_level` while backend read `severity` | **Verified** | `WS-2D` | PR #47 |
| `NEW-07` | `POST /api/outreach/ai-log` auto-mutated `Clients` via naive name match | **Verified** | `WS-2C` | PR #50 (human-reviewed draft proposal flow) |
| `NEW-08` | `PRAGMA foreign_keys` disabled; weak IDs; 50 MB unauth JSON limit | **Verified** | `WS-1A`, `WS-1B` | PRs #42 & #43 |
| `NEW-09` | Disguised mocks (`ClientPortal`, `ActionButton`, `AdminPanel`) | **Verified** | `WS-0A`, `WS-3B` | PRs #40 & #48 (real resident portal APIs replacing mocks) |

---

## 4. Changelog

- **2026-11-28 (PST):** Completed Waves 0–2 and Wave 3B (`WS-0B` PR #39, `WS-0A` PR #40, Vercel serverless & auth recovery PR #41, `WS-1A` PR #42, `WS-1B` PR #43, `WS-2A` PR #44, `DEC-15` Onboarding & Invites PR #45, `WS-2B` PR #46, `WS-2D` SOS & `IncidentConsole` PR #47, `WS-3B` Resident Portal PR #48, `DEC-16` Inventory AI Product Profile Maker PR #49, `WS-2C` PHI Encryption & Caseload Isolation PR #50).
- **2026-11-28 (PST):** Implemented `WS-3A` (`ACT-12`, PR #51) and org creator `org_admin` guarantee + idempotent repair CLI (PR #52), both merged to `main`.
- **2026-11-28 (PST):** Implemented Phase 2 `INFRA-01` / `DEC-05` shared Postgres persistence for auth, organizations, facilities, memberships, roles, invitations, module entitlements, dashboard configs/templates/grants/layouts, admin users/locations, and org-admin repair: added unified `TenantStore` (`server/db/tenant-store.ts`, `server/db/tenant-store-postgres.ts`, `server/db/tenant-store-sqlite.ts`), Drizzle migration `drizzle/0003_auth_tenant_dashboard_persistence.sql` (new org/template columns, unique indexes, canonical system role seed, narrow SELECT-only bootstrap RLS policies), serverless-safe zero-SQLite startup with honest `503 DATABASE_UNREACHABLE` failure when `DATABASE_URL` is unreachable, and Postgres persistence + cross-instance serverless tests (`tests/server/postgres-tenant-persistence.test.ts`, using an in-memory Drizzle/Postgres SQL test double since no local Postgres daemon is installed). Apply with `DATABASE_URL="..." npm run db:migrate` before enabling `DATABASE_URL` in Vercel.
