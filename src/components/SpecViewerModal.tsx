import React, { useState } from 'react';
import { ProjectJob } from '../types.ts';
import { X, FileCode, Layers, ShieldCheck, CheckCircle2, Copy, Check } from 'lucide-react';

interface SpecViewerModalProps {
  job: ProjectJob;
  onClose: () => void;
}

export const SpecViewerModal: React.FC<SpecViewerModalProps> = ({ job, onClose }) => {
  const spec = job.spec;
  const files = job.files;
  const [selectedFileIndex, setSelectedFileIndex] = useState(0);
  const [copied, setCopied] = useState(false);

  if (!spec) return null;

  const currentFile = files[selectedFileIndex] || null;

  const handleCopyCode = () => {
    if (!currentFile) return;
    navigator.clipboard.writeText(currentFile.content);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-sm" dir="rtl">
      <div className="bg-slate-900 border border-slate-800 rounded-2xl w-full max-w-4xl h-[85vh] flex flex-col overflow-hidden shadow-2xl">
        
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-800 px-6 py-4 bg-slate-950/60 shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-amber-500/10 border border-amber-500/30 flex items-center justify-center text-amber-400">
              <FileCode className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h3 className="font-bold text-base text-slate-100">{spec.appName}</h3>
                <span className="text-xs font-mono bg-slate-800 text-slate-300 px-2 py-0.5 rounded border border-slate-700">
                  {spec.packageName}
                </span>
              </div>
              <p className="text-xs text-slate-400">وثيقة المواصفات الفنية المعتمدة ومستعرض الشفرة المصدرية</p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="text-slate-400 hover:text-slate-200 p-2 rounded-lg hover:bg-slate-800 transition cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Content Body */}
        <div className="flex-1 overflow-y-auto p-6 space-y-6">
          
          {/* Top Specifications Grid */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            
            <div className="bg-slate-950 border border-slate-800 rounded-xl p-4 space-y-2">
              <span className="text-xs text-slate-400 block">توافق نظام Android:</span>
              <div className="font-bold text-sm text-emerald-400">{spec.minAndroidVersion}</div>
              <p className="text-[11px] text-slate-500 leading-tight">
                تم اعتماد الحد الأدنى الآمن API 21 لضمان سلامة بروتوكول TLS 1.3 وعدم التعرض لانهيارات مكتبات Compose الحديثة.
              </p>
            </div>

            <div className="bg-slate-950 border border-slate-800 rounded-xl p-4 space-y-2">
              <span className="text-xs text-slate-400 block">المعمارية البرمجية:</span>
              <div className="font-bold text-sm text-amber-300">{spec.architecture}</div>
              <p className="text-[11px] text-slate-500 leading-tight">
                فصل صارم بين الطبقات (UI, Domain, Data) لضمان سهولة الصيانة وقابلية التوسع.
              </p>
            </div>

            <div className="bg-slate-950 border border-slate-800 rounded-xl p-4 space-y-2">
              <span className="text-xs text-slate-400 block">الأمان و Play Protect:</span>
              <div className="font-bold text-sm text-sky-400">توقيع آمن v1+v2+v3</div>
              <p className="text-[11px] text-slate-500 leading-tight">
                مفاتيح التوقيع محفوظة خارج GitHub في بيئة سرية، مع تشفير البيانات الحساسة.
              </p>
            </div>

          </div>

          {/* Features & Screens List */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            
            <div className="bg-slate-950/60 border border-slate-800 rounded-xl p-4">
              <h4 className="font-bold text-xs text-slate-300 mb-3 flex items-center gap-1.5">
                <CheckCircle2 className="w-4 h-4 text-emerald-400" />
                <span>الميزات والوظائف المعتمدة:</span>
              </h4>
              <ul className="space-y-2">
                {spec.features.map((f, i) => (
                  <li key={i} className="text-xs text-slate-300 flex items-start gap-2">
                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 shrink-0 mt-1.5"></span>
                    <span>{f}</span>
                  </li>
                ))}
              </ul>
            </div>

            <div className="bg-slate-950/60 border border-slate-800 rounded-xl p-4">
              <h4 className="font-bold text-xs text-slate-300 mb-3 flex items-center gap-1.5">
                <Layers className="w-4 h-4 text-amber-400" />
                <span>شاشات الواجهة (UI Screens):</span>
              </h4>
              <div className="grid grid-cols-2 gap-2">
                {spec.uiScreens.map((s, i) => (
                  <div key={i} className="p-2.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-slate-200 text-center font-medium">
                    {s}
                  </div>
                ))}
              </div>
            </div>

          </div>

          {/* Source Code Files Explorer */}
          {files.length > 0 && (
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <h4 className="font-bold text-xs text-slate-300 flex items-center gap-2">
                  <FileCode className="w-4 h-4 text-amber-400" />
                  <span>الملفات البرمجية المولدة بواسطة بَنْجَر:</span>
                </h4>
                {currentFile && (
                  <button
                    onClick={handleCopyCode}
                    className="text-xs text-slate-400 hover:text-slate-200 flex items-center gap-1 px-2.5 py-1 rounded bg-slate-800 border border-slate-700 cursor-pointer"
                  >
                    {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                    <span>{copied ? 'تم النسخ' : 'نسخ الكود'}</span>
                  </button>
                )}
              </div>

              {/* File Tabs */}
              <div className="flex items-center gap-2 overflow-x-auto pb-1" dir="ltr">
                {files.map((file, idx) => (
                  <button
                    key={file.path}
                    onClick={() => setSelectedFileIndex(idx)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-mono whitespace-nowrap transition cursor-pointer border ${
                      selectedFileIndex === idx
                        ? 'bg-amber-500/20 border-amber-500/40 text-amber-300 font-bold'
                        : 'bg-slate-950 border-slate-800 text-slate-400 hover:bg-slate-800'
                    }`}
                  >
                    {file.path.split('/').pop()}
                  </button>
                ))}
              </div>

              {/* Code Viewer */}
              {currentFile && (
                <div className="bg-slate-950 border border-slate-800 rounded-xl overflow-hidden font-mono text-xs" dir="ltr">
                  <div className="bg-slate-900/80 px-4 py-2 border-b border-slate-800 text-slate-400 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span>{currentFile.path}</span>
                      <span
                        className={`text-[10px] px-1.5 py-0.5 rounded border ${
                          currentFile.origin === 'gemini'
                            ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/30'
                            : currentFile.origin === 'local'
                            ? 'bg-sky-500/10 text-sky-400 border-sky-500/30'
                            : 'bg-amber-500/10 text-amber-300 border-amber-500/30'
                        }`}
                      >
                        {currentFile.origin}
                      </span>
                    </div>
                    <div className="flex items-center gap-3 text-[11px]">
                      <span>{currentFile.size} bytes</span>
                      {currentFile.sha256 && (
                        <span className="text-slate-500" title={currentFile.sha256}>
                          sha256:{currentFile.sha256.slice(0, 12)}...
                        </span>
                      )}
                    </div>
                  </div>
                  <pre className="p-4 text-slate-300 overflow-x-auto max-h-72 leading-relaxed selection:bg-amber-500/30">
                    <code>{currentFile.content}</code>
                  </pre>
                </div>
              )}
            </div>
          )}

        </div>

      </div>
    </div>
  );
};
