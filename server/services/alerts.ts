import crypto from "crypto";
import { escapeHtml } from "./email.js";
import type { AlertDeliveryStatus, SosSeverity } from "../validation/incidents.js";

export type AlertChannelType = "webhook" | "email" | (string & {});

export interface DeliveryReceipt {
  channel: AlertChannelType;
  target: string;
  status: "sent" | "failed";
  statusCode?: number;
  messageId?: string;
  error?: string;
  timestamp: string;
}

export interface SosAlertPayload {
  incidentId: string;
  organizationId: string;
  facilityId: string | null;
  facilityName?: string | null;
  severity: SosSeverity;
  locationNote: string;
  description?: string | null;
  reportedBy: string;
  reportedByName?: string | null;
  triggeredAt: string;
}

export interface AlertDispatchResult {
  delivery_status: AlertDeliveryStatus;
  delivery_receipts: DeliveryReceipt[];
  warning: string | null;
}

export interface AlertTransport {
  readonly channel: AlertChannelType;
  send(payload: SosAlertPayload): Promise<DeliveryReceipt>;
}

export interface AlertDispatcher {
  dispatch(payload: SosAlertPayload): Promise<AlertDispatchResult>;
  getConfiguredChannels(): AlertChannelType[];
}

export interface CreateAlertDispatcherOptions {
  webhookUrl?: string | null;
  webhookSecret?: string | null;
  resendApiKey?: string | null;
  alertEmails?: string | string[] | null;
  emailFrom?: string | null;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  extraTransports?: AlertTransport[];
}

const DEFAULT_ALERT_EMAIL_FROM = "Action-OS Alerts <no-reply@actionos.app>";
const RESEND_API_ENDPOINT = "https://api.resend.com/emails";
const DEFAULT_TIMEOUT_MS = 5_000;

export const UNCONFIGURED_ALERT_WARNING =
  "External alert delivery is NOT configured. Incident logged internally only — responders were NOT automatically notified. Call 911 or contact emergency dispatch directly immediately.";

export const FAILED_ALERT_WARNING =
  "All external alert delivery attempts FAILED. Incident logged internally only — responders were NOT automatically notified. Call 911 or contact emergency dispatch directly immediately.";

export const PARTIAL_ALERT_WARNING =
  "Alert delivered on some channels, but one or more channels failed. Confirm responder coverage immediately and call 911 for life-threatening emergencies.";

/**
 * Strips query parameters and fragment tokens from webhook URLs before storing
 * them in delivery receipts or returning them to clients.
 */
export function sanitizeWebhookTarget(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "webhook";
  }
}

export function parseAlertEmailList(raw: string | string[] | null | undefined): string[] {
  if (!raw) return [];
  const items = Array.isArray(raw) ? raw : raw.split(",");
  const seen = new Set<string>();
  const emails: string[] = [];

  for (const item of items) {
    const trimmed = item.trim();
    if (!trimmed || !trimmed.includes("@")) continue;
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      emails.push(trimmed);
    }
  }
  return emails;
}

