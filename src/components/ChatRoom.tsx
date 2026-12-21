import React, { useState, useEffect, useRef } from 'react';
import { Project, ChatMessage, UserAccount, ProjectJob, ConsultationQuestion } from '../types.ts';
import {
  Send,
  Bot,
  User,
  Shield,
  Smartphone,
  Globe,
  Sparkles,
  Download,
  FileCode,
  FileCheck,
  CheckCircle,
  Clock,
  Play,
  Pause,
  AlertTriangle,
  RotateCcw,
  CheckSquare,
  Package,
  Layers,
  ChevronRight,
  ExternalLink,
} from 'lucide-react';

interface ChatRoomProps {
  project: Project;
  currentUser: UserAccount;
  authToken: string | null;
  messages: ChatMessage[];
  onSendMessage: (text: string) => Promise<void>;
  onStartConsultation: (projectId: string) => Promise<void>;
  onSubmitConsultation: (jobId: string, answers: Record<string, string>) => Promise<void>;
  onApproveSpecAndBuild: (jobId: string) => Promise<void>;
  onRequestAab: (jobId: string) => Promise<void>;
  onViewSpec: (job: ProjectJob) => void;
  onViewTestReport: (job: ProjectJob) => void;
  onTogglePauseJob?: (jobId: string) => Promise<void>;
  onRetryJob?: (jobId: string) => Promise<void>;
  onApproveQuote?: (projectId: string) => Promise<void>;
}

