import crypto from "crypto";
import type Database from "better-sqlite3";

const CIPHER_ALGORITHM = "aes-256-gcm";
const ENVELOPE_VERSION = "v1";
const IV_LENGTH_BYTES = 12;
const AUTH_TAG_LENGTH_BYTES = 16;
const KEY_LENGTH_BYTES = 32;

const DEV_TEST_FALLBACK_KEY = crypto
  .createHash("sha256")
  .update("actionos-dev-test-phi-key-v1-do-not-use-in-production")
  .digest();

export type PhiCryptoErrorCode =
  | "PHI_KEY_MISSING"
  | "INVALID_ENCRYPTION_KEY"
  | "PHI_DECRYPT_FAILED"
  | "PHI_ENCRYPT_FAILED";

export class PhiCryptoError extends Error {
  readonly code: PhiCryptoErrorCode;
  readonly status: number;

  constructor(message: string, code: PhiCryptoErrorCode, status = 500) {
    super(message);
    this.name = "PhiCryptoError";
    this.code = code;
    this.status = status;
  }
}

export interface CryptoOptions {
  /** Explicit 32-byte key buffer or hex/base64 string override (primarily for tests). */
  key?: Buffer | string;
  /** Override NODE_ENV check for testing production fail-closed behavior. */
  nodeEnv?: string;
  /** When true, refuse dev/test fallback key even outside production. */
  requireConfiguredKey?: boolean;
}

function parseKeyMaterial(raw: string): Buffer {
  const trimmed = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, "hex");
  }

  // Validate strict base64 decoding to exactly 32 bytes
  if (/^[A-Za-z0-9+/=]+$/.test(trimmed) && trimmed.length % 4 === 0) {
    const decoded = Buffer.from(trimmed, "base64");
    if (decoded.length === KEY_LENGTH_BYTES) {
      return decoded;
    }
  }

  throw new PhiCryptoError(
    "PHI_ENCRYPTION_KEY must be a 32-byte value encoded as 64 hex characters or 44-character base64.",
    "INVALID_ENCRYPTION_KEY",
    500
  );
}

/**
 * Resolves the active 32-byte AES-256-GCM encryption key.
 * Fails closed in production if `PHI_ENCRYPTION_KEY` is missing or invalid.
 * Falls back to a deterministic key only in explicit development/test modes.
 */
export function resolveEncryptionKey(options: CryptoOptions = {}): Buffer {
  if (options.key !== undefined) {
    if (Buffer.isBuffer(options.key)) {
      if (options.key.length !== KEY_LENGTH_BYTES) {
        throw new PhiCryptoError(
          `Encryption key buffer must be exactly ${KEY_LENGTH_BYTES} bytes.`,
          "INVALID_ENCRYPTION_KEY",
          500
        );
      }
      return options.key;
    }
    return parseKeyMaterial(options.key);
  }

  const rawEnvKey =
    process.env.PHI_ENCRYPTION_KEY?.trim() || process.env.ENCRYPTION_KEY?.trim() || "";

  if (rawEnvKey) {
    return parseKeyMaterial(rawEnvKey);
  }

  const env = (options.nodeEnv ?? process.env.NODE_ENV ?? "development").toLowerCase();
  const isDevOrTest = env === "development" || env === "test";

  if (options.requireConfiguredKey || !isDevOrTest) {
    throw new PhiCryptoError(
      "PHI_ENCRYPTION_KEY is not configured. Field-level encryption fails closed outside development/test.",
      "PHI_KEY_MISSING",
      503
    );
  }

  return DEV_TEST_FALLBACK_KEY;
}

export function isEncryptionKeyConfigured(): boolean {
  const rawEnvKey =
    process.env.PHI_ENCRYPTION_KEY?.trim() || process.env.ENCRYPTION_KEY?.trim() || "";
  if (!rawEnvKey) return false;
  try {
    parseKeyMaterial(rawEnvKey);
    return true;
  } catch {
    return false;
  }
}

