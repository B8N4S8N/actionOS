import path from "path";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { fileURLToPath } from "url";
import { resolveProjectRoot } from "../config/env.js";
import { createPostgresPool } from "./postgres.js";
import { schema } from "./schema.js";

const __filename = fileURLToPath(import.meta.url);

export async function runMigrations(databaseUrl = process.env.DATABASE_URL): Promise<void> {
  const url = databaseUrl?.trim();
  if (!url) {
    throw new Error(
      "DATABASE_URL is required to run PostgreSQL Drizzle migrations."
    );
  }

  const migrationsFolder = path.join(resolveProjectRoot(), "drizzle");
  const pool = createPostgresPool(url, { max: 1 });

  try {
    const db = drizzle(pool, { schema });
    await migrate(db, { migrationsFolder });
  } finally {
    await pool.end();
  }
}

const isDirectRun = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  return path.resolve(entry) === path.resolve(__filename);
})();

if (isDirectRun) {
  runMigrations()
    .then(() => {
      console.log("PostgreSQL migrations applied successfully.");
    })
    .catch((error) => {
      console.error("Migration failed:", error);
      process.exit(1);
    });
}
