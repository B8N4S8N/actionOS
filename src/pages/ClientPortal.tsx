import React, { useCallback, useEffect, useState } from "react";
import { motion, AnimatePresence } from "motion/react";
import {
  AlertCircle,
  Building2,
  CheckCircle2,
  ClipboardList,
  FileText,
  Globe,
  Info,
  Loader2,
  MessageSquare,
  Plus,
  RefreshCw,
  Send,
  ShieldAlert,
  Upload,
  X,
} from "lucide-react";
import { apiFetch } from "../lib/api";

type PortalLanguage = "en" | "es";
type PortalTab = "requests" | "messages" | "documents";
type ActiveModal = "request" | "message" | "document" | null;
type RequestCategory =
  | "bed"
  | "shower"
  | "appointment"
  | "maintenance"
  | "supplies"
  | "support";
type RequestPriority = "low" | "normal" | "urgent";
type RequestStatus = "submitted" | "in_review" | "scheduled" | "completed";
type DocumentCategory =
  | "proof_of_residency"
  | "housing_checklist"
  | "id_intake_receipt"
  | "benefits_correspondence"
  | "other_operational"
  | "medical_record"
  | "prescription_medication"
  | "clinical_assessment"
  | "insurance_health_plan";

interface PortalProfileResponse {
  user: {
    id: string;
    firstName: string | null;
    lastName: string | null;
  };
  organization: {
    id: string;
    name: string;
  };
  facility: {
    id: string;
    name: string;
    address: string | null;
    type: string | null;
  } | null;
  language: PortalLanguage;
  counts: {
    requests: {
      total: number;
      active: number;
      submitted: number;
      in_review: number;
      scheduled: number;
      completed: number;
    };
    messages: number;
    documents: number;
  };
  capabilities: {
    storageConfigured: boolean;
    phiUploadsEnabled: boolean;
    maxFileSizeBytes: number;
    allowedMimeTypes: string[];
  };
}

interface PortalRequestItem {
  id: string;
  category: RequestCategory;
  title: string;
  description: string;
  preferred_time: string | null;
  priority: RequestPriority;
  status: RequestStatus;
  created_at: string;
}

interface PortalMessageItem {
  id: string;
  request_id: string | null;
  sender_type: string;
  subject: string | null;
  body: string;
  created_at: string;
}

interface PortalDocumentItem {
  id: string;
  category: DocumentCategory;
  contains_phi: boolean;
  file_name: string;
  mime_type: string;
  file_size_bytes: number;
  upload_status: string;
  notes: string | null;
  created_at: string;
}

interface ApiErrorBody {
  error?: string;
  code?: string;
}

const ALLOWED_MIME_TYPES = new Set([
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/webp",
]);

const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024;