export function isEncryptedEnvelope(value: unknown): value is string {
  if (typeof value !== "string") return false;
  return value.startsWith(`${ENVELOPE_VERSION}:`) && value.split(":").length === 4;
}

/**
 * Encrypts a plaintext string using authenticated AES-256-GCM with a fresh
 * 12-byte random IV per call and returns a versioned envelope:
 * `v1:<iv_base64>:<tag_base64>:<ciphertext_base64>`.
 */
export function encryptField(plaintext: string, options: CryptoOptions = {}): string {
  const key = resolveEncryptionKey(options);
  const iv = crypto.randomBytes(IV_LENGTH_BYTES);
  const cipher = crypto.createCipheriv(CIPHER_ALGORITHM, key, iv, {
    authTagLength: AUTH_TAG_LENGTH_BYTES,
  });

  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return [
    ENVELOPE_VERSION,
    iv.toString("base64"),
    authTag.toString("base64"),
    encrypted.toString("base64"),
  ].join(":");
}

/**
 * Decrypts a versioned AES-256-GCM envelope (`v1:<iv>:<tag>:<ciphertext>`).
 * Strictly verifies authentication tag integrity and throws `PhiCryptoError`
 * on any malformed envelope, wrong key, or tampered IV/tag/ciphertext.
 */
export function decryptField(envelope: string, options: CryptoOptions = {}): string {
  if (typeof envelope !== "string") {
    throw new PhiCryptoError("Ciphertext envelope must be a string.", "PHI_DECRYPT_FAILED", 500);
  }

  const parts = envelope.split(":");
  if (parts.length !== 4 || parts[0] !== ENVELOPE_VERSION) {
    throw new PhiCryptoError(
      "Invalid ciphertext envelope format or unsupported version.",
      "PHI_DECRYPT_FAILED",
      500
    );
  }

  const [, ivB64, tagB64, ctB64] = parts;
  const iv = Buffer.from(ivB64, "base64");
  const authTag = Buffer.from(tagB64, "base64");
  const ciphertext = Buffer.from(ctB64, "base64");

  if (iv.length !== IV_LENGTH_BYTES || authTag.length !== AUTH_TAG_LENGTH_BYTES) {
    throw new PhiCryptoError(
      "Malformed AES-256-GCM envelope parameters.",
      "PHI_DECRYPT_FAILED",
      500
    );
  }

  const key = resolveEncryptionKey(options);
  try {
    const decipher = crypto.createDecipheriv(CIPHER_ALGORITHM, key, iv, {
      authTagLength: AUTH_TAG_LENGTH_BYTES,
    });
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decrypted.toString("utf8");
  } catch (err) {
    if (err instanceof PhiCryptoError) throw err;
    throw new PhiCryptoError(
      "Failed to decrypt or authenticate protected field (ciphertext may be tampered or key mismatched).",
      "PHI_DECRYPT_FAILED",
      500
    );
  }
}

export function encryptNullable(
  value: string | null | undefined,
  options: CryptoOptions = {}
): string | null {
  if (value === null || value === undefined || value === "") {
    return null;
  }
  return encryptField(value, options);
}

export interface LegacyDecryptOptions extends CryptoOptions {
  /**
   * For pre-WS-2C `HMIS_Records.client_name_hash` rows that stored reversible
   * base64(client_name), decode legacy base64 safely when not a `v1:` envelope.
   */
  decodeLegacyBase64?: boolean;
}

function tryDecodeLegacyBase64(value: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length % 4 !== 0 || !/^[A-Za-z0-9+/=]+$/.test(trimmed)) {
    return value;
  }
  try {
    const decoded = Buffer.from(trimmed, "base64").toString("utf8");
    const reencoded = Buffer.from(decoded, "utf8").toString("base64");
    if (reencoded === trimmed && /^[\x20-\x7E\u00A0-\uFFFF]+$/.test(decoded)) {
      return decoded;
    }
  } catch {
    // Fall through to raw legacy value
  }
  return value;
}

/**
 * Backward-compatible reader for fields migrated from legacy plaintext/base64
 * to AES-256-GCM. Any `v1:` envelope is decrypted strictly (tampering throws);
 * pre-migration legacy values pass through cleanly.
 */
