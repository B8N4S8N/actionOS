import crypto from "crypto";
import {
  ALLOWED_PORTAL_UPLOAD_MIME_TYPES,
  MAX_PORTAL_UPLOAD_FILE_BYTES,
  PHI_DOCUMENT_CATEGORIES,
  type AllowedPortalUploadMimeType,
  type PortalDocumentCategory,
} from "../validation/portal.js";

const MIME_TO_EXTENSION: Record<AllowedPortalUploadMimeType, string> = {
  "application/pdf": "pdf",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};

const PHI_CATEGORY_SET = new Set<string>(PHI_DOCUMENT_CATEGORIES);
const ALLOWED_MIME_SET = new Set<string>(ALLOWED_PORTAL_UPLOAD_MIME_TYPES);

export type PortalUploadErrorCode =
  | "INVALID_MIME_TYPE"
  | "FILE_TOO_LARGE"
  | "INVALID_FILE_SIZE"
  | "PHI_NOT_ENABLED"
  | "STORAGE_NOT_CONFIGURED"
  | "INVALID_STORAGE_KEY"
  | "STORAGE_PROVIDER_ERROR";

export class PortalUploadError extends Error {
  readonly status: number;
  readonly code: PortalUploadErrorCode;

  constructor(status: number, code: PortalUploadErrorCode, message: string) {
    super(message);
    this.name = "PortalUploadError";
    this.status = status;
    this.code = code;
  }
}

export interface PortalStorageSignedUrlRequest {
  bucket: string;
  objectKey: string;
  mimeType: AllowedPortalUploadMimeType;
  fileSizeBytes: number;
}

export interface PortalStorageSignedUrlResponse {
  uploadUrl: string;
  token?: string | null;
  expiresInSeconds?: number;
}

export interface PortalStorageClient {
  createSignedUploadUrl(
    params: PortalStorageSignedUrlRequest
  ): Promise<PortalStorageSignedUrlResponse>;
}

export interface PortalUploadServiceStatus {
  storageConfigured: boolean;
  phiUploadsEnabled: boolean;
  maxFileSizeBytes: number;
  allowedMimeTypes: readonly AllowedPortalUploadMimeType[];
}

export interface CreateSignedUploadInput {
  organizationId: string;
  userId: string;
  fileName: string;
  mimeType: string;
  fileSizeBytes: number;
  category: PortalDocumentCategory;
  containsPhi?: boolean;
}

export interface SignedUploadGrant {
  uploadUrl: string;
  token: string | null;
  storageKey: string;
  bucket: string;
  expiresInSeconds: number;
  method: "PUT";
  headers: Record<string, string>;
}

export interface PortalUploadService {
  getStatus(): PortalUploadServiceStatus;
  isPhiRequired(category: PortalDocumentCategory, containsPhi?: boolean): boolean;
  isPhiEnabled(): boolean;
  isStorageConfigured(): boolean;
  getBucketName(): string | null;
  validateDocumentUpload(params: {
    mimeType: string;
    fileSizeBytes: number;
    category: PortalDocumentCategory;
    containsPhi?: boolean;
  }): {
    mimeType: AllowedPortalUploadMimeType;
    containsPhi: boolean;
  };
  isValidScopedObjectKey(
    storageKey: string,
    organizationId: string,
    userId: string
  ): boolean;
  createSignedUploadUrl(input: CreateSignedUploadInput): Promise<SignedUploadGrant>;
}

export interface CreatePortalUploadServiceOptions {
  supabaseUrl?: string | null;
  supabaseServiceRoleKey?: string | null;
  bucketName?: string | null;
  phiBaaEnabled?: boolean;
  storageClient?: PortalStorageClient;
  fetchImpl?: typeof fetch;
}

const SAFE_SEGMENT_RE = /^[A-Za-z0-9_-]{1,128}$/;
const UUID_FILE_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(pdf|jpg|png|webp)$/i;

function sanitizeScopeSegment(segment: string, label: string): string {
  const trimmed = segment.trim();
  if (!SAFE_SEGMENT_RE.test(trimmed)) {
    throw new PortalUploadError(
      400,
      "INVALID_STORAGE_KEY",
      `Invalid ${label} scope for portal object storage.`
    );
  }
  return trimmed;
}

