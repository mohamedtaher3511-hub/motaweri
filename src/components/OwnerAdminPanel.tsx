import React, { useState, useEffect, useCallback } from 'react';
import {
  BuildLimitsConfig,
  PlatformQuotas,
  Project,
  ProjectJob,
  PublicWorkerRecord,
  StorageBreakdown,
  UserAccount,
} from '../types.ts';
import {
  Shield,
  Smartphone,
  Globe,
  Pause,
  Play,
  Eye,
  Users,
  Cpu,
  Server,
  HardDrive,
  RefreshCw,
  Plus,
  Ban,
  RotateCcw,
  Copy,
  Check,
  FileText,
  Sliders,
  Download,
  Terminal,
  Clock,
  AlertCircle,
  Activity,
} from 'lucide-react';

interface OwnerAdminPanelProps {
  projects: Project[];
  quotas: PlatformQuotas | null;
  users: UserAccount[];
  authToken: string | null;
  onSelectProject: (p: Project) => void;
  onTogglePauseJob?: (jobId: string) => Promise<void>;
  onRetryJob?: (jobId: string) => Promise<void>;
  onViewTestReport?: (job: ProjectJob) => void;
}

interface QueueSummary {
  queued: number;
  building: number;
  testing: number;
  paused: number;
  failed: number;
  completed: number;
}

interface ServerHealthInfo {
  status: string;
  version: string;
  workerProtocol?: string;
  workersOnline?: number;
  workersUnavailable?: number;
  queuedJobs?: number;
  activeBuilds?: number;
  serverTime?: string;
}