export function decryptLegacyCompatible(
  value: string | null | undefined,
  options: LegacyDecryptOptions = {}
): { plaintext: string | null; wasLegacy: boolean } {
  if (value === null || value === undefined || value === "") {
    return { plaintext: null, wasLegacy: false };
  }

  if (value.startsWith(`${ENVELOPE_VERSION}:`)) {
    return {
      plaintext: decryptField(value, options),
      wasLegacy: false,
    };
  }

  if (options.decodeLegacyBase64) {
    return {
      plaintext: tryDecodeLegacyBase64(value),
      wasLegacy: true,
    };
  }

  return { plaintext: value, wasLegacy: true };
}

// ============================================================================
// Non-PHI Operational Pilot Gate (DEC-06)
// ============================================================================

export const PHI_DISABLED_MESSAGE =
  "PHI processing is disabled for this non-PHI operational pilot (DEC-06). Enabling resident Protected Health Information requires field-level AES-256-GCM encryption, append-only audit logging, legal applicability review, and executed vendor Business Associate Agreements (BAAs).";

export interface PhiGateStatus {
  phiEnabled: boolean;
  envFlagEnabled: boolean;
  orgSettingEnabled: boolean;
  encryptionKeyConfigured: boolean;
  mode: "phi_enabled" | "non_phi_pilot";
  message: string;
}

