import { useEffect, useState } from "react";
import { useAuth, useUser } from "@clerk/clerk-react";
import { useNavigate } from "react-router-dom";
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Building2,
  Check,
  CheckCircle2,
  ClipboardCheck,
  Copy,
  Lightbulb,
  Loader2,
  LogOut,
  Mail,
  Map,
  MapPin,
  Package,
  Plus,
  Rocket,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  Users,
  Wrench,
} from "lucide-react";
import HelpBalloon from "../components/HelpBalloon";
import { useAuthSafe, type SyncedUserPayload } from "../contexts/AuthContext";
import { apiFetch } from "../lib/api";

interface ModuleOption {
  key: string;
  label: string;
  description: string;
  icon: typeof Package;
  accent: string;
}

const WORKSPACE_MODULE_OPTIONS: ModuleOption[] = [
  {
    key: "inventory",
    label: "Inventory & Supplies",
    description: "Track food, hygiene kits, beds, and donations with low-stock alerts.",
    icon: Package,
    accent: "bg-blue-50 text-blue-600",
  },
  {
    key: "facilities",
    label: "Facilities & Rooms",
    description: "Manage shelter sites, room availability, capacity, and bed assignments.",
    icon: Building2,
    accent: "bg-emerald-50 text-emerald-600",
  },
  {
    key: "operations",
    label: "Shift Operations & Handover",
    description: "Coordinate daily shift handoffs, action items, and operational logs.",
    icon: Activity,
    accent: "bg-purple-50 text-purple-600",
  },
  {
    key: "case_management",
    label: "Case Management",
    description: "Support resident profiles, case notes, and housing stability plans.",
    icon: ClipboardCheck,
    accent: "bg-indigo-50 text-indigo-600",
  },
  {
    key: "outreach",
    label: "Street Outreach",
    description: "Log field interactions, service distributions, and follow-up needs.",
    icon: Map,
    accent: "bg-cyan-50 text-cyan-600",
  },
  {
    key: "maintenance",
    label: "Maintenance & Work Orders",
    description: "Track facility repairs, safety tickets, and priority work orders.",
    icon: Wrench,
    accent: "bg-amber-50 text-amber-600",
  },
  {
    key: "hr",
    label: "Staff & HR Directory",
    description: "Organize team roles, site assignments, and onboarding status.",
    icon: Users,
    accent: "bg-rose-50 text-rose-600",
  },
  {
    key: "incidents",
    label: "Safety & Incident Logs",
    description: "Document emergency events, SOS alerts, and resolution timelines.",
    icon: ShieldAlert,
    accent: "bg-red-50 text-red-600",
  },
  {
    key: "hmis",
    label: "HMIS & Compliance Readiness",
    description: "Track HMIS identifiers, ROI status, and audit readiness workflows.",
    icon: ShieldCheck,
    accent: "bg-emerald-50 text-emerald-700",
  },
];

const ORGANIZATION_TYPES = [
  "Emergency Shelter & Housing",
  "Community Resource Center",
  "Street Outreach & Mobile Services",
  "Youth & Family Services",
  "Veterans & Behavioral Health",
  "Multi-Service Nonprofit",
  "Other",
];

const FACILITY_TYPES = [
  "Shelter",
  "Service Center",
  "Transitional Housing",
  "Office",
  "Mobile Unit",
];

const TIMEZONES = [
  "America/Los_Angeles",
  "America/Denver",
  "America/Chicago",
  "America/New_York",
  "America/Anchorage",
  "Pacific/Honolulu",
  "UTC",
];

const INVITE_ROLES = [
  { id: "org_admin", label: "Organization Admin", hint: "Full workspace, billing & user control" },
  { id: "director", label: "Director", hint: "Cross-site oversight & staff management" },
  { id: "case_manager", label: "Case Manager", hint: "Client records, notes & room assignments" },
  { id: "facilities", label: "Facilities Manager", hint: "Rooms, inventory & maintenance" },
  { id: "hr", label: "HR Manager", hint: "Staff directory & shift coordination" },
  { id: "outreach", label: "Outreach Worker", hint: "Field outreach logging & client support" },
];

interface DraftInvite {
  id: string;
  email: string;
  role: string;
}

interface CreatedInviteResult {
  id: string;
  email: string;
  role: string;
  role_name: string;
  emailSent: boolean;
  provider: string;
  notice: string | null;
  inviteUrl: string;
}

const STEPS = [
  { id: 1, title: "Organization", shortLabel: "1. Org Details" },
  { id: 2, title: "First Facility", shortLabel: "2. First Site" },
  { id: 3, title: "Workspace Modules", shortLabel: "3. Modules" },
  { id: 4, title: "Invite Your Team", shortLabel: "4. Team" },
  { id: 5, title: "Review & Launch", shortLabel: "5. Launch" },
];