export const OwnerAdminPanel: React.FC<OwnerAdminPanelProps> = ({
  projects,
  quotas,
  users,
  authToken,
  onSelectProject,
  onTogglePauseJob,
  onRetryJob,
  onViewTestReport,
}) => {
  const [workers, setWorkers] = useState<PublicWorkerRecord[]>([]);
  const [queueJobs, setQueueJobs] = useState<ProjectJob[]>([]);
  const [queueSummary, setQueueSummary] = useState<QueueSummary>({
    queued: 0,
    building: 0,
    testing: 0,
    paused: 0,
    failed: 0,
    completed: 0,
  });
  const [storage, setStorage] = useState<StorageBreakdown | null>(null);
  const [limits, setLimits] = useState<BuildLimitsConfig | null>(null);
  const [limitsDraft, setLimitsDraft] = useState<BuildLimitsConfig | null>(null);
  const [newWorkerName, setNewWorkerName] = useState('');
  const [issuedToken, setIssuedToken] = useState<{ name: string; token: string } | null>(null);
  const [copiedToken, setCopiedToken] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [serverHealth, setServerHealth] = useState<ServerHealthInfo | null>(null);
  const [expandedLogsJobId, setExpandedLogsJobId] = useState<string | null>(null);

  const loadAdminData = useCallback(async () => {
    if (!authToken) return;
    setLoading(true);
    try {
      const headers = { Authorization: `Bearer ${authToken}` };
      const [wRes, qRes, sRes, hRes] = await Promise.all([
        fetch('/api/owner/workers', { headers }),
        fetch('/api/owner/queue', { headers }),
        fetch('/api/owner/storage', { headers }),
        fetch('/api/health'),
      ]);
      if (wRes.ok) {
        const wData = await wRes.json();
        setWorkers(wData.workers || []);
      }
      if (qRes.ok) {
        const qData = await qRes.json();
        setQueueJobs(qData.jobs || []);
        if (qData.summary) setQueueSummary(qData.summary);
      }
      if (sRes.ok) {
        const sData = await sRes.json();
        setStorage(sData);
      }
      if (hRes.ok) {
        const hData = await hRes.json();
        setServerHealth({
          status: hData.status || 'UNKNOWN',
          version: hData.version || '—',
          workerProtocol: hData.workerProtocol,
          workersOnline: hData.workersOnline ?? 0,
          workersUnavailable: hData.workersUnavailable ?? 0,
          queuedJobs: hData.queuedJobs ?? 0,
          activeBuilds: hData.activeBuilds ?? 0,
          serverTime: hData.serverTime,
        });
        if (hData.buildLimits) {
          setLimits(hData.buildLimits);
          setLimitsDraft((prev) => prev || hData.buildLimits);
        }
      } else {
        setServerHealth({ status: `HTTP_${hRes.status}`, version: '—' });
      }
    } catch (err: any) {
      if (err?.name === 'AbortError' || err instanceof TypeError) {
        return;
      }
      console.warn('Warning loading owner admin data:', err?.message || err);
    } finally {
      setLoading(false);
    }
  }, [authToken]);

  useEffect(() => {
    void loadAdminData();
    const interval = setInterval(() => void loadAdminData(), 5000);
    return () => clearInterval(interval);
  }, [loadAdminData]);

  const handleRegisterWorker = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!authToken || !newWorkerName.trim()) return;
    setStatusMessage(null);
    const res = await fetch('/api/owner/workers', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${authToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: newWorkerName.trim(),
        supportedPlatforms: ['ANDROID', 'WEBSITE'],
      }),
    });
    if (res.ok) {
      const data = await res.json();
      setIssuedToken({ name: data.worker.name, token: data.token });
      setNewWorkerName('');
      setCopiedToken(false);
      await loadAdminData();
    } else {
      const err = await res.json().catch(() => ({}));
      setStatusMessage(err.error || 'تعذر تسجيل عامل البناء');
    }
  };

  const handleRevokeWorker = async (workerId: string) => {
    if (!authToken) return;
    const res = await fetch(`/api/owner/workers/${workerId}/revoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${authToken}` },
    });
    if (res.ok) {
      const data = await res.json();
      setStatusMessage(`تم إبطال العامل بنجاح (تم تحرير ${data.releasedJobs || 0} مهام).`);
      await loadAdminData();
    }
  };

  const handleSaveLimits = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!authToken || !limitsDraft) return;
    const res = await fetch('/api/owner/limits', {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${authToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(limitsDraft),
    });
    if (res.ok) {
      const data = await res.json();
      setLimits(data.limits);
      setLimitsDraft(data.limits);
      setStatusMessage('تم تحديث حدود البناء والتخزين بنجاح.');
      await loadAdminData();
    }
  };

  const copyToken = async () => {
    if (!issuedToken) return;
    await navigator.clipboard.writeText(issuedToken.token);
    setCopiedToken(true);
    setTimeout(() => setCopiedToken(false), 2000);
  };

  const handleDownloadExport = async (filename: string) => {
    if (!authToken) return;
    setStatusMessage(null);
    try {
      const res = await fetch(`/api/owner/exports/${encodeURIComponent(filename)}`, {
        headers: { Authorization: `Bearer ${authToken}` },
      });
      if (!res.ok) {
        setStatusMessage(`تعذر تحميل الملف ${filename} (HTTP ${res.status}).`);
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setStatusMessage(`تم بدء تنزيل ${filename} بنجاح.`);
    } catch {
      setStatusMessage(`حدث خطأ أثناء تنزيل ${filename}.`);
    }
  };

  const handleDownloadArtifact = async (downloadUrl: string, fileName: string) => {
    if (!authToken) return;
    setStatusMessage(null);
    try {
      const res = await fetch(downloadUrl, {
        headers: { Authorization: `Bearer ${authToken}` },
      });
      if (!res.ok) {
        setStatusMessage(`تعذر تحميل الحزمة ${fileName} (HTTP ${res.status}).`);
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setStatusMessage(`تم بدء تنزيل ${fileName} (تم التحقق منه على الخادم).`);
    } catch {
      setStatusMessage(`حدث خطأ أثناء تنزيل ${fileName}.`);
    }
  };

  const formatJobDuration = (job: ProjectJob): string => {
    const startMs = new Date(job.lease?.claimedAt || job.createdAt).getTime();
    const endMs = new Date(job.completedAt || job.updatedAt).getTime();
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
      return '—';
    }
    const sec = Math.max(0, Math.round((endMs - startMs) / 1000));
    if (sec < 60) return `${sec}ث`;
    const min = Math.floor(sec / 60);
    const rem = sec % 60;
    return `${min}د ${rem}ث`;
  };

  const androidCount = projects.filter((p) => p.platform === 'ANDROID').length;
  const webCount = projects.filter((p) => p.platform === 'WEBSITE').length;
  const regularUsersCount = users.filter((u) => u.role === 'REGULAR_CLIENT').length;
  const vipUsersCount = users.filter((u) => u.role === 'VIP_CLIENT').length;

  const storagePercent = storage && storage.maxStorageMb > 0
    ? Math.min(100, Math.round((storage.totalMb / storage.maxStorageMb) * 100))
    : 0;

  const workerStatusBadge = (status: PublicWorkerRecord['status']) => {
    switch (status) {
      case 'ONLINE':
        return 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30';
      case 'UNAVAILABLE':
        return 'bg-amber-500/15 text-amber-300 border-amber-500/30';
      case 'REVOKED':
        return 'bg-red-500/15 text-red-300 border-red-500/30';
      default:
        return 'bg-slate-800 text-slate-400 border-slate-700';
    }
  };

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
                <h2 className="text-xl font-bold text-slate-100">لوحة تحكم المالك — Self-Hosted Operations</h2>
                <button
                  onClick={() => void loadAdminData()}
                  className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 transition cursor-pointer"
                  title="تحديث البيانات"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
                </button>
              </div>
              <p className="text-xs text-slate-400 mt-1">
                إدارة عمال البناء المعزولين، قائمة الانتظار، سجل الحزم الموثقة، التخزين الفعلي، وحدود التشغيل.
              </p>
            </div>
          </div>

          <div className="flex items-center gap-3 font-mono text-xs">
            <div className="bg-slate-950/80 border border-slate-800 px-3 py-2 rounded-xl text-center">
              <span className="text-slate-500 block text-[10px]">المشاريع</span>
              <span className="text-lg font-bold text-slate-100">{projects.length}</span>
            </div>
            <div className="bg-slate-950/80 border border-slate-800 px-3 py-2 rounded-xl text-center">
              <span className="text-slate-500 block text-[10px]">Android</span>
              <span className="text-lg font-bold text-amber-400">{androidCount}</span>
            </div>
            <div className="bg-slate-950/80 border border-slate-800 px-3 py-2 rounded-xl text-center">
              <span className="text-slate-500 block text-[10px]">Website</span>
              <span className="text-lg font-bold text-sky-400">{webCount}</span>
            </div>
          </div>
        </div>
      </div>

      {statusMessage && (
        <div className="bg-emerald-500/10 border border-emerald-500/30 text-emerald-200 text-xs rounded-xl px-4 py-2.5">
          {statusMessage}
        </div>
      )}

      {/* Phase 2 Direct Download Deliverables (Owner-Only Authenticated) */}
      <div className="bg-slate-900 border border-amber-500/30 rounded-2xl p-5 flex flex-col md:flex-row md:items-center justify-between gap-4 shadow-xl">
        <div>
          <h3 className="font-bold text-sm text-amber-300 flex items-center gap-2">
            <Download className="w-4 h-4" />
            <span>حزمة تسليم Phase 2 الجاهزة للتنزيل المباشر</span>
          </h3>
          <p className="text-xs text-slate-400 mt-1">
            تنزيل آمن (مصادق للمالك فقط) للنسخة الأصلية غير المعدّلة من الأرشيف والـ diff وبيان التسليم.
          </p>
        </div>
        <div className="flex items-center gap-2 flex-wrap shrink-0">
          <button
            type="button"
            onClick={() => void handleDownloadExport('motaweri-phase2-export.zip')}
            className="bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-bold px-3.5 py-2 rounded-xl flex items-center gap-1.5 cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" />
            <span>motaweri-phase2-export.zip</span>
          </button>
          <button
            type="button"
            onClick={() => void handleDownloadExport('motaweri-phase2-from-baseline.diff')}
            className="bg-slate-800 hover:bg-slate-700 text-slate-100 border border-slate-700 text-xs font-bold px-3 py-2 rounded-xl flex items-center gap-1.5 cursor-pointer"
          >
            <FileText className="w-3.5 h-3.5 text-sky-400" />
            <span>.diff</span>
          </button>
          <button
            type="button"
            onClick={() => void handleDownloadExport('motaweri-phase2-manifest.md')}
            className="bg-slate-800 hover:bg-slate-700 text-slate-100 border border-slate-700 text-xs font-bold px-3 py-2 rounded-xl flex items-center gap-1.5 cursor-pointer"
          >
            <FileText className="w-3.5 h-3.5 text-emerald-400" />
            <span>manifest.md</span>
          </button>
        </div>
      </div>

      {/* Quotas, Server Health & Storage Overview */}
      <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
        <div className="bg-slate-900 border border-slate-800 rounded-xl p-4 flex items-center gap-3">
          <div className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${
            serverHealth?.status === 'OK'
              ? 'bg-emerald-500/10 text-emerald-400'
              : 'bg-red-500/10 text-red-400'
          }`}>
            <Activity className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <span className="text-xs text-slate-400 block">حالة الخادم والعمال</span>
            <span className="font-mono font-bold text-slate-100 text-xs block truncate">
              {serverHealth?.status || '—'} · v{serverHealth?.version || '—'}
            </span>
            <span className="text-[11px] text-slate-500 font-mono block">
              Online: {serverHealth?.workersOnline ?? 0} · Active: {serverHealth?.activeBuilds ?? 0}
            </span>
          </div>
        </div>
        {quotas && (
          <div className="bg-slate-900 border border-slate-800 rounded-xl p-4 flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-amber-500/10 text-amber-400 flex items-center justify-center shrink-0">
              <Cpu className="w-5 h-5" />
            </div>
            <div>
              <span className="text-xs text-slate-400 block">طلبات الذكاء الاصطناعي اليوم</span>
              <span className="font-mono font-bold text-slate-100 text-sm">
                {quotas.gemini.requestsToday} / {quotas.gemini.maxRequestsPerDay}
              </span>
            </div>
          </div>
        )}

        <div className="bg-slate-900 border border-slate-800 rounded-xl p-4 space-y-2">
          <div className="flex items-center justify-between text-xs">
            <span className="text-slate-400 flex items-center gap-1.5">
              <HardDrive className="w-4 h-4 text-sky-400" />
              التخزين الفعلي على القرص
            </span>
            <span className="font-mono text-slate-200 font-bold">
              {storage ? `${storage.totalMb} / ${storage.maxStorageMb} MB` : '—'}
            </span>
          </div>
          <div className="w-full h-2 bg-slate-950 rounded-full overflow-hidden border border-slate-800">
            <div
              className={`h-2 rounded-full ${storagePercent > 85 ? 'bg-red-500' : 'bg-sky-500'}`}
              style={{ width: `${storagePercent}%` }}
            />
          </div>
          {storage && (
            <div className="text-[11px] text-slate-500 flex items-center justify-between">
              <span>حزم موثقة: {storage.verifiedArtifactsCount}</span>
              <span>ملفات العمل: {storage.activeWorkspacesCount}</span>
            </div>
          )}
        </div>

        <div className="bg-slate-900 border border-slate-800 rounded-xl p-4 flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-emerald-500/10 text-emerald-400 flex items-center justify-center shrink-0">
            <Users className="w-5 h-5" />
          </div>
          <div>
            <span className="text-xs text-slate-400 block">الحسابات المسجلة</span>
            <span className="font-mono font-bold text-slate-100 text-sm">
              {regularUsersCount} عاديين + {vipUsersCount} VIP
            </span>
          </div>
        </div>
      </div>

      {/* Self-Hosted Build Workers Management */}
      <div className="bg-slate-900 border border-slate-800 rounded-2xl overflow-hidden shadow-xl">
        <div className="px-6 py-4 border-b border-slate-800 bg-slate-950/50 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Server className="w-4 h-4 text-amber-400" />
            <h3 className="font-bold text-sm text-slate-100">عمال البناء المعزولون (Docker Build Workers)</h3>
          </div>
          <form onSubmit={handleRegisterWorker} className="flex items-center gap-2">
            <input
              type="text"
              value={newWorkerName}
              onChange={(e) => setNewWorkerName(e.target.value)}
              placeholder="اسم العامل (مثال: linux-home-1)"
              className="bg-slate-950 border border-slate-700 rounded-lg px-3 py-1.5 text-xs text-slate-100 focus:outline-none focus:border-amber-500"
            />
            <button
              type="submit"
              disabled={!newWorkerName.trim()}
              className="bg-amber-500 hover:bg-amber-400 disabled:bg-slate-800 text-slate-950 disabled:text-slate-500 text-xs font-bold px-3 py-1.5 rounded-lg flex items-center gap-1 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>تسجيل عامل</span>
            </button>
          </form>
        </div>

        {issuedToken && (
          <div className="m-4 p-4 rounded-xl bg-amber-950/40 border border-amber-500/40 space-y-2 text-xs">
            <div className="font-bold text-amber-300">
              رمز العامل الجديد ({issuedToken.name}) — انسخه الآن ولن يظهر مجدداً:
            </div>
            <div className="flex items-center gap-2">
              <code
                className="flex-1 bg-slate-950 border border-slate-800 px-3 py-2 rounded-lg text-emerald-400 font-mono text-[11px] break-all select-all"
                dir="ltr"
              >
                {issuedToken.token}
              </code>
              <button
                onClick={copyToken}
                className="bg-slate-800 hover:bg-slate-700 text-slate-200 px-3 py-2 rounded-lg flex items-center gap-1 cursor-pointer shrink-0"
              >
                {copiedToken ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                <span>{copiedToken ? 'تم النسخ' : 'نسخ'}</span>
              </button>
            </div>
          </div>
        )}

        <div className="divide-y divide-slate-800">
          {workers.length === 0 ? (
            <div className="p-6 text-center text-xs text-slate-500">
              لا يوجد عمال بناء مسجلون حالياً. شغّل <code className="text-amber-400" dir="ltr">npm run worker</code> بعد تسجيل عامل هنا.
            </div>
          ) : (
            workers.map((w) => (
              <div key={w.id} className="p-4 flex flex-col md:flex-row md:items-center justify-between gap-3 text-xs">
                <div className="space-y-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-bold text-slate-100">{w.name}</span>
                    <span className={`px-2 py-0.5 rounded border font-mono text-[11px] ${workerStatusBadge(w.status)}`}>
                      {w.status}
                    </span>
                    <span className="font-mono text-[11px] text-slate-500" dir="ltr">
                      {w.tokenPrefix}
                    </span>
                  </div>
                  <div className="text-[11px] text-slate-400 flex items-center gap-3 flex-wrap">
                    <span>Docker: {w.capabilities.dockerAvailable ? 'متاح' : 'غير متاح'}</span>
                    <span>Android Image: {w.capabilities.androidImageAvailable ? 'جاهز' : 'مفقود'}</span>
                    <span>Website Image: {w.capabilities.websiteImageAvailable ? 'جاهز' : 'مفقود'}</span>
                    {w.activeJobId && <span className="text-amber-300 font-mono">Active: {w.activeJobId}</span>}
                    {w.lastSeenAt && <span>آخر نبض: {new Date(w.lastSeenAt).toLocaleTimeString('ar-EG')}</span>}
                  </div>
                  {w.capabilities.note && (
                    <div className="text-[11px] text-slate-500">{w.capabilities.note}</div>
                  )}
                </div>

                {!w.revoked && (
                  <button
                    onClick={() => void handleRevokeWorker(w.id)}
                    className="bg-red-500/10 hover:bg-red-500/20 text-red-300 border border-red-500/30 px-3 py-1.5 rounded-lg flex items-center gap-1.5 cursor-pointer self-start md:self-center shrink-0"
                  >
                    <Ban className="w-3.5 h-3.5" />
                    <span>إبطال الصلاحية</span>
                  </button>
                )}
              </div>
            ))
          )}
        </div>
      </div>

      {/* Build Queue & Job Controls */}
      <div className="bg-slate-900 border border-slate-800 rounded-2xl overflow-hidden shadow-xl">
        <div className="px-6 py-4 border-b border-slate-800 bg-slate-950/50 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <h3 className="font-bold text-sm text-slate-100">طابور البناء والمهام النشطة</h3>
          <div className="flex items-center gap-2 text-[11px] font-mono text-slate-400 flex-wrap">
            <span>QUEUED: {queueSummary.queued}</span>
            <span>•</span>
            <span className="text-amber-400">BUILDING: {queueSummary.building + queueSummary.testing}</span>
            <span>•</span>
            <span className="text-emerald-400">COMPLETED: {queueSummary.completed}</span>
            <span>•</span>
            <span className="text-red-400">FAILED: {queueSummary.failed}</span>
          </div>
        </div>

        <div className="divide-y divide-slate-800">
          {queueJobs.length === 0 ? (
            <div className="p-6 text-center text-xs text-slate-500">لا توجد مهام بناء مسجلة بعد.</div>
          ) : (
            queueJobs.slice(0, 15).map((job) => {
              const verifiedArtifacts = (job.artifacts || []).filter((a) => Boolean(a.downloadUrl && a.sha256));
              const logsOpen = expandedLogsJobId === job.id;
              return (
                <div key={job.id} className="p-4 space-y-2.5 text-xs">
                  <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
                    <div className="min-w-0 space-y-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-mono font-bold text-slate-200">{job.id}</span>
                        <span className="font-mono text-[11px] px-2 py-0.5 rounded bg-slate-800 text-amber-300 border border-slate-700">
                          {job.status}
                        </span>
                        <span className="text-[11px] text-slate-500 font-mono">
                          {job.spec?.targetPlatform || '—'}
                        </span>
                        {job.buildAttempts ? (
                          <span className="text-[11px] text-slate-400 font-mono">
                            attempt {job.buildAttempts}/{job.maxBuildAttempts || limits?.maxBuildAttempts || 3}
                          </span>
                        ) : null}
                        <span className="text-[11px] text-slate-400 font-mono flex items-center gap-1">
                          <Clock className="w-3 h-3 text-slate-500" />
                          {formatJobDuration(job)}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-400 truncate">{job.currentStepMessage}</div>
                      {job.error && (
                        <div className="text-[11px] text-red-300 bg-red-500/10 border border-red-500/20 rounded-lg px-2.5 py-1.5 flex items-start gap-1.5">
                          <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                          <span className="break-words">{job.error}</span>
                        </div>
                      )}
                    </div>

                    <div className="flex items-center gap-2 shrink-0 flex-wrap">
                      <button
                        type="button"
                        onClick={() => setExpandedLogsJobId(logsOpen ? null : job.id)}
                        className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 flex items-center gap-1 cursor-pointer"
                      >
                        <Terminal className="w-3.5 h-3.5 text-sky-400" />
                        <span>السجلات ({job.workerLogs?.length || 0})</span>
                      </button>
                      {job.testReport && onViewTestReport && (
                        <button
                          onClick={() => onViewTestReport(job)}
                          className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 flex items-center gap-1 cursor-pointer"
                        >
                          <FileText className="w-3.5 h-3.5" />
                          <span>التقرير</span>
                        </button>
                      )}
                      {(job.status === 'FAILED' || job.status === 'PAUSED') && onRetryJob && (
                        <button
                          onClick={() => void onRetryJob(job.id).then(loadAdminData)}
                          className="px-2.5 py-1.5 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 border border-amber-500/30 flex items-center gap-1 cursor-pointer"
                        >
                          <RotateCcw className="w-3.5 h-3.5" />
                          <span>إعادة البناء</span>
                        </button>
                      )}
                      {job.status !== 'COMPLETED' && job.status !== 'FAILED' && onTogglePauseJob && (
                        <button
                          onClick={() => void onTogglePauseJob(job.id).then(loadAdminData)}
                          className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 flex items-center gap-1 cursor-pointer"
                        >
                          {job.status === 'PAUSED' ? (
                            <>
                              <Play className="w-3.5 h-3.5 text-emerald-400" />
                              <span>استئناف</span>
                            </>
                          ) : (
                            <>
                              <Pause className="w-3.5 h-3.5 text-amber-400" />
                              <span>إيقاف</span>
                            </>
                          )}
                        </button>
                      )}
                    </div>
                  </div>

                  {verifiedArtifacts.length > 0 && (
                    <div className="flex items-center gap-2 flex-wrap pt-1">
                      <span className="text-[11px] text-slate-500">ملفات تم التحقق منها:</span>
                      {verifiedArtifacts.map((art) => (
                        <button
                          key={`${job.id}-${art.kind}-${art.sha256.slice(0, 8)}`}
                          type="button"
                          onClick={() => void handleDownloadArtifact(art.downloadUrl, art.fileName)}
                          className="px-2.5 py-1 rounded-lg bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 font-mono text-[11px] flex items-center gap-1.5 cursor-pointer"
                          title={`SHA-256: ${art.sha256} (${art.verifiedBy})`}
                        >
                          <Download className="w-3 h-3" />
                          <span>{art.kind}</span>
                          <span className="text-emerald-200/70">{art.sizeMb} MB</span>
                          {art.signed !== undefined && (
                            <span className={art.signed ? 'text-emerald-300' : 'text-amber-300'}>
                              ({art.signed ? 'signed' : 'unsigned'})
                            </span>
                          )}
                        </button>
                      ))}
                    </div>
                  )}

                  {logsOpen && (
                    <div className="bg-slate-950 border border-slate-800 rounded-xl p-3 font-mono text-[11px] text-slate-300 max-h-56 overflow-y-auto" dir="ltr">
                      {job.workerLogs && job.workerLogs.length > 0 ? (
                        <pre className="whitespace-pre-wrap break-all">{job.workerLogs.join('\n')}</pre>
                      ) : (
                        <span className="text-slate-500">No worker execution logs recorded yet for this job.</span>
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Build & Resource Limits */}
      {limitsDraft && (
        <form onSubmit={handleSaveLimits} className="bg-slate-900 border border-slate-800 rounded-2xl p-5 space-y-4 shadow-xl">
          <div className="flex items-center justify-between border-b border-slate-800 pb-3">
            <h3 className="font-bold text-sm text-slate-100 flex items-center gap-2">
              <Sliders className="w-4 h-4 text-purple-400" />
              <span>حدود البناء والأمان</span>
            </h3>
            <button
              type="submit"
              className="bg-purple-500 hover:bg-purple-400 text-white text-xs font-bold px-4 py-1.5 rounded-lg cursor-pointer"
            >
              حفظ الحدود
            </button>
          </div>
          <div className="grid grid-cols-2 md:grid-cols-5 gap-3 text-xs">
            <label className="space-y-1">
              <span className="text-slate-400 block">أقصى حجم حزمة (MB)</span>
              <input
                type="number"
                min={5}
                max={500}
                value={limitsDraft.maxArtifactSizeMb}
                onChange={(e) => setLimitsDraft({ ...limitsDraft, maxArtifactSizeMb: Number(e.target.value) })}
                className="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-slate-100 font-mono"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-400 block">مهلة الحجز (ثانية)</span>
              <input
                type="number"
                min={60}
                max={3600}
                value={limitsDraft.leaseTimeoutSeconds}
                onChange={(e) => setLimitsDraft({ ...limitsDraft, leaseTimeoutSeconds: Number(e.target.value) })}
                className="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-slate-100 font-mono"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-400 block">أقصى محاولات</span>
              <input
                type="number"
                min={1}
                max={10}
                value={limitsDraft.maxBuildAttempts}
                onChange={(e) => setLimitsDraft({ ...limitsDraft, maxBuildAttempts: Number(e.target.value) })}
                className="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-slate-100 font-mono"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-400 block">مهلة البناء (ثانية)</span>
              <input
                type="number"
                min={60}
                max={7200}
                value={limitsDraft.buildTimeoutSeconds}
                onChange={(e) => setLimitsDraft({ ...limitsDraft, buildTimeoutSeconds: Number(e.target.value) })}
                className="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-slate-100 font-mono"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-400 block">سقف التخزين (MB)</span>
              <input
                type="number"
                min={100}
                max={102400}
                value={limitsDraft.maxStorageMb}
                onChange={(e) => setLimitsDraft({ ...limitsDraft, maxStorageMb: Number(e.target.value) })}
                className="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-slate-100 font-mono"
              />
            </label>
          </div>
        </form>
      )}

      {/* All Projects Table / Cards */}
      <div className="bg-slate-900 border border-slate-800 rounded-2xl overflow-hidden shadow-xl">
        <div className="px-6 py-4 border-b border-slate-800 bg-slate-950/50 flex items-center justify-between">
          <h3 className="font-bold text-sm text-slate-100">سجل جميع المشاريع</h3>
          <span className="text-xs text-slate-400">انقر على أي مشروع لفتح محادثته</span>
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
                    {proj.platform === 'ANDROID' ? (
                      <Smartphone className="w-5 h-5" />
                    ) : (
                      <Globe className="w-5 h-5 text-sky-400" />
                    )}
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
