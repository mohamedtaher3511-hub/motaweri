import React, { useState } from 'react';
import { ProjectJob } from '../types.ts';
import { X, CheckCircle, AlertTriangle, Hash, FileCheck, XCircle, Clock } from 'lucide-react';

interface TestReportModalProps {
  job: ProjectJob;
  onClose: () => void;
}

export const TestReportModal: React.FC<TestReportModalProps> = ({ job, onClose }) => {
  const report = job.testReport;
  const [activeTab, setActiveTab] = useState<'metrics' | 'logs'>('metrics');

  if (!report) return null;

  const isStaticOnly = report.verificationMode === 'STATIC_SOURCE_CHECK';
  const statusIcon = !report.passed ? (
    <XCircle className="w-5 h-5" />
  ) : isStaticOnly ? (
    <Clock className="w-5 h-5" />
  ) : (
    <CheckCircle className="w-5 h-5" />
  );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-sm" dir="rtl">
      <div className="bg-slate-900 border border-slate-800 rounded-2xl w-full max-w-3xl max-h-[85vh] flex flex-col overflow-hidden shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-800 px-6 py-4 bg-slate-950/60 shrink-0">
          <div className="flex items-center gap-3">
            <div
              className={`w-10 h-10 rounded-xl border flex items-center justify-center ${
                !report.passed
                  ? 'bg-red-500/10 border-red-500/30 text-red-400'
                  : isStaticOnly
                  ? 'bg-amber-500/10 border-amber-500/30 text-amber-400'
                  : 'bg-emerald-500/10 border-emerald-500/30 text-emerald-400'
              }`}
            >
              {statusIcon}
            </div>
            <div>
              <h3 className="font-bold text-base text-slate-100">
                {isStaticOnly ? 'تقرير التحقق الثابت من ملفات المصدر' : 'تقرير الفحص والبناء الفعلي'}
              </h3>
              <p className="text-xs text-slate-400">
                {isStaticOnly
                  ? 'فحوصات حقيقية للملفات والمسارات والأمان — لم يُنفَّذ بناء APK/AAB بعد'
                  : `وضع التحقق: ${report.verificationMode}`}
              </p>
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
                ? 'border-amber-400 text-amber-400'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            نتائج الفحوصات والبصمة الرقمية
          </button>
          <button
            onClick={() => setActiveTab('logs')}
            className={`py-3 px-4 text-xs font-bold border-b-2 transition cursor-pointer ${
              activeTab === 'logs'
                ? 'border-amber-400 text-amber-400'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            السجلات الفعلية ({report.detailedLogs.length})
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-6 space-y-5">
          {activeTab === 'metrics' ? (
            <>
              {/* Primary Stats */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div className="bg-slate-950 border border-slate-800 rounded-xl p-3 text-center">
                  <span className="text-[11px] text-slate-500 block">الفحوصات الناجحة</span>
                  <span className={`text-xl font-bold ${report.passed ? 'text-emerald-400' : 'text-red-400'}`}>
                    {report.passedTests} / {report.totalTests}
                  </span>
                </div>
                <div className="bg-slate-950 border border-slate-800 rounded-xl p-3 text-center">
                  <span className="text-[11px] text-slate-500 block">الفحوصات الفاشلة</span>
                  <span className="text-xl font-bold text-slate-200">{report.failedTests}</span>
                </div>
                <div className="bg-slate-950 border border-slate-800 rounded-xl p-3 text-center">
                  <span className="text-[11px] text-slate-500 block">
                    {report.apkSizeMb !== null ? 'حجم الـ APK' : 'حجم المصدر'}
                  </span>
                  <span className="text-xl font-bold text-amber-400">
                    {report.apkSizeMb !== null ? `${report.apkSizeMb} MB` : `${report.sourceSizeMb} MB`}
                  </span>
                </div>
                <div className="bg-slate-950 border border-slate-800 rounded-xl p-3 text-center">
                  <span className="text-[11px] text-slate-500 block">حالة البناء الفعلي</span>
                  <span className={`text-sm font-bold ${report.buildExecuted ? 'text-emerald-400' : 'text-amber-400'}`}>
                    {report.buildExecuted ? 'تم البناء' : 'لم يُبنَ بعد'}
                  </span>
                </div>
              </div>

              {/* SHA-256 Card */}
              <div className="bg-slate-950 border border-slate-800 rounded-xl p-4 space-y-2">
                <div className="flex items-center justify-between gap-2 text-xs font-bold text-slate-300">
                  <div className="flex items-center gap-2">
                    <Hash className="w-4 h-4 text-amber-400" />
                    <span>بصمة SHA-256 الحقيقية ({report.sha256Scope}):</span>
                  </div>
                  <span className="text-[11px] font-mono text-slate-500">{report.artifactSizeBytes} bytes</span>
                </div>
                <div
                  className="bg-slate-900 border border-slate-800 p-2.5 rounded-lg font-mono text-xs text-emerald-400 break-all select-all text-left"
                  dir="ltr"
                >
                  {report.sha256}
                </div>
                <p className="text-[11px] text-slate-500">
                  {report.sha256Scope === 'SOURCE_ARCHIVE'
                    ? 'محسوبة مباشرةً من ملف أرشيف المصدر الفعلي على القرص (.tar.gz)، وليست بصمة APK.'
                    : `محسوبة مباشرةً من محتوى الحزمة الفعلية على الخادم (${report.sha256Scope}).`}
                </p>
                {(report.apkSigned !== undefined || report.aabSigned !== undefined || report.signingDetails) && (
                  <div className="pt-2 border-t border-slate-800 text-[11px] text-slate-300 space-y-1">
                    {report.apkSigned !== null && report.apkSigned !== undefined && (
                      <div>
                        APK Signature:{' '}
                        <span className={report.apkSigned ? 'text-emerald-400 font-bold' : 'text-amber-300 font-bold'}>
                          {report.apkSigned ? 'SIGNED (verified)' : 'UNSIGNED'}
                        </span>
                      </div>
                    )}
                    {report.aabSigned !== null && report.aabSigned !== undefined && (
                      <div>
                        AAB Signature:{' '}
                        <span className={report.aabSigned ? 'text-emerald-400 font-bold' : 'text-amber-300 font-bold'}>
                          {report.aabSigned ? 'SIGNED (verified)' : 'UNSIGNED'}
                        </span>
                      </div>
                    )}
                    {report.signingDetails && <div className="text-slate-400">{report.signingDetails}</div>}
                  </div>
                )}
              </div>

              {/* Actual Checks */}
              {report.checks && report.checks.length > 0 && (
                <div className="bg-slate-950 border border-slate-800 rounded-xl p-4 space-y-3">
                  <h4 className="font-bold text-xs text-slate-200 flex items-center gap-2">
                    <FileCheck className="w-4 h-4 text-amber-400" />
                    <span>تفاصيل الفحوصات المنفذة فعلياً:</span>
                  </h4>
                  <div className="space-y-1.5 text-xs text-slate-300">
                    {report.checks.map((chk, idx) => (
                      <div key={idx} className="flex items-start gap-2 p-2.5 bg-slate-900/60 rounded-lg border border-slate-800/70">
                        {chk.passed ? (
                          <CheckCircle className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                        ) : (
                          <XCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                        )}
                        <div className="min-w-0">
                          <div className="font-semibold text-slate-200">{chk.name}</div>
                          <div className="text-[11px] text-slate-400 mt-0.5">{chk.detail}</div>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Play Protect / Honesty Notice */}
              <div className="p-4 bg-amber-500/5 border border-amber-500/20 rounded-xl space-y-2">
                <div className="flex items-center gap-2 text-xs font-bold text-amber-400">
                  <AlertTriangle className="w-4 h-4" />
                  <span>ملاحظة الشفافية:</span>
                </div>
                <p className="text-xs text-amber-200/80 leading-relaxed">{report.playProtectNote}</p>
              </div>
            </>
          ) : (
            <div
              className="bg-slate-950 border border-slate-800 rounded-xl p-4 font-mono text-xs text-slate-300 overflow-x-auto leading-relaxed space-y-1"
              dir="ltr"
            >
              {[...(report.detailedLogs || []), ...(job.workerLogs || [])].map((log, i) => (
                <div key={i} className="flex items-start gap-2">
                  <span className="text-slate-600 select-none">{String(i + 1).padStart(2, '0')}:</span>
                  <span
                    className={
                      log.includes('[PASS]')
                        ? 'text-emerald-400 font-bold'
                        : log.includes('[FAIL]') || log.includes('ERROR')
                        ? 'text-red-400 font-bold'
                        : log.includes('[NOTICE]')
                        ? 'text-amber-300'
                        : 'text-slate-300'
                    }
                  >
                    {log}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
