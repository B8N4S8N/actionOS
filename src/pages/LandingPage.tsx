import React, { useState, useEffect, useRef } from "react";
import { motion, useScroll, useSpring, AnimatePresence } from "motion/react";
import { Link } from "react-router-dom";
import { 
  ShieldAlert, Users, MapPin, BarChart3, ArrowRight, 
  CheckCircle2, Zap, Layout, Sparkles,
  Warehouse, Wrench, Building2, UserCircle,
  Shield, Lock, LogOut, Database, MessageSquare,
  DollarSign, Settings,
  Award, Target, 
  Play, Quote, Menu, X,
  Cpu, Eye, Fingerprint, 
  Camera, Mic, 
  
  
  
  HandHeart, Home, 
  
  
  FileCheck,
  Navigation,
  Linkedin,
  Github, Twitter, Instagram, Webhook,
  
  
  
  
  
  
  
  
  
  
  
  Plus, 
  
  
  
  
  
  
  
  
  
  
  
  UserCog, 
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  Waves as WavesIcon2, 
  
  
  
  Wind as WindIcon2, 
  
  Snowflake as SnowflakeIcon2, 
  Thermometer as ThermometerIcon2
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  } from "lucide-react";
import { SignedIn, SignedOut, SignInButton, SignOutButton, UserButton } from "@clerk/clerk-react";

// Custom hook for counting animation
function useCountUp(end: number, duration: number = 2000, startOnView: boolean = true) {
  const [count, setCount] = useState(0);
  const [hasStarted, setHasStarted] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!startOnView) {
      setHasStarted(true);
      return;
    }

    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting && !hasStarted) {
          setHasStarted(true);
        }
      },
      { threshold: 0.1 }
    );

    if (ref.current) {
      observer.observe(ref.current);
    }

    return () => observer.disconnect();
  }, [startOnView, hasStarted]);

  useEffect(() => {
    if (!hasStarted) return;

    let startTime: number;
    let animationFrame: number;

    const animate = (currentTime: number) => {
      if (!startTime) startTime = currentTime;
      const progress = Math.min((currentTime - startTime) / duration, 1);
      
      // Easing function for smooth animation
      const easeOutQuart = 1 - Math.pow(1 - progress, 4);
      setCount(Math.floor(easeOutQuart * end));

      if (progress < 1) {
        animationFrame = requestAnimationFrame(animate);
      }
    };

    animationFrame = requestAnimationFrame(animate);

    return () => cancelAnimationFrame(animationFrame);
  }, [hasStarted, end, duration]);

  return { count, ref };
}

// Animated counter component
function AnimatedCounter({ value, suffix = "", prefix = "" }: { value: number; suffix?: string; prefix?: string }) {
  const { count, ref } = useCountUp(value);
  return <span ref={ref}>{prefix}{count.toLocaleString()}{suffix}</span>;
}

// Feature card component with hover effects
function FeatureCard({ 
  icon: Icon, 
  title, 
  description, 
  color = "blue",
  delay = 0,
  stats,
  badge
}: { 
  icon: any; 
  title: string; 
  description: string; 
  color?: string;
  delay?: number;
  stats?: { label: string; value: string };
  badge?: string;
}) {
  const colorClasses: Record<string, { bg: string; text: string; border: string; hoverBorder: string; glow: string }> = {
    blue: { bg: "bg-blue-50", text: "text-blue-600", border: "border-blue-200", hoverBorder: "hover:border-blue-300", glow: "shadow-blue-500/20" },
    emerald: { bg: "bg-emerald-50", text: "text-emerald-600", border: "border-emerald-200", hoverBorder: "hover:border-emerald-300", glow: "shadow-emerald-500/20" },
    purple: { bg: "bg-purple-50", text: "text-purple-600", border: "border-purple-200", hoverBorder: "hover:border-purple-300", glow: "shadow-purple-500/20" },
    amber: { bg: "bg-amber-50", text: "text-amber-600", border: "border-amber-200", hoverBorder: "hover:border-amber-300", glow: "shadow-amber-500/20" },
    rose: { bg: "bg-rose-50", text: "text-rose-600", border: "border-rose-200", hoverBorder: "hover:border-rose-300", glow: "shadow-rose-500/20" },
    red: { bg: "bg-red-50", text: "text-red-600", border: "border-red-200", hoverBorder: "hover:border-red-300", glow: "shadow-red-500/20" },
    cyan: { bg: "bg-cyan-50", text: "text-cyan-600", border: "border-cyan-200", hoverBorder: "hover:border-cyan-300", glow: "shadow-cyan-500/20" },
    orange: { bg: "bg-orange-50", text: "text-orange-600", border: "border-orange-200", hoverBorder: "hover:border-orange-300", glow: "shadow-orange-500/20" },
    indigo: { bg: "bg-indigo-50", text: "text-indigo-600", border: "border-indigo-200", hoverBorder: "hover:border-indigo-300", glow: "shadow-indigo-500/20" }
  };

  const colors = colorClasses[color] || colorClasses.blue;

  return (
    <motion.div
      initial={{ opacity: 0, y: 20 }}
      whileInView={{ opacity: 1, y: 0 }}
      viewport={{ once: true }}
      transition={{ duration: 0.5, delay }}
      whileHover={{ y: -8, scale: 1.02 }}
      className={`group relative p-6 bg-white border border-zinc-200 rounded-2xl ${colors.hoverBorder} transition-all duration-300 hover:shadow-xl ${colors.glow} overflow-hidden`}
    >
      {/* Background glow effect */}
      <div className={`absolute inset-0 ${colors.bg} opacity-0 group-hover:opacity-100 transition-opacity duration-500`} />
      
      {/* Animated border gradient */}
      <div className="absolute inset-0 rounded-2xl bg-linear-to-r from-transparent via-white/50 to-transparent -translate-x-full group-hover:translate-x-full transition-transform duration-1000" />
      
      <div className="relative z-10">
        <div className="flex items-start justify-between mb-4">
          <div className={`w-12 h-12 ${colors.bg} ${colors.text} rounded-xl flex items-center justify-center group-hover:scale-110 group-hover:rotate-3 transition-all duration-300 shadow-sm`}>
            <Icon size={24} strokeWidth={2} />
          </div>
          {badge && (
            <span className={`px-2 py-1 ${colors.bg} ${colors.text} text-xs font-bold rounded-full`}>
              {badge}
            </span>
          )}
        </div>
        
        <h3 className="font-bold text-lg mb-2 group-hover:text-zinc-900 transition-colors">{title}</h3>
        <p className="text-sm text-zinc-500 leading-relaxed mb-4">{description}</p>
        
        {stats && (
          <div className="pt-4 border-t border-zinc-100">
            <div className="flex items-baseline gap-2">
              <span className={`text-2xl font-bold ${colors.text}`}>{stats.value}</span>
              <span className="text-xs text-zinc-400">{stats.label}</span>
            </div>
          </div>
        )}
      </div>
    </motion.div>
  );
}

// Dashboard role card component
function RoleCard({ 
  role, 
  description, 
  features,
  icon: Icon,
  color,
  delay = 0
}: { 
  role: string; 
  description: string; 
  features: string[];
  icon: any;
  color: string;
  delay?: number;
}) {
  const colorClasses: Record<string, string> = {
    blue: "from-blue-600 to-blue-400",
    emerald: "from-emerald-600 to-emerald-400",
    purple: "from-purple-600 to-purple-400",
    amber: "from-amber-600 to-amber-400",
    rose: "from-rose-600 to-rose-400",
    cyan: "from-cyan-600 to-cyan-400",
    indigo: "from-indigo-600 to-indigo-400",
    orange: "from-orange-600 to-orange-400"
  };

  return (
    <motion.div
      initial={{ opacity: 0, scale: 0.95 }}
      whileInView={{ opacity: 1, scale: 1 }}
      viewport={{ once: true }}
      transition={{ duration: 0.5, delay }}
      whileHover={{ scale: 1.03, y: -5 }}
      className="group relative bg-white rounded-3xl border border-zinc-200 overflow-hidden hover:shadow-2xl transition-all duration-500"
    >
      {/* Header gradient */}
      <div className={`h-2 bg-linear-to-r ${colorClasses[color]}`} />

      <div className="p-6">
        <div className="flex items-start gap-4 mb-4">
          <div className={`w-14 h-14 rounded-2xl bg-linear-to-br ${colorClasses[color]} flex items-center justify-center text-white shadow-lg group-hover:scale-110 group-hover:rotate-6 transition-all duration-300`}>
            <Icon size={28} strokeWidth={2} />
          </div>
          <div>
            <h3 className="font-bold text-xl text-zinc-900">{role}</h3>
            <p className="text-sm text-zinc-500">{description}</p>
          </div>
        </div>
        
        <div className="space-y-2">
          {features.map((feature, i) => (
            <motion.div 
              key={i}
              initial={{ opacity: 0, x: -10 }}
              whileInView={{ opacity: 1, x: 0 }}
              viewport={{ once: true }}
              transition={{ delay: delay + (i * 0.1) }}
              className="flex items-center gap-2 text-sm text-zinc-600"
            >
              <CheckCircle2 size={16} className="text-emerald-500 shrink-0" />
              <span>{feature}</span>
            </motion.div>
          ))}
        </div>
      </div>
    </motion.div>
  );
}