export function buildPortalScopedObjectKey(
  organizationId: string,
  userId: string,
  mimeType: AllowedPortalUploadMimeType
): string {
  const safeOrg = sanitizeScopeSegment(organizationId, "organization");
  const safeUser = sanitizeScopeSegment(userId, "user");
  const ext = MIME_TO_EXTENSION[mimeType];
  return `org/${safeOrg}/user/${safeUser}/${crypto.randomUUID()}.${ext}`;
}

export function isValidPortalScopedObjectKey(
  storageKey: string,
  organizationId: string,
  userId: string
): boolean {
  const trimmed = storageKey.trim();
  if (trimmed.includes("..") || trimmed.includes("\\")) {
    return false;
  }
  const expectedPrefix = `org/${organizationId}/user/${userId}/`;
  if (!trimmed.startsWith(expectedPrefix)) {
    return false;
  }
  const remainder = trimmed.slice(expectedPrefix.length);
  if (remainder.includes("/")) {
    return false;
  }
  return UUID_FILE_RE.test(remainder);
}

function createSupabaseStorageClient(
  getConfig: () => {
    supabaseUrl: string | null;
    supabaseServiceRoleKey: string | null;
  },
  fetchImpl: typeof fetch
): PortalStorageClient {
  return {
    async createSignedUploadUrl(
      params: PortalStorageSignedUrlRequest
    ): Promise<PortalStorageSignedUrlResponse> {
      const { supabaseUrl, supabaseServiceRoleKey } = getConfig();
      if (!supabaseUrl || !supabaseServiceRoleKey) {
        throw new PortalUploadError(
          503,
          "STORAGE_NOT_CONFIGURED",
          "Private document storage is not configured in this environment."
        );
      }

      const baseUrl = supabaseUrl.replace(/\/+$/, "");
      const encodedKey = params.objectKey
        .split("/")
        .map((segment) => encodeURIComponent(segment))
        .join("/");
      const endpoint = `${baseUrl}/storage/v1/object/upload/sign/${encodeURIComponent(params.bucket)}/${encodedKey}`;

      let response: Response;
      try {
        response = await fetchImpl(endpoint, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${supabaseServiceRoleKey}`,
            apikey: supabaseServiceRoleKey,
            "Content-Type": "application/json",
            "x-upsert": "false",
          },
          body: JSON.stringify({}),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new PortalUploadError(
          502,
          "STORAGE_PROVIDER_ERROR",
          `Unable to reach private storage service: ${message}`
        );
      }

      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        throw new PortalUploadError(
          502,
          "STORAGE_PROVIDER_ERROR",
          `Private storage provider failed to issue a signed upload URL (HTTP ${response.status})${detail ? `: ${detail.slice(0, 200)}` : ""}`
        );
      }

      const payload = (await response.json()) as {
        url?: string;
        signedUrl?: string;
        signedURL?: string;
        token?: string;
      };
      const rawUrl = payload.signedUrl ?? payload.signedURL ?? payload.url;
      if (!rawUrl) {
        throw new PortalUploadError(
          502,
          "STORAGE_PROVIDER_ERROR",
          "Private storage provider returned an incomplete signed upload URL response."
        );
      }

      const uploadUrl = /^https?:\/\//i.test(rawUrl)
        ? rawUrl
        : `${baseUrl}/storage/v1${rawUrl.startsWith("/") ? "" : "/"}${rawUrl}`;

      return {
        uploadUrl,
        token: payload.token ?? null,
        expiresInSeconds: 7200,
      };
    },
  };
}

export function createPortalUploadService(
  options: CreatePortalUploadServiceOptions = {}
): PortalUploadService {
  const resolveStorageConfig = () => {
    const supabaseUrl =
      options.supabaseUrl !== undefined
        ? options.supabaseUrl?.trim() || null
        : process.env.SUPABASE_URL?.trim() || null;
    const supabaseServiceRoleKey =
      options.supabaseServiceRoleKey !== undefined
        ? options.supabaseServiceRoleKey?.trim() || null
        : process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() || null;
    const bucketName =
      options.bucketName !== undefined
        ? options.bucketName?.trim() || null
        : process.env.PORTAL_STORAGE_BUCKET?.trim() || null;
    return { supabaseUrl, supabaseServiceRoleKey, bucketName };
  };

  const isPhiEnabled = (): boolean => {
    if (options.phiBaaEnabled !== undefined) {
      return options.phiBaaEnabled;
    }
    return process.env.PHI_BAA_ENABLED?.trim().toLowerCase() === "true";
  };

  const isPhiRequired = (
    category: PortalDocumentCategory,
    containsPhi?: boolean
  ): boolean => {
    return Boolean(containsPhi) || PHI_CATEGORY_SET.has(category);
  };

  const isStorageConfigured = (): boolean => {
    const cfg = resolveStorageConfig();
    if (options.storageClient) {
      return Boolean(cfg.bucketName || "portal-private");
    }
    return Boolean(cfg.supabaseUrl && cfg.supabaseServiceRoleKey && cfg.bucketName);
  };

  const getBucketName = (): string | null => {
    const cfg = resolveStorageConfig();
    if (cfg.bucketName) {
      return cfg.bucketName;
    }
    return options.storageClient ? "portal-private" : null;
  };

  const client =
    options.storageClient ??
    createSupabaseStorageClient(resolveStorageConfig, options.fetchImpl ?? fetch);

  const validateDocumentUpload = (params: {
    mimeType: string;
    fileSizeBytes: number;
    category: PortalDocumentCategory;
    containsPhi?: boolean;
  }): { mimeType: AllowedPortalUploadMimeType; containsPhi: boolean } => {
    const normalizedMime = params.mimeType.trim().toLowerCase();
    if (!ALLOWED_MIME_SET.has(normalizedMime)) {
      throw new PortalUploadError(
        400,
        "INVALID_MIME_TYPE",
        `Unsupported file type "${params.mimeType}". Allowed formats: PDF, JPEG, PNG, and WebP.`
      );
    }

    if (!Number.isFinite(params.fileSizeBytes) || params.fileSizeBytes <= 0) {
      throw new PortalUploadError(
        400,
        "INVALID_FILE_SIZE",
        "File size must be greater than 0 bytes."
      );
    }

    if (params.fileSizeBytes > MAX_PORTAL_UPLOAD_FILE_BYTES) {
      throw new PortalUploadError(
        400,
        "FILE_TOO_LARGE",
        `File exceeds maximum allowed size of ${Math.round(MAX_PORTAL_UPLOAD_FILE_BYTES / (1024 * 1024))} MB.`
      );
    }

    const requiresPhi = isPhiRequired(params.category, params.containsPhi);
    if (requiresPhi && !isPhiEnabled()) {
      throw new PortalUploadError(
        403,
        "PHI_NOT_ENABLED",
        "Clinical and medical (PHI) document uploads are disabled in this non-PHI operational pilot (PHI_BAA_ENABLED is not active)."
      );
    }

    if (!isStorageConfigured()) {
      throw new PortalUploadError(
        503,
        "STORAGE_NOT_CONFIGURED",
        "Private document storage is not configured in this environment yet. Contact your organization administrator."
      );
    }

    return {
      mimeType: normalizedMime as AllowedPortalUploadMimeType,
      containsPhi: requiresPhi,
    };
  };

  return {
    getStatus(): PortalUploadServiceStatus {
      return {
        storageConfigured: isStorageConfigured(),
        phiUploadsEnabled: isPhiEnabled(),
        maxFileSizeBytes: MAX_PORTAL_UPLOAD_FILE_BYTES,
        allowedMimeTypes: ALLOWED_PORTAL_UPLOAD_MIME_TYPES,
      };
    },

    isPhiRequired,
    isPhiEnabled,
    isStorageConfigured,
    getBucketName,
    validateDocumentUpload,
    isValidScopedObjectKey: isValidPortalScopedObjectKey,

    async createSignedUploadUrl(
      input: CreateSignedUploadInput
    ): Promise<SignedUploadGrant> {
      const { mimeType } = validateDocumentUpload({
        mimeType: input.mimeType,
        fileSizeBytes: input.fileSizeBytes,
        category: input.category,
        containsPhi: input.containsPhi,
      });

      const bucket = getBucketName();
      if (!bucket) {
        throw new PortalUploadError(
          503,
          "STORAGE_NOT_CONFIGURED",
          "Private document storage bucket is not configured."
        );
      }

      const storageKey = buildPortalScopedObjectKey(
        input.organizationId,
        input.userId,
        mimeType
      );

      const signed = await client.createSignedUploadUrl({
        bucket,
        objectKey: storageKey,
        mimeType,
        fileSizeBytes: input.fileSizeBytes,
      });

      return {
        uploadUrl: signed.uploadUrl,
        token: signed.token ?? null,
        storageKey,
        bucket,
        expiresInSeconds: signed.expiresInSeconds ?? 7200,
        method: "PUT",
        headers: {
          "Content-Type": mimeType,
        },
      };
    },
  };
}
