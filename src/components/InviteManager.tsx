import React, { useCallback, useEffect, useState } from "react";
import {
  AlertCircle,
  Ban,
  Check,
  CheckCircle2,
  Copy,
  Loader2,
  Mail,
  Send,
  UserPlus,
} from "lucide-react";
import { apiFetch } from "../lib/api";

export interface InviteLocationOption {
  id: string;
  name: string;
}

interface InvitationRecord {
  id: string;
  organization_id: string;
  email: string;
  role: string;
  role_name: string;
  facility_ids: string[];
  status: "pending" | "accepted" | "revoked" | "expired";
  expires_at: string;
  accepted_at: string | null;
  created_at: string;
}

interface EmailProviderStatus {
  configured: boolean;
  provider: "resend" | "smtp" | "none";
  from: string;
}

interface CreatedInvitationBanner {
  id: string;
  email: string;
  roleName: string;
  emailSent: boolean;
  provider: string;
  notice: string | null;
  inviteUrl: string;
}

const INVITABLE_ROLES = [
  { id: "case_manager", label: "Case Manager" },
  { id: "facilities", label: "Facilities Manager" },
  { id: "outreach", label: "Outreach Worker" },
  { id: "hr", label: "HR Manager" },
  { id: "director", label: "Director" },
  { id: "org_admin", label: "Organization Admin" },
  { id: "admin", label: "Super Admin" },
  { id: "resident", label: "Resident / Client" },
];