// Animated section header
function SectionHeader({ 
  eyebrow, 
  title, 
  description,
  align = "center"
}: { 
  eyebrow?: string; 
  title: string; 
  description?: string;
  align?: "center" | "left";
}) {
  return (
    <div className={`mb-16 ${align === "center" ? "text-center" : ""}`}>
      {eyebrow && (
        <motion.div
          initial={{ opacity: 0, y: 10 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true }}
          className="inline-flex items-center gap-2 px-4 py-2 rounded-full bg-blue-50 border border-blue-100 text-blue-600 text-sm font-bold uppercase tracking-wider mb-6"
        >
          <Sparkles size={16} />
          {eyebrow}
        </motion.div>
      )}
      <motion.h2
        initial={{ opacity: 0, y: 20 }}
        whileInView={{ opacity: 1, y: 0 }}
        viewport={{ once: true }}
        transition={{ delay: 0.1 }}
        className="text-4xl lg:text-5xl font-bold tracking-tight mb-6"
      >
        {title}
      </motion.h2>
      {description && (
        <motion.p
          initial={{ opacity: 0, y: 20 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true }}
          transition={{ delay: 0.2 }}
          className={`text-xl text-zinc-500 leading-relaxed ${align === "center" ? "max-w-3xl mx-auto" : "max-w-2xl"}`}
        >
          {description}
        </motion.p>
      )}
    </div>
  );
}

// Integration logo component
function IntegrationLogo({ name, category }: { name: string; category: string }) {
  const initials = name.split(' ').map(n => n[0]).join('').substring(0, 2).toUpperCase();
  
  return (
    <motion.div
      whileHover={{ scale: 1.05, y: -2 }}
      className="group flex flex-col items-center gap-2 p-4"
    >
      <div className="w-16 h-16 bg-white rounded-xl border border-zinc-200 shadow-sm flex items-center justify-center text-zinc-400 font-bold text-lg group-hover:border-blue-300 group-hover:shadow-md transition-all">
        {initials}
      </div>
      <span className="text-xs text-zinc-500 font-medium">{name}</span>
      <span className="text-[10px] text-zinc-400 uppercase tracking-wider">{category}</span>
    </motion.div>
  );
}

// Early-access pilot highlight card
function PilotHighlightCard({ 
  eyebrow,
  title, 
  description, 
  icon: Icon,
  delay = 0
}: { 
  eyebrow: string;
  title: string; 
  description: string; 
  icon: any;
  delay?: number;
}) {
  return (
    <motion.div
      initial={{ opacity: 0, y: 30 }}
      whileInView={{ opacity: 1, y: 0 }}
      viewport={{ once: true }}
      transition={{ duration: 0.5, delay }}
      className="bg-white p-8 rounded-3xl border border-zinc-200 shadow-sm hover:shadow-xl transition-all duration-300"
    >
      <div className="w-12 h-12 bg-linear-to-br from-blue-500 to-purple-500 rounded-2xl flex items-center justify-center text-white mb-5 shadow-sm">
        <Icon size={24} />
      </div>
      <p className="text-xs font-bold uppercase tracking-wider text-blue-600 mb-2">{eyebrow}</p>
      <h3 className="font-bold text-xl text-zinc-900 mb-3">{title}</h3>
      <p className="text-sm text-zinc-600 leading-relaxed">{description}</p>
    </motion.div>
  );
}

// Pricing tier component
function PricingTier({ 
  name, 
  price, 
  description, 
  features, 
  cta, 
  popular = false,
  delay = 0
}: { 
  name: string; 
  price: string; 
  description: string; 
  features: string[]; 
  cta: string;
  popular?: boolean;
  delay?: number;
}) {
  return (
    <motion.div
      initial={{ opacity: 0, y: 30 }}
      whileInView={{ opacity: 1, y: 0 }}
      viewport={{ once: true }}
      transition={{ duration: 0.5, delay }}
      className={`relative p-8 rounded-3xl border ${popular ? 'border-blue-500 bg-blue-50/50' : 'border-zinc-200 bg-white'} hover:shadow-xl transition-all duration-300`}
    >
      {popular && (
        <div className="absolute -top-4 left-1/2 -translate-x-1/2 px-4 py-1 bg-blue-600 text-white text-sm font-bold rounded-full">
          Most Popular
        </div>
      )}
      <div className="mb-6">
        <h3 className="font-bold text-xl mb-2">{name}</h3>
        <p className="text-zinc-500 text-sm">{description}</p>
      </div>
      <div className="mb-6">
        <span className="text-4xl font-bold">{price}</span>
        <span className="text-zinc-400">/month</span>
      </div>
      <ul className="space-y-3 mb-8">
        {features.map((feature, i) => (
          <li key={i} className="flex items-center gap-2 text-sm text-zinc-600">
            <CheckCircle2 size={16} className="text-emerald-500 shrink-0" />
            {feature}
          </li>
        ))}
      </ul>
      <button className={`w-full py-3 rounded-xl font-bold transition-all ${popular ? 'bg-blue-600 text-white hover:bg-blue-700' : 'bg-zinc-900 text-white hover:bg-zinc-800'}`}>
        {cta}
      </button>
    </motion.div>
  );
}

// FAQ item component
function FAQItem({ question, answer, isOpen, onClick }: { key?: React.Key; question: string; answer: string; isOpen: boolean; onClick: () => void }) {
  return (
    <motion.div 
      className="border-b border-zinc-200 last:border-0"
      initial={false}
    >
      <button
        onClick={onClick}
        className="w-full py-6 flex items-center justify-between text-left group"
      >
        <span className="font-bold text-lg group-hover:text-blue-600 transition-colors">{question}</span>
        <motion.div
          animate={{ rotate: isOpen ? 45 : 0 }}
          transition={{ duration: 0.2 }}
          className="w-8 h-8 rounded-full bg-zinc-100 flex items-center justify-center group-hover:bg-blue-100 transition-colors"
        >
          <Plus size={20} className={isOpen ? "text-blue-600" : "text-zinc-400"} />
        </motion.div>
      </button>
      <AnimatePresence>
        {isOpen && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.3 }}
            className="overflow-hidden"
          >
            <p className="pb-6 text-zinc-500 leading-relaxed">{answer}</p>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  );
}

