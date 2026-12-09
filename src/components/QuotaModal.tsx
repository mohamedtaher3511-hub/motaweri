import React from 'react';
import { PlatformQuotas } from '../types.ts';
import { X, Shield, Cpu, Activity, HardDrive, DollarSign, AlertCircle, CheckCircle2 } from 'lucide-react';

interface QuotaModalProps {
  quotas: PlatformQuotas;
  onClose: () => void;
}

export const QuotaModal: React.FC<QuotaModalProps> = ({ quotas, onClose }) => {
  const geminiPercent = Math.min(100, Math.round((quotas.gemini.requestsToday / quotas.gemini.maxRequestsPerDay) * 100));
  const githubPercent = Math.min(100, Math.round((quotas.githubActions.minutesUsedThisMonth / quotas.githubActions.maxFreeMinutes) * 100));
  const storagePercent = Math.min(100, Math.round((quotas.storage.mbUsed / quotas.storage.maxMb) * 100));

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-sm" dir="rtl">
      <div className="bg-slate-900 border border-slate-800 rounded-2xl w-full max-w-2xl max-h-[85vh] flex flex-col overflow-hidden shadow-2xl">
        
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-800 px-6 py-4 bg-slate-950/60 shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-amber-500/10 border border-amber-500/30 flex items-center justify-center text-amber-400">
              <Shield className="w-5 h-5" />
            </div>
            <div>
              <h3 className="font-bold text-base text-slate-100">مركز استهلاك الموارد — Zero-Cost Mode</h3>
              <p className="text-xs text-slate-400">شفافية مطلقة للخطط المجانية وضمان عدم فرض أي تكاليف خفية</p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="text-slate-400 hover:text-slate-200 p-2 rounded-lg hover:bg-slate-800 transition cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-6 space-y-6">
          
          {/* Zero-Cost Pledge Banner */}
          <div className="p-4 bg-emerald-500/10 border border-emerald-500/20 rounded-xl flex items-start gap-3">
            <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0 mt-0.5" />
            <div className="text-xs text-emerald-200 leading-relaxed">
              <strong>التزام معماري صارم:</strong> المنصة تعمل حالياً بنسبة 100% ضمن الخطط المجانية المعتمدة من Google وGitHub وFirebase. لا توجد أي بطاقة بنكية مفعلة، ولا فوترة تلقائية؛ عند وصول أي حد، يتم إيقاف أو جدولة المهام تلقائياً دون أي تكلفة.
            </div>
          </div>

          {/* Quota Progress Cards */}
          <div className="space-y-4">
            
            {/* Gemini Free Tier */}
            <div className="bg-slate-950 border border-slate-800 rounded-xl p-4 space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Cpu className="w-4 h-4 text-amber-400" />
                  <span className="font-bold text-xs text-slate-200">حصة Google AI Studio (Gemini 2.5 Flash):</span>
                </div>
                <span className="font-mono text-xs font-bold text-amber-400">
                  {quotas.gemini.requestsToday} / {quotas.gemini.maxRequestsPerDay} طلب يومياً ({geminiPercent}%)
                </span>
              </div>
              <div className="w-full bg-slate-900 rounded-full h-2 overflow-hidden border border-slate-800">
                <div className="bg-amber-400 h-2 rounded-full transition-all" style={{ width: `${geminiPercent}%` }}></div>
              </div>
              <div className="flex items-center justify-between text-[11px] text-slate-500">
                <span>حد الدقيقة الحالية: {quotas.gemini.rpmCurrent} / {quotas.gemini.rpmMax} RPM</span>
                <span>استهلاك التوكن: {quotas.gemini.tokensThisMinute.toLocaleString()} / 1,000,000 TPM</span>
              </div>
            </div>

            {/* GitHub Actions Build Minutes */}
            <div className="bg-slate-950 border border-slate-800 rounded-xl p-4 space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Activity className="w-4 h-4 text-sky-400" />
                  <span className="font-bold text-xs text-slate-200">سيرفرات بناء Android (GitHub Actions CI):</span>
                </div>
                <span className="font-mono text-xs font-bold text-sky-400">
                  {quotas.githubActions.minutesUsedThisMonth} / {quotas.githubActions.maxFreeMinutes} دقيقة شهرياً ({githubPercent}%)
                </span>
              </div>
              <div className="w-full bg-slate-900 rounded-full h-2 overflow-hidden border border-slate-800">
                <div className="bg-sky-400 h-2 rounded-full transition-all" style={{ width: `${githubPercent}%` }}></div>
              </div>
              <div className="flex items-center justify-between text-[11px] text-slate-500">
                <span>متوسط زمن بناء التطبيق: ~3 إلى 4 دقائق</span>
                <span>المتبقي يكفي لبناء: ~{Math.floor((quotas.githubActions.maxFreeMinutes - quotas.githubActions.minutesUsedThisMonth) / 3.5)} تطبيق أندرويد</span>
              </div>
            </div>

            {/* Storage Quota */}
            <div className="bg-slate-950 border border-slate-800 rounded-xl p-4 space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <HardDrive className="w-4 h-4 text-purple-400" />
                  <span className="font-bold text-xs text-slate-200">سعة التخزين المجانية (Firebase Storage):</span>
                </div>
                <span className="font-mono text-xs font-bold text-purple-400">
                  {quotas.storage.mbUsed.toFixed(1)} / {quotas.storage.maxMb} MB ({storagePercent}%)
                </span>
              </div>
              <div className="w-full bg-slate-900 rounded-full h-2 overflow-hidden border border-slate-800">
                <div className="bg-purple-400 h-2 rounded-full transition-all" style={{ width: `${storagePercent}%` }}></div>
              </div>
              <div className="text-[11px] text-slate-500">
                تطبق سياسة أرشفة تلقائية للملفات القديمة بعد 14 يوماً للحفاظ على السعة المجانية الدائمة.
              </div>
            </div>

          </div>

          {/* Future Scaling Costs Breakdown */}
          <div className="bg-slate-950 border border-slate-800 rounded-xl p-4 space-y-3">
            <h4 className="font-bold text-xs text-slate-200 flex items-center gap-2">
              <DollarSign className="w-4 h-4 text-amber-400" />
              <span>التكاليف المستقبلية المتوقعة عند التوسع التجاري:</span>
            </h4>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
              <div className="p-3 bg-slate-900/60 rounded-lg border border-slate-800">
                <span className="text-slate-400 block mb-1">الذكاء الاصطناعي:</span>
                <strong className="text-amber-300 font-mono block">$0.075 / 1M توكن</strong>
                <span className="text-[10px] text-slate-500">أقل من $0.05 للمشروع</span>
              </div>
              <div className="p-3 bg-slate-900/60 rounded-lg border border-slate-800">
                <span className="text-slate-400 block mb-1">دقائق بناء إضافية:</span>
                <strong className="text-sky-300 font-mono block">$0.008 / دقيقة</strong>
                <span className="text-[10px] text-slate-500">لخوادم Linux بـ 16GB RAM</span>
              </div>
              <div className="p-3 bg-slate-900/60 rounded-lg border border-slate-800">
                <span className="text-slate-400 block mb-1">تخزين الملفات الإضافي:</span>
                <strong className="text-purple-300 font-mono block">$0.026 / جيجابايت</strong>
                <span className="text-[10px] text-slate-500">مع Cloudflare R2 مجاناً للتحميل</span>
              </div>
            </div>
          </div>

        </div>

      </div>
    </div>
  );
};
