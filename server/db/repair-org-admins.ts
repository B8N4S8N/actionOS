import "dotenv/config";
import { closePostgresPool, getPostgresDb, verifyPostgresConnection } from "./postgres.js";
import { initDatabase } from "./sqlite.js";
import { createTenantStore } from "./tenant-store.js";
import {
  repairOrphanedOrgAdmins,
  repairOrphanedOrgAdminsWithStore,
} from "../services/org-admin-repair.js";

/**
 * Idempotent CLI utility to inspect or repair organizations that have no active
 * admin (`org_admin`, `admin`, or `super_admin`) membership.
 *
 * Automatically targets Postgres when `DATABASE_URL` is configured (unless `--db`
 * is explicitly passed for a local SQLite database file).
 *
 * Usage:
 *   npx tsx server/db/repair-org-admins.ts                  # Dry-run preview (default, read-only)
 *   npx tsx server/db/repair-org-admins.ts --apply          # Apply repairs safely
 *   npx tsx server/db/repair-org-admins.ts --db /path/to.db --apply
 */
function parseArgs(argv: string[]): {
  apply: boolean;
  includeDefaultOrg: boolean;
  dbPath?: string;
} {
  let apply = false;
  let includeDefaultOrg = false;
  let dbPath: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--apply") {
      apply = true;
    } else if (arg === "--dry-run") {
      apply = false;
    } else if (arg === "--include-default-org") {
      includeDefaultOrg = true;
    } else if (arg === "--db" && argv[i + 1]) {
      dbPath = argv[i + 1];
      i += 1;
    }
  }

  return { apply, includeDefaultOrg, dbPath };
}

async function main(): Promise<void> {
  const { apply, includeDefaultOrg, dbPath } = parseArgs(process.argv.slice(2));
  const databaseUrl = process.env.DATABASE_URL?.trim();

  if (!dbPath && databaseUrl) {
    const pgDb = getPostgresDb(databaseUrl);
    if (!pgDb) {
      throw new Error("DATABASE_URL is configured but Postgres client could not be initialized.");
    }
    try {
      await verifyPostgresConnection(pgDb);
      const store = createTenantStore({ postgresDb: pgDb });
      const result = await repairOrphanedOrgAdminsWithStore(store, {
        dryRun: !apply,
        includeDefaultOrg,
      });
      console.log(JSON.stringify({ backend: "postgres", ...result }, null, 2));
    } finally {
      await closePostgresPool();
    }
    return;
  }

  const db = initDatabase({ dbPath, seedDefaults: false });

  try {
    const result = repairOrphanedOrgAdmins(db, {
      dryRun: !apply,
      includeDefaultOrg,
    });
    console.log(JSON.stringify({ backend: "sqlite", ...result }, null, 2));
  } finally {
    db.close();
  }
}

main().catch((error) => {
  console.error("[repair-org-admins] Failed:", error);
  process.exit(1);
});