export default function LandingPage() {
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [openFAQ, setOpenFAQ] = useState<number | null>(0);
  const { scrollYProgress } = useScroll();
  const scaleX = useSpring(scrollYProgress, {
    stiffness: 100,
    damping: 30,
    restDelta: 0.001
  });

  const toggleFAQ = (index: number) => {
    setOpenFAQ(openFAQ === index ? null : index);
  };

  return (
    <div className="min-h-screen bg-white text-zinc-900 font-sans selection:bg-blue-100">
      {/* Progress bar */}
      <motion.div
        className="fixed top-0 left-0 right-0 h-1 bg-blue-600 origin-left z-100"
        style={{ scaleX }}
      />

      {/* Navigation */}
      <motion.nav 
        initial={{ y: -100 }}
        animate={{ y: 0 }}
        transition={{ duration: 0.6, ease: "easeOut" }}
        className="fixed top-0 w-full z-50 bg-white/80 backdrop-blur-md border-b border-zinc-100"
      >
        <div className="max-w-7xl mx-auto px-6 h-16 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <motion.div 
              whileHover={{ rotate: 360, scale: 1.1 }}
              transition={{ duration: 0.5 }}
              className="w-8 h-8 bg-blue-600 rounded-lg flex items-center justify-center text-white font-bold"
            >
              A
            </motion.div>
            <span className="font-bold text-xl tracking-tight">Action<span className="text-blue-600">OS</span></span>
          </div>
          
          {/* Desktop nav */}
          <div className="hidden md:flex items-center gap-8">
            <a href="#features" className="text-sm font-medium text-zinc-600 hover:text-blue-600 transition-colors">Features</a>
            <a href="#roles" className="text-sm font-medium text-zinc-600 hover:text-blue-600 transition-colors">For Your Role</a>
            <a href="#compliance" className="text-sm font-medium text-zinc-600 hover:text-blue-600 transition-colors">Compliance</a>
            <a href="#ai" className="text-sm font-medium text-zinc-600 hover:text-blue-600 transition-colors">AI Agents</a>
            <a href="#pricing" className="text-sm font-medium text-zinc-600 hover:text-blue-600 transition-colors">Pricing</a>
          </div>
          
          <div className="flex items-center gap-3 sm:gap-4">
            <SignedOut>
              <SignInButton mode="modal" forceRedirectUrl="/router">
                <button className="hidden md:block text-sm font-semibold hover:text-blue-600 transition-colors">Sign In</button>
              </SignInButton>
              <SignInButton mode="modal" forceRedirectUrl="/router">
                <button className="px-4 py-2 bg-blue-600 text-white rounded-lg text-sm font-bold hover:bg-blue-700 transition-all shadow-sm hover:shadow-md">
                  Get Started
                </button>
              </SignInButton>
            </SignedOut>
            <SignedIn>
              <Link
                to="/router"
                className="hidden sm:inline-flex items-center px-4 py-2 bg-blue-600 text-white rounded-lg text-sm font-bold hover:bg-blue-700 transition-all shadow-sm hover:shadow-md"
              >
                Dashboard
              </Link>
              <SignOutButton redirectUrl="/">
                <button
                  type="button"
                  className="inline-flex items-center gap-1.5 px-3 py-2 bg-white border border-zinc-200 text-zinc-700 rounded-lg text-sm font-semibold hover:bg-zinc-50 hover:text-zinc-900 transition-colors"
                >
                  <LogOut size={15} />
                  Sign Out
                </button>
              </SignOutButton>
              <UserButton afterSignOutUrl="/" />
            </SignedIn>
            <button 
              className="md:hidden p-2"
              onClick={() => setMobileMenuOpen(!mobileMenuOpen)}
              aria-label="Toggle navigation menu"
            >
              {mobileMenuOpen ? <X size={24} /> : <Menu size={24} />}
            </button>
          </div>
        </div>

        {/* Mobile menu */}
        <AnimatePresence>
          {mobileMenuOpen && (
            <motion.div
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: "auto", opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              className="md:hidden border-t border-zinc-100 bg-white"
            >
              <div className="px-6 py-4 space-y-4">
                <a href="#features" className="block text-sm font-medium text-zinc-600" onClick={() => setMobileMenuOpen(false)}>Features</a>
                <a href="#roles" className="block text-sm font-medium text-zinc-600" onClick={() => setMobileMenuOpen(false)}>For Your Role</a>
                <a href="#compliance" className="block text-sm font-medium text-zinc-600" onClick={() => setMobileMenuOpen(false)}>Compliance</a>
                <a href="#ai" className="block text-sm font-medium text-zinc-600" onClick={() => setMobileMenuOpen(false)}>AI Agents</a>
                <a href="#pricing" className="block text-sm font-medium text-zinc-600" onClick={() => setMobileMenuOpen(false)}>Pricing</a>
                <SignedIn>
                  <div className="pt-3 border-t border-zinc-100 flex flex-col gap-2">
                    <Link
                      to="/router"
                      onClick={() => setMobileMenuOpen(false)}
                      className="w-full text-center px-4 py-2 bg-blue-600 text-white rounded-lg text-sm font-bold hover:bg-blue-700 transition-colors"
                    >
                      Enter Dashboard
                    </Link>
                    <SignOutButton redirectUrl="/">
                      <button
                        type="button"
                        onClick={() => setMobileMenuOpen(false)}
                        className="w-full inline-flex items-center justify-center gap-2 px-4 py-2 bg-white border border-zinc-200 text-zinc-700 rounded-lg text-sm font-semibold hover:bg-zinc-50 transition-colors"
                      >
                        <LogOut size={15} />
                        Sign Out / Switch Account
                      </button>
                    </SignOutButton>
                  </div>
                </SignedIn>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </motion.nav>

      {/* Hero Section */}
      <section className="pt-32 pb-20 px-6 overflow-hidden relative">
        {/* Background decorative elements */}
        <div className="absolute inset-0 overflow-hidden pointer-events-none">
          <motion.div 
            animate={{ 
              x: [0, 100, 0],
              y: [0, -50, 0],
              rotate: [0, 180, 360]
            }}
            transition={{ duration: 20, repeat: Infinity, ease: "linear" }}
            className="absolute top-20 left-10 w-96 h-96 bg-blue-500/5 rounded-full blur-3xl" 
          />
          <motion.div 
            animate={{ 
              x: [0, -80, 0],
              y: [0, 60, 0],
              rotate: [0, -180, -360]
            }}
            transition={{ duration: 25, repeat: Infinity, ease: "linear" }}
            className="absolute bottom-20 right-10 w-80 h-80 bg-purple-500/5 rounded-full blur-3xl" 
          />
        </div>

        <div className="max-w-7xl mx-auto grid grid-cols-1 lg:grid-cols-2 gap-12 items-center relative z-10">
          <motion.div
            initial={{ opacity: 0, x: -50 }}
            animate={{ opacity: 1, x: 0 }}
            transition={{ duration: 0.8 }}
          >
            <motion.div 
              initial={{ opacity: 0, scale: 0.9 }}
              animate={{ opacity: 1, scale: 1 }}
              transition={{ delay: 0.2 }}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-full bg-blue-50 border border-blue-100 text-blue-600 text-sm font-bold uppercase tracking-wider mb-6"
            >
              <Sparkles size={16} className="animate-pulse" />
              Nonprofit Operations Platform
              <span className="px-2 py-0.5 bg-blue-600 text-white text-xs rounded-full">Early Access</span>
            </motion.div>
            
            <h1 className="text-5xl lg:text-7xl font-bold tracking-tighter leading-[0.9] mb-6">
              One Platform.
              <br />
              <span className="bg-linear-to-r from-blue-600 via-purple-600 to-blue-600 bg-clip-text text-transparent">
                Infinite Impact.
              </span>
            </h1>
            
            <p className="text-xl text-zinc-500 mb-8 leading-relaxed max-w-xl">
              ActionOS is a purpose-built operations platform in active development for homeless services agencies, shelters, and community action organizations. Unite staff workflows, modular dashboards, and human-reviewed AI tools in one workspace.
            </p>
            
            <div className="flex flex-col sm:flex-row sm:flex-wrap gap-4 mb-8">
              <SignedOut>
                <SignInButton mode="modal" forceRedirectUrl="/router">
                  <motion.button 
                    whileHover={{ scale: 1.02 }}
                    whileTap={{ scale: 0.98 }}
                    className="px-8 py-4 bg-zinc-900 text-white rounded-xl font-bold text-lg hover:bg-zinc-800 transition-all flex items-center justify-center gap-2 group shadow-lg hover:shadow-xl"
                  >
                    Join Early Access
                    <ArrowRight className="group-hover:translate-x-1 transition-transform" />
                  </motion.button>
                </SignInButton>
              </SignedOut>
              <SignedIn>
                <Link to="/router">
                  <motion.button 
                    whileHover={{ scale: 1.02 }}
                    whileTap={{ scale: 0.98 }}
                    className="px-8 py-4 bg-zinc-900 text-white rounded-xl font-bold text-lg hover:bg-zinc-800 transition-all flex items-center justify-center gap-2 group shadow-lg hover:shadow-xl"
                  >
                    Enter Dashboard 
                    <ArrowRight className="group-hover:translate-x-1 transition-transform" />
                  </motion.button>
                </Link>
                <SignOutButton redirectUrl="/">
                  <motion.button
                    type="button"
                    whileHover={{ scale: 1.02 }}
                    whileTap={{ scale: 0.98 }}
                    className="px-6 py-4 bg-white text-zinc-700 border-2 border-zinc-200 rounded-xl font-bold text-lg hover:border-red-300 hover:text-red-600 transition-all flex items-center justify-center gap-2"
                  >
                    <LogOut size={20} />
                    Switch Account
                  </motion.button>
                </SignOutButton>
              </SignedIn>
              
              <motion.a 
                href="#features"
                whileHover={{ scale: 1.02 }}
                whileTap={{ scale: 0.98 }}
                className="px-8 py-4 bg-white text-zinc-900 border-2 border-zinc-200 rounded-xl font-bold text-lg hover:border-blue-300 hover:text-blue-600 transition-all flex items-center justify-center gap-2"
              >
                <Play size={20} fill="currentColor" />
                Explore Roadmap
              </motion.a>
            </div>

            {/* Positioning highlights */}
            <div className="flex flex-wrap items-center gap-6 text-sm text-zinc-500">
              <div className="flex items-center gap-2">
                <CheckCircle2 size={16} className="text-emerald-500" />
                Security-First Architecture
              </div>
              <div className="flex items-center gap-2">
                <CheckCircle2 size={16} className="text-emerald-500" />
                HIPAA &amp; HMIS Readiness Roadmap
              </div>
              <div className="flex items-center gap-2">
                <CheckCircle2 size={16} className="text-emerald-500" />
                Human-in-the-Loop AI
              </div>
              <div className="flex items-center gap-2">
                <CheckCircle2 size={16} className="text-emerald-500" />
                Early-Access Pilot
              </div>
            </div>
          </motion.div>
          
          <motion.div
            initial={{ opacity: 0, scale: 0.8, rotate: 5 }}
            animate={{ opacity: 1, scale: 1, rotate: 0 }}
            transition={{ duration: 0.8, delay: 0.3 }}
            className="relative"
          >
            <div className="aspect-square bg-linear-to-br from-blue-600 to-purple-600 rounded-[4rem] rotate-3 absolute inset-0 blur-3xl opacity-20" />
            <div className="relative bg-white border border-zinc-200 rounded-3xl shadow-2xl overflow-hidden p-4 hover:shadow-blue-500/20 transition-shadow duration-500">
              <div className="bg-zinc-50 rounded-2xl border border-zinc-100 p-6">
                <div className="flex items-center justify-between mb-8">
                  <div className="flex gap-2">
                    <div className="w-3 h-3 rounded-full bg-red-400" />
                    <div className="w-3 h-3 rounded-full bg-amber-400" />
                    <div className="w-3 h-3 rounded-full bg-emerald-400" />
                  </div>
                  <div className="text-xs font-bold text-zinc-400 uppercase tracking-widest">Sample Workspace Preview</div>
                </div>
                
                {/* Animated dashboard preview */}
                <div className="space-y-4">
                  <motion.div 
                    initial={{ width: 0 }}
                    animate={{ width: "66%" }}
                    transition={{ duration: 1.5, delay: 0.5 }}
                    className="h-4 bg-linear-to-r from-blue-500 to-blue-300 rounded-full" 
                  />
                  <div className="grid grid-cols-3 gap-4">
                    <motion.div 
                      whileHover={{ scale: 1.05 }}
                      className="h-24 bg-white rounded-2xl border border-zinc-100 p-4 flex flex-col justify-between"
                    >
                      <div className="text-xs text-zinc-400 font-bold uppercase">Occupancy</div>
                      <div className="text-2xl font-bold text-blue-600">84<span className="text-sm text-zinc-400">/100</span></div>
                      <div className="w-full h-2 bg-zinc-100 rounded-full overflow-hidden">
                        <motion.div 
                          initial={{ width: 0 }}
                          animate={{ width: "84%" }}
                          transition={{ duration: 1, delay: 0.8 }}
                          className="h-full bg-blue-500 rounded-full" 
                        />
                      </div>
                    </motion.div>
                    <motion.div 
                      whileHover={{ scale: 1.05 }}
                      className="h-24 bg-white rounded-2xl border border-zinc-100 p-4 flex flex-col justify-between"
                    >
                      <div className="text-xs text-zinc-400 font-bold uppercase">Active Tasks</div>
                      <div className="text-2xl font-bold text-amber-600">12</div>
                      <div className="flex gap-1">
                        {[1,2,3].map(i => (
                          <motion.div 
                            key={i}
                            initial={{ scale: 0 }}
                            animate={{ scale: 1 }}
                            transition={{ delay: 1 + (i * 0.1) }}
                            className="w-2 h-2 rounded-full bg-amber-500" 
                          />
                        ))}
                      </div>
                    </motion.div>
                    <motion.div 
                      whileHover={{ scale: 1.05 }}
                      className="h-24 bg-white rounded-2xl border border-zinc-100 p-4 flex flex-col justify-between"
                    >
                      <div className="text-xs text-zinc-400 font-bold uppercase">AI Drafts</div>
                      <div className="text-2xl font-bold text-emerald-600">24</div>
                      <div className="text-xs text-emerald-500">Sample preview</div>
                    </motion.div>
                  </div>
                  <motion.div 
                    initial={{ opacity: 0, y: 20 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ delay: 1.2 }}
                    className="h-32 bg-linear-to-br from-blue-50 to-purple-50 rounded-2xl border border-blue-100 p-4"
                  >
                    <div className="flex items-center gap-2 mb-2">
                      <Sparkles size={16} className="text-blue-600" />
                      <span className="text-xs font-bold text-blue-600 uppercase">Sample Shift Briefing</span>
                    </div>
                    <p className="text-sm text-zinc-600 leading-relaxed">
                      "Illustrative preview: Quiet night with 3 late arrivals. Heater in Dorm B flagged for maintenance review. Morning inventory check queued."
                    </p>
                  </motion.div>
                </div>
              </div>
            </div>
          </motion.div>
        </div>

        {/* Architecture pillars bar */}
        <motion.div 
          initial={{ opacity: 0, y: 40 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true }}
          transition={{ delay: 0.5 }}
          className="max-w-5xl mx-auto mt-20 grid grid-cols-2 md:grid-cols-4 gap-8 p-8 bg-white rounded-3xl border border-zinc-200 shadow-xl"
        >
          {[
            { value: "1 Shell", label: "Unified Modular Staff Workspace" },
            { value: "Multi-Site", label: "Tenant-Scoped Architecture" },
            { value: "HITL AI", label: "Human Review Before Writes" },
            { value: "Pilot First", label: "Non-PHI Operational Rollout" },
          ].map((pillar, i) => (
            <div key={i} className="text-center">
              <div className="text-3xl lg:text-4xl font-bold bg-linear-to-r from-blue-600 to-purple-600 bg-clip-text text-transparent mb-1">
                {pillar.value}
              </div>
              <div className="text-sm text-zinc-500">{pillar.label}</div>
            </div>
          ))}
        </motion.div>
      </section>

      {/* The Problem Section */}
      <section className="py-24 bg-zinc-50 px-6 relative overflow-hidden">
        <div className="absolute inset-0 bg-[radial-gradient(circle_at_30%_20%,rgba(59,130,246,0.03),transparent_50%)]" />
        
        <div className="max-w-7xl mx-auto relative z-10">
          <SectionHeader
            eyebrow="The Challenge"
            title="Nonprofit Operations Are Fragmented"
            description="Front-line teams lose valuable hours every shift to disconnected spreadsheets, paper logs, and manual reporting instead of focusing on community care."
          />
          
          <div className="grid grid-cols-1 md:grid-cols-3 gap-8 mb-16">
            {[
              {
                title: "Data Silos",
                desc: "Inventory in spreadsheets, bed tracking in paper logs, and maintenance notes in separate tools make daily coordination harder across sites.",
                icon: Database,
                stat: "Fragmented",
                statLabel: "across spreadsheets & paper"
              },
              {
                title: "Reporting Overhead",
                desc: "Funder updates, operational summaries, and future compliance reports require pulling scattered records together manually.",
                icon: FileCheck,
                stat: "Manual",
                statLabel: "reconciliation every cycle"
              },
              {
                title: "Disconnected Staff",
                desc: "Float staff lack real-time bed visibility, inventory shortages catch teams off guard, and maintenance needs get buried between shifts.",
                icon: Users,
                stat: "Siloed",
                statLabel: "shift-to-shift handoffs"
              }
            ].map((item, i) => (
              <motion.div
                key={i}
                initial={{ opacity: 0, y: 30 }}
                whileInView={{ opacity: 1, y: 0 }}
                viewport={{ once: true }}
                transition={{ delay: i * 0.1 }}
                className="bg-white p-8 rounded-3xl border border-zinc-200 shadow-sm hover:shadow-lg transition-all"
              >
                <div className="w-14 h-14 bg-rose-50 text-rose-600 rounded-2xl flex items-center justify-center mb-6">
                  <item.icon size={28} />
                </div>
                <h3 className="text-xl font-bold mb-3">{item.title}</h3>
                <p className="text-zinc-500 leading-relaxed mb-6">{item.desc}</p>
                <div className="pt-4 border-t border-zinc-100">
                  <span className="text-2xl font-bold text-rose-600">{item.stat}</span>
                  <span className="text-sm text-zinc-400 ml-2">{item.statLabel}</span>
                </div>
              </motion.div>
            ))}
          </div>

          {/* Solution intro */}
          <motion.div 
            initial={{ opacity: 0, scale: 0.95 }}
            whileInView={{ opacity: 1, scale: 1 }}
            viewport={{ once: true }}
            className="bg-linear-to-br from-blue-600 to-purple-700 rounded-3xl p-12 text-white text-center"
          >
            <h3 className="text-3xl font-bold mb-4">ActionOS Brings Operations Together</h3>
            <p className="text-xl text-blue-100 max-w-3xl mx-auto mb-8">
              One modular platform being built to unify shelter and agency operations—starting with dependable inventory and facility workflows, then expanding systematically toward full casework and compliance readiness.
            </p>
            <div className="flex flex-wrap justify-center gap-4">
              {["Unified Workspace", "Modular Templates", "Human-Reviewed AI", "Security-First Roadmap", "Early-Access Pilot"].map((tag, i) => (
                <span key={i} className="px-4 py-2 bg-white/10 backdrop-blur rounded-full text-sm font-medium border border-white/20">
                  {tag}
                </span>
              ))}
            </div>
          </motion.div>
        </div>
      </section>

      {/* Features Grid Section */}
      <section id="features" className="py-24 px-6">
        <div className="max-w-7xl mx-auto">
          <SectionHeader
            eyebrow="Platform Features"
            title="Everything You Need to Operate at Scale"
            description="ActionOS isn't just software—it's a complete operating system for nonprofit agencies. From client intake to grant writing, every workflow is integrated, automated, and optimized."
          />

          {/* Core platform features */}
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6 mb-20">
            <FeatureCard
              icon={Layout}
              title="Unified Modular Workspace"
              description="One customizable, permission-aware staff dashboard built from role-based templates and interchangeable modules, plus a separate resident portal."
              color="blue"
              delay={0}
              stats={{ value: "1 Shell", label: "modular templates" }}
              badge="Core Design"
            />
            <FeatureCard
              icon={Shield}
              title="Security-First Architecture"
              description="In active development toward multi-tenant isolation, RBAC, tamper-evident audit trails, and field-level encryption on our HIPAA and HMIS roadmap."
              color="emerald"
              delay={0.1}
              stats={{ value: "Roadmap", label: "HIPAA & HMIS readiness" }}
              badge="In Development"
            />
            <FeatureCard
              icon={Sparkles}
              title="Human-in-the-Loop AI"
              description="AI assists with drafting, extraction, and inventory vision—always separating proposal, human review, explicit approval, and audit logging."
              color="purple"
              delay={0.2}
              stats={{ value: "HITL", label: "review before writes" }}
              badge="Human Reviewed"
            />
            <FeatureCard
              icon={MapPin}
              title="Multi-Location Management"
              description="Designed to manage shelters, offices, and mobile units from one platform with organization- and facility-scoped permissions."
              color="amber"
              delay={0.3}
              stats={{ value: "Multi-Site", label: "tenant-scoped design" }}
              badge="Scalable"
            />
            <FeatureCard
              icon={Building2}
              title="Client & Casework Workflows"
              description="Intake, case notes, room assignments, and referral workflows planned behind caseload isolation, encryption, and consent controls."
              color="rose"
              delay={0.4}
              badge="PHI Gate"
            />
            <FeatureCard
              icon={Warehouse}
              title="Intelligent Inventory"
              description="QR scanning, stock tracking, and AI-assisted pile counting with manual fallbacks—our first flagship operational pilot workflow."
              color="cyan"
              delay={0.5}
              badge="Flagship Pilot"
            />
            <FeatureCard
              icon={Wrench}
              title="Facility Maintenance"
              description="Track work orders, prioritize site issues, and coordinate facility operations across locations alongside daily shift logs."
              color="orange"
              delay={0.6}
              badge="Operations"
            />
            <FeatureCard
              icon={ShieldAlert}
              title="Incident Logging (Roadmap)"
              description="Structured incident recording today in prototype form, with verified staff delivery, acknowledgment, and escalation planned in Phase 6."
              color="red"
              delay={0.7}
              badge="Prototype"
            />
          </div>

          {/* Feature spotlight - AI Action Button */}
          <motion.div 
            initial={{ opacity: 0, y: 40 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true }}
            className="bg-linear-to-br from-zinc-900 to-zinc-800 rounded-3xl p-12 text-white overflow-hidden relative"
          >
            <div className="absolute top-0 right-0 w-96 h-96 bg-purple-500/20 rounded-full blur-3xl" />
            <div className="absolute bottom-0 left-0 w-64 h-64 bg-blue-500/20 rounded-full blur-3xl" />
            
            <div className="relative z-10 grid grid-cols-1 lg:grid-cols-2 gap-12 items-center">
              <div>
                <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-purple-500/20 text-purple-300 text-sm font-bold uppercase tracking-wider mb-6">
                  <Zap size={14} />
                  Prototype &amp; Roadmap
                </div>
                <h3 className="text-4xl font-bold mb-6">The AI Action Assistant</h3>
                <p className="text-xl text-zinc-300 leading-relaxed mb-8">
                  Designed to turn front-line observations into structured drafts for human review. Text action logging is active in prototype; voice dictation and photo capture are on the upcoming roadmap.
                </p>
                <div className="space-y-4">
                  {[
                    { icon: MessageSquare, text: "Text (Active prototype): Log shift notes and structured operational tasks" },
                    { icon: Camera, text: "Photo (Roadmap): Capture inventory piles for human-reviewed stock updates" },
                    { icon: Mic, text: "Voice (Roadmap): Dictate observations into reviewable drafts" }
                  ].map((item, i) => (
                    <motion.div 
                      key={i}
                      initial={{ opacity: 0, x: -20 }}
                      whileInView={{ opacity: 1, x: 0 }}
                      viewport={{ once: true }}
                      transition={{ delay: 0.2 + (i * 0.1) }}
                      className="flex items-center gap-3 text-zinc-300"
                    >
                      <div className="w-10 h-10 rounded-lg bg-white/10 flex items-center justify-center">
                        <item.icon size={18} />
                      </div>
                      {item.text}
                    </motion.div>
                  ))}
                </div>
              </div>
              
              <div className="relative">
                <motion.div 
                  animate={{ y: [0, -10, 0] }}
                  transition={{ duration: 3, repeat: Infinity, ease: "easeInOut" }}
                  className="bg-white/10 backdrop-blur rounded-2xl p-6 border border-white/20"
                >
                  <div className="flex items-center gap-4 mb-4">
                    <div className="w-12 h-12 rounded-full bg-linear-to-br from-purple-500 to-blue-500 flex items-center justify-center">
                      <Sparkles size={24} />
                    </div>
                    <div>
                      <div className="font-bold">Drafting Action...</div>
                      <div className="text-sm text-zinc-400">Concept Preview — Review Required</div>
                    </div>
                  </div>
                  <div className="space-y-2">
                    <div className="h-2 w-full bg-white/10 rounded-full overflow-hidden">
                      <motion.div 
                        animate={{ width: ["0%", "100%", "0%"] }}
                        transition={{ duration: 2, repeat: Infinity }}
                        className="h-full bg-linear-to-r from-purple-500 to-blue-500" 
                      />
                    </div>
                    <div className="flex gap-2">
                      {[1, 2, 3, 4, 5].map((i) => (
                        <motion.div
                          key={i}
                          animate={{ height: [10, 30, 10] }}
                          transition={{ duration: 0.5, delay: i * 0.1, repeat: Infinity }}
                          className="w-2 bg-purple-400 rounded-full"
                          style={{ height: 10 }}
                        />
                      ))}
                    </div>
                  </div>
                </motion.div>
              </div>
            </div>
          </motion.div>
        </div>
      </section>

      {/* Role-Based Templates Section */}
      <section id="roles" className="py-24 bg-zinc-50 px-6">
        <div className="max-w-7xl mx-auto">
          <SectionHeader
            eyebrow="Unified Modular Architecture"
            title="Role-Based Templates in One Workspace"
            description="Instead of siloed apps for every title, ActionOS is converging on one customizable, permission-aware staff dashboard populated by role templates and interchangeable modules, alongside a separate resident portal."
          />

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
            <RoleCard
              role="Executive Director"
              description="Strategic oversight and organizational health"
              icon={BarChart3}
              color="blue"
              features={[
                "Real-time census across all locations",
                "Financial health dashboards",
                "Grant performance tracking",
                "Compliance scorecards",
                "Board-ready reports",
                "AI-powered insights & anomalies"
              ]}
              delay={0}
            />
            <RoleCard
              role="Program Director"
              description="Multi-site program management"
              icon={Building2}
              color="emerald"
              features={[
                "Cross-location bed management",
                "Staff scheduling & coverage",
                "Waiting list coordination",
                "Outcome metrics by site",
                "Resource allocation tools",
                "Incident tracking across sites"
              ]}
              delay={0.1}
            />
            <RoleCard
              role="Site Coordinator"
              description="Day-to-day operations command center"
              icon={Layout}
              color="purple"
              features={[
                "Visual bed map with live occupancy",
                "Daily schedule & check-ins",
                "Inventory with reorder alerts",
                "Maintenance queue & prioritization",
                "Staff on-duty tracking",
                "AI-generated shift briefings"
              ]}
              delay={0.2}
            />
            <RoleCard
              role="Case Manager"
              description="Client progress & resource coordination"
              icon={UserCircle}
              color="amber"
              features={[
                "Caseload with priority flags",
                "Goal tracking & barrier matrix",
                "AI resource matching",
                "Mobile app for field work",
                "Automated follow-up scheduling",
                "Document & ROI management"
              ]}
              delay={0.3}
            />
            <RoleCard
              role="Site Assistant / Float"
              description="Front-line operations & client care"
              icon={HandHeart}
              color="rose"
              features={[
                "Quick bed check-in/out",
                "Mobile inventory checkout",
                "Maintenance request photos",
                "Case notes with voice-to-text",
                "Float between all facilities",
                "Client requests & alerts"
              ]}
              delay={0.4}
            />
            <RoleCard
              role="Outreach Coordinator"
              description="Mobile services & street engagement"
              icon={Navigation}
              color="cyan"
              features={[
                "GPS location sharing (opt-in)",
                "Mobile unit tracking",
                "Street outreach logging",
                "Client extraction from notes",
                "Resource distribution tracking",
                "Shift coordination with shelters"
              ]}
              delay={0.5}
            />
            <RoleCard
              role="HR Manager"
              description="Talent management & compliance"
              icon={Users}
              color="indigo"
              features={[
                "Staff roster & org chart",
                "Recruiting pipeline",
                "Compliance tracking (TB, background checks)",
                "Training management",
                "Shift coverage alerts",
                "Performance review workflows"
              ]}
              delay={0.6}
            />
            <RoleCard
              role="Finance Director"
              description="Budgets, donations & grant finances"
              icon={DollarSign}
              color="orange"
              features={[
                "Multi-program budget tracking",
                "Donation pipeline & receipts",
                "Grant drawdown monitoring",
                "Expense allocation by funder",
                "Cash flow projections",
                "Automated financial reports"
              ]}
              delay={0.7}
            />
            <RoleCard
              role="Grants Manager"
              description="Funding discovery & compliance"
              icon={Award}
              color="blue"
              features={[
                "Auto-discovered grant opportunities",
                "AI grant writing assistant",
                "Deadline calendar with alerts",
                "Compliance tracking by funder",
                "Outcome alignment tools",
                "Collaboration workspace"
              ]}
              delay={0.8}
            />
          </div>

          <div className="mt-12 grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
            <RoleCard
              role="Facilities Manager"
              description="Buildings, equipment & maintenance"
              icon={Wrench}
              color="orange"
              features={[
                "Work order Kanban board",
                "Preventive maintenance calendar",
                "Asset QR tracking",
                "Vendor performance metrics",
                "Safety compliance dashboard",
                "Capital project tracking"
              ]}
              delay={0.9}
            />
            <RoleCard
              role="IT Support"
              description="Systems, security & help desk"
              icon={Settings}
              color="cyan"
              features={[
                "System health monitoring",
                "Security event timeline",
                "User management & access reviews",
                "Help desk ticketing",
                "Integration health checks",
                "Audit log viewer & export"
              ]}
              delay={1.0}
            />
            <RoleCard
              role="Client Portal"
              description="Self-service for clients"
              icon={Home}
              color="emerald"
              features={[
                "Bed status & extension requests",
                "Appointment scheduling",
                "Document upload & tracking",
                "Goal setting & progress",
                "Resource directory",
                "Secure case manager messaging"
              ]}
              delay={1.1}
            />
          </div>
        </div>
      </section>

      {/* Compliance & Security Section */}
      <section id="compliance" className="py-24 px-6">
        <div className="max-w-7xl mx-auto">
          <SectionHeader
            eyebrow="Security & Compliance Roadmap"
            title="Security-First Architecture in Active Development"
            description="ActionOS is being engineered with defense-in-depth safeguards for nonprofit operations. Our initial pilot focuses on non-PHI workflows while encryption, audit logging, and formal compliance readiness are completed."
          />

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-12 items-center mb-16">
            <motion.div
              initial={{ opacity: 0, x: -30 }}
              whileInView={{ opacity: 1, x: 0 }}
              viewport={{ once: true }}
            >
              <h3 className="text-3xl font-bold mb-6">Planned Defense-in-Depth Safeguards</h3>
              <div className="space-y-6">
                {[
                  {
                    icon: Lock,
                    title: "Encryption in Transit & Planned Field-Level PHI Protection",
                    desc: "TLS for transport and planned AES-256-GCM field-level encryption for sensitive client records before any production PHI is permitted."
                  },
                  {
                    icon: Fingerprint,
                    title: "Identity Verification & MFA via Clerk",
                    desc: "Server-verified Clerk sessions with modern NIST SP 800-63B credential and MFA practices rather than legacy password rotation."
                  },
                  {
                    icon: Eye,
                    title: "Tamper-Evident Audit Logging Roadmap",
                    desc: "Append-only audit trails for operational actions and future PHI access, with per-category retention policies verified with counsel."
                  },
                  {
                    icon: Shield,
                    title: "Multi-Tenant Isolation & Deny-by-Default RBAC",
                    desc: "Organization- and facility-scoped permissions enforced server-side alongside PostgreSQL row-level security (RLS)."
                  }
                ].map((item, i) => (
                  <motion.div 
                    key={i}
                    initial={{ opacity: 0, y: 20 }}
                    whileInView={{ opacity: 1, y: 0 }}
                    viewport={{ once: true }}
                    transition={{ delay: i * 0.1 }}
                    className="flex gap-4"
                  >
                    <div className="w-12 h-12 bg-blue-50 text-blue-600 rounded-xl flex items-center justify-center shrink-0">
                      <item.icon size={24} />
                    </div>
                    <div>
                      <h4 className="font-bold mb-1">{item.title}</h4>
                      <p className="text-sm text-zinc-500">{item.desc}</p>
                    </div>
                  </motion.div>
                ))}
              </div>
            </motion.div>

            <motion.div
              initial={{ opacity: 0, x: 30 }}
              whileInView={{ opacity: 1, x: 0 }}
              viewport={{ once: true }}
              className="bg-zinc-900 rounded-3xl p-8 text-white"
            >
              <div className="flex items-center gap-3 mb-8">
                <Shield size={32} className="text-emerald-400" />
                <span className="text-xl font-bold">Compliance &amp; Readiness Roadmap</span>
              </div>
              
              <div className="space-y-4">
                {[
                  { name: "Non-PHI Operational Pilot", status: "active", desc: "Inventory, facilities, and shift ops before sensitive records" },
                  { name: "HIPAA Readiness", status: "roadmap", desc: "Gated behind encryption, audit trails, legal review & BAAs" },
                  { name: "HUD HMIS Standards", status: "roadmap", desc: "Data quality & reporting workflows planned post-hardening" },
                  { name: "SOC 2 Readiness", status: "planned", desc: "Formal controls & external audit targeted post-pilot" },
                  { name: "Privacy & Data Governance", status: "in-progress", desc: "Tenant isolation, consent flows & retention policies" }
                ].map((item, i) => (
                  <motion.div 
                    key={i}
                    initial={{ opacity: 0, x: 20 }}
                    whileInView={{ opacity: 1, x: 0 }}
                    viewport={{ once: true }}
                    transition={{ delay: i * 0.1 }}
                    className="flex items-center justify-between gap-4 p-4 bg-white/5 rounded-xl"
                  >
                    <div>
                      <div className="font-bold">{item.name}</div>
                      <div className="text-sm text-zinc-400">{item.desc}</div>
                    </div>
                    <span className={`px-3 py-1 rounded-full text-xs font-bold whitespace-nowrap ${
                      item.status === "active" 
                        ? "bg-emerald-500/20 text-emerald-300" 
                        : item.status === "in-progress"
                          ? "bg-blue-500/20 text-blue-300"
                          : "bg-amber-500/20 text-amber-300"
                    }`}>
                      {item.status === "active" ? "Active Focus" : item.status === "in-progress" ? "In Progress" : "Roadmap"}
                    </span>
                  </motion.div>
                ))}
              </div>
            </motion.div>
          </div>

          {/* Compliance features grid */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
            {[
              {
                icon: Database,
                title: "Per-Category Retention Policies",
                desc: "Retention schedules planned per record category and applicable program, state, and federal requirements after legal review."
              },
              {
                icon: FileCheck,
                title: "HMIS Reporting (Roadmap)",
                desc: "Structured export pipelines and data-quality validation checks planned after core multi-tenant and audit gates pass."
              },
              {
                icon: UserCog,
                title: "Access Governance (Roadmap)",
                desc: "Role-based access controls, revocation workflows, and auditable admin actions designed into the tenant foundation."
              }
            ].map((item, i) => (
              <motion.div
                key={i}
                initial={{ opacity: 0, y: 20 }}
                whileInView={{ opacity: 1, y: 0 }}
                viewport={{ once: true }}
                transition={{ delay: i * 0.1 }}
                className="bg-white p-6 rounded-2xl border border-zinc-200"
              >
                <item.icon size={32} className="text-blue-600 mb-4" />
                <h4 className="font-bold mb-2">{item.title}</h4>
                <p className="text-sm text-zinc-500">{item.desc}</p>
              </motion.div>
            ))}
          </div>
        </div>
      </section>

      {/* AI & Automation Section */}
      <section id="ai" className="py-24 bg-linear-to-br from-zinc-900 via-zinc-800 to-zinc-900 text-white px-6">
        <div className="max-w-7xl mx-auto">
          <div className="text-center mb-16">
            <motion.div
              initial={{ opacity: 0, scale: 0.9 }}
              whileInView={{ opacity: 1, scale: 1 }}
              viewport={{ once: true }}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-full bg-purple-500/20 text-purple-300 text-sm font-bold uppercase tracking-wider mb-6"
            >
              <Cpu size={16} />
              Human-in-the-Loop AI Roadmap
            </motion.div>
            <motion.h2
              initial={{ opacity: 0, y: 20 }}
              whileInView={{ opacity: 1, y: 0 }}
              viewport={{ once: true }}
              transition={{ delay: 0.1 }}
              className="text-4xl lg:text-5xl font-bold tracking-tight mb-6"
            >
              AI Assistants That <span className="text-purple-400">Draft, Never Overstep</span>
            </motion.h2>
            <motion.p
              initial={{ opacity: 0, y: 20 }}
              whileInView={{ opacity: 1, y: 0 }}
              viewport={{ once: true }}
              transition={{ delay: 0.2 }}
              className="text-xl text-zinc-400 max-w-3xl mx-auto"
            >
              Server-side AI workflows built to propose, summarize, and classify operational data—with explicit human confirmation and manual fallbacks on every write.
            </motion.p>
          </div>

          {/* AI Assistants showcase */}
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6 mb-16">
            {(() => {
              const agentColorClasses: Record<string, { bg: string; text: string }> = {
                cyan: { bg: "bg-cyan-500/20", text: "text-cyan-400" },
                amber: { bg: "bg-amber-500/20", text: "text-amber-400" },
                emerald: { bg: "bg-emerald-500/20", text: "text-emerald-400" },
                rose: { bg: "bg-rose-500/20", text: "text-rose-400" },
                blue: { bg: "bg-blue-500/20", text: "text-blue-400" },
                purple: { bg: "bg-purple-500/20", text: "text-purple-400" },
              };
              return [
                {
                  icon: Warehouse,
                  title: "Inventory Intelligence (Pilot)",
                  color: "cyan",
                  desc: "AI-assisted pile counting from photos and reorder suggestions—always editable and backed by manual entry.",
                  example: "Illustrative workflow: Photo count drafts quantities for staff verification before updating stock."
                },
                {
                  icon: Award,
                  title: "Grant Discovery & Drafting (Roadmap)",
                  color: "amber",
                  desc: "Planned grant opportunity tracking and proposal drafting from verified, aggregated program metrics.",
                  example: "Roadmap concept: Draft executive summaries for human editing and leadership sign-off."
                },
                {
                  icon: Users,
                  title: "HR & Coverage Insights (Roadmap)",
                  color: "emerald",
                  desc: "Planned reminders for expiring certifications and shift coverage gaps across sites.",
                  example: "Roadmap concept: Highlight upcoming renewals so managers can schedule coverage."
                },
                {
                  icon: BarChart3,
                  title: "Outcome & Barrier Summaries (Roadmap)",
                  color: "rose",
                  desc: "Future decision-support summaries gated behind caseload privacy controls and human review.",
                  example: "Roadmap concept: Surface missed follow-ups for case manager review—never automated decisions."
                },
                {
                  icon: FileCheck,
                  title: "Data Quality Checks (Roadmap)",
                  color: "blue",
                  desc: "Planned validation helpers to flag missing fields before funder or HMIS reporting deadlines.",
                  example: "Roadmap concept: Flag incomplete operational fields for staff verification prior to export."
                },
                {
                  icon: Zap,
                  title: "Action Assistant (Prototype)",
                  color: "purple",
                  desc: "Turns plain-language text notes into structured draft logs and tasks for staff review.",
                  example: "Prototype workflow: \"Heater noisy in Dorm B\" drafts a maintenance task for confirmation."
                }
              ].map((agent, i) => {
                const agentColors = agentColorClasses[agent.color] || agentColorClasses.blue;
                return (
                  <motion.div
                    key={i}
                    initial={{ opacity: 0, y: 30 }}
                    whileInView={{ opacity: 1, y: 0 }}
                    viewport={{ once: true }}
                    transition={{ delay: i * 0.1 }}
                    whileHover={{ y: -5 }}
                    className="bg-white/5 backdrop-blur border border-white/10 rounded-2xl p-6 hover:bg-white/10 transition-all"
                  >
                    <div className={`w-12 h-12 rounded-xl ${agentColors.bg} flex items-center justify-center mb-4`}>
                      <agent.icon size={24} className={agentColors.text} />
                    </div>
                    <h4 className="font-bold text-lg mb-2">{agent.title}</h4>
                    <p className="text-sm text-zinc-400 mb-4">{agent.desc}</p>
                    <div className="bg-zinc-800/50 rounded-lg p-3 text-xs text-zinc-300 italic border-l-2 border-purple-500">
                      {agent.example}
                    </div>
                  </motion.div>
                );
              });
            })()}
          </div>

          {/* Human-in-the-loop highlight */}
          <motion.div
            initial={{ opacity: 0, scale: 0.95 }}
            whileInView={{ opacity: 1, scale: 1 }}
            viewport={{ once: true }}
            className="bg-linear-to-r from-purple-600/20 to-blue-600/20 rounded-2xl p-8 border border-purple-500/30"
          >
            <div className="flex items-start gap-6">
              <div className="w-16 h-16 rounded-2xl bg-linear-to-br from-purple-500 to-blue-500 flex items-center justify-center shrink-0">
                <Target size={32} />
              </div>
              <div>
                <h3 className="text-2xl font-bold mb-3">Always Human-in-the-Loop</h3>
                <p className="text-zinc-300 leading-relaxed mb-4">
                  AI assists with drafting, extraction, and recommendations—but humans authorize every write and external action. Every AI workflow degrades cleanly to manual entry when AI is unavailable.
                </p>
                <div className="flex flex-wrap gap-3">
                  {["AI Proposes", "Human Reviews & Edits", "Explicit Approval", "Manual Fallback Ready"].map((tag, i) => (
                    <span key={i} className="px-3 py-1 bg-white/10 rounded-full text-sm font-medium">
                      {tag}
                    </span>
                  ))}
                </div>
              </div>
            </div>
          </motion.div>
        </div>
      </section>

      {/* Integrations Section */}
      <section className="py-24 px-6 bg-zinc-50">
        <div className="max-w-7xl mx-auto">
          <SectionHeader
            eyebrow="Ecosystem & Roadmap"
            title="Core Services Today, Planned Ecosystem Ahead"
            description="ActionOS currently integrates Clerk for authentication and Google Gemini server-side for AI workflows, with additional storage, communications, and reporting integrations planned on the roadmap."
          />

          <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-6 gap-4 mb-16">
            {[
              { name: "Clerk", category: "Auth (Active)" },
              { name: "Google Gemini", category: "AI (Active)" },
              { name: "PostgreSQL", category: "DB (Planned)" },
              { name: "Twilio", category: "SMS (Roadmap)" },
              { name: "SendGrid", category: "Email (Roadmap)" },
              { name: "Stripe", category: "Billing (Roadmap)" },
              { name: "QuickBooks", category: "Accounting (Roadmap)" },
              { name: "HUD HDX", category: "Reporting (Roadmap)" },
              { name: "HMIS", category: "Data (Roadmap)" },
              { name: "Slack", category: "Comms (Roadmap)" },
              { name: "S3", category: "Storage (Roadmap)" },
              { name: "Cloudflare", category: "CDN (Roadmap)" }
            ].map((integration, i) => (
              <motion.div
                key={i}
                initial={{ opacity: 0, scale: 0.9 }}
                whileInView={{ opacity: 1, scale: 1 }}
                viewport={{ once: true }}
                transition={{ delay: i * 0.05 }}
              >
                <IntegrationLogo name={integration.name} category={integration.category} />
              </motion.div>
            ))}
          </div>

          <div className="bg-white rounded-3xl p-8 border border-zinc-200">
            <div className="grid grid-cols-1 md:grid-cols-3 gap-8">
              <div className="text-center">
                <div className="w-16 h-16 mx-auto mb-4 rounded-2xl bg-blue-50 flex items-center justify-center">
                  <Settings size={32} className="text-blue-600" />
                </div>
                <h4 className="font-bold mb-2">Typed API Architecture</h4>
                <p className="text-sm text-zinc-500">Server-enforced REST APIs designed around shared contracts and tenant-scoped permissions.</p>
              </div>
              <div className="text-center">
                <div className="w-16 h-16 mx-auto mb-4 rounded-2xl bg-purple-50 flex items-center justify-center">
                  <Webhook size={32} className="text-purple-600" />
                </div>
                <h4 className="font-bold mb-2">Event Hooks (Roadmap)</h4>
                <p className="text-sm text-zinc-500">Planned event webhooks and verified delivery receipts for operational workflows.</p>
              </div>
              <div className="text-center">
                <div className="w-16 h-16 mx-auto mb-4 rounded-2xl bg-emerald-50 flex items-center justify-center">
                  <Database size={32} className="text-emerald-600" />
                </div>
                <h4 className="font-bold mb-2">Data Portability</h4>
                <p className="text-sm text-zinc-500">Built on standard relational schemas so agencies retain ownership and exportability of their data.</p>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Early-Access Pilot Section */}
      <section className="py-24 px-6">
        <div className="max-w-7xl mx-auto">
          <SectionHeader
            eyebrow="Early-Access Pilot"
            title="Built Transparently With Nonprofit Operators"
            description="We are partnering with early-access agencies to harden core operational workflows first, before expanding into regulated client and medical records."
          />

          <div className="grid grid-cols-1 md:grid-cols-3 gap-8">
            <PilotHighlightCard
              eyebrow="Phase 1 — Operational Pilot"
              title="Non-PHI Workflows First"
              description="Our initial pilot focuses on inventory management, facility operations, shift logs, and bed counts—delivering dependable daily utility without prematurely exposing sensitive resident records."
              icon={Warehouse}
              delay={0}
            />
            <PilotHighlightCard
              eyebrow="Phase 2 — Verified Hardening"
              title="Security & Audit Gates Before PHI"
              description="Multi-tenant isolation, server-verified authentication, field-level encryption, append-only audit logs, legal applicability review, and required BAAs must pass verification before production PHI is enabled."
              icon={Shield}
              delay={0.1}
            />
            <PilotHighlightCard
              eyebrow="Phase 3 — Unified Workspace"
              title="One Customizable Staff Dashboard"
              description="Rather than maintaining separate hardcoded dashboards per title, ActionOS is unifying staff tools into one permission-aware modular shell with role templates and user-customizable layouts."
              icon={Layout}
              delay={0.2}
            />
          </div>
        </div>
      </section>

      {/* Pricing Section */}
      <section id="pricing" className="py-24 bg-zinc-50 px-6">
        <div className="max-w-7xl mx-auto">
          <SectionHeader
            eyebrow="Early-Access Plans"
            title="Planned Pilot &amp; Commercial Tiers"
            description="ActionOS is currently in early access. The tiers below reflect our planned packaging as core operational modules graduate through verified release gates."
          />

          <div className="grid grid-cols-1 md:grid-cols-3 gap-8 max-w-5xl mx-auto">
            <PricingTier
              name="Starter (Planned)"
              price="$299"
              description="Targeted for small agencies with 1-2 locations"
              features={[
                "Up to 25 staff users",
                "Up to 2 locations",
                "Unified modular workspace (core ops)",
                "Inventory & facility workflows",
                "Human-reviewed AI drafting",
                "Email support"
              ]}
              cta="Request Pilot Info"
              delay={0}
            />
            <PricingTier
              name="Professional (Planned)"
              price="$799"
              description="Targeted for growing agencies with 3-10 locations"
              features={[
                "Up to 100 staff users",
                "Up to 10 locations",
                "Custom role templates & widget grants",
                "Expanded operational modules as released",
                "Priority pilot onboarding",
                "Audit log visibility (roadmap)"
              ]}
              cta="Join Early-Access Pilot"
              popular={true}
              delay={0.1}
            />
            <PricingTier
              name="Enterprise (Planned)"
              price="Custom"
              description="Targeted for larger networks and multi-program agencies"
              features={[
                "Custom user & location limits",
                "Dedicated pilot implementation support",
                "Custom integration scoping",
                "Compliance & BAA review roadmap",
                "Data migration assistance",
                "Tailored deployment review"
              ]}
              cta="Contact Team"
              delay={0.2}
            />
          </div>

          <motion.div 
            initial={{ opacity: 0, y: 20 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true }}
            className="mt-12 text-center"
          >
            <p className="text-zinc-500 mb-4">Our early-access commitments:</p>
            <div className="flex flex-wrap justify-center gap-4">
              {["Transparent Roadmap", "Human-Reviewed AI", "Non-PHI Pilot First", "Standard Data Export", "Manual AI Fallbacks", "Direct Feedback Loop"].map((item, i) => (
                <span key={i} className="flex items-center gap-2 text-sm text-zinc-600">
                  <CheckCircle2 size={16} className="text-emerald-500" />
                  {item}
                </span>
              ))}
            </div>
          </motion.div>
        </div>
      </section>

      {/* FAQ Section */}
      <section className="py-24 px-6">
        <div className="max-w-3xl mx-auto">
          <SectionHeader
            eyebrow="FAQ"
            title="Frequently Asked Questions"
          />

          <div className="bg-white rounded-3xl border border-zinc-200 p-8">
            {[
              {
                question: "What stage of development is ActionOS in today?",
                answer: "ActionOS is an active early-access prototype moving through structured security, data durability, and workflow verification gates. Our initial commercial pilot focuses on non-PHI operational workflows such as inventory, facilities, shift logs, and bed counts."
              },
              {
                question: "Is ActionOS currently HIPAA, SOC 2, or HUD HMIS certified?",
                answer: "No. ActionOS is not yet HIPAA, SOC 2 Type II, or HUD HMIS certified, and must not be used to store real resident PHI in its current prototype stage. Encryption at rest, append-only audit logging, legal applicability review, and required vendor BAAs are gated milestones on our roadmap prior to handling sensitive records."
              },
              {
                question: "How does the unified modular dashboard work?",
                answer: "Rather than maintaining separate disconnected dashboards for every job title, ActionOS is building a single customizable, permission-aware staff workspace. Organizations start with role-based module templates, admins can grant individual widgets as needed, and staff can tailor permitted layouts—while residents use a separate, simpler self-service portal."
              },
              {
                question: "What happens if we want to export our data?",
                answer: "Your organization retains ownership of its operational data. ActionOS is designed around standard relational schemas with planned structured export capabilities so you are never locked in."
              },
              {
                question: "How does AI work and what third-party services are used?",
                answer: "ActionOS uses the Google Gemini API server-side (API keys are never exposed in client bundles) to draft, classify, and summarize operational inputs with human review and manual fallbacks. Because third-party AI APIs are used, real resident PII/PHI must not be submitted until privacy safeguards, consent policies, and applicable vendor agreements (such as BAAs) are formally in place."
              },
              {
                question: "Is the SOS swipe feature ready for real emergencies?",
                answer: "No. The current incident swipe control is strictly a non-emergency prototype that logs a database record only and does not notify staff or emergency services. Verified delivery, acknowledgment, and escalation are planned for a later release—always call 911 in an emergency."
              }
            ].map((faq, i) => (
              <FAQItem
                key={i}
                question={faq.question}
                answer={faq.answer}
                isOpen={openFAQ === i}
                onClick={() => toggleFAQ(i)}
              />
            ))}
          </div>
        </div>
      </section>

      {/* CTA Section */}
      <section className="py-24 px-6 bg-linear-to-br from-blue-600 via-purple-600 to-blue-700 text-white overflow-hidden relative">
        {/* Animated background elements */}
        <div className="absolute inset-0 overflow-hidden pointer-events-none">
          <motion.div 
            animate={{ 
              scale: [1, 1.2, 1],
              opacity: [0.1, 0.2, 0.1]
            }}
            transition={{ duration: 8, repeat: Infinity, ease: "easeInOut" }}
            className="absolute top-0 left-1/4 w-[600px] h-[600px] bg-white/10 rounded-full blur-3xl" 
          />
          <motion.div 
            animate={{ 
              scale: [1, 1.3, 1],
              opacity: [0.1, 0.15, 0.1]
            }}
            transition={{ duration: 10, repeat: Infinity, ease: "easeInOut", delay: 1 }}
            className="absolute bottom-0 right-1/4 w-[500px] h-[500px] bg-purple-500/20 rounded-full blur-3xl" 
          />
        </div>

        <div className="max-w-4xl mx-auto text-center relative z-10">
          <motion.h2 
            initial={{ opacity: 0, y: 30 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true }}
            className="text-4xl lg:text-5xl font-bold mb-6"
          >
            Interested in Shaping ActionOS?
          </motion.h2>
          <motion.p 
            initial={{ opacity: 0, y: 30 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true }}
            transition={{ delay: 0.1 }}
            className="text-xl text-blue-100 mb-10 max-w-2xl mx-auto"
          >
            Explore the early-access prototype or connect with our team to discuss our upcoming non-PHI operational pilot for shelters and community action agencies.
          </motion.p>
          
          <motion.div 
            initial={{ opacity: 0, y: 30 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true }}
            transition={{ delay: 0.2 }}
            className="flex flex-col sm:flex-row gap-4 justify-center"
          >
            <SignedOut>
              <SignInButton mode="modal" forceRedirectUrl="/router">
                <motion.button 
                  whileHover={{ scale: 1.05 }}
                  whileTap={{ scale: 0.95 }}
                  className="px-8 py-4 bg-white text-blue-600 rounded-xl font-bold text-lg hover:bg-zinc-100 transition-all flex items-center justify-center gap-2 shadow-xl"
                >
                  Open Early-Access Prototype
                  <ArrowRight size={20} />
                </motion.button>
              </SignInButton>
            </SignedOut>
            <SignedIn>
              <Link to="/router">
                <motion.button 
                  whileHover={{ scale: 1.05 }}
                  whileTap={{ scale: 0.95 }}
                  className="px-8 py-4 bg-white text-blue-600 rounded-xl font-bold text-lg hover:bg-zinc-100 transition-all flex items-center justify-center gap-2 shadow-xl"
                >
                  Enter Dashboard
                  <ArrowRight size={20} />
                </motion.button>
              </Link>
            </SignedIn>
            
            <motion.a 
              href="#compliance"
              whileHover={{ scale: 1.05 }}
              whileTap={{ scale: 0.95 }}
              className="px-8 py-4 bg-transparent border-2 border-white text-white rounded-xl font-bold text-lg hover:bg-white/10 transition-all"
            >
              Review Security Roadmap
            </motion.a>
          </motion.div>

          <motion.p 
            initial={{ opacity: 0 }}
            whileInView={{ opacity: 1 }}
            viewport={{ once: true }}
            transition={{ delay: 0.4 }}
            className="mt-8 text-sm text-blue-200"
          >
            Non-PHI operational pilot first • Transparent release gates • Human-in-the-loop AI
          </motion.p>
        </div>
      </section>

      {/* Footer */}
      <footer className="py-16 px-6 bg-zinc-900 text-white">
        <div className="max-w-7xl mx-auto">
          <div className="grid grid-cols-1 md:grid-cols-4 gap-12 mb-12">
            <div>
              <div className="flex items-center gap-2 mb-4">
                <div className="w-8 h-8 bg-blue-600 rounded-lg flex items-center justify-center text-white font-bold">A</div>
                <span className="font-bold text-xl tracking-tight">Action<span className="text-blue-400">OS</span></span>
              </div>
              <p className="text-sm text-zinc-400 leading-relaxed mb-4">
                An operations platform in active development for homeless services agencies, shelters, and community action organizations.
              </p>
              <div className="flex gap-3">
                {[Twitter, Linkedin, Github, Instagram].map((Icon, i) => (
                  <motion.a 
                    key={i}
                    whileHover={{ scale: 1.1, y: -2 }}
                    href="#" 
                    className="w-10 h-10 bg-zinc-800 rounded-lg flex items-center justify-center text-zinc-400 hover:text-white hover:bg-zinc-700 transition-all"
                  >
                    <Icon size={18} />
                  </motion.a>
                ))}
              </div>
            </div>
            
            <div>
              <h4 className="font-bold mb-4">Product</h4>
              <ul className="space-y-2 text-sm text-zinc-400">
                {["Features", "Pricing", "Integrations", "Security", "Changelog", "Roadmap"].map((item) => (
                  <li key={item}><a href="#" className="hover:text-white transition-colors">{item}</a></li>
                ))}
              </ul>
            </div>
            
            <div>
              <h4 className="font-bold mb-4">Resources</h4>
              <ul className="space-y-2 text-sm text-zinc-400">
                {["Documentation", "API Reference", "Help Center", "Community", "Webinars", "Case Studies"].map((item) => (
                  <li key={item}><a href="#" className="hover:text-white transition-colors">{item}</a></li>
                ))}
              </ul>
            </div>
            
            <div>
              <h4 className="font-bold mb-4">Company</h4>
              <ul className="space-y-2 text-sm text-zinc-400">
                {["About", "Blog", "Careers", "Press", "Contact", "Partner Program"].map((item) => (
                  <li key={item}><a href="#" className="hover:text-white transition-colors">{item}</a></li>
                ))}
              </ul>
            </div>
          </div>
          
          <div className="pt-8 border-t border-zinc-800 flex flex-col md:flex-row justify-between items-center gap-4">
            <p className="text-sm text-zinc-500">
              © 2026 Action-OS. Built for the nonprofit community.
            </p>
            <div className="flex gap-6 text-sm text-zinc-500">
              <a href="#" className="hover:text-white transition-colors">Privacy Policy</a>
              <a href="#" className="hover:text-white transition-colors">Terms of Service</a>
              <a href="#" className="hover:text-white transition-colors">Cookie Policy</a>
              <a href="#compliance" className="hover:text-white transition-colors">Security Roadmap</a>
            </div>
          </div>
        </div>
      </footer>
    </div>
  );
}