export default function InviteManager({
  locations = [],
}: {
  locations?: InviteLocationOption[];
}) {
  const [invitations, setInvitations] = useState<InvitationRecord[]>([]);
  const [emailProvider, setEmailProvider] = useState<EmailProviderStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [email, setEmail] = useState("");
  const [role, setRole] = useState("case_manager");
  const [selectedFacilityIds, setSelectedFacilityIds] = useState<string[]>([]);
  const [isSending, setIsSending] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  const [latestInvite, setLatestInvite] = useState<CreatedInvitationBanner | null>(null);
  const [copiedLatest, setCopiedLatest] = useState(false);

  const loadInvitations = useCallback(async () => {
    try {
      setError(null);
      const res = await apiFetch("/api/invitations");
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        setError(
          typeof errBody.error === "string"
            ? errBody.error
            : "Unable to load organization invitations."
        );
        return;
      }
      const data = await res.json();
      setInvitations(Array.isArray(data.invitations) ? data.invitations : []);
      if (data.emailProvider) {
        setEmailProvider(data.emailProvider as EmailProviderStatus);
      }
    } catch {
      setError("Network error while loading invitations.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadInvitations();
  }, [loadInvitations]);

  const toggleFacility = (facilityId: string) => {
    setSelectedFacilityIds((prev) =>
      prev.includes(facilityId) ? prev.filter((id) => id !== facilityId) : [...prev, facilityId]
    );
  };

  const handleCreateInvitation = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!email.trim()) return;

    setIsSending(true);
    setError(null);
    setLatestInvite(null);
    setCopiedLatest(false);

    try {
      const res = await apiFetch("/api/invitations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: email.trim(),
          role,
          facility_ids: selectedFacilityIds,
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(
          typeof data.error === "string" ? data.error : "Failed to create invitation."
        );
        return;
      }

      setLatestInvite({
        id: data.invitation.id,
        email: data.invitation.email,
        roleName: data.invitation.role_name || data.invitation.role,
        emailSent: Boolean(data.emailSent),
        provider: String(data.provider || "none"),
        notice: typeof data.notice === "string" ? data.notice : null,
        inviteUrl: String(data.inviteUrl || ""),
      });

      setEmail("");
      await loadInvitations();
    } catch {
      setError("Network error while sending invitation.");
    } finally {
      setIsSending(false);
    }
  };

  const handleRevoke = async (inviteId: string) => {
    setRevokingId(inviteId);
    setError(null);
    try {
      const res = await apiFetch(`/api/invitations/${encodeURIComponent(inviteId)}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setError(typeof data.error === "string" ? data.error : "Failed to revoke invitation.");
        return;
      }
      await loadInvitations();
    } catch {
      setError("Network error while revoking invitation.");
    } finally {
      setRevokingId(null);
    }
  };

  const handleCopyLatestUrl = async () => {
    if (!latestInvite?.inviteUrl) return;
    try {
      await navigator.clipboard.writeText(latestInvite.inviteUrl);
      setCopiedLatest(true);
      setTimeout(() => setCopiedLatest(false), 2500);
    } catch {
      // Clipboard API unavailable
    }
  };

  const statusBadgeClass = (status: InvitationRecord["status"]) => {
    switch (status) {
      case "pending":
        return "bg-blue-100 text-blue-700";
      case "accepted":
        return "bg-emerald-100 text-emerald-700";
      case "revoked":
        return "bg-zinc-200 text-zinc-700";
      case "expired":
        return "bg-amber-100 text-amber-800";
    }
  };

  return (
    <section className="bg-white rounded-3xl shadow-sm border border-zinc-200 overflow-hidden mb-8">
      <div className="p-6 border-b border-zinc-100 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-2xl bg-blue-50 text-blue-600 flex items-center justify-center">
            <UserPlus className="w-5 h-5" aria-hidden="true" />
          </div>
          <div>
            <h2 className="text-xl font-bold text-zinc-900">Team Email Invitations</h2>
            <p className="text-xs text-zinc-500">
              Invite teammates into your organization with pre-assigned roles and site access
            </p>
          </div>
        </div>

        {emailProvider && (
          <span
            className={`px-3 py-1 rounded-full text-xs font-bold inline-flex items-center gap-1.5 ${
              emailProvider.configured
                ? "bg-emerald-100 text-emerald-700"
                : "bg-amber-100 text-amber-800"
            }`}
          >
            {emailProvider.configured ? (
              <>
                <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                Email Delivery Active ({emailProvider.provider})
              </>
            ) : (
              <>
                <AlertCircle className="w-3.5 h-3.5" aria-hidden="true" />
                Email Not Configured — Copyable Invite Links
              </>
            )}
          </span>
        )}
      </div>

      <div className="p-6 space-y-6">
        {error && (
          <div
            role="alert"
            className="rounded-2xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 flex items-center gap-2"
          >
            <AlertCircle className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span>{error}</span>
          </div>
        )}

        {/* Create Invite Form */}
        <form
          onSubmit={handleCreateInvitation}
          className="rounded-2xl border border-zinc-200 bg-zinc-50 p-5 space-y-4"
        >
          <div className="grid grid-cols-1 md:grid-cols-12 gap-4">
            <div className="md:col-span-5">
              <label
                htmlFor="admin-invite-email"
                className="block text-xs font-bold uppercase tracking-wider text-zinc-500 mb-1"
              >
                Teammate Email *
              </label>
              <input
                id="admin-invite-email"
                type="email"
                required
                placeholder="name@organization.org"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="w-full rounded-xl border border-zinc-200 bg-white px-4 py-2.5 text-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
              />
            </div>

            <div className="md:col-span-4">
              <label
                htmlFor="admin-invite-role"
                className="block text-xs font-bold uppercase tracking-wider text-zinc-500 mb-1"
              >
                Assigned Role
              </label>
              <select
                id="admin-invite-role"
                value={role}
                onChange={(e) => setRole(e.target.value)}
                className="w-full rounded-xl border border-zinc-200 bg-white px-4 py-2.5 text-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
              >
                {INVITABLE_ROLES.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="md:col-span-3 flex items-end">
              <button
                type="submit"
                disabled={isSending}
                className="w-full py-2.5 px-4 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-sm font-bold inline-flex items-center justify-center gap-2 transition-colors disabled:opacity-60"
              >
                {isSending ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    Sending...
                  </>
                ) : (
                  <>
                    <Send className="w-4 h-4" />
                    Send Invite
                  </>
                )}
              </button>
            </div>
          </div>

          {locations.length > 0 && (
            <div>
              <p className="text-xs font-bold uppercase tracking-wider text-zinc-500 mb-2">
                Facility Access (Leave unchecked to grant default primary site)
              </p>
              <div className="flex flex-wrap gap-2">
                {locations.map((loc) => {
                  const active = selectedFacilityIds.includes(loc.id);
                  return (
                    <button
                      key={loc.id}
                      type="button"
                      onClick={() => toggleFacility(loc.id)}
                      aria-pressed={active}
                      className={`px-3 py-1.5 rounded-xl text-xs font-semibold border transition-colors ${
                        active
                          ? "bg-blue-600 text-white border-blue-600"
                          : "bg-white text-zinc-600 border-zinc-200 hover:border-blue-300"
                      }`}
                    >
                      {loc.name}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </form>

        {/* Honest Delivery Result & Copyable Invite Link */}
        {latestInvite && (
          <div
            role="status"
            className={`rounded-2xl border p-4 space-y-3 ${
              latestInvite.emailSent
                ? "border-emerald-200 bg-emerald-50/70"
                : "border-amber-200 bg-amber-50/70"
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Mail
                  className={`w-4 h-4 ${
                    latestInvite.emailSent ? "text-emerald-700" : "text-amber-700"
                  }`}
                />
                <span className="text-sm font-bold text-zinc-900">
                  Invitation created for {latestInvite.email} ({latestInvite.roleName})
                </span>
              </div>
              <span
                className={`px-2.5 py-1 rounded-full text-xs font-bold ${
                  latestInvite.emailSent
                    ? "bg-emerald-600 text-white"
                    : "bg-amber-600 text-white"
                }`}
              >
                {latestInvite.emailSent
                  ? `Sent via ${latestInvite.provider === "resend" ? "Resend" : latestInvite.provider}`
                  : "Email not configured — copy invite link below"}
              </span>
            </div>

            {latestInvite.notice && (
              <p className="text-xs text-zinc-700">{latestInvite.notice}</p>
            )}

            <div className="flex flex-col sm:flex-row gap-2">
              <input
                type="text"
                readOnly
                value={latestInvite.inviteUrl}
                aria-label="Shareable invite link"
                className="flex-1 rounded-xl border border-zinc-200 bg-white px-3 py-2 text-xs font-mono text-zinc-700"
              />
              <button
                type="button"
                onClick={() => void handleCopyLatestUrl()}
                className="px-4 py-2 rounded-xl bg-zinc-900 hover:bg-zinc-800 text-white text-xs font-bold inline-flex items-center justify-center gap-1.5 transition-colors"
              >
                {copiedLatest ? (
                  <>
                    <Check className="w-3.5 h-3.5" />
                    Copied!
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5" />
                    Copy Invite Link
                  </>
                )}
              </button>
            </div>
          </div>
        )}

        {/* Invitations Table */}
        <div className="overflow-x-auto rounded-2xl border border-zinc-200">
          <table className="w-full text-left text-sm">
            <thead className="bg-zinc-50 text-zinc-500 text-xs uppercase tracking-wider">
              <tr>
                <th className="px-5 py-3.5">Email</th>
                <th className="px-5 py-3.5">Role</th>
                <th className="px-5 py-3.5">Status</th>
                <th className="px-5 py-3.5">Expires</th>
                <th className="px-5 py-3.5 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-100">
              {loading ? (
                <tr>
                  <td colSpan={5} className="px-5 py-8 text-center text-zinc-500">
                    Loading invitations...
                  </td>
                </tr>
              ) : invitations.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-5 py-8 text-center text-zinc-500 italic">
                    No invitations sent yet. Invite your first teammate above.
                  </td>
                </tr>
              ) : (
                invitations.map((inv) => (
                  <tr key={inv.id} className="hover:bg-zinc-50 transition-colors">
                    <td className="px-5 py-3.5 font-medium text-zinc-900">{inv.email}</td>
                    <td className="px-5 py-3.5 text-zinc-600">{inv.role_name || inv.role}</td>
                    <td className="px-5 py-3.5">
                      <span
                        className={`px-2.5 py-1 rounded-full text-xs font-bold capitalize ${statusBadgeClass(inv.status)}`}
                      >
                        {inv.status}
                      </span>
                    </td>
                    <td className="px-5 py-3.5 text-zinc-500 text-xs">
                      {new Date(inv.expires_at).toLocaleDateString()}
                    </td>
                    <td className="px-5 py-3.5 text-right">
                      {inv.status === "pending" ? (
                        <button
                          type="button"
                          disabled={revokingId === inv.id}
                          onClick={() => void handleRevoke(inv.id)}
                          className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-bold text-red-600 hover:bg-red-50 transition-colors disabled:opacity-50"
                        >
                          <Ban className="w-3.5 h-3.5" />
                          {revokingId === inv.id ? "Revoking..." : "Revoke"}
                        </button>
                      ) : (
                        <span className="text-xs text-zinc-400">—</span>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}
