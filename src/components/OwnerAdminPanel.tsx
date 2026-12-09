import React from 'react';
import { Project, PlatformQuotas, UserAccount } from '../types.ts';
import { Shield, Smartphone, Globe, Pause, Play, Eye, Users, Cpu, Activity, Clock } from 'lucide-react';

interface OwnerAdminPanelProps {
  projects: Project[];
  quotas: PlatformQuotas | null;
  users: UserAccount[];
  onSelectProject: (p: Project) => void;
  onTogglePauseJob?: (jobId: string) => Promise<void>;
}

export const OwnerAdminPanel: React.FC<OwnerAdminPanelProps> = ({
  projects,
  quotas,
  users,
  onSelectProject,
  onTogglePauseJob,
}) => {
  const androidCount = projects.filter((p) => p.platform === 'ANDROID').length;
  const webCount = projects.filter((p) => p.platform === 'WEBSITE').length;
  const regularUsersCount = users.filter((u) => u.role === 'REGULAR_CLIENT').length;
  const vipUsersCount = users.filter((u) => u.role === 'VIP_CLIENT').length;

  return (
    <div className="space-y-6" dir="rtl">
      
      {/* Top Banner */}
      <div className="bg-gradient-to-r from-purple-950/40 via-slate-900 to-slate-900 border border-purple-500/30 rounded-2xl p-6 shadow-xl">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="w-12 h-12 rounded-2xl bg-purple-500/20 border border-purple-500/30 flex items-center justify-center text-purple-400">
              <Shield className="w-7 h-7" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-xl font-bold text-slate-100">لوحة تحكم المالك — Master Management</h2>
                <span className="text-xs font-mono font-bold px-2 py-0.5 rounded bg-purple-500/20 text-purple-300 border border-purple-500/30">
                  FULL ACCESS
                </span>
              </div>
              <p className="text-xs text-slate-400 mt-1">
                صلاحية كاملة لمراجعة جميع المشاريع، ومراقبة استهلاك النماذج، والتحكم الفوري في إيقاف واستئناف المهام.
              </p>
            </div>
          </div>

          <div className="flex items-center gap-3 font-mono text-xs">
            <div className="bg-slate-950/80 border border-slate-800 px-3 py-2 rounded-xl text-center">
              <span className="text-slate-500 block text-[10px]">إجمالي المشاريع</span>
              <span className="text-lg font-bold text-slate-100">{projects.length}</span>
            </div>
            <div className="bg-slate-950/80 border border-slate-800 px-3 py-2 rounded-xl text-center">
              <span className="text-slate-500 block text-[10px]">تطبيقات Android</span>
              <span className="text-lg font-bold text-amber-400">{androidCount}</span>
            </div>
            <div className="bg-slate-950/80 border border-slate-800 px-3 py-2 rounded-xl text-center">
              <span className="text-slate-500 block text-[10px]">مواقع الويب</span>
              <span className="text-lg font-bold text-sky-400">{webCount}</span>
            </div>
          </div>
        </div>
      </div>

      {/* Quotas Quick Overview */}
      {quotas && (
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div className="bg-slate-900 border border-slate-800 rounded-xl p-4 flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-amber-500/10 text-amber-400 flex items-center justify-center">
              <Cpu className="w-5 h-5" />
            </div>
            <div>
              <span className="text-xs text-slate-400 block">طلبات Gemini اليومية</span>
              <span className="font-mono font-bold text-slate-100 text-sm">
                {quotas.gemini.requestsToday} / {quotas.gemini.maxRequestsPerDay}
              </span>
            </div>
          </div>

          <div className="bg-slate-900 border border-slate-800 rounded-xl p-4 flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-sky-500/10 text-sky-400 flex items-center justify-center">
              <Activity className="w-5 h-5" />
            </div>
            <div>
              <span className="text-xs text-slate-400 block">دقائق بناء GitHub الشهرية</span>
              <span className="font-mono font-bold text-slate-100 text-sm">
                {quotas.githubActions.minutesUsedThisMonth} / {quotas.githubActions.maxFreeMinutes} دقيقة
              </span>
            </div>
          </div>

          <div className="bg-slate-900 border border-slate-800 rounded-xl p-4 flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-emerald-500/10 text-emerald-400 flex items-center justify-center">
              <Users className="w-5 h-5" />
            </div>
            <div>
              <span className="text-xs text-slate-400 block">المستخدمون النشطون</span>
              <span className="font-mono font-bold text-slate-100 text-sm">
                {regularUsersCount} عاديين + {vipUsersCount} مميزين
              </span>
            </div>
          </div>
        </div>
      )}

      {/* All Projects Table / Cards */}
      <div className="bg-slate-900 border border-slate-800 rounded-2xl overflow-hidden shadow-xl">
        <div className="px-6 py-4 border-b border-slate-800 bg-slate-950/50 flex items-center justify-between">
          <h3 className="font-bold text-sm text-slate-100">سجل جميع المشاريع المشرفة عليها المنصة:</h3>
          <span className="text-xs text-slate-400">انقر على أي مشروع لفتح محادثته والتفاعل معه</span>
        </div>

        <div className="divide-y divide-slate-800">
          {projects.map((proj) => {
            const client = users.find((u) => u.id === proj.ownerId);

            return (
              <div
                key={proj.id}
                onClick={() => onSelectProject(proj)}
                className="p-4 hover:bg-slate-800/40 transition flex items-center justify-between gap-4 cursor-pointer"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-9 h-9 rounded-xl bg-slate-800 border border-slate-700 flex items-center justify-center text-amber-400 shrink-0">
                    {proj.platform === 'ANDROID' ? <Smartphone className="w-5 h-5" /> : <Globe className="w-5 h-5 text-sky-400" />}
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <h4 className="font-bold text-sm text-slate-100 truncate">{proj.title}</h4>
                      <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-slate-800 text-slate-400 border border-slate-700">
                        {proj.platform}
                      </span>
                    </div>
                    <div className="flex items-center gap-3 text-xs text-slate-400 mt-1">
                      <span>العميل: {client?.name || 'غير معروف'}</span>
                      <span>•</span>
                      <span>{new Date(proj.createdAt).toLocaleDateString('ar-EG')}</span>
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-3 shrink-0">
                  {proj.quote && (
                    <span className="text-xs font-mono font-bold bg-slate-950 px-2.5 py-1 rounded-lg border border-slate-800 text-amber-400">
                      {proj.quote.amountUsd === 0 ? 'مجاني' : `$${proj.quote.amountUsd}`}
                    </span>
                  )}
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      onSelectProject(proj);
                    }}
                    className="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 transition cursor-pointer"
                    title="فتح المشروع"
                  >
                    <Eye className="w-4 h-4" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </div>

    </div>
  );
};
