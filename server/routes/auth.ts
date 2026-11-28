import type Database from "better-sqlite3";
import { Router } from "express";
import { getServerConfig } from "../config/env.js";

interface UserAccessSummaryRow {
  user_id: string;
  site_id: string;
  role_id: string;
  role_name: string;
}

export function createAuthRouter(db: Database.Database): Router {
  const router = Router();

  // Sync user from Clerk to local DB (WS-1B will replace with verified Clerk JWT middleware)
  router.post("/api/auth/sync", (req, res) => {
    try {
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const id = typeof body.id === "string" ? body.id.trim() : "";
      const rawEmail = typeof body.email === "string" ? body.email.trim() : "";
      const normalizedEmail = rawEmail.toLowerCase();
      const firstName =
        typeof body.firstName === "string" && body.firstName.trim()
          ? body.firstName.trim()
          : null;
      const lastName =
        typeof body.lastName === "string" && body.lastName.trim()
          ? body.lastName.trim()
          : null;

      if (!id || !normalizedEmail) {
        return res
          .status(400)
          .json({ error: "Missing user data", code: "MISSING_USER_DATA" });
      }

      const bootstrapAdmins = getServerConfig().bootstrapAdminEmails;
      const isBootstrapAdmin = bootstrapAdmins.includes(normalizedEmail);

      let user = db
        .prepare("SELECT * FROM Users WHERE LOWER(email) = ?")
        .get(normalizedEmail) as any;
      if (!user) {
        user = db.prepare("SELECT * FROM Users WHERE id = ?").get(id) as any;
      }

      if (!user) {
        if (isBootstrapAdmin) {
          db.prepare(
            "INSERT INTO Users (id, email, firstName, lastName, status) VALUES (?, ?, ?, ?, ?)"
          ).run(id, normalizedEmail, firstName, lastName, "Active");
          db.prepare(
            "INSERT OR IGNORE INTO User_Access (user_id, role_id, location_id) VALUES (?, ?, ?)"
          ).run(id, "admin", "loc1");
          user = {
            id,
            email: normalizedEmail,
            firstName,
            lastName,
            status: "Active",
          };
        } else {
          return res.status(403).json({
            error:
              "Your account is not authorized for this workspace yet. Please contact an administrator to request access, or sign out to try a different account.",
            code: "ACCESS_NOT_PROVISIONED",
          });
        }
      } else {
        if (user.status === "Disabled") {
          return res.status(403).json({
            error: "This account has been disabled. Please contact your administrator.",
            code: "ACCOUNT_DISABLED",
          });
        }

        if (String(user.id).includes("placeholder")) {
          try {
            const replacePlaceholder = db.transaction(() => {
              const existingAccess = db
                .prepare("SELECT role_id, location_id FROM User_Access WHERE user_id = ?")
                .all(user.id) as Array<{ role_id: string; location_id: string }>;
              db.prepare("DELETE FROM User_Access WHERE user_id = ?").run(user.id);
              db.prepare("DELETE FROM Users WHERE id = ?").run(user.id);
              db.prepare(
                "INSERT INTO Users (id, email, firstName, lastName, status) VALUES (?, ?, ?, ?, ?)"
              ).run(id, normalizedEmail, firstName, lastName, "Active");
              const insertAccess = db.prepare(
                "INSERT OR IGNORE INTO User_Access (user_id, role_id, location_id) VALUES (?, ?, ?)"
              );
              if (existingAccess.length > 0) {
                for (const row of existingAccess) {
                  insertAccess.run(id, row.role_id, row.location_id);
                }
              } else if (isBootstrapAdmin) {
                insertAccess.run(id, "admin", "loc1");
              }
            });
            replacePlaceholder();
            user = {
              ...user,
              id,
              email: normalizedEmail,
              firstName,
              lastName,
              status: "Active",
            };
          } catch (e) {
            console.error("[Sync] Error recreating placeholder user:", e);
          }
        }

        if (isBootstrapAdmin) {
          const hasAdmin = db
            .prepare(
              "SELECT COUNT(*) as count FROM User_Access WHERE user_id = ? AND role_id = 'admin'"
            )
            .get(user.id) as { count: number };
          if (hasAdmin.count === 0) {
            try {
              db.prepare(
                "INSERT OR IGNORE INTO User_Access (user_id, role_id, location_id) VALUES (?, ?, ?)"
              ).run(user.id, "admin", "loc1");
            } catch (e) {
              console.error("[Sync] Error granting admin access:", e);
            }
          }
        }
      }

      const access = db
        .prepare(
          `
        SELECT r.id as role_id, r.name as role_name, l.id as location_id, l.name as location_name
        FROM User_Access ua
        JOIN Roles r ON ua.role_id = r.id
        JOIN Locations l ON ua.location_id = l.id
        WHERE ua.user_id = ?
      `
        )
        .all(user.id) as any[];

      if (isBootstrapAdmin && !access.find((a) => a.role_id === "admin")) {
        const defaultLoc = db
          .prepare("SELECT id, name FROM Locations LIMIT 1")
          .get() as { id: string; name: string } | undefined;
        access.push({
          role_id: "admin",
          role_name: "Super Admin",
          location_id: defaultLoc?.id ?? "loc1",
          location_name: defaultLoc?.name ?? "Primary Facility",
        });
      }

      res.json({ ...user, access });
    } catch (error: any) {
      console.error("[Sync] Critical error:", error);
      res.status(500).json({
        error: "Internal server error during synchronization",
        code: "SYNC_ERROR",
        details: error instanceof Error ? error.message : String(error),
      });
    }
  });

  // Get user data for auth context
  router.get("/api/auth/user-data", (req, res) => {
    try {
      const clerkId =
        typeof req.query.clerk_id === "string" ? req.query.clerk_id : undefined;

      if (!clerkId) {
        return res.status(400).json({ error: "clerk_id is required" });
      }

      const userData = db
        .prepare(
          `
        SELECT
          ua.user_id,
          ua.location_id as site_id,
          ua.role_id,
          r.name as role_name
        FROM User_Access ua
        JOIN Roles r ON ua.role_id = r.id
        WHERE ua.user_id = ?
        LIMIT 1
      `
        )
        .get(clerkId) as UserAccessSummaryRow | undefined;

      if (!userData) {
        return res.status(404).json({ error: "User not found" });
      }

      res.json({
        user_id: userData.user_id,
        site_id: userData.site_id,
        role_id: userData.role_id,
        role: userData.role_name,
      });
    } catch (error) {
      console.error("GET /api/auth/user-data error:", error);
      res.status(500).json({ error: "Failed to fetch user data" });
    }
  });

  return router;
}
