import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { ZodType } from "zod";

export interface ValidationSchemas {
  params?: ZodType;
  query?: ZodType;
  body?: ZodType;
}

export interface ValidationIssueDetail {
  location: "params" | "query" | "body";
  path: string;
  message: string;
  code: string;
}

/**
 * Centralized Zod validation middleware returning structured `400 VALIDATION_ERROR`
 * responses with field-level details.
 */
export function validate(schemas: ValidationSchemas): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const details: ValidationIssueDetail[] = [];

    if (schemas.params) {
      const result = schemas.params.safeParse(req.params);
      if (!result.success) {
        for (const issue of result.error.issues) {
          details.push({
            location: "params",
            path: issue.path.map(String).join(".") || "params",
            message: issue.message,
            code: issue.code,
          });
        }
      } else {
        req.params = result.data as Request["params"];
      }
    }

    if (schemas.query) {
      const result = schemas.query.safeParse(req.query);
      if (!result.success) {
        for (const issue of result.error.issues) {
          details.push({
            location: "query",
            path: issue.path.map(String).join(".") || "query",
            message: issue.message,
            code: issue.code,
          });
        }
      } else {
        res.locals.validatedQuery = result.data;
      }
    }

    if (schemas.body) {
      const result = schemas.body.safeParse(req.body);
      if (!result.success) {
        for (const issue of result.error.issues) {
          details.push({
            location: "body",
            path: issue.path.map(String).join(".") || "body",
            message: issue.message,
            code: issue.code,
          });
        }
      } else {
        req.body = result.data;
      }
    }

    if (details.length > 0) {
      return res.status(400).json({
        error: "Validation failed",
        code: "VALIDATION_ERROR",
        details,
      });
    }

    return next();
  };
}
