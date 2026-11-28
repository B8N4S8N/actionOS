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
- **Backend:** Express.js (`server.ts`, refactoring into modular services in Wave 1)
- **Database:** Local SQLite (`better-sqlite3`) for local development/prototyping today; migrating to **Supabase PostgreSQL + Drizzle ORM** on a **persistent Node host** in Wave 1 (`DEC-05`)
- **Authentication:** Clerk (`@clerk/clerk-react` + `@clerk/express`, server-side JWT verification enforced in Wave 1 per `DEC-04`)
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

# Optional: Production Postgres connection (Wave 1+)
# DATABASE_URL=postgresql://user:pass@host/db

# Optional: Encryption key (Wave 1+/2+)
# ENCRYPTION_KEY=your-secret-key
```

> If `VITE_CLERK_PUBLISHABLE_KEY` is missing, the frontend renders an explicit configuration error screen rather than falling back to a hardcoded key.

### 3. Run Locally

```bash
npm run dev
```

---

## Available Scripts (`package.json`)

| Script | Command | Purpose |
|---|---|---|
| `npm run dev` | `tsx server.ts` | Start the Express + Vite development server |
| `npm run build` | `vite build` | Build the frontend bundle into `dist/` |
| `npm run preview` | `vite preview` | Preview the built frontend bundle locally |
| `npm run clean` | `rm -rf dist` | Remove frontend build artifacts |
| `npm run lint` | `tsc --noEmit` | Run TypeScript typechecking |
| `npm start` | `node server.ts` | Start server entrypoint (production build/start pipeline is being hardened in Wave 0 `WS-0B` & Wave 1 `WS-1A`) |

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