export function signWebhookPayload(secret: string, timestamp: string, rawBody: string): string {
  const digest = crypto
    .createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody}`)
    .digest("hex");
  return `sha256=${digest}`;
}

async function fetchWithTimeout(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchFn(url, {
      ...init,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

function formatWebhookBody(payload: SosAlertPayload): Record<string, unknown> {
  const facilityLabel = payload.facilityName || payload.facilityId || "Unspecified facility";
  const reporterLabel = payload.reportedByName || payload.reportedBy;
  const severityUpper = payload.severity.toUpperCase();

  return {
    event: "sos.triggered",
    incident_id: payload.incidentId,
    organization_id: payload.organizationId,
    facility_id: payload.facilityId,
    facility_name: payload.facilityName ?? null,
    severity: payload.severity,
    location_note: payload.locationNote,
    description: payload.description ?? null,
    reported_by: payload.reportedBy,
    reported_by_name: payload.reportedByName ?? null,
    triggered_at: payload.triggeredAt,
    // Plain-text summary compatible with Slack/Teams/PagerDuty webhook receivers
    text: `[SOS ${severityUpper}] ${facilityLabel} — ${payload.locationNote} (Reported by ${reporterLabel}, Incident ${payload.incidentId})${
      payload.description ? `: ${payload.description}` : ""
    }`,
  };
}

function renderAlertEmailContent(payload: SosAlertPayload): {
  subject: string;
  text: string;
  html: string;
} {
  const severityUpper = payload.severity.toUpperCase();
  const facilityLabel = payload.facilityName || payload.facilityId || "Unspecified facility";
  const reporterLabel = payload.reportedByName || payload.reportedBy;

  const subject = `[Action-OS SOS - ${severityUpper}] ${facilityLabel}: ${payload.locationNote}`;

  const textLines = [
    `ACTION-OS EMERGENCY SOS INCIDENT (${severityUpper})`,
    "",
    `Incident ID: ${payload.incidentId}`,
    `Severity: ${severityUpper}`,
    `Facility: ${facilityLabel}`,
    `Location Note: ${payload.locationNote}`,
    `Reported By: ${reporterLabel}`,
    `Triggered At: ${payload.triggeredAt}`,
  ];
  if (payload.description) {
    textLines.push(`Details: ${payload.description}`);
  }
  textLines.push(
    "",
    "Open the Action-OS Incident Console to acknowledge and coordinate response.",
    "For life-threatening emergencies, call 911 immediately."
  );

  const safeFacility = escapeHtml(facilityLabel);
  const safeLocation = escapeHtml(payload.locationNote);
  const safeReporter = escapeHtml(reporterLabel);
  const safeIncidentId = escapeHtml(payload.incidentId);
  const safeTriggeredAt = escapeHtml(payload.triggeredAt);
  const safeDescription = payload.description ? escapeHtml(payload.description) : null;

  const html = `<!doctype html>
<html lang="en">
  <body style="margin:0;padding:24px;background:#fef2f2;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#18181b;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:14px;border:2px solid #dc2626;overflow:hidden;">
      <tr>
        <td style="padding:20px 24px;background:#b91c1c;color:#ffffff;">
          <div style="font-size:12px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;">Action-OS Emergency SOS</div>
          <h1 style="margin:6px 0 0;font-size:20px;">Severity: ${escapeHtml(severityUpper)}</h1>
        </td>
      </tr>
      <tr>
        <td style="padding:24px;font-size:14px;line-height:1.6;">
          <p style="margin:0 0 12px;"><strong>Facility:</strong> ${safeFacility}</p>
          <p style="margin:0 0 12px;"><strong>Location:</strong> ${safeLocation}</p>
          ${safeDescription ? `<p style="margin:0 0 12px;"><strong>Details:</strong> ${safeDescription}</p>` : ""}
          <p style="margin:0 0 12px;"><strong>Reported By:</strong> ${safeReporter}</p>
          <p style="margin:0 0 12px;"><strong>Triggered At:</strong> ${safeTriggeredAt}</p>
          <p style="margin:0 0 16px;"><strong>Incident ID:</strong> <code>${safeIncidentId}</code></p>
          <p style="margin:16px 0 0;padding:12px;background:#fef2f2;border:1px solid #fecaca;border-radius:8px;color:#991b1b;font-weight:600;">
            For life-threatening emergencies, call 911 immediately.
          </p>
        </td>
      </tr>
    </table>
  </body>
