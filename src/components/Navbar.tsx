import React from 'react';
import { UserAccount, PlatformQuotas } from '../types.ts';
import { Bot, Shield, User, Sparkles, Activity, Plus, Smartphone, Globe, Cpu, AlertTriangle } from 'lucide-react';

interface NavbarProps {
  currentUser: UserAccount;
  users: UserAccount[];
  onSwitchUser: (user: UserAccount) => void;
  onOpenNewProject: () => void;
  quotas: PlatformQuotas | null;
  onOpenQuotasModal: () => void;
  ownerTab?: 'CHAT' | 'ADMIN';
  onToggleOwnerTab?: (tab: 'CHAT' | 'ADMIN') => void;
}

export const Navbar: React.FC<NavbarProps> = ({
  currentUser,
  users,
  onSwitchUser,
  onOpenNewProject,
  quotas,
  onOpenQuotasModal,
  ownerTab,
  onToggleOwnerTab,
}) => {
  return (
    <header className="border-b border-slate-800 bg-slate-950/90 backdrop-blur sticky top-0 z-40 text-slate-100">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 h-16 flex items-center justify-between">
        
        {/* Brand & Banjar Status */}
        <div className="flex items-center gap-4">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-amber-500 to-amber-700 flex items-center justify-center shadow-lg shadow-amber-500/20 border border-amber-400/30">
              <Bot className="w-6 h-6 text-slate-950 font-bold" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="font-extrabold text-lg tracking-tight bg-gradient-to-r from-amber-200 via-amber-400 to-amber-500 bg-clip-text text-transparent">
                  مُطوّري
                </span>
                <span className="text-xs font-mono font-semibold px-1.5 py-0.5 rounded bg-slate-800 text-slate-400 border border-slate-700">
                  MOTAWERI
                </span>
              </div>
              <div className="flex items-center gap-1.5 text-xs text-slate-400">
                <span className="relative flex h-2 w-2">
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span>
                  <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-500"></span>
                </span>
                <span>الوكيل بَنْجَر: سحابي مستقل</span>
              </div>
            </div>
          </div>

          <div className="hidden lg:flex items-center gap-2 bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-1 text-xs text-slate-300">
            <Shield className="w-3.5 h-3.5 text-emerald-400" />
            <span>Zero-Cost Mode (100% مجاني)</span>
          </div>
        </div>

        {/* Center / Stats Preview */}
        {quotas && (
          <button
            onClick={onOpenQuotasModal}
            className="hidden md:flex items-center gap-3 bg-slate-900/80 hover:bg-slate-800/80 border border-slate-800 hover:border-slate-700 rounded-xl px-3 py-1.5 text-xs transition cursor-pointer"
            title="انقر لعرض تفاصيل استهلاك الموارد المجانية"
          >
            <div className="flex items-center gap-1.5">
              <Cpu className="w-3.5 h-3.5 text-amber-400" />
              <span className="text-slate-400">Gemini:</span>
              <span className="font-mono text-slate-200">{quotas.gemini.requestsToday} / {quotas.gemini.maxRequestsPerDay} طلب</span>
            </div>
            <div className="h-3 w-px bg-slate-800"></div>
            <div className="flex items-center gap-1.5">
              <Activity className="w-3.5 h-3.5 text-sky-400" />
              <span className="text-slate-400">بناء Android:</span>
              <span className="font-mono text-slate-200">{quotas.githubActions.minutesUsedThisMonth} / {quotas.githubActions.maxFreeMinutes} دقيقة</span>
            </div>
          </button>
        )}

        {/* Right Actions: Role Switcher & New Project */}
        <div className="flex items-center gap-3">
          {/* User Selector */}
          <div className="flex items-center gap-2 bg-slate-900 border border-slate-800 rounded-xl p-1 text-xs">
            <span className="text-slate-400 px-2 hidden sm:inline">الدور:</span>
            <select
              value={currentUser.id}
              onChange={(e) => {
                const found = users.find((u) => u.id === e.target.value);
                if (found) onSwitchUser(found);
              }}
              className="bg-slate-800 text-slate-100 border border-slate-700 rounded-lg px-2 py-1 focus:outline-none focus:border-amber-500 font-medium cursor-pointer"
            >
              {users.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.role === 'OWNER' && '👑 '}
                  {u.role === 'VIP_CLIENT' && '⭐ '}
                  {u.role === 'REGULAR_CLIENT' && '👤 '}
                  {u.name}
                </option>
              ))}
            </select>
          </div>

          {/* Always-visible Owner Admin Toggle (works on narrow/mobile screens too) */}
          {currentUser.role === 'OWNER' && onToggleOwnerTab && (
            <button
              onClick={() => onToggleOwnerTab(ownerTab === 'ADMIN' ? 'CHAT' : 'ADMIN')}
              className={`flex items-center gap-1.5 font-bold text-xs px-3 py-2 rounded-xl transition cursor-pointer border ${
                ownerTab === 'ADMIN'
                  ? 'bg-amber-500 text-slate-950 border-amber-400'
                  : 'bg-purple-600 hover:bg-purple-500 text-white border-purple-400/50'
              }`}
              title="فتح أو إغلاق لوحة الإشراف وتنزيل حزمة Phase 2"
            >
              <Shield className="w-3.5 h-3.5" />
              <span>{ownerTab === 'ADMIN' ? 'المحادثة' : 'لوحة الإشراف'}</span>
            </button>
          )}

          {/* New Project CTA */}
          <button
            onClick={onOpenNewProject}
            className="flex items-center gap-1.5 bg-gradient-to-r from-amber-500 to-amber-600 hover:from-amber-400 hover:to-amber-500 text-slate-950 font-bold text-xs px-3.5 py-2 rounded-xl shadow-lg shadow-amber-500/20 transition cursor-pointer active:scale-95"
          >
            <Plus className="w-4 h-4" />
            <span>مشروع جديد</span>
          </button>
        </div>

      </div>
    </header>
  );
};
