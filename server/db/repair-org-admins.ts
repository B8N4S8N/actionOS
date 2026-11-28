import "dotenv/config";
import { initDatabase } from "./sqlite.js";
import { repairOrphanedOrgAdmins } from "../services/org-admin-repair.js";

/**
 * Idempotent CLI utility to inspect or repair organizations that have no active
 * admin (`org_admin`, `admin`, or `super_admin`) membership.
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

function main(): void {
  const { apply, includeDefaultOrg, dbPath } = parseArgs(process.argv.slice(2));
  const db = initDatabase({ dbPath, seedDefaults: false });

  try {
    const result = repairOrphanedOrgAdmins(db, {
      dryRun: !apply,
      includeDefaultOrg,
    });
    console.log(JSON.stringify(result, null, 2));
  } finally {
    db.close();
  }
}

main();