</html>`;

  return { subject, text: textLines.join("\n"), html };
}

async function sendWebhookAlert(
  webhookUrl: string,
  webhookSecret: string | null,
  payload: SosAlertPayload,
  fetchFn: typeof fetch,
  timeoutMs: number
): Promise<DeliveryReceipt> {
  const target = sanitizeWebhookTarget(webhookUrl);
  const timestamp = new Date().toISOString();

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(webhookUrl);
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      return {
        channel: "webhook",
        target,
        status: "failed",
        error: `Unsupported webhook protocol: ${parsedUrl.protocol}`,
        timestamp,
      };
    }
  } catch {
    return {
      channel: "webhook",
      target,
      status: "failed",
      error: "Invalid SOS_WEBHOOK_URL configuration.",
      timestamp,
    };
  }

  const rawBody = JSON.stringify(formatWebhookBody(payload));
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-ActionOS-Event": "sos.triggered",
    "X-ActionOS-Timestamp": timestamp,
  };
  if (webhookSecret) {
    headers["X-ActionOS-Signature"] = signWebhookPayload(webhookSecret, timestamp, rawBody);
  }

  try {
    const response = await fetchWithTimeout(
      fetchFn,
      parsedUrl.toString(),
      {
        method: "POST",
        headers,
        body: rawBody,
      },
      timeoutMs
    );

    const responseTimestamp = new Date().toISOString();
    if (!response.ok) {
      let detail = `Webhook returned HTTP ${response.status}`;
      try {
        const text = (await response.text()).trim();
        if (text) {
          detail = `${detail}: ${text.slice(0, 200)}`;
        }
      } catch {
        // Ignore body read error
      }
      return {
        channel: "webhook",
        target,
        status: "failed",
        statusCode: response.status,
        error: detail,
        timestamp: responseTimestamp,
      };
    }

    let messageId: string | undefined =
      response.headers.get("x-message-id") ??
      response.headers.get("x-request-id") ??
      undefined;

    if (!messageId) {
      try {
        const bodyText = await response.text();
        if (bodyText.trim().startsWith("{")) {
          const parsed = JSON.parse(bodyText) as { id?: unknown; messageId?: unknown };
          if (typeof parsed.messageId === "string" && parsed.messageId.trim()) {
            messageId = parsed.messageId.trim();
          } else if (typeof parsed.id === "string" && parsed.id.trim()) {
            messageId = parsed.id.trim();
          }
        }
      } catch {
        // Response body may be plain text ("ok") or empty
      }
    }

    return {
      channel: "webhook",
      target,
      status: "sent",
      statusCode: response.status,
      ...(messageId ? { messageId } : {}),
      timestamp: responseTimestamp,
    };
  } catch (err) {
    const isAbort = err instanceof Error && err.name === "AbortError";
    const errMessage = isAbort
      ? `Webhook request timed out after ${timeoutMs}ms`
      : err instanceof Error
        ? err.message
        : String(err);

    return {
      channel: "webhook",
      target,
      status: "failed",
      error: errMessage,
      timestamp: new Date().toISOString(),
    };
  }
}

async function sendResendEmailAlert(
  resendApiKey: string,
  emailFrom: string,
  recipients: string[],
  payload: SosAlertPayload,
  fetchFn: typeof fetch,
  timeoutMs: number
): Promise<DeliveryReceipt> {
  const target = recipients.join(", ");
  const content = renderAlertEmailContent(payload);

  try {
    const response = await fetchWithTimeout(
      fetchFn,
      RESEND_API_ENDPOINT,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${resendApiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: emailFrom,
          to: recipients,
          subject: content.subject,
          html: content.html,
          text: content.text,
        }),
      },
      timeoutMs
    );

    const responseTimestamp = new Date().toISOString();
    if (!response.ok) {
      let detail = `Resend API returned HTTP ${response.status}`;
      try {
        const errJson = (await response.json()) as { message?: string; error?: string };
        if (errJson.message || errJson.error) {
          detail = errJson.message || errJson.error || detail;
        }
      } catch {
        // Ignore JSON parse error
      }
      return {
        channel: "email",
        target,
        status: "failed",
        statusCode: response.status,
        error: detail,
        timestamp: responseTimestamp,
      };
    }

    let messageId: string | undefined;
    try {
      const json = (await response.json()) as { id?: unknown };
      if (typeof json.id === "string" && json.id.trim()) {
        messageId = json.id.trim();
      }
    } catch {
      // Non-fatal if response body is empty
    }

    return {
      channel: "email",
      target,
      status: "sent",
      statusCode: response.status,
      ...(messageId ? { messageId } : {}),
      timestamp: responseTimestamp,
    };
  } catch (err) {
    const isAbort = err instanceof Error && err.name === "AbortError";
    const errMessage = isAbort
      ? `Email alert request timed out after ${timeoutMs}ms`
      : err instanceof Error
        ? err.message
        : String(err);

    return {
      channel: "email",
      target,
      status: "failed",
      error: errMessage,
      timestamp: new Date().toISOString(),
    };
  }
}

export function summarizeDeliveryReceipts(receipts: DeliveryReceipt[]): {
  delivery_status: AlertDeliveryStatus;
  warning: string | null;
} {
  if (receipts.length === 0) {
    return {
      delivery_status: "unconfigured",
      warning: UNCONFIGURED_ALERT_WARNING,
    };
  }

  const sentCount = receipts.filter((receipt) => receipt.status === "sent").length;
  if (sentCount === receipts.length) {
    return {
      delivery_status: "delivered",
      warning: null,
    };
  }

  if (sentCount > 0) {
    return {
      delivery_status: "partial",
      warning: PARTIAL_ALERT_WARNING,
    };
  }

  return {
    delivery_status: "failed",
    warning: FAILED_ALERT_WARNING,
  };
}

/**
 * Pluggable real SOS alert dispatcher (`SAFE-01` / `DEC-10`).
 *
 * Supports:
 * - Webhook transport (`SOS_WEBHOOK_URL`, optional HMAC-SHA256 `SOS_WEBHOOK_SECRET`)
 * - Email transport (`RESEND_API_KEY` + comma-separated `SOS_ALERT_EMAILS`)
 * - Additional pluggable `AlertTransport` adapters via `extraTransports`
 *
 * Safety honesty rule: never reports `delivered` or `partial` unless at least
 * one real transport returns an explicit verified receipt (`status: 'sent'`).
 */
export function createAlertDispatcher(
  options: CreateAlertDispatcherOptions = {}
): AlertDispatcher {
  const resolveConfig = () => {
    const webhookUrl =
      options.webhookUrl !== undefined
        ? options.webhookUrl?.trim() || null
        : process.env.SOS_WEBHOOK_URL?.trim() || null;
    const webhookSecret =
      options.webhookSecret !== undefined
        ? options.webhookSecret?.trim() || null
        : process.env.SOS_WEBHOOK_SECRET?.trim() || null;
    const resendApiKey =
      options.resendApiKey !== undefined
        ? options.resendApiKey?.trim() || null
        : process.env.RESEND_API_KEY?.trim() || null;
    const alertEmails =
      options.alertEmails !== undefined
        ? parseAlertEmailList(options.alertEmails)
        : parseAlertEmailList(process.env.SOS_ALERT_EMAILS);
    const emailFrom =
      options.emailFrom !== undefined
        ? options.emailFrom?.trim() || DEFAULT_ALERT_EMAIL_FROM
        : process.env.EMAIL_FROM?.trim() || DEFAULT_ALERT_EMAIL_FROM;

    const envTimeout = Number(process.env.SOS_ALERT_TIMEOUT_MS);
    const timeoutMs =
      options.timeoutMs ??
      (Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : DEFAULT_TIMEOUT_MS);

    return { webhookUrl, webhookSecret, resendApiKey, alertEmails, emailFrom, timeoutMs };
  };

  return {
    getConfiguredChannels(): AlertChannelType[] {
      const { webhookUrl, resendApiKey, alertEmails } = resolveConfig();
      const channels: AlertChannelType[] = [];
      if (webhookUrl) channels.push("webhook");
      if (resendApiKey && alertEmails.length > 0) channels.push("email");
      for (const extra of options.extraTransports ?? []) {
        channels.push(extra.channel);
      }
      return channels;
    },

    async dispatch(payload: SosAlertPayload): Promise<AlertDispatchResult> {
      const { webhookUrl, webhookSecret, resendApiKey, alertEmails, emailFrom, timeoutMs } =
        resolveConfig();
      const fetchFn = options.fetchImpl ?? globalThis.fetch;

      const tasks: Array<Promise<DeliveryReceipt>> = [];

      if (webhookUrl) {
        tasks.push(sendWebhookAlert(webhookUrl, webhookSecret, payload, fetchFn, timeoutMs));
      }

      if (resendApiKey && alertEmails.length > 0) {
        tasks.push(
          sendResendEmailAlert(resendApiKey, emailFrom, alertEmails, payload, fetchFn, timeoutMs)
        );
      }

      for (const transport of options.extraTransports ?? []) {
        tasks.push(
          transport.send(payload).catch((err): DeliveryReceipt => ({
            channel: transport.channel,
            target: transport.channel,
            status: "failed",
            error: err instanceof Error ? err.message : String(err),
            timestamp: new Date().toISOString(),
          }))
        );
      }

      if (tasks.length === 0) {
        return {
          delivery_status: "unconfigured",
          delivery_receipts: [],
          warning: UNCONFIGURED_ALERT_WARNING,
        };
      }

      const receipts = await Promise.all(tasks);
      const { delivery_status, warning } = summarizeDeliveryReceipts(receipts);

      return {
        delivery_status,
        delivery_receipts: receipts,
        warning,
      };
    },
  };
}