const TRANSLATIONS = {
  en: {
    portalTitle: "Resident Portal",
    languageLabel: "Portal Language",
    welcomePrefix: "Welcome",
    refresh: "Refresh",
    retry: "Retry",
    loadingPortal: "Loading your portal...",
    loadErrorTitle: "Unable to load all portal information",
    requestsCardTitle: "Service Requests",
    requestsCardAction: "Submit a Request",
    activeRequestsCount: (n: number) => `${n} active`,
    messagesCardTitle: "Care Team Messages",
    messagesCardAction: "Message Care Team",
    messagesCount: (n: number) => `${n} ${n === 1 ? "message" : "messages"}`,
    documentsCardTitle: "Document Locker",
    documentsCardAction: "Upload a Document",
    documentsCount: (n: number) => `${n} ${n === 1 ? "document" : "documents"}`,
    storageReadyBadge: "Private Storage Ready",
    storageUnavailableBadge: "Storage Unavailable",
    facilityCardTitle: "Assigned Facility",
    noFacilityAssigned: "No facility assigned yet",
    tabs: {
      requests: "My Requests",
      messages: "Messages",
      documents: "Documents",
    },
    requestStatus: {
      submitted: "Submitted",
      in_review: "In Review",
      scheduled: "Scheduled",
      completed: "Completed",
    },
    requestCategories: {
      bed: "Bed Request",
      shower: "Shower Reservation",
      appointment: "Appointment",
      maintenance: "Maintenance",
      supplies: "Supplies",
      support: "General Support",
    },
    requestPriorities: {
      low: "Low",
      normal: "Normal",
      urgent: "Urgent",
    },
    documentCategories: {
      proof_of_residency: "Proof of Residency",
      housing_checklist: "Housing Checklist / Application",
      id_intake_receipt: "ID / Intake Receipt (Non-PHI)",
      benefits_correspondence: "Benefits / Mail Correspondence",
      other_operational: "Other Operational Document",
      medical_record: "Medical / Clinical Record (PHI)",
      prescription_medication: "Prescription / Medication (PHI)",
      clinical_assessment: "Clinical Assessment (PHI)",
      insurance_health_plan: "Health Insurance / Medicaid (PHI)",
    },
    operationalGroupLabel: "Operational Documents (Non-PHI)",
    phiGroupLabel: "Clinical / Medical Documents (PHI)",
    emptyRequestsTitle: "No requests yet",
    emptyRequestsBody:
      "Submit a request for a bed, shower slot, appointment, maintenance, or supplies.",
    emptyMessagesTitle: "No messages yet",
    emptyMessagesBody:
      "Send a message to your care and support team whenever you need an update.",
    emptyDocumentsTitle: "No uploaded documents yet",
    emptyDocumentsBody:
      "Upload operational documents like proof of residency or a housing checklist.",
    storageNotConfiguredNotice:
      "Private document storage is not configured in this environment yet. Uploads will become available once your organization connects private object storage.",
    phiDisabledNotice:
      "Clinical and medical (PHI) document uploads are disabled during this non-PHI operational pilot. Please only upload non-PHI operational documents.",
    newRequestModalTitle: "Submit a Service Request",
    requestCategoryLabel: "Request Category",
    requestTitleLabel: "Short Title",
    requestTitlePlaceholder: "e.g., Bottom bunk request or hallway light repair",
    requestDescriptionLabel: "Details",
    requestDescriptionPlaceholder:
      "Share any helpful details, accommodations, or timing notes...",
    requestPreferredTimeLabel: "Preferred Date or Time (optional)",
    requestPreferredTimePlaceholder: "e.g., Tomorrow at 2:00 PM",
    requestPriorityLabel: "Priority",
    submitRequestBtn: "Submit Request",
    submittingBtn: "Submitting...",
    requestSubmittedSuccess: "Your request was submitted.",
    newMessageModalTitle: "Message Care Team",
    messageSubjectLabel: "Subject (optional)",
    messageSubjectPlaceholder: "e.g., Follow-up on housing checklist",
    messageLinkedRequestLabel: "Related Request (optional)",
    messageNoLinkedRequest: "None",
    messageBodyLabel: "Message",
    messageBodyPlaceholder: "Write a message to your care or support team...",
    sendMessageBtn: "Send Message",
    sendingBtn: "Sending...",
    messageSentSuccess: "Your message was sent to your care team.",
    senderYou: "You",
    senderTeam: "Care Team",
    uploadDocModalTitle: "Upload a Private Document",
    docCategoryLabel: "Document Category",
    docFileLabel: "Select File (PDF, JPEG, PNG, WebP — max 10 MB)",
    docNotesLabel: "Notes (optional)",
    docNotesPlaceholder: "Optional description for your records",
    uploadDocBtn: "Upload Document",
    uploadingBtn: "Uploading...",
    docUploadedSuccess: "Your document was uploaded securely.",
    cancelBtn: "Cancel",
    errors: {
      missingFile: "Please choose a file to upload.",
      invalidMimeType:
        "Unsupported file type. Please choose a PDF, JPEG, PNG, or WebP file.",
      fileTooLarge: "File exceeds the 10 MB maximum size limit.",
      phiNotEnabled:
        "Clinical and medical (PHI) document uploads are disabled in this non-PHI operational pilot.",
      storageNotConfigured:
        "Private document storage is not configured in this environment yet. Your file was not uploaded.",
      binaryUploadFailed:
        "Could not transfer the file to private storage. Please try again later.",
      genericSubmit: "Unable to complete your request. Please check your input and try again.",
      networkError: "Unable to reach the server. Please check your connection and try again.",
    },
  },
  es: {
    portalTitle: "Portal de Residentes",
    languageLabel: "Idioma del Portal",
    welcomePrefix: "Bienvenido",
    refresh: "Actualizar",
    retry: "Reintentar",
    loadingPortal: "Cargando su portal...",
    loadErrorTitle: "No se pudo cargar toda la información del portal",
    requestsCardTitle: "Solicitudes de Servicio",
    requestsCardAction: "Enviar una Solicitud",
    activeRequestsCount: (n: number) => `${n} ${n === 1 ? "activa" : "activas"}`,
    messagesCardTitle: "Mensajes del Equipo de Apoyo",
    messagesCardAction: "Enviar Mensaje",
    messagesCount: (n: number) => `${n} ${n === 1 ? "mensaje" : "mensajes"}`,
    documentsCardTitle: "Casillero de Documentos",
    documentsCardAction: "Subir un Documento",
    documentsCount: (n: number) => `${n} ${n === 1 ? "documento" : "documentos"}`,
    storageReadyBadge: "Almacenamiento Privado Listo",
    storageUnavailableBadge: "Almacenamiento No Disponible",
    facilityCardTitle: "Instalación Asignada",
    noFacilityAssigned: "Aún no tiene una instalación asignada",
    tabs: {
      requests: "Mis Solicitudes",
      messages: "Mensajes",
      documents: "Documentos",
    },
    requestStatus: {
      submitted: "Enviada",
      in_review: "En Revisión",
      scheduled: "Programada",
      completed: "Completada",
    },
    requestCategories: {
      bed: "Solicitud de Cama",
      shower: "Reserva de Ducha",
      appointment: "Cita",
      maintenance: "Mantenimiento",
      supplies: "Suministros",
      support: "Apoyo General",
    },
    requestPriorities: {
      low: "Baja",
      normal: "Normal",
      urgent: "Urgente",
    },
    documentCategories: {
      proof_of_residency: "Comprobante de Residencia",
      housing_checklist: "Lista / Solicitud de Vivienda",
      id_intake_receipt: "Recibo de Identificación / Ingreso (Sin PHI)",
      benefits_correspondence: "Correspondencia de Beneficios / Correo",
      other_operational: "Otro Documento Operativo",
      medical_record: "Registro Médico / Clínico (PHI)",
      prescription_medication: "Receta / Medicamento (PHI)",
      clinical_assessment: "Evaluación Clínica (PHI)",
      insurance_health_plan: "Seguro Médico / Medicaid (PHI)",
    },
    operationalGroupLabel: "Documentos Operativos (Sin PHI)",
    phiGroupLabel: "Documentos Clínicos / Médicos (PHI)",
    emptyRequestsTitle: "Aún no hay solicitudes",
    emptyRequestsBody:
      "Envíe una solicitud de cama, ducha, cita, mantenimiento o suministros.",
    emptyMessagesTitle: "Aún no hay mensajes",
    emptyMessagesBody:
      "Envíe un mensaje a su equipo de apoyo cuando necesite una actualización.",
    emptyDocumentsTitle: "Aún no hay documentos subidos",
    emptyDocumentsBody:
      "Suba documentos operativos como comprobante de residencia o solicitud de vivienda.",
    storageNotConfiguredNotice:
      "El almacenamiento privado de documentos aún no está configurado en este entorno. Las cargas estarán disponibles cuando su organización conecte almacenamiento privado.",
    phiDisabledNotice:
      "La carga de documentos clínicos y médicos (PHI) está deshabilitada durante este piloto operativo sin PHI. Por favor suba solo documentos operativos sin PHI.",
    newRequestModalTitle: "Enviar una Solicitud de Servicio",
    requestCategoryLabel: "Categoría de Solicitud",
    requestTitleLabel: "Título Breve",
    requestTitlePlaceholder: "ej., Solicitud de litera inferior o reparación de luz",
    requestDescriptionLabel: "Detalles",
    requestDescriptionPlaceholder:
      "Comparta detalles útiles, adaptaciones o preferencias de horario...",
    requestPreferredTimeLabel: "Fecha u Hora Preferida (opcional)",
    requestPreferredTimePlaceholder: "ej., Mañana a las 2:00 PM",
    requestPriorityLabel: "Prioridad",
    submitRequestBtn: "Enviar Solicitud",
    submittingBtn: "Enviando...",
    requestSubmittedSuccess: "Su solicitud fue enviada.",
    newMessageModalTitle: "Mensaje al Equipo de Apoyo",
    messageSubjectLabel: "Asunto (opcional)",
    messageSubjectPlaceholder: "ej., Seguimiento de solicitud de vivienda",
    messageLinkedRequestLabel: "Solicitud Relacionada (opcional)",
    messageNoLinkedRequest: "Ninguna",
    messageBodyLabel: "Mensaje",
    messageBodyPlaceholder: "Escriba un mensaje para su equipo de apoyo...",
    sendMessageBtn: "Enviar Mensaje",
    sendingBtn: "Enviando...",
    messageSentSuccess: "Su mensaje fue enviado a su equipo de apoyo.",
    senderYou: "Usted",
    senderTeam: "Equipo de Apoyo",
    uploadDocModalTitle: "Subir un Documento Privado",
    docCategoryLabel: "Categoría de Documento",
    docFileLabel: "Seleccionar Archivo (PDF, JPEG, PNG, WebP — máx. 10 MB)",
    docNotesLabel: "Notas (opcional)",
    docNotesPlaceholder: "Descripción opcional para sus registros",
    uploadDocBtn: "Subir Documento",
    uploadingBtn: "Subiendo...",
    docUploadedSuccess: "Su documento se subió de forma segura.",
    cancelBtn: "Cancelar",
    errors: {
      missingFile: "Por favor seleccione un archivo para subir.",
      invalidMimeType:
        "Tipo de archivo no admitido. Elija un archivo PDF, JPEG, PNG o WebP.",
      fileTooLarge: "El archivo supera el límite máximo de 10 MB.",
      phiNotEnabled:
        "La carga de documentos clínicos y médicos (PHI) está deshabilitada en este piloto operativo sin PHI.",
      storageNotConfigured:
        "El almacenamiento privado de documentos aún no está configurado en este entorno. Su archivo no fue subido.",
      binaryUploadFailed:
        "No se pudo transferir el archivo al almacenamiento privado. Inténtelo más tarde.",
      genericSubmit:
        "No se pudo completar su solicitud. Revise los datos e inténtelo de nuevo.",
      networkError:
        "No se pudo conectar con el servidor. Revise su conexión e inténtelo de nuevo.",
    },
  },
} as const;

