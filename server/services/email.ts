export type EmailProviderName = "resend" | "smtp" | "none";

export interface InvitationEmailPayload {
  to: string;
  organizationName: string;
  roleName: string;
  inviterName?: string | null;
  inviteUrl: string;
  expiresAt: string;
}

export interface EmailDeliveryResult {
  emailSent: boolean;
  provider: EmailProviderName;
  messageId?: string | null;
  error?: string | null;
  notice?: string | null;
}

export interface EmailProviderStatus {
  configured: boolean;
  provider: EmailProviderName;
  from: string;
}

export interface SmtpTransportAdapter {
  sendMail(input: {
    from: string;
    to: string;
    subject: string;
    html: string;
    text: string;
  }): Promise<{ messageId?: string | null }>;
}

export interface EmailService {
  sendInvitationEmail(payload: InvitationEmailPayload): Promise<EmailDeliveryResult>;
  getProviderStatus(): EmailProviderStatus;
}

export interface CreateEmailServiceOptions {
  resendApiKey?: string | null;
  emailFrom?: string | null;
  smtpHost?: string | null;
  smtpTransport?: SmtpTransportAdapter | null;
  fetchImpl?: typeof fetch;
}

const DEFAULT_EMAIL_FROM = "Action-OS <no-reply@actionos.app>";
const RESEND_API_ENDPOINT = "https://api.resend.com/emails";

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Constructs a shareable `/invite/:token` URL using `APP_URL` when configured,
 * falling back to the incoming request origin or local development default.
 */
export function buildInviteUrl(token: string, requestOrigin?: string | null): string {
  const configuredBase = process.env.APP_URL?.trim();
  const rawBase = configuredBase || requestOrigin?.trim() || "http://localhost:3000";
  const normalizedBase = rawBase.replace(/\/+$/, "");
  return `${normalizedBase}/invite/${encodeURIComponent(token)}`;
}

export function renderInvitationEmailContent(payload: InvitationEmailPayload): {
  subject: string;
  html: string;
  text: string;
} {
  const safeOrg = escapeHtml(payload.organizationName);
  const safeRole = escapeHtml(payload.roleName);
  const safeInviter = payload.inviterName?.trim()
    ? escapeHtml(payload.inviterName.trim())
    : "An organization administrator";
  const safeUrl = escapeHtml(payload.inviteUrl);
  const formattedExpiry = new Date(payload.expiresAt).toUTCString();
  const safeExpiry = escapeHtml(formattedExpiry);

  const subject = `You're invited to join ${payload.organizationName} on Action-OS`;

  const text = [
    `${payload.inviterName?.trim() || "An organization administrator"} invited you to join ${payload.organizationName} on Action-OS as ${payload.roleName}.`,
    "",
    "How to accept your invitation:",
    `1. Open this secure invitation link: ${payload.inviteUrl}`,
    `2. Create your Action-OS account (or sign in) using this exact email address: ${payload.to}`,
    "3. You will be added directly into your team's workspace.",
    "",
    `This invitation expires on ${formattedExpiry}.`,
    "If you were not expecting this invitation, you can safely ignore this message.",
  ].join("\n");

  const html = `<!doctype html>
<html lang="en">
  <body style="margin:0;padding:24px;background-color:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#18181b;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:16px;border:1px solid #e4e4e7;overflow:hidden;">
      <tr>
        <td style="padding:24px 28px;background:linear-gradient(135deg,#2563eb,#7c3aed);color:#ffffff;">
          <div style="font-size:12px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;opacity:0.9;">Action-OS Workspace Invitation</div>
          <h1 style="margin:8px 0 0;font-size:22px;line-height:1.3;">Join ${safeOrg}</h1>
        </td>
      </tr>
      <tr>
        <td style="padding:28px;">
          <p style="margin:0 0 16px;font-size:15px;line-height:1.6;">
            ${safeInviter} invited you to join <strong>${safeOrg}</strong> on Action-OS with the role <strong>${safeRole}</strong>.
          </p>
          <p style="margin:0 0 24px;font-size:14px;line-height:1.6;color:#52525b;">
            Click below to create your account and set your password (or sign in if you already have one). Be sure to use <strong>${escapeHtml(payload.to)}</strong> so we can verify your invitation automatically.
          </p>
          <p style="margin:0 0 24px;text-align:center;">
            <a href="${safeUrl}" style="display:inline-block;padding:12px 24px;background-color:#2563eb;color:#ffffff;text-decoration:none;font-weight:700;border-radius:10px;font-size:15px;">
              Accept Invitation
            </a>
          </p>
          <p style="margin:0 0 12px;font-size:12px;color:#71717a;word-break:break-all;">
            Or copy and paste this link into your browser:<br />
            <a href="${safeUrl}" style="color:#2563eb;">${safeUrl}</a>
          </p>
          <hr style="border:none;border-top:1px solid #e4e4e7;margin:20px 0;" />
          <p style="margin:0;font-size:12px;color:#71717a;">
            Expires: ${safeExpiry}. If you were not expecting this invitation, you can safely ignore this email.
          </p>
        </td>
      </tr>
    </table>
  </body>
</html>`;

  return { subject, html, text };
}

