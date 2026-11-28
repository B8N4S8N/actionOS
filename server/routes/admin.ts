import crypto from "crypto";
import type Database from "better-sqlite3";
import { Router } from "express";
import { extractRequestAuditContext } from "../middleware/request-context.js";
import type { AuditService } from "../services/audit.js";

export function createAdminRouter(db: Database.Database, auditService: AuditService): Router {
  const router = Router();

  router.get("/api/admin/users", (_req, res) => {
    const users = db
      .prepare(
        `
      SELECT u.*, ua.role_id, ua.location_id, r.name as role_name, l.name as location_name
      FROM Users u
      LEFT JOIN User_Access ua ON u.id = ua.user_id
      LEFT JOIN Roles r ON ua.role_id = r.id
      LEFT JOIN Locations l ON ua.location_id = l.id
    `
      )
      .all();
    res.json(users);
  });

  router.put("/api/admin/users/:id", async (req, res) => {
    const { role_id, location_id, status } = req.body;
    const { id } = req.params;
    const auditCtx = extractRequestAuditContext(req);

    try {
      db.transaction(() => {
        if (status) {
          db.prepare("UPDATE Users SET status = ? WHERE id = ?").run(status, id);
        }
        if (role_id && location_id) {
          const hasAccess = db
            .prepare("SELECT COUNT(*) as count FROM User_Access WHERE user_id = ?")
            .get(id) as { count: number };
          if (hasAccess.count > 0) {
            db.prepare(
              "UPDATE User_Access SET role_id = ?, location_id = ? WHERE user_id = ?"
            ).run(role_id, location_id, id);
          } else {
            db.prepare(
              "INSERT INTO User_Access (user_id, role_id, location_id) VALUES (?, ?, ?)"
            ).run(id, role_id, location_id);
          }
        }
      })();

      await auditService.record({
        actorId: auditCtx.actorId ?? "system",
        organizationId: auditCtx.organizationId,
        facilityId: location_id ?? auditCtx.facilityId,
        resourceType: "user",
        resourceId: id,
        action: "USER_UPDATED_BY_ADMIN",
        ipAddress: auditCtx.ipAddress,
        userAgent: auditCtx.userAgent,
        metadata: { role_id: role_id ?? null, location_id: location_id ?? null, status: status ?? null },
      });

      res.json({ success: true });
    } catch (e) {
      console.error(e);
      res.status(500).json({ error: "Failed to update user" });
    }
  });

  router.post("/api/admin/users", async (req, res) => {
    const { email, firstName, lastName, role_id, location_id } = req.body;
    if (!email) {
      return res.status(400).json({ error: "email is required" });
    }

    const id = crypto.randomUUID();
    const auditCtx = extractRequestAuditContext(req);

    try {
      db.transaction(() => {
        db.prepare(
          "INSERT INTO Users (id, email, firstName, lastName, status) VALUES (?, ?, ?, ?, ?)"
        ).run(id, email, firstName ?? null, lastName ?? null, "Active");

        if (role_id && location_id) {
          db.prepare(
            "INSERT INTO User_Access (user_id, role_id, location_id) VALUES (?, ?, ?)"
          ).run(id, role_id, location_id);
        }
      })();

      await auditService.record({
        actorId: auditCtx.actorId ?? id,
        organizationId: auditCtx.organizationId,
        facilityId: location_id ?? auditCtx.facilityId,
        resourceType: "user",
        resourceId: id,
        action: "USER_CREATED_BY_ADMIN",
        ipAddress: auditCtx.ipAddress,
        userAgent: auditCtx.userAgent,
        metadata: { email, role_id: role_id ?? null, location_id: location_id ?? null },
      });

      res.json({ success: true, id });
    } catch (error) {
      console.error("POST /api/admin/users error:", error);
      res.status(500).json({ error: "Failed to create user" });
    }
  });

  router.get("/api/admin/locations", (_req, res) => {
    const locations = db.prepare("SELECT * FROM Locations").all();
    res.json(locations);
  });

  router.post("/api/admin/locations", async (req, res) => {
    const { name, address, type } = req.body;
    if (!name) {
      return res.status(400).json({ error: "name is required" });
    }

    const id = crypto.randomUUID();
    const auditCtx = extractRequestAuditContext(req);

    try {
      db.prepare("INSERT INTO Locations (id, name, address, type) VALUES (?, ?, ?, ?)").run(
        id,
        name,
        address ?? null,
        type ?? null
      );

      await auditService.record({
        actorId: auditCtx.actorId ?? "system",
        organizationId: auditCtx.organizationId,
        facilityId: id,
        resourceType: "facility",
        resourceId: id,
        action: "LOCATION_CREATED",
        ipAddress: auditCtx.ipAddress,
        userAgent: auditCtx.userAgent,
        metadata: { name, address: address ?? null, type: type ?? null },
      });

      res.json({ success: true, id });
    } catch (error) {
      console.error("POST /api/admin/locations error:", error);
      res.status(500).json({ error: "Failed to create location" });
    }
  });

  router.get("/api/admin/audit-logs", async (req, res) => {
    try {
      const resourceType =
        typeof req.query.resource_type === "string" ? req.query.resource_type : undefined;
      const action = typeof req.query.action === "string" ? req.query.action : undefined;
      const limit = req.query.limit ? Number(req.query.limit) : 100;

      const logs = await auditService.list({ resourceType, action, limit });
      res.json({ logs });
    } catch (error) {
      console.error("GET /api/admin/audit-logs error:", error);
      res.status(500).json({ error: "Failed to fetch audit logs" });
    }
  });

  return router;
}