const STATUS_BADGE_STYLES: Record<RequestStatus, string> = {
  submitted: "bg-blue-50 text-blue-700 border-blue-200",
  in_review: "bg-amber-50 text-amber-800 border-amber-200",
  scheduled: "bg-purple-50 text-purple-700 border-purple-200",
  completed: "bg-emerald-50 text-emerald-700 border-emerald-200",
};

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDate(iso: string, language: PortalLanguage): string {
  try {
    return new Intl.DateTimeFormat(language === "es" ? "es-US" : "en-US", {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

async function parseErrorResponse(res: Response): Promise<ApiErrorBody> {
  try {
    return (await res.json()) as ApiErrorBody;
  } catch {
    return { error: `HTTP ${res.status}` };
  }
}

export default function ClientPortal() {
  const [language, setLanguage] = useState<PortalLanguage>("en");
  const [activeTab, setActiveTab] = useState<PortalTab>("requests");
  const [activeModal, setActiveModal] = useState<ActiveModal>(null);

  const [profile, setProfile] = useState<PortalProfileResponse | null>(null);
  const [requests, setRequests] = useState<PortalRequestItem[]>([]);
  const [messages, setMessages] = useState<PortalMessageItem[]>([]);
  const [documents, setDocuments] = useState<PortalDocumentItem[]>([]);

  const [isLoading, setIsLoading] = useState(true);
  const [loadErrors, setLoadErrors] = useState<string[]>([]);
  const [successBanner, setSuccessBanner] = useState<string | null>(null);

  // Request form state
  const [reqCategory, setReqCategory] = useState<RequestCategory>("bed");
  const [reqTitle, setReqTitle] = useState("");
  const [reqDescription, setReqDescription] = useState("");
  const [reqPreferredTime, setReqPreferredTime] = useState("");
  const [reqPriority, setReqPriority] = useState<RequestPriority>("normal");

  // Message form state
  const [msgSubject, setMsgSubject] = useState("");
  const [msgRequestId, setMsgRequestId] = useState("");
  const [msgBody, setMsgBody] = useState("");

  // Document upload state
  const [docCategory, setDocCategory] = useState<DocumentCategory>("proof_of_residency");
  const [docFile, setDocFile] = useState<File | null>(null);
  const [docNotes, setDocNotes] = useState("");

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);

  const t = TRANSLATIONS[language];

  const loadPortalData = useCallback(async (syncLanguageFromServer = false) => {
    setIsLoading(true);
    setLoadErrors([]);

    const errors: string[] = [];

    try {
      const [meRes, reqRes, msgRes, docRes] = await Promise.all([
        apiFetch("/api/portal/me"),
        apiFetch("/api/portal/requests"),
        apiFetch("/api/portal/messages"),
        apiFetch("/api/portal/documents"),
      ]);

      if (meRes.ok) {
        const meData = (await meRes.json()) as PortalProfileResponse;
        setProfile(meData);
        if (syncLanguageFromServer && (meData.language === "en" || meData.language === "es")) {
          setLanguage(meData.language);
        }
      } else {
        const err = await parseErrorResponse(meRes);
        errors.push(err.error || "Failed to load resident profile.");
      }

      if (reqRes.ok) {
        const reqData = (await reqRes.json()) as { requests?: PortalRequestItem[] };
        setRequests(Array.isArray(reqData.requests) ? reqData.requests : []);
      } else {
        const err = await parseErrorResponse(reqRes);
        errors.push(err.error || "Failed to load requests.");
      }

      if (msgRes.ok) {
        const msgData = (await msgRes.json()) as { messages?: PortalMessageItem[] };
        setMessages(Array.isArray(msgData.messages) ? msgData.messages : []);
      } else {
        const err = await parseErrorResponse(msgRes);
        errors.push(err.error || "Failed to load messages.");
      }

      if (docRes.ok) {
        const docData = (await docRes.json()) as { documents?: PortalDocumentItem[] };
        setDocuments(Array.isArray(docData.documents) ? docData.documents : []);
      } else {
        const err = await parseErrorResponse(docRes);
        errors.push(err.error || "Failed to load documents.");
      }
    } catch {
      errors.push("Network error while contacting the portal API.");
    } finally {
      setLoadErrors(errors);
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadPortalData(true);
  }, [loadPortalData]);

  const handleLanguageChange = async (nextLang: PortalLanguage) => {
    setLanguage(nextLang);
    try {
      await apiFetch("/api/portal/me", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ language: nextLang }),
      });
    } catch {
      // Language still updates locally even if preference persistence fails transiently
    }
  };

  const openModal = (modal: ActiveModal) => {
    setModalError(null);
    setSuccessBanner(null);
    setActiveModal(modal);
  };

  const closeModal = () => {
    if (isSubmitting) return;
    setActiveModal(null);
    setModalError(null);
  };

  const handleCreateRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    setModalError(null);
    setIsSubmitting(true);

    try {
      const response = await apiFetch("/api/portal/requests", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          category: reqCategory,
          title: reqTitle.trim(),
          description: reqDescription.trim(),
          preferred_time: reqPreferredTime.trim() || null,
          priority: reqPriority,
        }),
      });

      if (!response.ok) {
        const err = await parseErrorResponse(response);
        setModalError(err.error || t.errors.genericSubmit);
        return;
      }

      setReqTitle("");
      setReqDescription("");
      setReqPreferredTime("");
      setReqPriority("normal");
      setActiveModal(null);
      setActiveTab("requests");
      setSuccessBanner(t.requestSubmittedSuccess);
      await loadPortalData(false);
    } catch {
      setModalError(t.errors.networkError);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleSendMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    setModalError(null);
    setIsSubmitting(true);

    try {
      const response = await apiFetch("/api/portal/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          subject: msgSubject.trim() || null,
          request_id: msgRequestId || null,
          body: msgBody.trim(),
        }),
      });

      if (!response.ok) {
        const err = await parseErrorResponse(response);
        setModalError(err.error || t.errors.genericSubmit);
        return;
      }

      setMsgSubject("");
      setMsgRequestId("");
      setMsgBody("");
      setActiveModal(null);
      setActiveTab("messages");
      setSuccessBanner(t.messageSentSuccess);
      await loadPortalData(false);
    } catch {
      setModalError(t.errors.networkError);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleUploadDocument = async (e: React.FormEvent) => {
    e.preventDefault();
    setModalError(null);

    if (!docFile) {
      setModalError(t.errors.missingFile);
      return;
    }

    const mimeType = docFile.type.toLowerCase();
    if (!ALLOWED_MIME_TYPES.has(mimeType)) {
      setModalError(t.errors.invalidMimeType);
      return;
    }

    const maxBytes = profile?.capabilities.maxFileSizeBytes ?? DEFAULT_MAX_FILE_BYTES;
    if (docFile.size <= 0 || docFile.size > maxBytes) {
      setModalError(t.errors.fileTooLarge);
      return;
    }

    setIsSubmitting(true);

    try {
      const uploadUrlRes = await apiFetch("/api/portal/documents/upload-url", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          file_name: docFile.name,
          mime_type: mimeType,
          file_size_bytes: docFile.size,
          category: docCategory,
        }),
      });

      if (!uploadUrlRes.ok) {
        const err = await parseErrorResponse(uploadUrlRes);
        if (err.code === "PHI_NOT_ENABLED") {
          setModalError(t.errors.phiNotEnabled);
        } else if (err.code === "STORAGE_NOT_CONFIGURED") {
          setModalError(t.errors.storageNotConfigured);
        } else {
          setModalError(err.error || t.errors.genericSubmit);
        }
        return;
      }

      const grant = (await uploadUrlRes.json()) as {
        uploadUrl: string;
        storageKey: string;
        method?: string;
        headers?: Record<string, string>;
      };

      const binaryUploadRes = await fetch(grant.uploadUrl, {
        method: grant.method || "PUT",
        headers: grant.headers ?? { "Content-Type": mimeType },
        body: docFile,
      });

      if (!binaryUploadRes.ok) {
        setModalError(t.errors.binaryUploadFailed);
        return;
      }

      const registerRes = await apiFetch("/api/portal/documents", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          storage_key: grant.storageKey,
          file_name: docFile.name,
          mime_type: mimeType,
          file_size_bytes: docFile.size,
          category: docCategory,
          notes: docNotes.trim() || null,
        }),
      });

      if (!registerRes.ok) {
        const err = await parseErrorResponse(registerRes);
        setModalError(err.error || t.errors.genericSubmit);
        return;
      }

      setDocFile(null);
      setDocNotes("");
      setActiveModal(null);
      setActiveTab("documents");
      setSuccessBanner(t.docUploadedSuccess);
      await loadPortalData(false);
    } catch {
      setModalError(t.errors.networkError);
    } finally {
      setIsSubmitting(false);
    }
  };

  const activeRequestCount =
    profile?.counts.requests.active ??
    requests.filter((r) => r.status !== "completed").length;
  const messageCount = profile?.counts.messages ?? messages.length;
  const documentCount = profile?.counts.documents ?? documents.length;
  const storageConfigured = profile?.capabilities.storageConfigured ?? false;
  const phiUploadsEnabled = profile?.capabilities.phiUploadsEnabled ?? false;

  return (
    <div className="min-h-screen bg-zinc-50 p-4 sm:p-6 md:p-10 max-w-4xl mx-auto pb-24">
      <header className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 mb-6">
        <div>
          {profile?.organization.name && (
            <p className="text-xs font-semibold uppercase tracking-wider text-emerald-700 mb-1">
              {profile.organization.name}
            </p>
          )}
          <h1 className="text-3xl font-bold tracking-tight text-zinc-900">
            {t.portalTitle}
          </h1>
          {profile?.user.firstName && (
            <p className="text-sm text-zinc-600 mt-1">
              {t.welcomePrefix}, {profile.user.firstName}
            </p>
          )}
        </div>

        <div className="flex items-center gap-3 self-start sm:self-auto">
          <button
            type="button"
            onClick={() => void loadPortalData(false)}
            disabled={isLoading}
            className="inline-flex items-center gap-1.5 bg-white px-3.5 py-2 rounded-full shadow-sm border border-zinc-200 text-sm font-medium text-zinc-700 hover:bg-zinc-100 transition-colors disabled:opacity-50"
          >
            <RefreshCw size={15} className={isLoading ? "animate-spin" : ""} />
            <span>{t.refresh}</span>
          </button>

          <div className="flex items-center gap-2 bg-white px-4 py-2 rounded-full shadow-sm border border-zinc-200">
            <Globe size={18} className="text-zinc-500" />
            <select
              aria-label={t.languageLabel}
              value={language}
              onChange={(e) => void handleLanguageChange(e.target.value as PortalLanguage)}
              className="bg-transparent border-none focus:ring-0 text-sm font-medium cursor-pointer"
            >
              <option value="en">English</option>
              <option value="es">Español</option>
            </select>
          </div>
        </div>
      </header>

      {loadErrors.length > 0 && (
        <div
          role="alert"
          className="mb-6 p-4 rounded-2xl bg-red-50 border border-red-200 text-red-900 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
        >
          <div className="flex items-start gap-3">
            <AlertCircle size={20} className="text-red-600 shrink-0 mt-0.5" />
            <div className="text-sm">
              <p className="font-semibold">{t.loadErrorTitle}</p>
              <p className="text-red-700 mt-0.5">{loadErrors[0]}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void loadPortalData(false)}
            className="px-4 py-2 rounded-xl bg-red-600 text-white text-xs font-bold hover:bg-red-700 transition-colors self-start sm:self-auto"
          >
            {t.retry}
          </button>
        </div>
      )}

      {successBanner && (
        <div
          role="status"
          className="mb-6 p-4 rounded-2xl bg-emerald-50 border border-emerald-200 text-emerald-950 flex items-center justify-between gap-3"
        >
          <div className="flex items-center gap-2.5 text-sm font-medium">
            <CheckCircle2 size={18} className="text-emerald-600 shrink-0" />
            <span>{successBanner}</span>
          </div>
          <button
            type="button"
            onClick={() => setSuccessBanner(null)}
            aria-label={t.cancelBtn}
            className="text-emerald-700 hover:text-emerald-900"
          >
            <X size={16} />
          </button>
        </div>
      )}

      {isLoading && !profile ? (
        <div className="bg-white rounded-3xl border border-zinc-200 p-10 text-center text-zinc-500 flex flex-col items-center gap-3">
          <Loader2 size={28} className="animate-spin text-emerald-600" />
          <p className="text-sm font-medium">{t.loadingPortal}</p>
        </div>
      ) : (
        <>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-5 mb-8">
            <motion.button
              type="button"
              whileHover={{ scale: 1.01 }}
              whileTap={{ scale: 0.99 }}
              onClick={() => openModal("request")}
              className="text-left bg-white p-6 rounded-3xl shadow-sm border border-zinc-200 hover:border-blue-300 transition-colors"
            >
              <div className="flex items-start justify-between mb-4">
                <div className="w-12 h-12 bg-blue-100 text-blue-600 rounded-2xl flex items-center justify-center">
                  <ClipboardList size={24} />
                </div>
                <span className="px-2.5 py-1 rounded-full bg-blue-50 text-blue-700 text-xs font-semibold">
                  {t.activeRequestsCount(activeRequestCount)}
                </span>
              </div>
              <h2 className="text-lg font-bold text-zinc-900">{t.requestsCardTitle}</h2>
              <p className="text-sm text-blue-600 font-semibold mt-4">
                {t.requestsCardAction} &rarr;
              </p>
            </motion.button>

            <motion.button
              type="button"
              whileHover={{ scale: 1.01 }}
              whileTap={{ scale: 0.99 }}
              onClick={() => openModal("message")}
              className="text-left bg-white p-6 rounded-3xl shadow-sm border border-zinc-200 hover:border-emerald-300 transition-colors"
            >
              <div className="flex items-start justify-between mb-4">
                <div className="w-12 h-12 bg-emerald-100 text-emerald-600 rounded-2xl flex items-center justify-center">
                  <MessageSquare size={24} />
                </div>
                <span className="px-2.5 py-1 rounded-full bg-emerald-50 text-emerald-700 text-xs font-semibold">
                  {t.messagesCount(messageCount)}
                </span>
              </div>
              <h2 className="text-lg font-bold text-zinc-900">{t.messagesCardTitle}</h2>
              <p className="text-sm text-emerald-600 font-semibold mt-4">
                {t.messagesCardAction} &rarr;
              </p>
            </motion.button>

            <motion.button
              type="button"
              whileHover={{ scale: 1.01 }}
              whileTap={{ scale: 0.99 }}
              onClick={() => openModal("document")}
              className="text-left bg-white p-6 rounded-3xl shadow-sm border border-zinc-200 hover:border-purple-300 transition-colors"
            >
              <div className="flex items-start justify-between mb-4">
                <div className="w-12 h-12 bg-purple-100 text-purple-600 rounded-2xl flex items-center justify-center">
                  <FileText size={24} />
                </div>
                <span
                  className={`px-2.5 py-1 rounded-full text-xs font-semibold ${
                    storageConfigured
                      ? "bg-purple-50 text-purple-700"
                      : "bg-amber-50 text-amber-800"
                  }`}
                >
                  {storageConfigured ? t.storageReadyBadge : t.storageUnavailableBadge}
                </span>
              </div>
              <h2 className="text-lg font-bold text-zinc-900">{t.documentsCardTitle}</h2>
              <p className="text-xs text-zinc-500 mt-1">{t.documentsCount(documentCount)}</p>
              <p className="text-sm text-purple-600 font-semibold mt-3">
                {t.documentsCardAction} &rarr;
              </p>
            </motion.button>

            <div className="bg-white p-6 rounded-3xl shadow-sm border border-zinc-200">
              <div className="flex items-start justify-between mb-4">
                <div className="w-12 h-12 bg-amber-100 text-amber-700 rounded-2xl flex items-center justify-center">
                  <Building2 size={24} />
                </div>
                {profile?.facility?.type && (
                  <span className="px-2.5 py-1 rounded-full bg-zinc-100 text-zinc-700 text-xs font-semibold">
                    {profile.facility.type}
                  </span>
                )}
              </div>
              <h2 className="text-lg font-bold text-zinc-900">{t.facilityCardTitle}</h2>
              {profile?.facility ? (
                <div className="mt-2 space-y-0.5">
                  <p className="text-sm font-semibold text-zinc-800">
                    {profile.facility.name}
                  </p>
                  {profile.facility.address && (
                    <p className="text-xs text-zinc-500">{profile.facility.address}</p>
                  )}
                </div>
              ) : (
                <p className="text-sm text-zinc-500 mt-2">{t.noFacilityAssigned}</p>
              )}
            </div>
          </div>

          <section className="bg-white rounded-3xl shadow-sm border border-zinc-200 overflow-hidden">
            <div
              role="tablist"
              aria-label={t.portalTitle}
              className="flex border-b border-zinc-200 bg-zinc-50/70 px-3 pt-3 gap-2 overflow-x-auto"
            >
              {(["requests", "messages", "documents"] as const).map((tabKey) => {
                const isSelected = activeTab === tabKey;
                return (
                  <button
                    key={tabKey}
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    onClick={() => setActiveTab(tabKey)}
                    className={`px-4 py-2.5 text-sm font-semibold rounded-t-2xl transition-colors whitespace-nowrap ${
                      isSelected
                        ? "bg-white text-zinc-900 border border-b-white border-zinc-200 -mb-px"
                        : "text-zinc-500 hover:text-zinc-800"
                    }`}
                  >
                    {t.tabs[tabKey]}
                  </button>
                );
              })}
            </div>

            <div className="p-5 sm:p-6">
              {activeTab === "requests" && (
                <div>
                  <div className="flex items-center justify-between mb-4">
                    <h3 className="text-lg font-bold text-zinc-900">{t.tabs.requests}</h3>
                    <button
                      type="button"
                      onClick={() => openModal("request")}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold transition-colors"
                    >
                      <Plus size={15} />
                      <span>{t.requestsCardAction}</span>
                    </button>
                  </div>

                  {requests.length === 0 ? (
                    <div className="rounded-2xl border border-dashed border-zinc-200 p-8 text-center">
                      <p className="font-semibold text-zinc-800">{t.emptyRequestsTitle}</p>
                      <p className="text-sm text-zinc-500 mt-1">{t.emptyRequestsBody}</p>
                    </div>
                  ) : (
                    <ul className="space-y-3">
                      {requests.map((item) => (
                        <li
                          key={item.id}
                          className="p-4 rounded-2xl border border-zinc-200 bg-zinc-50/50"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2 mb-1.5">
                            <div className="flex items-center gap-2">
                              <span className="px-2.5 py-0.5 rounded-full bg-zinc-200/80 text-zinc-700 text-xs font-semibold">
                                {t.requestCategories[item.category] ?? item.category}
                              </span>
                              <span
                                className={`px-2.5 py-0.5 rounded-full border text-xs font-semibold ${
                                  STATUS_BADGE_STYLES[item.status] ??
                                  "bg-zinc-100 text-zinc-700 border-zinc-200"
                                }`}
                              >
                                {t.requestStatus[item.status] ?? item.status}
                              </span>
                            </div>
                            <span className="text-xs text-zinc-500">
                              {formatDate(item.created_at, language)}
                            </span>
                          </div>
                          <p className="font-semibold text-zinc-900">{item.title}</p>
                          <p className="text-sm text-zinc-600 mt-1">{item.description}</p>
                          {item.preferred_time && (
                            <p className="text-xs text-zinc-500 mt-2">
                              {t.requestPreferredTimeLabel}: {item.preferred_time}
                            </p>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              {activeTab === "messages" && (
                <div>
                  <div className="flex items-center justify-between mb-4">
                    <h3 className="text-lg font-bold text-zinc-900">{t.tabs.messages}</h3>
                    <button
                      type="button"
                      onClick={() => openModal("message")}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold transition-colors"
                    >
                      <Send size={14} />
                      <span>{t.messagesCardAction}</span>
                    </button>
                  </div>

                  {messages.length === 0 ? (
                    <div className="rounded-2xl border border-dashed border-zinc-200 p-8 text-center">
                      <p className="font-semibold text-zinc-800">{t.emptyMessagesTitle}</p>
                      <p className="text-sm text-zinc-500 mt-1">{t.emptyMessagesBody}</p>
                    </div>
                  ) : (
                    <ul className="space-y-3">
                      {messages.map((msg) => (
                        <li
                          key={msg.id}
                          className="p-4 rounded-2xl border border-zinc-200 bg-zinc-50/50"
                        >
                          <div className="flex items-center justify-between gap-2 mb-1">
                            <span className="text-xs font-bold uppercase tracking-wide text-emerald-700">
                              {msg.sender_type === "resident" ? t.senderYou : t.senderTeam}
                            </span>
                            <span className="text-xs text-zinc-500">
                              {formatDate(msg.created_at, language)}
                            </span>
                          </div>
                          {msg.subject && (
                            <p className="font-semibold text-zinc-900 text-sm mb-1">
                              {msg.subject}
                            </p>
                          )}
                          <p className="text-sm text-zinc-700 whitespace-pre-wrap">{msg.body}</p>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              {activeTab === "documents" && (
                <div className="space-y-4">
                  <div className="flex items-center justify-between">
                    <h3 className="text-lg font-bold text-zinc-900">{t.tabs.documents}</h3>
                    <button
                      type="button"
                      onClick={() => openModal("document")}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-purple-600 hover:bg-purple-700 text-white text-xs font-bold transition-colors"
                    >
                      <Upload size={14} />
                      <span>{t.documentsCardAction}</span>
                    </button>
                  </div>

                  {!storageConfigured && (
                    <div
                      role="status"
                      className="p-3.5 rounded-2xl bg-amber-50 border border-amber-200 text-amber-950 text-xs leading-relaxed flex items-start gap-2.5"
                    >
                      <Info size={16} className="text-amber-700 shrink-0 mt-0.5" />
                      <span>{t.storageNotConfiguredNotice}</span>
                    </div>
                  )}

                  {!phiUploadsEnabled && (
                    <div
                      role="status"
                      className="p-3.5 rounded-2xl bg-blue-50 border border-blue-200 text-blue-950 text-xs leading-relaxed flex items-start gap-2.5"
                    >
                      <ShieldAlert size={16} className="text-blue-700 shrink-0 mt-0.5" />
                      <span>{t.phiDisabledNotice}</span>
                    </div>
                  )}

                  {documents.length === 0 ? (
                    <div className="rounded-2xl border border-dashed border-zinc-200 p-8 text-center">
                      <p className="font-semibold text-zinc-800">{t.emptyDocumentsTitle}</p>
                      <p className="text-sm text-zinc-500 mt-1">{t.emptyDocumentsBody}</p>
                    </div>
                  ) : (
                    <ul className="space-y-3">
                      {documents.map((doc) => (
                        <li
                          key={doc.id}
                          className="p-4 rounded-2xl border border-zinc-200 bg-zinc-50/50 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                        >
                          <div>
                            <p className="font-semibold text-zinc-900 text-sm">{doc.file_name}</p>
                            <p className="text-xs text-zinc-500 mt-0.5">
                              {t.documentCategories[doc.category] ?? doc.category} &bull;{" "}
                              {formatFileSize(doc.file_size_bytes)} &bull;{" "}
                              {formatDate(doc.created_at, language)}
                            </p>
                            {doc.notes && (
                              <p className="text-xs text-zinc-600 mt-1">{doc.notes}</p>
                            )}
                          </div>
                          <span className="self-start sm:self-center px-2.5 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 text-xs font-semibold">
                            {doc.upload_status}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </div>
          </section>
        </>
      )}

      <AnimatePresence>
        {activeModal === "request" && (
          <div className="fixed inset-0 bg-black/50 backdrop-blur-sm z-50 flex items-center justify-center p-4">
            <motion.div
              role="dialog"
              aria-modal="true"
              aria-labelledby="portal-request-modal-title"
              initial={{ scale: 0.95, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={{ scale: 0.95, opacity: 0 }}
              className="bg-white rounded-3xl shadow-xl max-w-md w-full p-6 sm:p-8 relative max-h-[90vh] overflow-y-auto"
            >
              <button
                type="button"
                onClick={closeModal}
                aria-label={t.cancelBtn}
                className="absolute top-6 right-6 text-zinc-400 hover:text-zinc-600"
              >
                <X size={22} />
              </button>

              <h2 id="portal-request-modal-title" className="text-xl font-bold mb-4 pr-8">
                {t.newRequestModalTitle}
              </h2>

              {modalError && (
                <div
                  role="alert"
                  className="mb-4 p-3 rounded-xl bg-red-50 border border-red-200 text-xs text-red-800 flex items-start gap-2"
                >
                  <AlertCircle size={15} className="shrink-0 mt-0.5 text-red-600" />
                  <span>{modalError}</span>
                </div>
              )}

              <form onSubmit={(e) => void handleCreateRequest(e)} className="space-y-4">
                <div>
                  <label
                    htmlFor="portal-req-category"
                    className="block text-xs font-bold text-zinc-600 uppercase mb-1"
                  >
                    {t.requestCategoryLabel}
                  </label>
                  <select
                    id="portal-req-category"
                    value={reqCategory}
                    onChange={(e) => setReqCategory(e.target.value as RequestCategory)}
                    className="w-full bg-zinc-100 border border-zinc-200 rounded-xl px-4 py-2.5 text-sm"
                  >
                    {(
                      ["bed", "shower", "appointment", "maintenance", "supplies", "support"] as const
                    ).map((cat) => (
                      <option key={cat} value={cat}>
                        {t.requestCategories[cat]}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label
                    htmlFor="portal-req-title"
                    className="block text-xs font-bold text-zinc-600 uppercase mb-1"
                  >
                    {t.requestTitleLabel}
                  </label>
                  <input
                    id="portal-req-title"
                    type="text"
                    required
                    minLength={2}
                    maxLength={160}
                    value={reqTitle}
                    onChange={(e) => setReqTitle(e.target.value)}
                    placeholder={t.requestTitlePlaceholder}
                    className="w-full bg-zinc-100 border border-zinc-200 rounded-xl px-4 py-2.5 text-sm"
                  />
                </div>

                <div>
                  <label
                    htmlFor="portal-req-description"
                    className="block text-xs font-bold text-zinc-600 uppercase mb-1"
                  >
                    {t.requestDescriptionLabel}
                  </label>
                  <textarea
                    id="portal-req-description"
                    required
                    minLength={2}
                    maxLength={2000}
                    rows={3}
                    value={reqDescription}
                    onChange={(e) => setReqDescription(e.target.value)}
                    placeholder={t.requestDescriptionPlaceholder}
                    className="w-full bg-zinc-100 border border-zinc-200 rounded-xl px-4 py-2.5 text-sm"
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label
                      htmlFor="portal-req-preferred-time"
                      className="block text-xs font-bold text-zinc-600 uppercase mb-1"
                    >
                      {t.requestPreferredTimeLabel}
                    </label>
                    <input
                      id="portal-req-preferred-time"
                      type="text"
                      maxLength={120}
                      value={reqPreferredTime}
                      onChange={(e) => setReqPreferredTime(e.target.value)}
                      placeholder={t.requestPreferredTimePlaceholder}
                      className="w-full bg-zinc-100 border border-zinc-200 rounded-xl px-3.5 py-2.5 text-sm"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="portal-req-priority"
                      className="block text-xs font-bold text-zinc-600 uppercase mb-1"
                    >
                      {t.requestPriorityLabel}
                    </label>
                    <select
                      id="portal-req-priority"
                      value={reqPriority}
                      onChange={(e) => setReqPriority(e.target.value as RequestPriority)}
                      className="w-full bg-zinc-100 border border-zinc-200 rounded-xl px-3.5 py-2.5 text-sm"
                    >
                      {(["low", "normal", "urgent"] as const).map((p) => (
                        <option key={p} value={p}>
                          {t.requestPriorities[p]}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div className="flex gap-3 pt-2">
                  <button
                    type="button"
                    onClick={closeModal}
                    disabled={isSubmitting}
                    className="flex-1 py-3 bg-zinc-100 hover:bg-zinc-200 text-zinc-700 rounded-xl font-bold text-sm transition-colors"
                  >
                    {t.cancelBtn}
                  </button>
                  <button
                    type="submit"
                    disabled={isSubmitting}
                    className="flex-1 py-3 bg-blue-600 hover:bg-blue-700 text-white rounded-xl font-bold text-sm transition-colors disabled:opacity-50"
                  >
                    {isSubmitting ? t.submittingBtn : t.submitRequestBtn}
                  </button>
                </div>
              </form>
            </motion.div>
          </div>
        )}

        {activeModal === "message" && (
          <div className="fixed inset-0 bg-black/50 backdrop-blur-sm z-50 flex items-center justify-center p-4">
            <motion.div
              role="dialog"
              aria-modal="true"
              aria-labelledby="portal-message-modal-title"
              initial={{ scale: 0.95, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={{ scale: 0.95, opacity: 0 }}
              className="bg-white rounded-3xl shadow-xl max-w-md w-full p-6 sm:p-8 relative max-h-[90vh] overflow-y-auto"
            >
              <button
                type="button"
                onClick={closeModal}
                aria-label={t.cancelBtn}
                className="absolute top-6 right-6 text-zinc-400 hover:text-zinc-600"
              >
                <X size={22} />
              </button>

              <h2 id="portal-message-modal-title" className="text-xl font-bold mb-4 pr-8">
                {t.newMessageModalTitle}
              </h2>

              {modalError && (
                <div
                  role="alert"
                  className="mb-4 p-3 rounded-xl bg-red-50 border border-red-200 text-xs text-red-800 flex items-start gap-2"
                >
                  <AlertCircle size={15} className="shrink-0 mt-0.5 text-red-600" />
                  <span>{modalError}</span>
                </div>
              )}

              <form onSubmit={(e) => void handleSendMessage(e)} className="space-y-4">
                <div>
                  <label
                    htmlFor="portal-msg-subject"
                    className="block text-xs font-bold text-zinc-600 uppercase mb-1"
                  >
                    {t.messageSubjectLabel}
                  </label>
                  <input
                    id="portal-msg-subject"
                    type="text"
                    maxLength={160}
                    value={msgSubject}
                    onChange={(e) => setMsgSubject(e.target.value)}
                    placeholder={t.messageSubjectPlaceholder}
                    className="w-full bg-zinc-100 border border-zinc-200 rounded-xl px-4 py-2.5 text-sm"
                  />
                </div>

                {requests.length > 0 && (
                  <div>
                    <label
                      htmlFor="portal-msg-request"
                      className="block text-xs font-bold text-zinc-600 uppercase mb-1"
                    >
                      {t.messageLinkedRequestLabel}
                    </label>
                    <select
                      id="portal-msg-request"
                      value={msgRequestId}
                      onChange={(e) => setMsgRequestId(e.target.value)}
                      className="w-full bg-zinc-100 border border-zinc-200 rounded-xl px-4 py-2.5 text-sm"
                    >
                      <option value="">{t.messageNoLinkedRequest}</option>
                      {requests.map((reqItem) => (
                        <option key={reqItem.id} value={reqItem.id}>
                          {reqItem.title}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                <div>
                  <label
                    htmlFor="portal-msg-body"
                    className="block text-xs font-bold text-zinc-600 uppercase mb-1"
                  >
                    {t.messageBodyLabel}
                  </label>
                  <textarea
                    id="portal-msg-body"
                    required
                    minLength={1}
                    maxLength={2000}
                    rows={4}
                    value={msgBody}
                    onChange={(e) => setMsgBody(e.target.value)}
                    placeholder={t.messageBodyPlaceholder}
                    className="w-full bg-zinc-100 border border-zinc-200 rounded-xl px-4 py-2.5 text-sm"
                  />
                </div>

                <div className="flex gap-3 pt-2">
                  <button
                    type="button"
                    onClick={closeModal}
                    disabled={isSubmitting}
                    className="flex-1 py-3 bg-zinc-100 hover:bg-zinc-200 text-zinc-700 rounded-xl font-bold text-sm transition-colors"
                  >
                    {t.cancelBtn}
                  </button>
                  <button
                    type="submit"
                    disabled={isSubmitting}
                    className="flex-1 py-3 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl font-bold text-sm transition-colors disabled:opacity-50"
                  >
                    {isSubmitting ? t.sendingBtn : t.sendMessageBtn}
                  </button>
                </div>
              </form>
            </motion.div>
          </div>
        )}

        {activeModal === "document" && (
          <div className="fixed inset-0 bg-black/50 backdrop-blur-sm z-50 flex items-center justify-center p-4">
            <motion.div
              role="dialog"
              aria-modal="true"
              aria-labelledby="portal-doc-modal-title"
              initial={{ scale: 0.95, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={{ scale: 0.95, opacity: 0 }}
              className="bg-white rounded-3xl shadow-xl max-w-md w-full p-6 sm:p-8 relative max-h-[90vh] overflow-y-auto"
            >
              <button
                type="button"
                onClick={closeModal}
                aria-label={t.cancelBtn}
                className="absolute top-6 right-6 text-zinc-400 hover:text-zinc-600"
              >
                <X size={22} />
              </button>

              <h2 id="portal-doc-modal-title" className="text-xl font-bold mb-4 pr-8">
                {t.uploadDocModalTitle}
              </h2>

              {!storageConfigured && (
                <div className="mb-4 p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-900 flex items-start gap-2">
                  <Info size={15} className="shrink-0 mt-0.5 text-amber-700" />
                  <span>{t.storageNotConfiguredNotice}</span>
                </div>
              )}

              {!phiUploadsEnabled && (
                <div className="mb-4 p-3 rounded-xl bg-blue-50 border border-blue-200 text-xs text-blue-900 flex items-start gap-2">
                  <ShieldAlert size={15} className="shrink-0 mt-0.5 text-blue-700" />
                  <span>{t.phiDisabledNotice}</span>
                </div>
              )}

              {modalError && (
                <div
                  role="alert"
                  className="mb-4 p-3 rounded-xl bg-red-50 border border-red-200 text-xs text-red-800 flex items-start gap-2"
                >
                  <AlertCircle size={15} className="shrink-0 mt-0.5 text-red-600" />
                  <span>{modalError}</span>
                </div>
              )}

              <form onSubmit={(e) => void handleUploadDocument(e)} className="space-y-4">
                <div>
                  <label
                    htmlFor="portal-doc-category"
                    className="block text-xs font-bold text-zinc-600 uppercase mb-1"
                  >
                    {t.docCategoryLabel}
                  </label>
                  <select
                    id="portal-doc-category"
                    value={docCategory}
                    onChange={(e) => setDocCategory(e.target.value as DocumentCategory)}
                    className="w-full bg-zinc-100 border border-zinc-200 rounded-xl px-4 py-2.5 text-sm"
                  >
                    <optgroup label={t.operationalGroupLabel}>
                      <option value="proof_of_residency">
                        {t.documentCategories.proof_of_residency}
                      </option>
                      <option value="housing_checklist">
                        {t.documentCategories.housing_checklist}
                      </option>
                      <option value="id_intake_receipt">
                        {t.documentCategories.id_intake_receipt}
                      </option>
                      <option value="benefits_correspondence">
                        {t.documentCategories.benefits_correspondence}
                      </option>
                      <option value="other_operational">
                        {t.documentCategories.other_operational}
                      </option>
                    </optgroup>
                    <optgroup label={t.phiGroupLabel}>
                      <option value="medical_record">
                        {t.documentCategories.medical_record}
                      </option>
                      <option value="prescription_medication">
                        {t.documentCategories.prescription_medication}
                      </option>
                      <option value="clinical_assessment">
                        {t.documentCategories.clinical_assessment}
                      </option>
                      <option value="insurance_health_plan">
                        {t.documentCategories.insurance_health_plan}
                      </option>
                    </optgroup>
                  </select>
                </div>

                <div>
                  <label
                    htmlFor="portal-doc-file"
                    className="block text-xs font-bold text-zinc-600 uppercase mb-1"
                  >
                    {t.docFileLabel}
                  </label>
                  <input
                    id="portal-doc-file"
                    type="file"
                    accept="application/pdf,image/jpeg,image/png,image/webp"
                    onChange={(e) => setDocFile(e.target.files?.[0] ?? null)}
                    className="w-full bg-zinc-100 border border-zinc-200 rounded-xl px-3.5 py-2.5 text-sm file:mr-3 file:py-1 file:px-3 file:rounded-lg file:border-0 file:text-xs file:font-semibold file:bg-purple-100 file:text-purple-700"
                  />
                </div>

                <div>
                  <label
                    htmlFor="portal-doc-notes"
                    className="block text-xs font-bold text-zinc-600 uppercase mb-1"
                  >
                    {t.docNotesLabel}
                  </label>
                  <input
                    id="portal-doc-notes"
                    type="text"
                    maxLength={500}
                    value={docNotes}
                    onChange={(e) => setDocNotes(e.target.value)}
                    placeholder={t.docNotesPlaceholder}
                    className="w-full bg-zinc-100 border border-zinc-200 rounded-xl px-4 py-2.5 text-sm"
                  />
                </div>

                <div className="flex gap-3 pt-2">
                  <button
                    type="button"
                    onClick={closeModal}
                    disabled={isSubmitting}
                    className="flex-1 py-3 bg-zinc-100 hover:bg-zinc-200 text-zinc-700 rounded-xl font-bold text-sm transition-colors"
                  >
                    {t.cancelBtn}
                  </button>
                  <button
                    type="submit"
                    disabled={isSubmitting}
                    className="flex-1 py-3 bg-purple-600 hover:bg-purple-700 text-white rounded-xl font-bold text-sm transition-colors disabled:opacity-50"
                  >
                    {isSubmitting ? t.uploadingBtn : t.uploadDocBtn}
                  </button>
                </div>
              </form>
            </motion.div>
          </div>
        )}
      </AnimatePresence>
    </div>
  );
}