/**
 * Pluggable transactional email adapter (DEC-15).
 *
 * Supports Resend HTTP API (`RESEND_API_KEY`) or an injected SMTP adapter.
 * Never fakes delivery: when no email provider is configured (or delivery fails),
 * returns `emailSent: false` with an honest notice so admins can share the copyable link.
 */
export function createEmailService(options: CreateEmailServiceOptions = {}): EmailService {
  const resolveConfig = () => {
    const resendApiKey =
      options.resendApiKey !== undefined
        ? options.resendApiKey?.trim() || null
        : process.env.RESEND_API_KEY?.trim() || null;
    const smtpHost =
      options.smtpHost !== undefined
        ? options.smtpHost?.trim() || null
        : process.env.SMTP_HOST?.trim() || null;
    const emailFrom =
      options.emailFrom !== undefined
        ? options.emailFrom?.trim() || DEFAULT_EMAIL_FROM
        : process.env.EMAIL_FROM?.trim() || DEFAULT_EMAIL_FROM;

    return { resendApiKey, smtpHost, emailFrom };
  };

  return {
    getProviderStatus(): EmailProviderStatus {
      const { resendApiKey, smtpHost, emailFrom } = resolveConfig();
      if (resendApiKey) {
        return { configured: true, provider: "resend", from: emailFrom };
      }
      if (options.smtpTransport && smtpHost) {
        return { configured: true, provider: "smtp", from: emailFrom };
      }
      if (smtpHost) {
        return { configured: false, provider: "smtp", from: emailFrom };
      }
      return { configured: false, provider: "none", from: emailFrom };
    },

    async sendInvitationEmail(payload: InvitationEmailPayload): Promise<EmailDeliveryResult> {
      const { resendApiKey, smtpHost, emailFrom } = resolveConfig();
      const content = renderInvitationEmailContent(payload);

      if (resendApiKey) {
        const fetchFn = options.fetchImpl ?? globalThis.fetch;
        try {
          const response = await fetchFn(RESEND_API_ENDPOINT, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${resendApiKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              from: emailFrom,
              to: [payload.to],
              subject: content.subject,
              html: content.html,
              text: content.text,
            }),
          });

          if (!response.ok) {
            let errDetail = `Resend API returned HTTP ${response.status}`;
            try {
              const errJson = (await response.json()) as { message?: string; error?: string };
              if (errJson.message || errJson.error) {
                errDetail = errJson.message || errJson.error || errDetail;
              }
            } catch {
              // Ignore JSON parse errors on error response
            }
            console.error("[Email] Resend delivery failed:", errDetail);
            return {
              emailSent: false,
              provider: "resend",
              error: errDetail,
              notice:
                "Email delivery via Resend failed. Copy and share the secure invite link below directly with your teammate.",
            };
          }

          let messageId: string | null = null;
          try {
            const json = (await response.json()) as { id?: string };
            messageId = typeof json.id === "string" ? json.id : null;
          } catch {
            // Non-fatal if response body is empty
          }

          return {
            emailSent: true,
            provider: "resend",
            messageId,
            notice: "Invitation email sent via Resend.",
          };
        } catch (err) {
          const errMessage = err instanceof Error ? err.message : String(err);
          console.error("[Email] Resend request error:", errMessage);
          return {
            emailSent: false,
            provider: "resend",
            error: errMessage,
            notice:
              "Email delivery via Resend encountered a network error. Copy and share the invite link below manually.",
          };
        }
      }

      if (options.smtpTransport && smtpHost) {
        try {
          const sent = await options.smtpTransport.sendMail({
            from: emailFrom,
            to: payload.to,
            subject: content.subject,
            html: content.html,
            text: content.text,
          });
          return {
            emailSent: true,
            provider: "smtp",
            messageId: sent.messageId ?? null,
            notice: "Invitation email sent via SMTP.",
          };
        } catch (err) {
          const errMessage = err instanceof Error ? err.message : String(err);
          console.error("[Email] SMTP delivery failed:", errMessage);
          return {
            emailSent: false,
            provider: "smtp",
            error: errMessage,
            notice:
              "Email delivery via SMTP failed. Copy and share the invite link below manually.",
          };
        }
      }

      if (smtpHost) {
        return {
          emailSent: false,
          provider: "smtp",
          error: "SMTP_HOST is set without an active SMTP transport adapter.",
          notice:
            "Email sending is not yet configured for direct SMTP delivery (set RESEND_API_KEY and EMAIL_FROM for instant transactional email). Copy and share the invite link below.",
        };
      }

      return {
        emailSent: false,
        provider: "none",
        notice:
          "Email sending is not yet configured (set RESEND_API_KEY and EMAIL_FROM). Share the secure invite link below directly with your teammate.",
      };
    },
  };
}
