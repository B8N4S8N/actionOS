import { UserButton } from "@clerk/clerk-react";
import { Link } from "react-router-dom";
import { LayoutDashboard } from "lucide-react";

export interface UserNavProps {
  embedded?: boolean;
}

export default function UserNav({ embedded = false }: UserNavProps) {
  if (embedded) {
    return (
      <div className="flex items-center gap-2.5">
        <Link
          to="/dashboard"
          className="hidden md:inline-flex items-center gap-1.5 px-3 py-1.5 bg-zinc-900 border border-zinc-800 rounded-xl text-xs font-semibold text-zinc-200 hover:bg-zinc-800 hover:text-white transition-colors"
        >
          <LayoutDashboard size={14} className="text-blue-400" />
          Home
        </Link>
        <div className="p-0.5 bg-zinc-900 rounded-full border border-zinc-700">
          <UserButton afterSignOutUrl="/" />
        </div>
      </div>
    );
  }

  return (
    <div className="fixed top-4 right-4 z-50 flex items-center gap-3">
      <Link
        to="/dashboard"
        className="flex items-center gap-2 px-3 py-1.5 bg-white/90 backdrop-blur-sm border border-zinc-200 rounded-lg text-xs font-bold text-zinc-700 hover:bg-zinc-50 transition-all shadow-sm"
      >
        <LayoutDashboard size={14} className="text-blue-600" />
        Dashboard
      </Link>
      <div className="p-0.5 bg-white rounded-full shadow-sm border border-zinc-200">
        <UserButton afterSignOutUrl="/" />
      </div>
    </div>
  );
}
