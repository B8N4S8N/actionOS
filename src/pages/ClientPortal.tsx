import React, { useState } from "react";
import { motion, AnimatePresence } from "motion/react";
import { Globe, FileText, Calendar, Droplets, BedDouble, X, Upload, Info } from "lucide-react";

export default function ClientPortal() {
  const [language, setLanguage] = useState("en");
  const [activeModal, setActiveModal] = useState<string | null>(null);

  const translations = {
    en: {
      welcome: "Resident Portal",
      prototypeBannerTitle: "Prototype / Demo View",
      prototypeBannerBody:
        "Prototype / Demo View — Self-service submissions are not yet connected to live persistence. Displayed bed availability, schedules, documents, and appointments are sample placeholder data.",
      sampleBadge: "Sample Data",
      modalPrototypeNotice:
        "This form is a prototype preview only. Submissions are disabled until live resident self-service persistence is connected.",
      beds: "Bed Availability",
      showers: "Mobile Shower Schedule",
      docs: "Document Locker",
      appointments: "My Appointments",
      available: "Available (sample)",
      full: "Full",
      requestBed: "Request a Bed for Tonight",
      reserveShower: "Reserve a Shower Time",
      uploadDoc: "Upload a Document",
      scheduleAppt: "Schedule an Appointment",
      submitDisabled: "Submit Disabled (Prototype)",
      cancel: "Close"
    },
    es: {
      welcome: "Portal de Residentes",
      prototypeBannerTitle: "Vista de Prototipo / Demostración",
      prototypeBannerBody:
        "Vista de Prototipo / Demostración — Los envíos de autoservicio aún no están conectados a la persistencia en vivo. Los datos mostrados son de ejemplo.",
      sampleBadge: "Datos de Ejemplo",
      modalPrototypeNotice:
        "Este formulario es solo una vista previa del prototipo. Los envíos están deshabilitados hasta conectar la persistencia en vivo.",
      beds: "Disponibilidad de Camas",
      showers: "Horario de Duchas Móviles",
      docs: "Casillero de Documentos",
      appointments: "Mis Citas",
      available: "Disponible (ejemplo)",
      full: "Lleno",
      requestBed: "Solicitar una cama para esta noche",
      reserveShower: "Reservar un horario de ducha",
      uploadDoc: "Subir un documento",
      scheduleAppt: "Programar una cita",
      submitDisabled: "Envío Deshabilitado (Prototipo)",
      cancel: "Cerrar"
    }
  };

  const t = translations[language as keyof typeof translations];

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
  };

  const Modal = ({ title, children }: { title: string, children: React.ReactNode }) => (
    <div className="fixed inset-0 bg-black/50 backdrop-blur-sm z-50 flex items-center justify-center p-4">
      <motion.div 
        initial={{ scale: 0.9, opacity: 0 }}
        animate={{ scale: 1, opacity: 1 }}
        exit={{ scale: 0.9, opacity: 0 }}
        className="bg-white rounded-3xl shadow-xl max-w-md w-full p-8 relative"
      >
        <button 
          type="button"
          onClick={() => setActiveModal(null)}
          className="absolute top-6 right-6 text-zinc-400 hover:text-zinc-600"
        >
          <X size={24} />
        </button>

        <div className="flex items-center gap-2 mb-2">
          <span className="px-2.5 py-0.5 rounded-full bg-amber-100 text-amber-800 text-xs font-bold uppercase tracking-wider">
            {t.prototypeBannerTitle}
          </span>
        </div>
        <h2 className="text-2xl font-bold mb-4 pr-8">{title}</h2>
        <div className="mb-5 p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-900 leading-relaxed flex items-start gap-2">
          <Info size={16} className="shrink-0 mt-0.5 text-amber-700" />
          <span>{t.modalPrototypeNotice}</span>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          {children}
          <div className="flex gap-3 pt-4">
            <button 
              type="button"
              onClick={() => setActiveModal(null)}
              className="flex-1 py-3 bg-zinc-100 hover:bg-zinc-200 text-zinc-700 rounded-xl font-bold transition-colors"
            >
              {t.cancel}
            </button>
            <button 
              type="submit"
              disabled
              aria-disabled="true"
              className="flex-1 py-3 bg-zinc-300 text-zinc-500 rounded-xl font-bold cursor-not-allowed"
            >
              {t.submitDisabled}
            </button>
          </div>
        </form>
      </motion.div>
    </div>
  );

  return (
    <div className="min-h-screen bg-zinc-50 p-6 md:p-10 max-w-4xl mx-auto pb-32">
      <header className="flex justify-between items-center mb-6">
        <h1 className="text-3xl font-bold tracking-tight">{t.welcome}</h1>
        <div className="flex items-center gap-2 bg-white px-4 py-2 rounded-full shadow-sm border border-zinc-200">
          <Globe size={18} className="text-zinc-500" />
          <select 
            value={language}
            onChange={(e) => setLanguage(e.target.value)}
            className="bg-transparent border-none focus:ring-0 text-sm font-medium cursor-pointer"
          >
            <option value="en">English</option>
            <option value="es">Español</option>
          </select>
        </div>
      </header>

      <div
        role="status"
        className="mb-8 p-4 rounded-2xl bg-amber-50 border border-amber-200 flex items-start gap-3 text-amber-950"
      >
        <Info size={20} className="text-amber-700 shrink-0 mt-0.5" />
        <p className="text-sm leading-relaxed">{t.prototypeBannerBody}</p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <motion.div 
          whileHover={{ scale: 1.02 }} 
          whileTap={{ scale: 0.98 }}
          onClick={() => setActiveModal('beds')}
          className="bg-white p-8 rounded-3xl shadow-sm border border-zinc-200 cursor-pointer hover:border-blue-200 transition-colors"
        >
          <div className="flex items-start justify-between mb-6">
            <div className="w-14 h-14 bg-blue-100 text-blue-600 rounded-2xl flex items-center justify-center">
              <BedDouble size={28} />
            </div>
            <span className="px-2.5 py-1 rounded-full bg-zinc-100 text-zinc-600 text-xs font-semibold">
              {t.sampleBadge}
            </span>
          </div>
          <h2 className="text-xl font-bold mb-2">{t.beds}</h2>
          <div className="flex items-center gap-3 mt-4">
            <span className="inline-flex rounded-full h-3 w-3 bg-emerald-500"></span>
            <span className="font-medium text-emerald-700">16 {t.available}</span>
          </div>
          <p className="text-sm text-blue-600 font-medium mt-6 flex items-center gap-1">
            {t.requestBed} &rarr;
          </p>
        </motion.div>

        <motion.div 
          whileHover={{ scale: 1.02 }} 
          whileTap={{ scale: 0.98 }}
          onClick={() => setActiveModal('showers')}
          className="bg-white p-8 rounded-3xl shadow-sm border border-zinc-200 cursor-pointer hover:border-cyan-200 transition-colors"
        >
          <div className="flex items-start justify-between mb-6">
            <div className="w-14 h-14 bg-cyan-100 text-cyan-600 rounded-2xl flex items-center justify-center">
              <Droplets size={28} />
            </div>
            <span className="px-2.5 py-1 rounded-full bg-zinc-100 text-zinc-600 text-xs font-semibold">
              {t.sampleBadge}
            </span>
          </div>
          <h2 className="text-xl font-bold mb-2">{t.showers}</h2>
          <p className="text-zinc-500 mt-2">Sample Mobile Site • 2:00 PM</p>
          <p className="text-sm text-cyan-600 font-medium mt-6 flex items-center gap-1">
            {t.reserveShower} &rarr;
          </p>
        </motion.div>

        <motion.div 
          whileHover={{ scale: 1.02 }} 
          whileTap={{ scale: 0.98 }}
          onClick={() => setActiveModal('docs')}
          className="bg-white p-8 rounded-3xl shadow-sm border border-zinc-200 cursor-pointer hover:border-purple-200 transition-colors"
        >
          <div className="flex items-start justify-between mb-6">
            <div className="w-14 h-14 bg-purple-100 text-purple-600 rounded-2xl flex items-center justify-center">
              <FileText size={28} />
            </div>
            <span className="px-2.5 py-1 rounded-full bg-zinc-100 text-zinc-600 text-xs font-semibold">
              {t.sampleBadge}
            </span>
          </div>
          <h2 className="text-xl font-bold mb-2">{t.docs}</h2>
          <p className="text-zinc-500 mt-2">ID, SSN Card, Housing App (preview)</p>
          <p className="text-sm text-purple-600 font-medium mt-6 flex items-center gap-1">
            {t.uploadDoc} &rarr;
          </p>
        </motion.div>

        <motion.div 
          whileHover={{ scale: 1.02 }} 
          whileTap={{ scale: 0.98 }}
          onClick={() => setActiveModal('appointments')}
          className="bg-white p-8 rounded-3xl shadow-sm border border-zinc-200 cursor-pointer hover:border-orange-200 transition-colors"
        >
          <div className="flex items-start justify-between mb-6">
            <div className="w-14 h-14 bg-orange-100 text-orange-600 rounded-2xl flex items-center justify-center">
              <Calendar size={28} />
            </div>
            <span className="px-2.5 py-1 rounded-full bg-zinc-100 text-zinc-600 text-xs font-semibold">
              {t.sampleBadge}
            </span>
          </div>
          <h2 className="text-xl font-bold mb-2">{t.appointments}</h2>
          <p className="text-zinc-500 mt-2">Case Manager • Sample Schedule</p>
          <p className="text-sm text-orange-600 font-medium mt-6 flex items-center gap-1">
            {t.scheduleAppt} &rarr;
          </p>
        </motion.div>
      </div>

      <AnimatePresence>
        {activeModal === 'beds' && (
          <Modal title={t.requestBed}>
            <div>
              <label className="block text-xs font-bold text-zinc-500 uppercase mb-1">Location Preference</label>
              <select className="w-full bg-zinc-100 border-none rounded-xl px-4 py-3">
                <option>Main Shelter (Sample)</option>
                <option>Navigation Center (Sample)</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-bold text-zinc-500 uppercase mb-1">Special Accommodations</label>
              <textarea className="w-full bg-zinc-100 border-none rounded-xl px-4 py-3" rows={3} placeholder="e.g., Bottom bunk needed, service animal..."></textarea>
            </div>
          </Modal>
        )}

        {activeModal === 'showers' && (
          <Modal title={t.reserveShower}>
            <div>
              <label className="block text-xs font-bold text-zinc-500 uppercase mb-1">Select Time Slot</label>
              <select className="w-full bg-zinc-100 border-none rounded-xl px-4 py-3">
                <option>2:00 PM - 2:20 PM</option>
                <option>2:20 PM - 2:40 PM</option>
                <option>2:40 PM - 3:00 PM</option>
                <option>3:00 PM - 3:20 PM</option>
              </select>
            </div>
            <p className="text-sm text-zinc-500 mt-2">Please arrive 5 minutes before your scheduled time.</p>
          </Modal>
        )}

        {activeModal === 'docs' && (
          <Modal title={t.uploadDoc}>
            <div className="border-2 border-dashed border-zinc-200 rounded-2xl p-8 text-center bg-zinc-50 opacity-70 cursor-not-allowed">
              <Upload className="mx-auto text-zinc-400 mb-2" size={32} />
              <p className="text-sm font-medium text-zinc-500">Document upload disabled in prototype view</p>
              <p className="text-xs text-zinc-400 mt-1">Do not upload real personal documents here</p>
            </div>
            <div>
              <label className="block text-xs font-bold text-zinc-500 uppercase mb-1 mt-4">Document Type</label>
              <select className="w-full bg-zinc-100 border-none rounded-xl px-4 py-3">
                <option>Photo ID</option>
                <option>Social Security Card</option>
                <option>Birth Certificate</option>
                <option>Housing Application</option>
                <option>Other</option>
              </select>
            </div>
          </Modal>
        )}

        {activeModal === 'appointments' && (
          <Modal title={t.scheduleAppt}>
            <div>
              <label className="block text-xs font-bold text-zinc-500 uppercase mb-1">Reason for Visit</label>
              <select className="w-full bg-zinc-100 border-none rounded-xl px-4 py-3">
                <option>Housing Assessment</option>
                <option>Benefits Navigation</option>
                <option>General Case Management</option>
                <option>Mail Pickup</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-bold text-zinc-500 uppercase mb-1">Preferred Date</label>
              <input type="date" className="w-full bg-zinc-100 border-none rounded-xl px-4 py-3" />
            </div>
          </Modal>
        )}
      </AnimatePresence>
    </div>
  );
}
