# Action-OS

A configurable, multi-tenant nonprofit operations platform in active early-access development for homeless services agencies, shelters, and community action organizations.

> **Current Stage & Safety Notice (`DEC-06`, `DEC-10`):**
> Action-OS is an **early-access prototype** moving through structured security, data durability, and workflow verification gates.
> - **Not HIPAA, SOC 2, or HUD HMIS certified.** Do **not** store real resident PII/PHI in this prototype. The initial pilot targets **non-PHI operational workflows** (inventory, facilities, bed counts, shift logs).
> - **Not for real emergencies.** The incident swipe control is a non-emergency prototype that logs a database record only and does **not** alert staff or emergency services — always call **911** in an emergency.

---

## Authoritative Documentation

- **[`MASTER_PLAN.md`](./MASTER_PLAN.md)** — Single authoritative product vision, system architecture, roadmap, integrity backlog, and Approved Decision Log (`DEC-01` through `DEC-14`).
- **[`PROGRESS.md`](./PROGRESS.md)** — Living, evidence-based gate and defect status tracker.
- **[`lessons.md`](./lessons.md)** — Engineering lessons learned (aligned with `MASTER_PLAN.md` §2/§8 and `DEC-11`).
- **[`docs/compliance/`](./docs/compliance/)** — Non-legal compliance planning references and annotated illustrative technical guides (require legal verification before PHI use).
- **[`docs/archive/`](./docs/archive/)** — Superseded historical plans (`plan.md`, `production_plan.md`) preserved intact in git history.

---

## Current Tech Stack (Baseline)

- **Frontend:** React 19, TypeScript, Vite 6, Tailwind CSS 4, React Router 7, Motion, Lucide React
- **Backend:** Express.js (`server.ts`, modular `server/routes/`, `server/services/`, `server/db/`)
- **Database:** Shared **Supabase PostgreSQL + Drizzle ORM** (`DATABASE_URL`) for auth, organizations, facilities, memberships, roles, invitations, module entitlements, dashboard configs, admin users/locations, append-only audit logs, and all operational modules (operations/HR, facilities/occupancy/maintenance, SOS incidents, inventory, clients/caseloads, outreach, HMIS, and resident portal) (`INFRA-01`, `DEC-05`); automatic local SQLite (`better-sqlite3`) fallback when `DATABASE_URL` is unset for local development and tests
- **Authentication:** Clerk (`@clerk/clerk-react` + `@clerk/express`, server-side JWT verification enforced per `DEC-04`)
- **AI (Server-Side Only):** Google Gemini API (`@google/genai`); API keys are strictly server-side and are never bundled into client assets

---

## Local Setup

### Prerequisites