export const ChatRoom: React.FC<ChatRoomProps> = ({
  project,
  currentUser,
  authToken,
  messages,
  onSendMessage,
  onStartConsultation,
  onSubmitConsultation,
  onApproveSpecAndBuild,
  onRequestAab,
  onViewSpec,
  onViewTestReport,
  onTogglePauseJob,
  onRetryJob,
  onApproveQuote,
}) => {
  const [inputText, setInputText] = useState('');
  const [activeJob, setActiveJob] = useState<ProjectJob | null>(null);
  const [selectedAnswers, setSelectedAnswers] = useState<Record<string, string>>({});
  const [submittingAnswers, setSubmittingAnswers] = useState(false);
  const [approvingBuild, setApprovingBuild] = useState(false);
  const [requestingAab, setRequestingAab] = useState(false);
  const messagesEndRef = useRef<HTMLDivElement>(null);

  // Poll current job if running (overlap-safe, abort-safe, resilient to brief server restarts)
  useEffect(() => {
    let active = true;
    let inFlight = false;
    const controller = new AbortController();

    const fetchJob = async () => {
      if (!active || inFlight || !project.currentJobId || !authToken || document.visibilityState === 'hidden') return;
      inFlight = true;
      try {
        const res = await fetch(`/api/agent/jobs/${project.currentJobId}`, {
          headers: { Authorization: `Bearer ${authToken}` },
          signal: controller.signal,
        });
        const contentType = res.headers.get('content-type') || '';
        if (res.ok && contentType.includes('application/json')) {
          const data: ProjectJob = await res.json();
          if (active) setActiveJob(data);
        }
      } catch (err: any) {
        if (err?.name === 'AbortError' || err instanceof TypeError) {
          return;
        }
        console.warn('Job polling warning:', err?.message || err);
      } finally {
        inFlight = false;
      }
    };

    void fetchJob();
    const interval = setInterval(() => void fetchJob(), 2000);
    return () => {
      active = false;
      controller.abort();
      clearInterval(interval);
    };
  }, [project.currentJobId, currentUser.id, authToken]);

  // Scroll to bottom on messages update
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, activeJob?.currentStepMessage]);

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!inputText.trim()) return;
    const text = inputText;
    setInputText('');
    await onSendMessage(text);
  };

  const handleConsultationOption = (qId: string, opt: string) => {
    setSelectedAnswers((prev) => ({ ...prev, [qId]: opt }));
  };

  const handleConsultationSubmit = async (jobId: string) => {
    setSubmittingAnswers(true);
    try {
      await onSubmitConsultation(jobId, selectedAnswers);
    } finally {
      setSubmittingAnswers(false);
    }
  };

  const handleDownloadAuthenticated = async (downloadUrl: string, fallbackFileName: string) => {
    if (!authToken) return;
    try {
      const res = await fetch(downloadUrl, {
        headers: { Authorization: `Bearer ${authToken}` },
      });
      if (!res.ok) return;
      const disposition = res.headers.get('content-disposition') || '';
      const match = disposition.match(/filename="?([^"]+)"?/i);
      const fileName = match?.[1] || fallbackFileName;
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      console.error('Authenticated artifact download error:', err);
    }
  };

  const isVip = currentUser.role === 'VIP_CLIENT';
  const isOwner = currentUser.role === 'OWNER';
  const isRegular = currentUser.role === 'REGULAR_CLIENT';

  return (
    <div className="flex flex-col h-full bg-slate-950 text-slate-100" dir="rtl">
      
      {/* Top Project Header Bar */}
      <div className="px-6 py-4 border-b border-slate-800 bg-slate-900/60 backdrop-blur flex items-center justify-between shrink-0">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-slate-800 border border-slate-700 flex items-center justify-center text-amber-400">
            {project.platform === 'ANDROID' ? <Smartphone className="w-5 h-5" /> : <Globe className="w-5 h-5 text-sky-400" />}
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h2 className="font-bold text-base text-slate-100">{project.title}</h2>
              <span className="text-xs px-2 py-0.5 rounded-full font-medium bg-amber-500/10 text-amber-400 border border-amber-500/20">
                {project.platform === 'ANDROID' ? 'Android APK & AAB' : 'Website'}
              </span>
              {project.quote && (
                <span className={`text-xs px-2 py-0.5 rounded-full font-medium border ${
                  project.quote.approved
                    ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20'
                    : 'bg-amber-500/10 text-amber-400 border-amber-500/20'
                }`}>
                  {project.quote.amountUsd === 0 ? 'تجربة مجانية' : `$${project.quote.amountUsd}`}
                </span>
              )}
            </div>
            <p className="text-xs text-slate-400 mt-0.5 line-clamp-1">{project.description}</p>
          </div>
        </div>

        {/* Master Job Actions for Owner */}
        {isOwner && activeJob && (
          <div className="flex items-center gap-2 bg-slate-950 border border-slate-800 rounded-xl px-3 py-1.5 text-xs">
            <span className="text-slate-400">تحكم المالك:</span>
            <button
              onClick={() => onTogglePauseJob && onTogglePauseJob(activeJob.id)}
              className={`flex items-center gap-1 px-2.5 py-1 rounded-lg font-medium transition cursor-pointer ${
                activeJob.status === 'PAUSED'
                  ? 'bg-emerald-500 hover:bg-emerald-400 text-slate-950'
                  : 'bg-slate-800 hover:bg-slate-700 text-slate-300'
              }`}
            >
              {activeJob.status === 'PAUSED' ? (
                <>
                  <Play className="w-3.5 h-3.5" />
                  <span>استئناف المهمة</span>
                </>
              ) : (
                <>
                  <Pause className="w-3.5 h-3.5" />
                  <span>إيقاف مؤقت</span>
                </>
              )}
            </button>
          </div>
        )}
      </div>

      {/* Main Messages & Cards Area */}
      <div className="flex-1 overflow-y-auto p-6 space-y-5">
        
        {/* Quote Card (For VIP clients requiring quotation approval) */}
        {project.quote && !project.quote.approved && isVip && (
          <div className="bg-gradient-to-r from-amber-950/40 via-slate-900 to-slate-900 border border-amber-500/30 rounded-2xl p-6 shadow-xl">
            <div className="flex items-center justify-between mb-4">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-amber-500/20 border border-amber-500/30 flex items-center justify-center text-amber-400">
                  <Package className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="font-bold text-slate-100">عرض السعر للمشروع المخصص</h3>
                  <p className="text-xs text-slate-400">تطوير كامل وتواصل مباشر مع الوكيل بَنْجَر مع ضمان الجودة</p>
                </div>
              </div>
              <div className="text-left font-mono">
                <span className="text-2xl font-black text-amber-400">${project.quote.amountUsd}</span>
                <span className="text-xs text-slate-400 block">USD</span>
              </div>
            </div>

            <p className="text-xs text-slate-300 bg-slate-950/50 p-3 rounded-xl border border-slate-800 mb-4">
              {project.quote.featuresSummary}
            </p>

            <button
              onClick={() => onApproveQuote && onApproveQuote(project.id)}
              className="w-full bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold py-2.5 px-4 rounded-xl text-xs transition cursor-pointer shadow-lg shadow-amber-500/20"
            >
              الموافقة على عرض السعر والبدء مع بَنْجَر
            </button>
          </div>
        )}

        {/* Chat Feed */}
        {messages.map((msg) => {
          const isBanjar = msg.sender === 'BANJAR';
          const isOwnerMsg = msg.sender === 'OWNER';
          const isUser = msg.sender === 'USER';

          return (
            <div key={msg.id} className="space-y-4">
              
              {/* Message Bubble */}
              <div className={`flex items-start gap-3 ${isUser ? 'flex-row-reverse' : ''}`}>
                <div
                  className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 border text-xs font-bold ${
                    isBanjar
                      ? 'bg-amber-500/20 border-amber-500/40 text-amber-400'
                      : isOwnerMsg
                      ? 'bg-purple-500/20 border-purple-500/40 text-purple-400'
                      : 'bg-slate-800 border-slate-700 text-slate-200'
                  }`}
                >
                  {isBanjar && <Bot className="w-5 h-5" />}
                  {isOwnerMsg && <Shield className="w-5 h-5" />}
                  {isUser && <User className="w-5 h-5" />}
                </div>

                <div
                  className={`max-w-2xl rounded-2xl p-4 text-sm leading-relaxed border ${
                    isUser
                      ? 'bg-amber-500/10 border-amber-500/20 text-slate-100 rounded-tr-none'
                      : isBanjar
                      ? 'bg-slate-900 border-slate-800 text-slate-200 rounded-tl-none shadow-lg'
                      : 'bg-purple-950/20 border-purple-500/30 text-purple-200 rounded-tl-none'
                  }`}
                >
                  <div className="flex items-center justify-between gap-4 mb-1.5 text-xs">
                    <span className="font-bold text-slate-400">
                      {isBanjar ? 'بَنْجَر | BANJAR' : isOwnerMsg ? 'المالك (إشراف)' : currentUser.name}
                    </span>
                    <span className="text-[11px] text-slate-500">
                      {new Date(msg.timestamp).toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' })}
                    </span>
                  </div>
                  <p className="whitespace-pre-line">{msg.text}</p>
                </div>
              </div>

              {/* Consultation Card Attachment */}
              {msg.metadata?.type === 'CONSULTATION_CARD' && (
                <div className="mr-12 max-w-2xl bg-slate-900 border border-amber-500/30 rounded-2xl p-5 shadow-xl space-y-4">
                  <div className="flex items-center gap-2 text-amber-400 font-bold text-sm border-b border-slate-800 pb-2">
                    <Sparkles className="w-4 h-4" />
                    <span>مرحلة المشاورة الفنية (Pre-Build Consultation)</span>
                  </div>

                  <div className="space-y-4">
                    {msg.metadata.data.questions.map((q: ConsultationQuestion, idx: number) => (
                      <div key={q.id} className="bg-slate-950/60 border border-slate-800/80 rounded-xl p-3.5 space-y-2">
                        <div className="font-medium text-xs text-slate-200">
                          {idx + 1}. {q.question}
                        </div>
                        <div className="space-y-1.5">
                          {q.options.map((opt) => (
                            <label
                              key={opt}
                              className={`flex items-center gap-2 p-2 rounded-lg border text-xs cursor-pointer transition ${
                                selectedAnswers[q.id] === opt
                                  ? 'bg-amber-500/15 border-amber-500/40 text-amber-200 font-medium'
                                  : 'bg-slate-900/60 border-slate-800 hover:bg-slate-800 text-slate-400'
                              }`}
                            >
                              <input
                                type="radio"
                                name={q.id}
                                value={opt}
                                checked={selectedAnswers[q.id] === opt}
                                onChange={() => handleConsultationOption(q.id, opt)}
                                className="text-amber-500 focus:ring-0"
                              />
                              <span>{opt}</span>
                            </label>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>

                  <button
                    onClick={() => msg.metadata?.data?.jobId && handleConsultationSubmit(msg.metadata.data.jobId)}
                    disabled={submittingAnswers || !msg.metadata?.data?.jobId}
                    className="w-full bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold py-2.5 rounded-xl text-xs transition cursor-pointer flex items-center justify-center gap-2"
                  >
                    {submittingAnswers ? (
                      <>
                        <div className="w-3.5 h-3.5 border-2 border-slate-950 border-t-transparent rounded-full animate-spin"></div>
                        <span>جارٍ معالجة الإجابات وصياغة المواصفات...</span>
                      </>
                    ) : (
                      <>
                        <CheckSquare className="w-4 h-4" />
                        <span>اعتماد الإجابات وتوليد وثيقة المواصفات (PRD)</span>
                      </>
                    )}
                  </button>
                </div>
              )}

              {/* PRD Approval Card Attachment */}
              {msg.metadata?.type === 'PRD_APPROVAL_CARD' && (
                <div className="mr-12 max-w-2xl bg-slate-900 border border-amber-500/30 rounded-2xl p-5 shadow-xl space-y-4">
                  <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                    <div className="flex items-center gap-2 text-amber-400 font-bold text-sm">
                      <FileCheck className="w-4 h-4" />
                      <span>وثيقة المواصفات الفنية المعتمدة (PRD)</span>
                    </div>
                    <span className="text-[11px] bg-slate-800 px-2 py-0.5 rounded text-slate-400 font-mono">
                      {msg.metadata.data.spec.packageName}
                    </span>
                  </div>

                  <div className="bg-slate-950/60 border border-slate-800 rounded-xl p-3.5 space-y-2 text-xs">
                    <div className="grid grid-cols-2 gap-2 text-slate-400">
                      <div>
                        <span className="text-slate-500">اسم التطبيق:</span>{' '}
                        <strong className="text-slate-200">{msg.metadata.data.spec.appName}</strong>
                      </div>
                      <div>
                        <span className="text-slate-500">الحد الأدنى:</span>{' '}
                        <strong className="text-emerald-400">{msg.metadata.data.spec.minAndroidVersion}</strong>
                      </div>
                    </div>
                    <div className="text-slate-400">
                      <span className="text-slate-500">المعمارية:</span>{' '}
                      <span className="font-mono text-slate-300">{msg.metadata.data.spec.architecture}</span>
                    </div>
                    <p className="text-slate-300 pt-1 leading-relaxed">{msg.metadata.data.spec.summary}</p>
                  </div>

                  <div className="flex items-center gap-3">
                    <button
                      onClick={() => activeJob && onViewSpec(activeJob)}
                      className="flex-1 bg-slate-800 hover:bg-slate-700 text-slate-200 font-semibold py-2.5 rounded-xl text-xs transition cursor-pointer flex items-center justify-center gap-1.5"
                    >
                      <FileCode className="w-4 h-4" />
                      <span>معاينة تفاصيل المواصفات</span>
                    </button>

                    <button
                      onClick={() => {
                        const jId = msg.metadata?.data?.jobId;
                        if (!jId) return;
                        setApprovingBuild(true);
                        onApproveSpecAndBuild(jId).finally(() => setApprovingBuild(false));
                      }}
                      disabled={approvingBuild || !msg.metadata?.data?.jobId}
                      className="flex-1 bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold py-2.5 rounded-xl text-xs transition cursor-pointer flex items-center justify-center gap-1.5 shadow-lg shadow-amber-500/20"
                    >
                      {approvingBuild ? (
                        <>
                          <div className="w-3.5 h-3.5 border-2 border-slate-950 border-t-transparent rounded-full animate-spin"></div>
                          <span>جارٍ إطلاق البناء...</span>
                        </>
                      ) : (
                        <>
                          <Play className="w-4 h-4" />
                          <span>اعتماد وبدء البناء المستقل</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>
              )}

              {/* Delivery Card Attachment (Verified Phase 2 Worker Artifacts Only) */}
              {msg.metadata?.type === 'DELIVERY_CARD' && (
                <div className="mr-12 max-w-2xl bg-gradient-to-br from-emerald-950/30 via-slate-900 to-slate-900 border border-emerald-500/40 rounded-2xl p-5 shadow-2xl space-y-4">
                  <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                    <div className="flex items-center gap-2.5">
                      <div className="w-8 h-8 rounded-lg bg-emerald-500/20 text-emerald-400 flex items-center justify-center">
                        <CheckCircle className="w-5 h-5" />
                      </div>
                      <div>
                        <h4 className="font-bold text-sm text-slate-100">
                          اكتمل البناء المعزول والتحقق الفعلي من الحزمة
                        </h4>
                        <span className="text-[11px] text-emerald-400">
                          {msg.metadata.data.workerName ? `العامل: ${msg.metadata.data.workerName}` : 'بناء موثق عبر عامل معزول'}
                          {typeof msg.metadata.data.totalTests === 'number'
                            ? ` • الاختبارات: ${msg.metadata.data.passedTests}/${msg.metadata.data.totalTests}`
                            : ''}
                        </span>
                      </div>
                    </div>
                    {(msg.metadata.data.sizeMb || msg.metadata.data.apkSizeMb) && (
                      <span className="text-xs font-mono font-bold bg-slate-800 px-2 py-1 rounded text-slate-300">
                        {msg.metadata.data.sizeMb || msg.metadata.data.apkSizeMb} MB
                      </span>
                    )}
                  </div>

                  {/* Verified Hash, Timestamp & Honest Signing Info */}
                  {msg.metadata.data.sha256 && (
                    <div className="bg-slate-950/70 border border-slate-800 rounded-xl p-3 text-xs space-y-1.5">
                      <div className="flex items-center justify-between gap-2 text-slate-400">
                        <span>SHA-256 الموثق على الخادم:</span>
                        <span className="text-emerald-400 font-mono text-[11px] truncate max-w-[280px]" dir="ltr">
                          {msg.metadata.data.sha256}
                        </span>
                      </div>
                      {msg.metadata.data.platform === 'ANDROID' && (
                        <div className="flex items-center justify-between text-slate-400">
                          <span>حالة التوقيع:</span>
                          <span className={msg.metadata.data.apkSigned ? 'text-emerald-300 font-medium' : 'text-amber-300 font-medium'}>
                            {msg.metadata.data.apkSigned ? 'موقّع (تحقق apksigner)' : 'غير موقّع (Unsigned)'}
                            {msg.metadata.data.aabDownloadUrl
                              ? msg.metadata.data.aabSigned
                                ? ' • AAB موقّع'
                                : ' • AAB غير موقّع'
                              : ''}
                          </span>
                        </div>
                      )}
                      {msg.metadata.data.completedAt && (
                        <div className="flex items-center justify-between text-slate-400">
                          <span>وقت التحقق:</span>
                          <span className="font-mono text-[11px] text-slate-300">
                            {new Date(msg.metadata.data.completedAt).toLocaleString('ar-EG')}
                          </span>
                        </div>
                      )}
                    </div>
                  )}

                  {/* Authenticated Download Buttons */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {msg.metadata.data.apkDownloadUrl && (
                      <button
                        onClick={() =>
                          handleDownloadAuthenticated(
                            msg.metadata!.data.apkDownloadUrl,
                            `${msg.metadata!.data.jobId}-debug.apk`
                          )
                        }
                        className="bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold py-2.5 px-4 rounded-xl text-xs transition flex items-center justify-center gap-2 shadow-lg shadow-emerald-500/20 cursor-pointer"
                      >
                        <Download className="w-4 h-4" />
                        <span>تحميل ملف APK الموثق</span>
                      </button>
                    )}

                    {msg.metadata.data.websiteDistUrl && (
                      <button
                        onClick={() =>
                          handleDownloadAuthenticated(
                            msg.metadata!.data.websiteDistUrl,
                            `${msg.metadata!.data.jobId}-website-dist.tar.gz`
                          )
                        }
                        className="bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold py-2.5 px-4 rounded-xl text-xs transition flex items-center justify-center gap-2 shadow-lg shadow-emerald-500/20 cursor-pointer"
                      >
                        <Download className="w-4 h-4" />
                        <span>تحميل حزمة الموقع (dist.tar.gz)</span>
                      </button>
                    )}

                    {msg.metadata.data.aabDownloadUrl ? (
                      <button
                        onClick={() =>
                          handleDownloadAuthenticated(
                            msg.metadata!.data.aabDownloadUrl,
                            `${msg.metadata!.data.jobId}-release.aab`
                          )
                        }
                        className="bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold py-2.5 px-4 rounded-xl text-xs transition flex items-center justify-center gap-2 shadow-lg shadow-amber-500/20 cursor-pointer"
                      >
                        <Download className="w-4 h-4" />
                        <span>
                          {msg.metadata.data.aabSigned ? 'تحميل حزمة AAB موقّعة' : 'تحميل حزمة AAB (غير موقّعة)'}
                        </span>
                      </button>
                    ) : (
                      msg.metadata.data.platform === 'ANDROID' && (
                        <button
                          onClick={() => {
                            const jId = msg.metadata?.data?.jobId;
                            if (!jId) return;
                            setRequestingAab(true);
                            onRequestAab(jId).finally(() => setRequestingAab(false));
                          }}
                          disabled={requestingAab || !msg.metadata?.data?.jobId}
                          className="bg-slate-800 hover:bg-slate-700 text-amber-400 border border-amber-500/30 font-bold py-2.5 px-4 rounded-xl text-xs transition flex items-center justify-center gap-2 cursor-pointer"
                        >
                          <Package className="w-4 h-4" />
                          <span>{requestingAab ? 'جارٍ إدراج الطلب...' : 'إدراج بناء AAB في الطابور'}</span>
                        </button>
                      )
                    )}

                    {msg.metadata.data.buildReportUrl && (
                      <button
                        onClick={() =>
                          handleDownloadAuthenticated(
                            msg.metadata!.data.buildReportUrl,
                            `${msg.metadata!.data.jobId}-build-report.json`
                          )
                        }
                        className="bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 font-bold py-2.5 px-4 rounded-xl text-xs transition flex items-center justify-center gap-2 cursor-pointer"
                      >
                        <FileCheck className="w-4 h-4" />
                        <span>تحميل تقرير البناء (JSON)</span>
                      </button>
                    )}
                  </div>

                  {/* Test Report Button */}
                  <div className="flex items-center gap-2 pt-1">
                    <button
                      onClick={() => activeJob && onViewTestReport(activeJob)}
                      className="flex-1 bg-slate-950 hover:bg-slate-800 text-slate-300 border border-slate-800 py-2 rounded-lg text-xs font-medium transition cursor-pointer flex items-center justify-center gap-1.5"
                    >
                      <Layers className="w-3.5 h-3.5 text-sky-400" />
                      <span>عرض تقرير الفحص وسجلات العامل</span>
                    </button>
                  </div>

                  {msg.metadata.data.platform === 'ANDROID' && (
                    <div className="p-3 bg-amber-500/5 border border-amber-500/20 rounded-xl text-[11px] text-amber-300/80 leading-relaxed flex items-start gap-2">
                      <AlertTriangle className="w-4 h-4 shrink-0 text-amber-400 mt-0.5" />
                      <span>
                        {msg.metadata.data.signingDetails ||
                          'ملفات البناء التجريبية تُوقَّع بمفتاح تطوير مؤقت. لنشر التطبيق على Google Play يجب توقيع الإصدار بمفتاح المالك الخاص خارج المستودع.'}
                      </span>
                    </div>
                  )}
                </div>
              )}

              {/* Source Ready Card (Honest Phase 1: source generated & statically checked, awaiting isolated build) */}
              {msg.metadata?.type === 'SOURCE_READY_CARD' && (
                <div className="mr-12 max-w-2xl bg-gradient-to-br from-amber-950/30 via-slate-900 to-slate-900 border border-amber-500/40 rounded-2xl p-5 shadow-2xl space-y-4">
                  <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                    <div className="flex items-center gap-2.5">
                      <div className="w-8 h-8 rounded-lg bg-amber-500/20 text-amber-400 flex items-center justify-center">
                        <FileCode className="w-5 h-5" />
                      </div>
                      <div>
                        <h4 className="font-bold text-sm text-slate-100">
                          تم توليد ملفات المصدر الحقيقية — بانتظار البناء المعزول
                        </h4>
                        <span className="text-[11px] text-amber-300">
                          الحالة: BUILD_QUEUED • المصدر: {msg.metadata.data.origin === 'gemini' ? `Gemini (${msg.metadata.data.model})` : msg.metadata.data.origin === 'local' ? `Local AI (${msg.metadata.data.model})` : 'Fallback Template (غير منتج عبر Gemini)'}
                        </span>
                      </div>
                    </div>
                    <span className="text-xs font-mono font-bold bg-slate-800 px-2 py-1 rounded text-slate-300">
                      {msg.metadata.data.fileCount} ملف
                    </span>
                  </div>

                  {msg.metadata.data.fallbackUsed && msg.metadata.data.fallbackReason && (
                    <div className="p-3 bg-amber-500/10 border border-amber-500/30 rounded-xl text-[11px] text-amber-200 leading-relaxed flex items-start gap-2">
                      <AlertTriangle className="w-4 h-4 shrink-0 text-amber-400 mt-0.5" />
                      <span>
                        <strong>ملاحظة مصدر التوليد:</strong> {msg.metadata.data.fallbackReason}
                      </span>
                    </div>
                  )}

                  {msg.metadata.data.sha256 && (
                    <div className="bg-slate-950/70 border border-slate-800 rounded-xl p-3 text-xs space-y-1">
                      <div className="flex items-center justify-between text-slate-400 gap-2">
                        <span>SHA-256 ({msg.metadata.data.sha256Scope || 'SOURCE_ARCHIVE'}):</span>
                        <span className="text-emerald-400 font-mono text-[11px] truncate max-w-[280px]" dir="ltr">
                          {msg.metadata.data.sha256}
                        </span>
                      </div>
                      <div className="flex items-center justify-between text-slate-400">
                        <span>حالة ملف APK/AAB أو المعاينة:</span>
                        <span className="text-amber-300 font-medium">لم يُبنَ بعد (بانتظار عامل البناء)</span>
                      </div>
                    </div>
                  )}

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {msg.metadata.data.sourceArchiveUrl && (
                      <button
                        onClick={() =>
                          handleDownloadAuthenticated(
                            msg.metadata!.data.sourceArchiveUrl,
                            `${msg.metadata!.data.jobId}_source.tar.gz`
                          )
                        }
                        className="bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold py-2.5 px-4 rounded-xl text-xs transition flex items-center justify-center gap-2 cursor-pointer"
                      >
                        <Download className="w-4 h-4" />
                        <span>تحميل أرشيف المصدر (.tar.gz)</span>
                      </button>
                    )}

                    <button
                      onClick={() => activeJob && onViewSpec(activeJob)}
                      className="bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 font-bold py-2.5 px-4 rounded-xl text-xs transition flex items-center justify-center gap-2 cursor-pointer"
                    >
                      <FileCode className="w-4 h-4" />
                      <span>استعراض جميع ملفات الكود</span>
                    </button>
                  </div>

                  <div className="flex items-center gap-2 pt-1">
                    <button
                      onClick={() => activeJob && onViewTestReport(activeJob)}
                      className="flex-1 bg-slate-950 hover:bg-slate-800 text-slate-300 border border-slate-800 py-2 rounded-lg text-xs font-medium transition cursor-pointer flex items-center justify-center gap-1.5"
                    >
                      <Layers className="w-3.5 h-3.5 text-amber-400" />
                      <span>تقرير التحقق الثابت الفعلي</span>
                    </button>
                  </div>
                </div>
              )}

              {/* Failure Card */}
              {msg.metadata?.type === 'FAILURE_CARD' && (
                <div className="mr-12 max-w-2xl bg-red-950/30 border border-red-500/40 rounded-2xl p-5 shadow-xl space-y-3">
                  <div className="flex items-center gap-2 text-red-400 font-bold text-sm">
                    <AlertTriangle className="w-5 h-5" />
                    <span>تعذر إكمال المهمة — لم يتم إنشاء روابط تنزيل</span>
                  </div>
                  <p className="text-xs text-red-200/90 leading-relaxed">
                    {msg.metadata.data.error || msg.metadata.data.reason}
                  </p>
                  <div className="flex items-center gap-2 flex-wrap">
                    {msg.metadata.data.testReport && (
                      <button
                        onClick={() => activeJob && onViewTestReport(activeJob)}
                        className="bg-slate-950 hover:bg-slate-800 text-slate-200 border border-slate-700 py-2 px-3 rounded-lg text-xs font-medium transition cursor-pointer"
                      >
                        عرض تفاصيل الفحوصات الفاشلة
                      </button>
                    )}
                    {onRetryJob && msg.metadata.data.jobId && (
                      <button
                        onClick={() => void onRetryJob(msg.metadata!.data.jobId)}
                        className="bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 border border-amber-500/30 py-2 px-3 rounded-lg text-xs font-medium transition cursor-pointer flex items-center gap-1.5"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        <span>إعادة المحاولة</span>
                      </button>
                    )}
                  </div>
                </div>
              )}

            </div>
          );
        })}

        {/* Live Autonomous Execution Progress */}
        {activeJob && ['GENERATING_CODE', 'CODE_GENERATED', 'BUILD_QUEUED', 'BUILDING', 'BUILDING_APK', 'DEPLOYING_PREVIEW', 'TESTING'].includes(activeJob.status) && (
          <div className="mr-12 max-w-2xl bg-slate-900 border border-amber-500/40 rounded-2xl p-5 shadow-2xl space-y-4">
            
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-amber-400 font-bold text-sm">
                <div className={`w-3 h-3 rounded-full bg-amber-400 ${activeJob.status === 'BUILD_QUEUED' ? '' : 'animate-pulse'}`}></div>
                <span>
                  {activeJob.status === 'BUILD_QUEUED'
                    ? 'ملفات المصدر جاهزة — بانتظار عامل البناء المعزول'
                    : 'بَنْجَر ينفذ المهمة على الخادم المستقل'}
                </span>
              </div>
              <span className="text-xs font-mono font-bold text-slate-400">
                {activeJob.progressPercent}% ({activeJob.status})
              </span>
            </div>

            {/* Progress Bar */}
            <div className="w-full bg-slate-950 rounded-full h-2.5 overflow-hidden border border-slate-800">
              <div
                className="bg-gradient-to-r from-amber-500 to-emerald-400 h-2.5 rounded-full transition-all duration-500"
                style={{ width: `${activeJob.progressPercent}%` }}
              ></div>
            </div>

            <p className="text-xs text-slate-300 font-medium">
              {activeJob.currentStepMessage}
            </p>

            {/* Checkpoints List */}
            {activeJob.checkpoints.length > 0 && (
              <div className="bg-slate-950/80 border border-slate-800 rounded-xl p-3 space-y-1.5 text-[11px]">
                <div className="text-slate-400 font-semibold mb-1 flex items-center justify-between">
                  <span>نقاط الحفظ والاستئناف (Persistent Checkpoints):</span>
                  <span className="text-emerald-400 flex items-center gap-1">
                    <Shield className="w-3 h-3" />
                    <span>محفوظة على القرص وتنجو من إعادة التشغيل</span>
                  </span>
                </div>
                {activeJob.checkpoints.slice(-3).map((cp, idx) => (
                  <div key={idx} className="flex items-center gap-2 text-slate-400">
                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-400"></span>
                    <span className="text-slate-300">{cp.savedState}</span>
                  </div>
                ))}
              </div>
            )}

            <div className="flex items-center justify-between text-[11px] text-slate-500 pt-1">
              <span>بيئة البناء: {activeJob.buildEnvironment || 'local-verification'}</span>
              <span>الملفات المولدة: {activeJob.files.length}</span>
            </div>

          </div>
        )}

        <div ref={messagesEndRef} />
      </div>

      {/* Start Consultation CTA (If project just created and no active job) */}
      {!project.currentJobId && (
        <div className="px-6 py-3 bg-amber-500/10 border-t border-amber-500/20 flex items-center justify-between">
          <div className="text-xs text-amber-200">
            <strong>الخطوة الأولى:</strong> جاهزون للبدء في مرحلة المشاورة الفنية مع بَنْجَر لتحديد المواصفات والمعمارية.
          </div>
          <button
            onClick={() => onStartConsultation(project.id)}
            className="bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold px-4 py-1.5 rounded-xl text-xs transition cursor-pointer flex items-center gap-1.5"
          >
            <Sparkles className="w-4 h-4" />
            <span>بدء مرحلة المشاورة الفنية</span>
          </button>
        </div>
      )}

      {/* Bottom Message Input Bar */}
      <form onSubmit={handleSend} className="p-4 border-t border-slate-800 bg-slate-900/60 backdrop-blur flex items-center gap-3 shrink-0">
        <input
          type="text"
          value={inputText}
          onChange={(e) => setInputText(e.target.value)}
          placeholder={
            isRegular
              ? 'أرسل رسالة أو استفساراً إلى المالك المشرف على مشروعك...'
              : 'تحدث مع بَنْجَر؛ اطلب شاشات إضافية، تعديل ألوان، أو ميزات متقدمة...'
          }
          className="flex-1 bg-slate-950 border border-slate-800 rounded-xl px-4 py-2.5 text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-amber-500 transition"
        />
        <button
          type="submit"
          disabled={!inputText.trim()}
          className="bg-amber-500 hover:bg-amber-400 disabled:bg-slate-800 text-slate-950 disabled:text-slate-600 font-bold p-2.5 rounded-xl transition cursor-pointer disabled:cursor-not-allowed"
        >
          <Send className="w-5 h-5 rotate-180" />
        </button>
      </form>

    </div>
  );
};