export default function OnboardingWizard() {
  const navigate = useNavigate();
  const { isLoaded, isSignedIn, user } = useUser();
  const { getToken, signOut } = useAuth();
  const { isProvisioned, applySyncedUser, refreshUserData } = useAuthSafe();

  const [step, setStep] = useState(1);
  const [guidedTips, setGuidedTips] = useState(true);

  // Step 1: Organization Details
  const [organizationName, setOrganizationName] = useState("");
  const [organizationType, setOrganizationType] = useState(ORGANIZATION_TYPES[0]);
  const [mission, setMission] = useState("");
  const [timezone, setTimezone] = useState("America/Los_Angeles");

  // Step 2: First Facility
  const [facilityName, setFacilityName] = useState("");
  const [facilityType, setFacilityType] = useState("Shelter");
  const [facilityAddress, setFacilityAddress] = useState("");

  // Step 3: Modules (all unlocked free_full_access, all selected by default)
  const [selectedModules, setSelectedModules] = useState<string[]>(
    WORKSPACE_MODULE_OPTIONS.map((m) => m.key)
  );

  // Step 4: Optional Team Invites
  const [draftInvites, setDraftInvites] = useState<DraftInvite[]>([]);
  const [inviteEmailInput, setInviteEmailInput] = useState("");
  const [inviteRoleInput, setInviteRoleInput] = useState("case_manager");
  const [inviteInputError, setInviteInputError] = useState<string | null>(null);

  // Step 5: Submission & Launch Result
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [launchInvites, setLaunchInvites] = useState<CreatedInviteResult[] | null>(null);
  const [copiedInviteId, setCopiedInviteId] = useState<string | null>(null);

  useEffect(() => {
    if (!isLoaded) return;
    if (!isSignedIn) {
      navigate("/sign-in", { replace: true });
      return;
    }
    if (isProvisioned && !launchInvites) {
      navigate("/dashboard", { replace: true });
    }
  }, [isLoaded, isSignedIn, isProvisioned, launchInvites, navigate]);

  const toggleModule = (key: string) => {
    setSelectedModules((prev) =>
      prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key]
    );
  };

  const handleAddDraftInvite = () => {
    const trimmed = inviteEmailInput.trim().toLowerCase();
    if (!trimmed || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
      setInviteInputError("Please enter a valid teammate email address.");
      return;
    }
    const ownEmail = user?.primaryEmailAddress?.emailAddress?.trim().toLowerCase();
    if (ownEmail && trimmed === ownEmail) {
      setInviteInputError("You are already being added as the Organization Admin.");
      return;
    }
    if (draftInvites.some((inv) => inv.email === trimmed)) {
      setInviteInputError("That teammate is already on your invite list.");
      return;
    }
    setDraftInvites((prev) => [
      ...prev,
      { id: `${Date.now()}-${prev.length}`, email: trimmed, role: inviteRoleInput },
    ]);
    setInviteEmailInput("");
    setInviteInputError(null);
  };

  const handleRemoveDraftInvite = (id: string) => {
    setDraftInvites((prev) => prev.filter((inv) => inv.id !== id));
  };

  const canAdvanceFromStep = (currentStep: number): boolean => {
    if (currentStep === 1) return organizationName.trim().length >= 2;
    if (currentStep === 2) return facilityName.trim().length >= 2;
    return true;
  };

  const handleNext = () => {
    setSubmitError(null);
    if (!canAdvanceFromStep(step)) {
      setSubmitError(
        step === 1
          ? "Please enter an organization name (at least 2 characters)."
          : "Please enter a name for your first facility or site (at least 2 characters)."
      );
      return;
    }
    setStep((prev) => Math.min(STEPS.length, prev + 1));
  };

  const handleBack = () => {
    setSubmitError(null);
    setStep((prev) => Math.max(1, prev - 1));
  };

  const handleLaunchWorkspace = async () => {
    setIsSubmitting(true);
    setSubmitError(null);

    try {
      const token = await getToken();
      if (!token) {
        setSubmitError("Could not acquire a session token. Please sign in again.");
        return;
      }

      const res = await apiFetch("/api/onboarding/organization", {
        method: "POST",
        token,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          organizationName: organizationName.trim(),
          organizationType,
          mission: mission.trim() || null,
          timezone,
          facility: {
            name: facilityName.trim(),
            address: facilityAddress.trim() || null,
            type: facilityType,
          },
          selectedModules:
            selectedModules.length > 0
              ? selectedModules
              : WORKSPACE_MODULE_OPTIONS.map((m) => m.key),
          initialInvites: draftInvites.map((inv) => ({
            email: inv.email,
            role: inv.role,
          })),
        }),
      });

      const data = await res.json().catch(() => ({}));

      if (!res.ok) {
        if (data.code === "ALREADY_HAS_ORGANIZATION") {
          await refreshUserData();
          navigate("/dashboard", { replace: true });
          return;
        }
        setSubmitError(
          typeof data.error === "string"
            ? data.error
            : "Could not launch your workspace. Please review your details and try again."
        );
        return;
      }

      const hydrated = data as SyncedUserPayload & { invitations?: CreatedInviteResult[] };
      const hydratedRoles =
        Array.isArray(hydrated.roles) && hydrated.roles.length > 0
          ? hydrated.roles
          : Array.isArray(hydrated.access)
            ? hydrated.access.map((a) => a.role_id).filter(Boolean)
            : [];

      if (!hydrated.organization_id || hydratedRoles.length === 0) {
        setSubmitError(
          "Your workspace was created, but administrator permissions were not hydrated. Please refresh and try again."
        );
        return;
      }

      applySyncedUser(hydrated);

      const createdInvites = Array.isArray(hydrated.invitations) ? hydrated.invitations : [];
      if (createdInvites.length > 0) {
        setLaunchInvites(createdInvites);
      } else {
        navigate("/dashboard", { replace: true });
      }
    } catch (err) {
      setSubmitError(
        err instanceof Error && err.message
          ? err.message
          : "Network error while creating your organization. Please try again."
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleCopyInvite = async (invite: CreatedInviteResult) => {
    try {
      await navigator.clipboard.writeText(invite.inviteUrl);
      setCopiedInviteId(invite.id);
      setTimeout(() => setCopiedInviteId((curr) => (curr === invite.id ? null : curr)), 2500);
    } catch {
      // Fallback: ignore if clipboard API unavailable
    }
  };

  if (!isLoaded) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-zinc-50">
        <Loader2 className="w-8 h-8 text-blue-600 animate-spin" />
      </div>
    );
  }

  const signedInEmail = user?.primaryEmailAddress?.emailAddress;

  // Post-launch handoff screen when initial team invitations were generated
  if (launchInvites) {
    return (
      <div className="min-h-screen bg-zinc-50 py-12 px-4 sm:px-6">
        <div className="max-w-2xl mx-auto bg-white rounded-3xl border border-zinc-200 shadow-xl overflow-hidden">
          <div className="bg-linear-to-r from-blue-600 via-purple-600 to-blue-600 p-8 text-white">
            <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-emerald-400/20 text-emerald-100 text-xs font-bold mb-3">
              <CheckCircle2 className="w-4 h-4" />
              Workspace Ready
            </div>
            <h1 className="text-2xl sm:text-3xl font-bold">{organizationName} is Live!</h1>
            <p className="mt-2 text-sm text-blue-100">
              Your isolated Action-OS organization and first facility are active with Free Full
              Access. Here are the status details for your teammate invitations.
            </p>
          </div>

          <div className="p-8 space-y-5">
            {launchInvites.map((invite) => (
              <div
                key={invite.id}
                className="rounded-2xl border border-zinc-200 bg-zinc-50 p-4 space-y-2.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="font-bold text-sm text-zinc-900">{invite.email}</p>
                    <p className="text-xs text-zinc-500">Role: {invite.role_name}</p>
                  </div>
                  <span
                    className={`px-2.5 py-1 rounded-full text-xs font-bold ${
                      invite.emailSent
                        ? "bg-emerald-100 text-emerald-700"
                        : "bg-amber-100 text-amber-800"
                    }`}
                  >
                    {invite.emailSent
                      ? `Sent via ${invite.provider}`
                      : "Email not configured — copy invite link"}
                  </span>
                </div>
                {invite.notice && <p className="text-xs text-zinc-600">{invite.notice}</p>}
                <div className="flex gap-2">
                  <input
                    type="text"
                    readOnly
                    value={invite.inviteUrl}
                    aria-label={`Invite link for ${invite.email}`}
                    className="flex-1 rounded-xl border border-zinc-200 bg-white px-3 py-2 text-xs font-mono text-zinc-700"
                  />
                  <button
                    type="button"
                    onClick={() => void handleCopyInvite(invite)}
                    className="px-3.5 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold inline-flex items-center gap-1.5 transition-colors"
                  >
                    {copiedInviteId === invite.id ? (
                      <>
                        <Check className="w-3.5 h-3.5" /> Copied
                      </>
                    ) : (
                      <>
                        <Copy className="w-3.5 h-3.5" /> Copy Link
                      </>
                    )}
                  </button>
                </div>
              </div>
            ))}

            <button
              type="button"
              onClick={() => navigate("/dashboard", { replace: true })}
              className="w-full py-3.5 rounded-xl bg-linear-to-r from-blue-600 to-purple-600 hover:from-blue-700 hover:to-purple-700 text-white font-bold shadow-md transition-all inline-flex items-center justify-center gap-2"
            >
              <Rocket className="w-4 h-4" />
              Enter Your Dashboard
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-zinc-50 py-8 px-4 sm:px-6">
      <div className="max-w-4xl mx-auto">
        {/* Top Bar */}
        <div className="flex flex-wrap items-center justify-between gap-4 mb-6">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-2xl bg-linear-to-br from-blue-600 to-purple-600 flex items-center justify-center text-white font-black text-lg shadow-md">
              A
            </div>
            <div>
              <p className="font-bold text-zinc-900 leading-tight">Action-OS Organization Setup</p>
              {signedInEmail && (
                <p className="text-xs text-zinc-500">Signed in as {signedInEmail}</p>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2.5">
            <button
              type="button"
              aria-pressed={guidedTips}
              onClick={() => setGuidedTips((prev) => !prev)}
              className={`inline-flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-bold border transition-all ${
                guidedTips
                  ? "bg-blue-50 border-blue-200 text-blue-700 shadow-xs"
                  : "bg-white border-zinc-200 text-zinc-600 hover:bg-zinc-100"
              }`}
            >
              <Lightbulb className="w-4 h-4" aria-hidden="true" />
              Guided Tips: {guidedTips ? "On" : "Off"}
            </button>

            <button
              type="button"
              onClick={() => void signOut({ redirectUrl: "/" })}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-bold bg-white border border-zinc-200 text-zinc-600 hover:bg-zinc-100 transition-colors"
            >
              <LogOut className="w-3.5 h-3.5" aria-hidden="true" />
              Sign Out
            </button>
          </div>
        </div>

        {/* Hero Progress Header */}
        <div className="rounded-3xl bg-linear-to-r from-blue-600 via-purple-600 to-blue-600 p-6 sm:p-8 text-white shadow-xl mb-8">
          <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-400/20 text-emerald-100 text-xs font-bold">
              <Sparkles className="w-3.5 h-3.5" aria-hidden="true" />
              Free Full Access — All Features Unlocked
            </span>
            <span className="text-xs font-bold text-blue-100">
              Step {step} of {STEPS.length}
            </span>
          </div>
          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight">
            Launch Your Isolated Nonprofit Workspace
          </h1>
          <p className="mt-1.5 text-sm text-blue-100 max-w-2xl">
            Set up your organization, first site, and optional team invites in under two minutes.
            Your data stays strictly isolated to your organization.
          </p>

          {/* Stepper Indicators */}
          <nav aria-label="Setup steps" className="mt-6 grid grid-cols-5 gap-2">
            {STEPS.map((s) => {
              const isCurrent = s.id === step;
              const isCompleted = s.id < step;
              return (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => {
                    if (s.id < step || canAdvanceFromStep(step)) {
                      setSubmitError(null);
                      setStep(s.id);
                    }
                  }}
                  className={`rounded-xl px-2.5 py-2 text-left text-xs font-bold transition-all ${
                    isCurrent
                      ? "bg-white text-blue-700 shadow-sm"
                      : isCompleted
                        ? "bg-white/20 text-white hover:bg-white/30"
                        : "bg-white/10 text-blue-100/80"
                  }`}
                >
                  <span className="flex items-center gap-1.5 truncate">
                    {isCompleted && <Check className="w-3.5 h-3.5 shrink-0" />}
                    <span className="truncate">{s.shortLabel}</span>
                  </span>
                </button>
              );
            })}
          </nav>
        </div>

        {/* Step Content Card */}
        <div className="bg-white rounded-3xl border border-zinc-200 shadow-sm p-6 sm:p-8">
          {submitError && (
            <div
              role="alert"
              className="mb-6 rounded-2xl border border-red-200 bg-red-50 p-4 flex items-start gap-3 text-sm text-red-700"
            >
              <AlertTriangle className="w-5 h-5 shrink-0 mt-0.5" aria-hidden="true" />
              <span>{submitError}</span>
            </div>
          )}

          {/* STEP 1: Organization Details */}
          {step === 1 && (
            <div className="space-y-6">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h2 className="text-xl font-bold text-zinc-900">
                    1. Welcome &amp; Organization Details
                  </h2>
                  <p className="text-sm text-zinc-500 mt-1">
                    Tell us about the organization or agency you are setting up.
                  </p>
                </div>
                <HelpBalloon
                  title="Why an isolated workspace?"
                  content="Every organization in Action-OS gets its own tenant boundary. Your staff, locations, inventory, and client records are completely separated from every other agency."
                  tip="You can rename your organization or update settings later in Admin Panel."
                  guidedMode={guidedTips}
                />
              </div>

              <div className="space-y-5">
                <div>
                  <div className="flex items-center justify-between gap-2 mb-1.5">
                    <label
                      htmlFor="org-name"
                      className="block text-xs font-bold uppercase tracking-wider text-zinc-600"
                    >
                      Organization Name *
                    </label>
                    <HelpBalloon
                      title="Organization Name"
                      content="This is the name your teammates will see on email invitations and in the top workspace header."
                      tip='Example: "Cascadia Community Housing" or "Hope Harbor Outreach".'
                      guidedMode={guidedTips}
                      align="right"
                    />
                  </div>
                  <input
                    id="org-name"
                    type="text"
                    required
                    placeholder="e.g. Hope Harbor Community Services"
                    value={organizationName}
                    onChange={(e) => setOrganizationName(e.target.value)}
                    className="w-full rounded-xl border border-zinc-200 bg-zinc-50 px-4 py-3 text-sm focus:border-blue-500 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
                  <div>
                    <label
                      htmlFor="org-type"
                      className="block text-xs font-bold uppercase tracking-wider text-zinc-600 mb-1.5"
                    >
                      Nonprofit Focus / Type
                    </label>
                    <select
                      id="org-type"
                      value={organizationType}
                      onChange={(e) => setOrganizationType(e.target.value)}
                      className="w-full rounded-xl border border-zinc-200 bg-zinc-50 px-4 py-3 text-sm focus:border-blue-500 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                    >
                      {ORGANIZATION_TYPES.map((type) => (
                        <option key={type} value={type}>
                          {type}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <div className="flex items-center justify-between gap-2 mb-1.5">
                      <label
                        htmlFor="org-timezone"
                        className="block text-xs font-bold uppercase tracking-wider text-zinc-600"
                      >
                        Primary Timezone
                      </label>
                      <HelpBalloon
                        title="Workspace Timezone"
                        content="Used to keep shift handovers, audit timestamps, and daily reports aligned with your local schedule."
                        guidedMode={guidedTips}
                        align="right"
                      />
                    </div>
                    <select
                      id="org-timezone"
                      value={timezone}
                      onChange={(e) => setTimezone(e.target.value)}
                      className="w-full rounded-xl border border-zinc-200 bg-zinc-50 px-4 py-3 text-sm focus:border-blue-500 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                    >
                      {TIMEZONES.map((tz) => (
                        <option key={tz} value={tz}>
                          {tz}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div>
                  <label
                    htmlFor="org-mission"
                    className="block text-xs font-bold uppercase tracking-wider text-zinc-600 mb-1.5"
                  >
                    Mission Statement or Short Description (Optional)
                  </label>
                  <textarea
                    id="org-mission"
                    rows={3}
                    placeholder="Briefly describe the communities and services your organization supports..."
                    value={mission}
                    onChange={(e) => setMission(e.target.value)}
                    className="w-full rounded-xl border border-zinc-200 bg-zinc-50 px-4 py-3 text-sm focus:border-blue-500 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                  />
                </div>
              </div>
            </div>
          )}

          {/* STEP 2: First Facility / Site Setup */}
          {step === 2 && (
            <div className="space-y-6">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h2 className="text-xl font-bold text-zinc-900">
                    2. First Facility / Site Setup
                  </h2>
                  <p className="text-sm text-zinc-500 mt-1">
                    Add your primary shelter, service hub, office, or outreach base.
                  </p>
                </div>
                <HelpBalloon
                  title="What is a Facility / Site?"
                  content="Facilities represent physical shelters, offices, resource centers, or mobile teams. Rooms, inventory counts, maintenance tickets, and site-scoped staff roles attach to facilities."
                  tip="You can add unlimited additional locations later from Admin Panel → Locations."
                  guidedMode={guidedTips}
                />
              </div>

              <div className="space-y-5">
                <div>
                  <label
                    htmlFor="facility-name"
                    className="block text-xs font-bold uppercase tracking-wider text-zinc-600 mb-1.5"
                  >
                    Facility / Site Name *
                  </label>
                  <input
                    id="facility-name"
                    type="text"
                    required
                    placeholder="e.g. Main Street Shelter"
                    value={facilityName}
                    onChange={(e) => setFacilityName(e.target.value)}
                    className="w-full rounded-xl border border-zinc-200 bg-zinc-50 px-4 py-3 text-sm focus:border-blue-500 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
                  <div>
                    <label
                      htmlFor="facility-type"
                      className="block text-xs font-bold uppercase tracking-wider text-zinc-600 mb-1.5"
                    >
                      Facility Type
                    </label>
                    <select
                      id="facility-type"
                      value={facilityType}
                      onChange={(e) => setFacilityType(e.target.value)}
                      className="w-full rounded-xl border border-zinc-200 bg-zinc-50 px-4 py-3 text-sm focus:border-blue-500 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                    >
                      {FACILITY_TYPES.map((type) => (
                        <option key={type} value={type}>
                          {type}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <div className="flex items-center justify-between gap-2 mb-1.5">
                      <label
                        htmlFor="facility-address"
                        className="block text-xs font-bold uppercase tracking-wider text-zinc-600"
                      >
                        Street Address (Optional)
                      </label>
                      <HelpBalloon
                        title="Site Address Privacy"
                        content="Site addresses are visible only to authenticated members inside your organization — never exposed on public invitation previews."
                        guidedMode={guidedTips}
                        align="right"
                      />
                    </div>
                    <input
                      id="facility-address"
                      type="text"
                      placeholder="e.g. 420 Main St, Portland, OR"
                      value={facilityAddress}
                      onChange={(e) => setFacilityAddress(e.target.value)}
                      className="w-full rounded-xl border border-zinc-200 bg-zinc-50 px-4 py-3 text-sm focus:border-blue-500 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                    />
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* STEP 3: Workspace Modules & Free Full Access */}
          {step === 3 && (
            <div className="space-y-6">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h2 className="text-xl font-bold text-zinc-900">
                    3. Workspace Modules &amp; Free Full Access
                  </h2>
                  <p className="text-sm text-zinc-500 mt-1">
                    Explore every operational tool Action-OS offers — all modules are unlocked for
                    free during our open launch.
                  </p>
                </div>
                <HelpBalloon
                  title="Free Full Access & Future Plans"
                  content="Every new organization starts on the Free Full Access tier with all core modules enabled. In the future, optional workspace plans will manage add-ons via module entitlements without changing your team's roles or data."
                  tip="Select the modules your team plans to use first so we highlight them in your workspace."
                  guidedMode={guidedTips}
                />
              </div>

              <div className="rounded-2xl border border-emerald-200 bg-emerald-50/70 p-4 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-xl bg-emerald-100 text-emerald-700 flex items-center justify-center shrink-0">
                    <Sparkles className="w-5 h-5" aria-hidden="true" />
                  </div>
                  <div>
                    <p className="text-sm font-bold text-emerald-900">
                      Free Full Access — All Features Unlocked to Explore
                    </p>
                    <p className="text-xs text-emerald-800/80">
                      No credit card required. All 9 core modules are provisioned on your workspace
                      immediately, with future subscription tiers cleanly managed through module
                      entitlements.
                    </p>
                  </div>
                </div>
                <span className="px-3 py-1 rounded-full bg-emerald-600 text-white text-xs font-bold uppercase tracking-wider">
                  $0 / Free
                </span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3.5">
                {WORKSPACE_MODULE_OPTIONS.map((mod) => {
                  const Icon = mod.icon;
                  const isSelected = selectedModules.includes(mod.key);
                  return (
                    <button
                      key={mod.key}
                      type="button"
                      onClick={() => toggleModule(mod.key)}
                      aria-pressed={isSelected}
                      className={`text-left p-4 rounded-2xl border transition-all ${
                        isSelected
                          ? "border-blue-500 bg-blue-50/40 shadow-xs"
                          : "border-zinc-200 bg-white hover:border-zinc-300"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2 mb-2.5">
                        <div
                          className={`w-9 h-9 rounded-xl flex items-center justify-center ${mod.accent}`}
                        >
                          <Icon className="w-4 h-4" aria-hidden="true" />
                        </div>
                        <span
                          className={`w-5 h-5 rounded-full flex items-center justify-center text-xs ${
                            isSelected
                              ? "bg-blue-600 text-white"
                              : "border border-zinc-300 bg-white"
                          }`}
                        >
                          {isSelected && <Check className="w-3 h-3" />}
                        </span>
                      </div>
                      <p className="font-bold text-sm text-zinc-900">{mod.label}</p>
                      <p className="text-xs text-zinc-500 mt-1 leading-relaxed">
                        {mod.description}
                      </p>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* STEP 4: Optional Invite Your Team */}
          {step === 4 && (
            <div className="space-y-6">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h2 className="text-xl font-bold text-zinc-900">
                    4. Invite Your Team (Optional)
                  </h2>
                  <p className="text-sm text-zinc-500 mt-1">
                    Add teammates now or skip this step and invite staff anytime from Admin Panel.
                  </p>
                </div>
                <HelpBalloon
                  title="How Email Invitations Work"
                  content="Each invite generates a unique, single-use secure link valid for 7 days. Your teammate creates their own password using that exact email address and joins directly into your organization with the role you assign."
                  tip="If transactional email isn't configured on your deployment yet, you'll receive copyable invite links right after launch."
                  guidedMode={guidedTips}
                />
              </div>

              <div className="rounded-2xl border border-zinc-200 bg-zinc-50 p-4 space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-12 gap-3">
                  <div className="sm:col-span-6">
                    <label
                      htmlFor="invite-email"
                      className="block text-xs font-bold uppercase tracking-wider text-zinc-500 mb-1"
                    >
                      Teammate Email
                    </label>
                    <input
                      id="invite-email"
                      type="email"
                      placeholder="teammate@organization.org"
                      value={inviteEmailInput}
                      onChange={(e) => setInviteEmailInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          handleAddDraftInvite();
                        }
                      }}
                      className="w-full rounded-xl border border-zinc-200 bg-white px-3.5 py-2.5 text-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                    />
                  </div>

                  <div className="sm:col-span-4">
                    <label
                      htmlFor="invite-role"
                      className="block text-xs font-bold uppercase tracking-wider text-zinc-500 mb-1"
                    >
                      Role
                    </label>
                    <select
                      id="invite-role"
                      value={inviteRoleInput}
                      onChange={(e) => setInviteRoleInput(e.target.value)}
                      className="w-full rounded-xl border border-zinc-200 bg-white px-3.5 py-2.5 text-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                    >
                      {INVITE_ROLES.map((r) => (
                        <option key={r.id} value={r.id}>
                          {r.label}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="sm:col-span-2 flex items-end">
                    <button
                      type="button"
                      onClick={handleAddDraftInvite}
                      className="w-full py-2.5 px-3 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-sm font-bold inline-flex items-center justify-center gap-1.5 transition-colors"
                    >
                      <Plus className="w-4 h-4" />
                      Add
                    </button>
                  </div>
                </div>

                {inviteInputError && (
                  <p className="text-xs font-medium text-red-600">{inviteInputError}</p>
                )}

                <p className="text-xs text-zinc-500">
                  Selected role guide:{" "}
                  <span className="font-semibold text-zinc-700">
                    {INVITE_ROLES.find((r) => r.id === inviteRoleInput)?.hint}
                  </span>
                </p>
              </div>

              {draftInvites.length > 0 ? (
                <div className="space-y-2.5">
                  <p className="text-xs font-bold uppercase tracking-wider text-zinc-500">
                    Queued Invitations ({draftInvites.length})
                  </p>
                  {draftInvites.map((inv) => (
                    <div
                      key={inv.id}
                      className="flex items-center justify-between gap-3 rounded-2xl border border-zinc-200 bg-white px-4 py-3"
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <div className="w-8 h-8 rounded-xl bg-blue-50 text-blue-600 flex items-center justify-center shrink-0">
                          <Mail className="w-4 h-4" />
                        </div>
                        <div className="min-w-0">
                          <p className="text-sm font-semibold text-zinc-900 truncate">
                            {inv.email}
                          </p>
                          <p className="text-xs text-zinc-500">
                            {INVITE_ROLES.find((r) => r.id === inv.role)?.label ?? inv.role}
                          </p>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleRemoveDraftInvite(inv.id)}
                        aria-label={`Remove ${inv.email}`}
                        className="p-1.5 rounded-lg text-zinc-400 hover:bg-red-50 hover:text-red-600 transition-colors"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="rounded-2xl border border-dashed border-zinc-200 p-6 text-center text-sm text-zinc-500">
                  No teammates queued yet — you can skip this step and invite staff anytime from
                  Admin Panel.
                </div>
              )}
            </div>
          )}

          {/* STEP 5: Review & Launch */}
          {step === 5 && (
            <div className="space-y-6">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h2 className="text-xl font-bold text-zinc-900">5. Review &amp; Launch</h2>
                  <p className="text-sm text-zinc-500 mt-1">
                    Confirm your workspace configuration before launching your live Action-OS
                    environment.
                  </p>
                </div>
                <HelpBalloon
                  title="What happens when you click Launch?"
                  content="Action-OS creates your isolated organization record, provisions your first facility, enables all Free Full Access modules, assigns you as Organization Admin, and generates any team invites you added."
                  guidedMode={guidedTips}
                />
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="rounded-2xl border border-zinc-200 bg-zinc-50 p-5 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold uppercase tracking-wider text-zinc-500 flex items-center gap-1.5">
                      <Building2 className="w-3.5 h-3.5 text-blue-600" />
                      Organization
                    </span>
                    <button
                      type="button"
                      onClick={() => setStep(1)}
                      className="text-xs font-bold text-blue-600 hover:underline"
                    >
                      Edit
                    </button>
                  </div>
                  <p className="font-bold text-base text-zinc-900">{organizationName}</p>
                  <p className="text-xs text-zinc-600">
                    {organizationType} • {timezone}
                  </p>
                  {mission.trim() && <p className="text-xs text-zinc-500 pt-1">{mission.trim()}</p>}
                </div>

                <div className="rounded-2xl border border-zinc-200 bg-zinc-50 p-5 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold uppercase tracking-wider text-zinc-500 flex items-center gap-1.5">
                      <MapPin className="w-3.5 h-3.5 text-emerald-600" />
                      First Facility
                    </span>
                    <button
                      type="button"
                      onClick={() => setStep(2)}
                      className="text-xs font-bold text-blue-600 hover:underline"
                    >
                      Edit
                    </button>
                  </div>
                  <p className="font-bold text-base text-zinc-900">{facilityName}</p>
                  <p className="text-xs text-zinc-600">{facilityType}</p>
                  {facilityAddress.trim() && (
                    <p className="text-xs text-zinc-500">{facilityAddress.trim()}</p>
                  )}
                </div>

                <div className="rounded-2xl border border-zinc-200 bg-zinc-50 p-5 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold uppercase tracking-wider text-zinc-500 flex items-center gap-1.5">
                      <Sparkles className="w-3.5 h-3.5 text-purple-600" />
                      Plan &amp; Modules
                    </span>
                    <button
                      type="button"
                      onClick={() => setStep(3)}
                      className="text-xs font-bold text-blue-600 hover:underline"
                    >
                      Edit
                    </button>
                  </div>
                  <p className="font-bold text-sm text-emerald-700">
                    Free Full Access (All 9 Core Modules Unlocked)
                  </p>
                  <p className="text-xs text-zinc-600">
                    {selectedModules.length} module{selectedModules.length === 1 ? "" : "s"}{" "}
                    highlighted for your initial setup.
                  </p>
                </div>

                <div className="rounded-2xl border border-zinc-200 bg-zinc-50 p-5 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold uppercase tracking-wider text-zinc-500 flex items-center gap-1.5">
                      <Users className="w-3.5 h-3.5 text-blue-600" />
                      Initial Team Invites
                    </span>
                    <button
                      type="button"
                      onClick={() => setStep(4)}
                      className="text-xs font-bold text-blue-600 hover:underline"
                    >
                      Edit
                    </button>
                  </div>
                  {draftInvites.length > 0 ? (
                    <ul className="text-xs text-zinc-700 space-y-1">
                      {draftInvites.map((inv) => (
                        <li key={inv.id} className="truncate">
                          <span className="font-semibold">{inv.email}</span> (
                          {INVITE_ROLES.find((r) => r.id === inv.role)?.label ?? inv.role})
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="text-xs text-zinc-500">
                      Just you for now (Organization Admin). Invite teammates anytime later.
                    </p>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* Footer Navigation */}
          <div className="mt-8 pt-6 border-t border-zinc-100 flex items-center justify-between gap-3">
            {step > 1 ? (
              <button
                type="button"
                onClick={handleBack}
                disabled={isSubmitting}
                className="px-5 py-3 rounded-xl border border-zinc-200 bg-white hover:bg-zinc-50 text-zinc-700 text-sm font-bold inline-flex items-center gap-2 transition-colors disabled:opacity-50"
              >
                <ArrowLeft className="w-4 h-4" />
                Back
              </button>
            ) : (
              <div />
            )}

            {step < STEPS.length ? (
              <button
                type="button"
                onClick={handleNext}
                className="px-6 py-3 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-sm font-bold inline-flex items-center gap-2 shadow-sm transition-colors"
              >
                {step === 4 && draftInvites.length === 0 ? "Skip & Review" : "Continue"}
                <ArrowRight className="w-4 h-4" />
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void handleLaunchWorkspace()}
                disabled={isSubmitting}
                className="px-7 py-3 rounded-xl bg-linear-to-r from-blue-600 to-purple-600 hover:from-blue-700 hover:to-purple-700 text-white text-sm font-bold inline-flex items-center gap-2 shadow-md transition-all disabled:opacity-60"
              >
                {isSubmitting ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    Launching Workspace...
                  </>
                ) : (
                  <>
                    <Rocket className="w-4 h-4" />
                    Launch Workspace
                  </>
                )}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