- Node.js 20+ and npm
- A [Clerk](https://clerk.com) application publishable key (`VITE_CLERK_PUBLISHABLE_KEY`)
- Optional for AI routes: a [Google Gemini](https://ai.google.dev) API key (`GEMINI_API_KEY`)

### 1. Install Dependencies

```bash
npm ci
```

### 2. Configure Environment Variables

Copy `.env.example` to `.env.local` and supply your values:

```bash
cp .env.example .env.local
```

Variables documented in `.env.example`:

```env
# Clerk Authentication (https://clerk.com)
VITE_CLERK_PUBLISHABLE_KEY=pk_test_...
CLERK_SECRET_KEY=sk_test_...

# Google Gemini AI (https://ai.google.dev) — server-side only
GEMINI_API_KEY=AIza...

# Shared PostgreSQL connection (Supabase Postgres — required on Vercel / multi-instance deployments)
# When set, auth, orgs, facilities, memberships, roles, invitations, entitlements,
# dashboard config, admin users/locations, and audit logs persist in Postgres via Drizzle.
# When unset, local SQLite (better-sqlite3) is used for local dev and automated tests.
# DATABASE_URL=postgresql://postgres:<password>@<host>:5432/postgres?sslmode=require

# Optional: Encryption key (Wave 1+/2+)
# ENCRYPTION_KEY=your-secret-key
```

> If `VITE_CLERK_PUBLISHABLE_KEY` is missing, the frontend renders an explicit configuration error screen rather than falling back to a hardcoded key.

### 3. Database Setup & Migrations (Supabase Postgres / Vercel)

When `DATABASE_URL` is configured:
- The server routes all tenant/auth (`server/db/tenant-store-postgres.ts`), append-only audit (`server/services/audit.ts`), and operational (`server/db/operational-store-postgres.ts`) reads and writes through **Drizzle ORM on Postgres**, enforcing `organization_id` scoping and PostgreSQL RLS session context (`app.current_org_id`).
- No local SQLite file is created or required, and if Postgres is unreachable the server fails honestly with HTTP `503 DATABASE_UNREACHABLE` instead of falling back to `/tmp`.
- All 8 operational route modules (`operations`, `facilities`, `incidents`, `inventory`, `clients`, `outreach`, `hmis`, and `portal`) run on shared PostgreSQL when `DATABASE_URL` is set, while preserving full SQLite support for local development and tests when `DATABASE_URL` is unset.

Apply versioned Drizzle migrations (`drizzle/0000`–`0005`) before deploying against a Postgres database using the **migration / owner role** (e.g. Supabase `postgres`):

```bash
DATABASE_URL="postgresql://postgres.<ref>:<password>@<pooler-or-direct-host>:5432/postgres?sslmode=require" npm run db:migrate
```

Optional one-time idempotent repair CLI for any organization missing an `org_admin` membership (automatically targets Postgres when `DATABASE_URL` is set; run with the **migration / owner role** so it can scan across organizations):

```bash
DATABASE_URL="postgresql://postgres.<ref>:<password>@<pooler-or-direct-host>:5432/postgres?sslmode=require" npx tsx server/db/repair-org-admins.ts --dry-run
DATABASE_URL="postgresql://postgres.<ref>:<password>@<pooler-or-direct-host>:5432/postgres?sslmode=require" npx tsx server/db/repair-org-admins.ts --apply
```

#### Provisioning a Dedicated Runtime App Role (`NOSUPERUSER NOBYPASSRLS`)

Never run production application traffic as the `postgres` owner/superuser role (which bypasses RLS). Before pointing Vercel at a Supabase Postgres project, run the following SQL once as the migration/owner (`postgres`) role to create a least-privilege application role whose queries are strictly governed by PostgreSQL RLS:

```sql
-- 1. Create a non-superuser role that CANNOT bypass Row-Level Security.
--    Replace <STRONG_GENERATED_PASSWORD> with a high-entropy secret stored in your secret manager.
CREATE ROLE actionos_app LOGIN PASSWORD '<STRONG_GENERATED_PASSWORD>' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;

-- 2. Grant schema usage and DML privileges on existing tables/sequences in public.
GRANT USAGE ON SCHEMA public TO actionos_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO actionos_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO actionos_app;

-- 3. Ensure future migrations created by the owner role remain accessible to actionos_app.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO actionos_app;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO actionos_app;
```

Then configure `DATABASE_URL` in **Vercel → Project Settings → Environment Variables** to the **Supabase Supavisor pooler URI** (IPv4-compatible session `:5432` or transaction `:6543` pooler) using `actionos_app.<project-ref>` and its password:

```text
postgresql://actionos_app.<project-ref>:<password>@<region-pooler-host>:6543/postgres?sslmode=require
```

Keep `npm run db:migrate` and `server/db/repair-org-admins.ts` on the migration/owner (`postgres`) role.

### 4. Run Locally

```bash
npm run dev
```

---

## Available Scripts (`package.json`)

| Script | Command | Purpose |
|---|---|---|
| `npm run dev` | `tsx server.ts` | Start the Express + Vite development server |
| `npm run build` | `npm run build:client && npm run build:server` | Build frontend (`dist/`) and compiled server (`dist-server/`) |
| `npm run preview` | `vite preview` | Preview the built frontend bundle locally |
| `npm run clean` | `rm -rf dist dist-server` | Remove build artifacts |
| `npm run lint` | `tsc --noEmit && eslint .` | Run TypeScript typechecking and ESLint |
| `npm test` | `vitest run` | Run the automated test suite |
| `npm run db:migrate` | `tsx server/db/migrate.ts` | Apply versioned Drizzle migrations in `drizzle/` to `DATABASE_URL` |
| `npm run db:generate` | `drizzle-kit generate` | Generate a new Drizzle SQL migration from `server/db/schema.ts` |
| `npm start` | `NODE_ENV=production node dist-server/server.js` | Start the compiled production Express server |

---

## Current Feature Status (Honest Snapshot)

Status terms follow [`MASTER_PLAN.md` §2](./MASTER_PLAN.md):

- **Authentication & Role Routing:** Partial — Clerk UI integration exists; verified server-side JWT checks and multi-tenant RBAC are scheduled for Wave 1 (`WS-1B`).
- **Inventory & Facilities:** Partial — QR scan, stock UI, rooms, and maintenance endpoints exist; atomic stock transactions, facility scoping, and bed-level occupancy fixes are scheduled for Wave 2 (`WS-2A`, `WS-2B`).
- **Action Assistant (`ActionButton`):** Partial — Text submission calls `POST /api/action`; Voice dictation and Photo capture are explicitly disabled as `"Coming soon (prototype)"` until real capture and human-in-the-loop confirmation (`DEC-08`) are implemented.
- **Incident Swipe (`SOSSwipe`):** Prototype (non-emergency only) — Logs an incident record only with clear non-emergency warnings and is excluded from `/client`. Verified staff delivery and acknowledgment are scheduled for Wave 2 (`WS-2D`).
- **Resident Portal (`/client`):** Prototype / Demo View — Self-service submissions are disabled and badged as demo-only until real restricted resident APIs land in Wave 3 (`WS-3B`).
- **Unified Staff Workspace (`/dashboard`):** Planned for Wave 3 (`WS-3A`, `DEC-02`) — Composable widget registry, per-user admin grants, and drag-and-drop layout persistence (Compose → Grants → Customize).
- **Grants, Compliance Exports & Audit Viewer:** Prototype / Planned — Clearly labeled as coming soon where backend workflows are not yet implemented.

---

## Project Structure

```text
├── src/
│   ├── components/         # Shared React components (ActionButton, SOSSwipe, UserNav, etc.)
│   ├── contexts/           # AuthContext
│   ├── pages/              # LandingPage, Dashboard, AdminPanel, ClientPortal, HR, CaseManager, Outreach
│   ├── App.tsx             # Route definitions & staff-only overlay scoping
│   └── main.tsx            # Entry point (requires VITE_CLERK_PUBLISHABLE_KEY)
├── docs/
│   ├── archive/            # Archived legacy plans (plan.md, production_plan.md)
│   └── compliance/         # Non-legal HIPAA planning & illustrative technical references
├── server.ts               # Express API server (modularization scheduled in Wave 1)
├── MASTER_PLAN.md          # Authoritative architecture, roadmap & Decision Log
├── PROGRESS.md             # Living verification & backlog tracker
├── lessons.md              # Engineering lessons learned
└── .env.example            # Environment variable template
```

---

## Deployment Target

Production deployment is **not** configured for Docker or Vercel serverless (`INFRA-01`). Per `DEC-05`, the approved production architecture is **Supabase PostgreSQL + Drizzle ORM** paired with a **persistent Node host** for the Express server, to be delivered with repeatable migrations and backup/restore tests in Wave 1–2.

---

## License

MIT
