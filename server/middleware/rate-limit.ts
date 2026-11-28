import type { RequestHandler } from "express";
import rateLimit from "express-rate-limit";
import { getServerConfig } from "../config/env.js";

export interface RateLimitOptions {
  enabled?: boolean;
  windowMs?: number;
  apiMax?: number;
  authMax?: number;
  aiMax?: number;
}

export interface RateLimiters {
  apiRateLimiter: RequestHandler;
  authRateLimiter: RequestHandler;
  aiRateLimiter: RequestHandler;
}

const noopLimiter: RequestHandler = (_req, _res, next) => next();

function buildLimiter(max: number, windowMs: number, scope: string): RequestHandler {
  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req) =>
      req.path === "/health" ||
      req.path === "/api/health" ||
      req.originalUrl.split("?")[0] === "/api/health",
    handler: (_req, res) => {
      res.status(429).json({
        error: "Too many requests. Please try again later.",
        code: "RATE_LIMIT_EXCEEDED",
        scope,
      });
    },
  });
}

export function createRateLimiters(options: RateLimitOptions = {}): RateLimiters {
  const config = getServerConfig();
  const enabled =
    options.enabled ??
    (!config.isTest || process.env.ENABLE_RATE_LIMIT_IN_TEST === "true");

  if (!enabled) {
    return {
      apiRateLimiter: noopLimiter,
      authRateLimiter: noopLimiter,
      aiRateLimiter: noopLimiter,
    };
  }

  const windowMs = options.windowMs ?? 15 * 60 * 1000;

  return {
    apiRateLimiter: buildLimiter(options.apiMax ?? 300, windowMs, "api"),
    authRateLimiter: buildLimiter(options.authMax ?? 30, windowMs, "auth"),
    aiRateLimiter: buildLimiter(options.aiMax ?? 20, windowMs, "ai"),
  };
}
