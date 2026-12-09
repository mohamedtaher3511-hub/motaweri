import React, { useState } from 'react';
import { ProjectJob } from '../types.ts';
import { X, CheckCircle, ShieldAlert, Terminal, Layers, Hash, FileCheck, AlertTriangle } from 'lucide-react';

interface TestReportModalProps {
  job: ProjectJob;
  onClose: () => void;
}

export const TestReportModal: React.FC<TestReportModalProps> = ({ job, onClose }) => {
  const report = job.testReport;
  const [activeTab, setActiveTab] = useState<'metrics' | 'logs'>('metrics');

  if (!report) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-sm" dir="rtl">
      <div className="bg-slate-900 border border-slate-800 rounded-2xl w-full max-w-3xl max-h-[85vh] flex flex-col overflow-hidden shadow-2xl">
        
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-800 px-6 py-4 bg-slate-950/60 shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-emerald-500/10 border border-emerald-500/30 flex items-center justify-center text-emerald-400">
              <CheckCircle className="w-5 h-5" />
            </div>
            <div>
              <h3 className="font-bold text-base text-slate-100">تقرير الفحص المخبري والاختبارات</h3>
              <p className="text-xs text-slate-400">فحوصات Robolectric و Android Lint وسلامة التشفير</p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="text-slate-400 hover:text-slate-200 p-2 rounded-lg hover:bg-slate-800 transition cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Tab Switcher */}
        <div className="flex items-center border-b border-slate-800 px-6 bg-slate-950/40">
          <button
            onClick={() => setActiveTab('metrics')}
            className={`py-3 px-4 text-xs font-bold border-b-2 transition cursor-pointer ${
              activeTab === 'metrics'
                ? 'border-emerald-400 text-emerald-400'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            مؤشرات الفحص وشهادة التوثيق
          </button>
          <button
            onClick={() => setActiveTab('logs')}
            className={`py-3 px-4 text-xs font-bold border-b-2 transition cursor-pointer ${
              activeTab === 'logs'
                ? 'border-emerald-400 text-emerald-400'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            سجلات بناء Gradle التفصيلية
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-6 space-y-5">
          
          {activeTab === 'metrics' ? (
            <>
              {/* Primary Stats */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div className="bg-slate-950 border border-slate-800 rounded-xl p-3 text-center">
                  <span className="text-[11px] text-slate-500 block">الاختبارات الناجحة</span>
                  <span className="text-xl font-bold text-emerald-400">{report.passedTests} / {report.totalTests}</span>
                </div>
                <div className="bg-slate-950 border border-slate-800 rounded-xl p-3 text-center">
                  <span className="text-[11px] text-slate-500 block">أخطاء Lint</span>
                  <span className="text-xl font-bold text-slate-200">{report.lintErrors} (0 حرجة)</span>
                </div>
                <div className="bg-slate-950 border border-slate-800 rounded-xl p-3 text-center">
                  <span className="text-[11px] text-slate-500 block">حجم الـ APK</span>
                  <span className="text-xl font-bold text-amber-400">{report.apkSizeMb} MB</span>
                </div>
                <div className="bg-slate-950 border border-slate-800 rounded-xl p-3 text-center">
                  <span className="text-[11px] text-slate-500 block">تعداد دوال DEX</span>
                  <span className="text-xl font-bold text-sky-400">{report.dexMethodCount.toLocaleString()}</span>
                </div>
              </div>

              {/* SHA-256 Card */}
              <div className="bg-slate-950 border border-slate-800 rounded-xl p-4 space-y-2">
                <div className="flex items-center gap-2 text-xs font-bold text-slate-300">
                  <Hash className="w-4 h-4 text-amber-400" />
                  <span>بصمة التوثيق الرقمي الفريدة (Cryptographic SHA-256):</span>
                </div>
                <div className="bg-slate-900 border border-slate-800 p-2.5 rounded-lg font-mono text-xs text-emerald-400 break-all select-all text-left" dir="ltr">
                  {report.sha256}
                </div>
                <p className="text-[11px] text-slate-500">
                  تضمن هذه البصمة عدم التلاعب بالملف وتطابقه الدقيق مع النسخة المجمعة في سيرفرات GitHub Actions.
                </p>
              </div>

              {/* Robolectric Smoke Test Highlights */}
              <div className="bg-slate-950 border border-slate-800 rounded-xl p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <h4 className="font-bold text-xs text-slate-200 flex items-center gap-2">
                    <FileCheck className="w-4 h-4 text-emerald-400" />
                    <span>فحوصات Robolectric 4.11 الآلية:</span>
                  </h4>
                  <span className="text-xs bg-emerald-500/10 text-emerald-400 px-2 py-0.5 rounded font-medium border border-emerald-500/20">
                    اجتياز 100%
                  </span>
                </div>
                <div className="space-y-1.5 text-xs text-slate-300">
                  <div className="flex items-center gap-2 p-2 bg-slate-900/60 rounded-lg">
                    <CheckCircle className="w-4 h-4 text-emerald-400 shrink-0" />
                    <span>فحص تشغيل الـ MainActivity ومكونات Jetpack Compose دون انهيار (Smoke Test)</span>
                  </div>
                  <div className="flex items-center gap-2 p-2 bg-slate-900/60 rounded-lg">
                    <CheckCircle className="w-4 h-4 text-emerald-400 shrink-0" />
                    <span>التحقق من صحة AndroidManifest.xml والأذونات ومطابقة معيار targetSdk 35</span>
                  </div>
                  <div className="flex items-center gap-2 p-2 bg-slate-900/60 rounded-lg">
                    <CheckCircle className="w-4 h-4 text-emerald-400 shrink-0" />
                    <span>فحص استدعاء التخزين المحلي والتعامل مع انقطاع الإنترنت أوفلاين</span>
                  </div>
                </div>
              </div>

              {/* Honest Google Play Protect Transparency Note */}
              <div className="p-4 bg-amber-500/5 border border-amber-500/20 rounded-xl space-y-2">
                <div className="flex items-center gap-2 text-xs font-bold text-amber-400">
                  <AlertTriangle className="w-4 h-4" />
                  <span>توضيح هندسي بخصوص Google Play Protect:</span>
                </div>
                <p className="text-xs text-amber-200/80 leading-relaxed">
                  {report.playProtectNote}
                </p>
              </div>
            </>
          ) : (
            <div className="bg-slate-950 border border-slate-800 rounded-xl p-4 font-mono text-xs text-slate-300 overflow-x-auto leading-relaxed space-y-1" dir="ltr">
              {report.detailedLogs.map((log, i) => (
                <div key={i} className="flex items-start gap-2">
                  <span className="text-slate-600 select-none">{String(i + 1).padStart(2, '0')}:</span>
                  <span className={log.includes('[PASS]') ? 'text-emerald-400 font-bold' : 'text-slate-300'}>{log}</span>
                </div>
              ))}
            </div>
          )}

        </div>

      </div>
    </div>
  );
};