function parseOrgSettings(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/**
 * Evaluates whether PHI processing is enabled for a given organization.
 * Defaults to `false` for the non-PHI operational pilot per DEC-06.
 *
 * Enabled when `PHI_BAA_ENABLED=true` (or `PHI_ENABLED=true`), OR when the
 * organization's `settings_json.phi_baa_enabled === true` (unless explicitly
 * forced off by `PHI_BAA_ENABLED=false`).
 */
export function getPhiGateStatus(
  db?: Database.Database | null,
  organizationId?: string | null
): PhiGateStatus {
  const rawEnv =
    process.env.PHI_BAA_ENABLED?.trim().toLowerCase() ??
    process.env.PHI_ENABLED?.trim().toLowerCase() ??
    "";

  const envExplicitlyFalse = rawEnv === "false" || rawEnv === "0";
  const envFlagEnabled = rawEnv === "true" || rawEnv === "1";

  let orgSettingEnabled = false;
  if (db && organizationId && !envExplicitlyFalse) {
    try {
      const row = db
        .prepare("SELECT settings_json FROM Organizations WHERE id = ?")
        .get(organizationId) as { settings_json?: string | null } | undefined;
      const settings = parseOrgSettings(row?.settings_json);
      orgSettingEnabled =
        settings.phi_baa_enabled === true || settings.phi_enabled === true;
    } catch {
      orgSettingEnabled = false;
    }
  }

  const encryptionKeyConfigured = isEncryptionKeyConfigured();
  const isProd = (process.env.NODE_ENV ?? "development").toLowerCase() === "production";
  const requestedEnabled = !envExplicitlyFalse && (envFlagEnabled || orgSettingEnabled);

  // In production, fail closed if PHI is toggled on without a valid PHI_ENCRYPTION_KEY
  const phiEnabled = requestedEnabled && (!isProd || encryptionKeyConfigured);

  return {
    phiEnabled,
    envFlagEnabled,
    orgSettingEnabled,
    encryptionKeyConfigured,
    mode: phiEnabled ? "phi_enabled" : "non_phi_pilot",
    message: phiEnabled
      ? "PHI processing is enabled with AES-256-GCM field encryption and audit logging."
      : requestedEnabled && isProd && !encryptionKeyConfigured
        ? "PHI processing is blocked: PHI_ENCRYPTION_KEY must be configured in production before enabling PHI."
        : PHI_DISABLED_MESSAGE,
  };
}

export function isPhiEnabled(
  db?: Database.Database | null,
  organizationId?: string | null
): boolean {
  return getPhiGateStatus(db, organizationId).phiEnabled;
}

export interface OrgSettingsReader {
  getOrganizationSettingsJson(organizationId: string): Promise<string | null>;
}

/**
 * Storage-agnostic async PHI gate evaluator (`DEC-06`) that supports both SQLite
 * and shared PostgreSQL via `OperationalStore.getOrganizationSettingsJson`.
 */
export async function getPhiGateStatusAsync(
  storeOrDb?: OrgSettingsReader | Database.Database | null,
  organizationId?: string | null
): Promise<PhiGateStatus> {
  const rawEnv =
    process.env.PHI_BAA_ENABLED?.trim().toLowerCase() ??
    process.env.PHI_ENABLED?.trim().toLowerCase() ??
    "";

  const envExplicitlyFalse = rawEnv === "false" || rawEnv === "0";
  const envFlagEnabled = rawEnv === "true" || rawEnv === "1";

  let orgSettingEnabled = false;
  if (storeOrDb && organizationId && !envExplicitlyFalse) {
    try {
      let rawSettings: string | null = null;
      if (
        typeof storeOrDb === "object" &&
        "getOrganizationSettingsJson" in storeOrDb &&
        typeof storeOrDb.getOrganizationSettingsJson === "function"
      ) {
        rawSettings = await storeOrDb.getOrganizationSettingsJson(organizationId);
      } else if ("prepare" in storeOrDb && typeof storeOrDb.prepare === "function") {
        const row = storeOrDb
          .prepare("SELECT settings_json FROM Organizations WHERE id = ?")
          .get(organizationId) as { settings_json?: string | null } | undefined;
        rawSettings = row?.settings_json ?? null;
      }
      const settings = parseOrgSettings(rawSettings);
      orgSettingEnabled =
        settings.phi_baa_enabled === true || settings.phi_enabled === true;
    } catch {
      orgSettingEnabled = false;
    }
  }

  const encryptionKeyConfigured = isEncryptionKeyConfigured();
  const isProd = (process.env.NODE_ENV ?? "development").toLowerCase() === "production";
  const requestedEnabled = !envExplicitlyFalse && (envFlagEnabled || orgSettingEnabled);

  // In production, fail closed if PHI is toggled on without a valid PHI_ENCRYPTION_KEY
  const phiEnabled = requestedEnabled && (!isProd || encryptionKeyConfigured);

  return {
    phiEnabled,
    envFlagEnabled,
    orgSettingEnabled,
    encryptionKeyConfigured,
    mode: phiEnabled ? "phi_enabled" : "non_phi_pilot",
    message: phiEnabled
      ? "PHI processing is enabled with AES-256-GCM field encryption and audit logging."
      : requestedEnabled && isProd && !encryptionKeyConfigured
        ? "PHI processing is blocked: PHI_ENCRYPTION_KEY must be configured in production before enabling PHI."
        : PHI_DISABLED_MESSAGE,
  };
}

export async function isPhiEnabledAsync(
  storeOrDb?: OrgSettingsReader | Database.Database | null,
  organizationId?: string | null
): Promise<boolean> {
  return (await getPhiGateStatusAsync(storeOrDb, organizationId)).phiEnabled;
}

// ============================================================================
// PHI Detection & Non-PHI Sanitization for AI Egress
// ============================================================================

export const SENSITIVE_CLIENT_PHI_FIELDS = [
  "dob",
  "phone",
  "email",
  "medical_issues",
  "addictions",
  "medications",
  "hmis_id",
  "summary",
] as const;

export type SensitiveClientPhiField = (typeof SENSITIVE_CLIENT_PHI_FIELDS)[number];

export function findPresentClientPhiFields(
  payload: Record<string, unknown>
): SensitiveClientPhiField[] {
  const present: SensitiveClientPhiField[] = [];
  for (const field of SENSITIVE_CLIENT_PHI_FIELDS) {
    const val = payload[field];
    if (typeof val === "string" && val.trim().length > 0) {
      present.push(field);
    }
  }
  return present;
}

const CLINICAL_HMIS_KEY_PATTERN =
  /(medical|medication|addiction|substance|diagnos|clinical|mental_health|hiv|ssn|dob|date_of_birth|birth_date|treatment|psych|disability|health|phi|prescription|overdose|detox)/i;

export function containsClinicalHmisPhi(data: unknown): boolean {
  if (typeof data === "string") {
    try {
      return containsClinicalHmisPhi(JSON.parse(data));
    } catch {
      return CLINICAL_HMIS_KEY_PATTERN.test(data) || detectPhiInText(data).hasPhi;
    }
  }
  if (Array.isArray(data)) {
    return data.some((entry) => containsClinicalHmisPhi(entry));
  }
  if (data && typeof data === "object") {
    for (const [key, val] of Object.entries(data as Record<string, unknown>)) {
      if (CLINICAL_HMIS_KEY_PATTERN.test(key) && val !== null && val !== undefined && val !== "") {
        return true;
      }
      if (typeof val === "object" && val !== null && containsClinicalHmisPhi(val)) {
        return true;
      }
    }
  }
  return false;
}

const SSN_REGEX = /\b\d{3}-\d{2}-\d{4}\b/g;
const EMAIL_REGEX = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const PHONE_REGEX = /\b(?:\+?1[-.\s]?)?(?:\(\d{3}\)|\d{3})[-.\s]?\d{3}[-.\s]?\d{4}\b/g;
const DOB_REGEX =
  /\b(?:dob|date of birth|born)\s*[:#-]?\s*(?:\d{1,2}[/-]\d{1,2}[/-]\d{2,4}|\d{4}[/-]\d{1,2}[/-]\d{1,2})\b/gi;
const CLINICAL_TEXT_REGEX =
  /\b(asthma|diabetes|hypertension|insulin|meth|fentanyl|heroin|opioid|alcoholism|addict(?:ed|ion)?|overdose|schizophreni\w*|bipolar|ptsd|depression|medication\w*|prescription\w*|diagnos\w*|hiv|hepatitis|detox|psychiatr\w*|seizure\w*|cancer|hospitaliz\w*|medical\s+issue\w*|dob|ssn)\b/i;

export interface PhiDetectionResult {
  hasPhi: boolean;
  reasons: string[];
}

export function detectPhiInText(
  text: string,
  knownNames: string[] = []
): PhiDetectionResult {
  const reasons: string[] = [];
  if (!text || !text.trim()) {
    return { hasPhi: false, reasons };
  }

  if (SSN_REGEX.test(text)) reasons.push("ssn");
  SSN_REGEX.lastIndex = 0;

  if (EMAIL_REGEX.test(text)) reasons.push("email");
  EMAIL_REGEX.lastIndex = 0;

  if (PHONE_REGEX.test(text)) reasons.push("phone");
  PHONE_REGEX.lastIndex = 0;

  if (DOB_REGEX.test(text)) reasons.push("dob");
  DOB_REGEX.lastIndex = 0;

  if (CLINICAL_TEXT_REGEX.test(text)) reasons.push("clinical_health_info");

  const lower = text.toLowerCase();
  for (const name of knownNames) {
    const clean = name.trim().toLowerCase();
    if (clean.length >= 2 && lower.includes(clean)) {
      reasons.push("client_name");
      break;
    }
  }

  return { hasPhi: reasons.length > 0, reasons };
}

/**
 * Strips direct resident identifiers (names, SSNs, emails, phone numbers, DOBs)
 * before sending text to an AI service.
 */
export function sanitizeForAiPrompt(text: string, knownNames: string[] = []): string {
  let sanitized = text
    .replace(SSN_REGEX, "[REDACTED_SSN]")
    .replace(EMAIL_REGEX, "[REDACTED_EMAIL]")
    .replace(PHONE_REGEX, "[REDACTED_PHONE]")
    .replace(DOB_REGEX, "[REDACTED_DOB]");

  for (const name of knownNames) {
    const trimmed = name.trim();
    if (trimmed.length >= 2) {
      const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      sanitized = sanitized.replace(new RegExp(`\\b${escaped}\\b`, "gi"), "[RESIDENT]");
    }
  }

  return sanitized.trim();
}
