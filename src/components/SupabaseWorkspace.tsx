import React, { useCallback, useEffect, useState } from 'react';
import { Bot, LogOut, Plus, Send, RefreshCw, LockKeyhole } from 'lucide-react';
import type { UserAccount, Project, ChatMessage, PlatformType, ProjectSpec } from '../types.ts';

interface PublicAuthConfig { enabled: boolean; url?: string; anonKey?: string }
interface Session { access_token: string; refresh_token?: string; user: { id: string; email?: string; user_metadata?: { name?: string } } }
interface Identity extends UserAccount { email: string }
interface ProjectArtifact {
  id: string;
  kind: string;
  file_name: string;
  size_bytes: number;
  sha256: string;
  verified: boolean;
  signed: boolean | null;
  created_at: string;
}
interface ProjectJobStatus {
  id: string;
  status: string;
  progress_percent: number;
  current_step_message: string;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}
interface GenerationTaskStatus {
  id: string;
  status: string;
  attempts: number;
  max_attempts: number;
  last_error: string | null;
  build_job_id: string | null;
  created_at: string;
  updated_at: string;
}

const SESSION_KEY = 'motaweri.supabase.session.v1';

function workspaceEndpoint(view: string, projectId?: string): string {
  const query = new URLSearchParams({ view });
  if (projectId) query.set('projectId', projectId);
  return `/functions/v1/workspace-read?${query.toString()}`;
}
function mapProject(row: any): Project {
  return {
    id: row.id, title: row.title, description: row.description || '',
    platform: row.platform, ownerId: row.owner_id,
    assignedToRole: row.assigned_to_role, currentJobId: row.current_job_id || undefined,
    quote: row.quote || undefined, versions: row.versions || [],
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}
function mapMessage(row: any): ChatMessage {
  return {
    id: row.id, projectId: row.project_id, sender: row.sender,
    text: row.body, timestamp: row.created_at, metadata: row.metadata || {},
  };
}


async function readJson<T>(response: Response): Promise<T> {
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(typeof data.error === 'string' ? data.error : 'تعذر إكمال الطلب');
  return data as T;
}

export const SupabaseWorkspace: React.FC = () => {
  const [config, setConfig] = useState<PublicAuthConfig | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [identity, setIdentity] = useState<Identity | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [selected, setSelected] = useState<Project | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [jobs, setJobs] = useState<ProjectJobStatus[]>([]);
  const [generationTask, setGenerationTask] = useState<GenerationTaskStatus | null>(null);
  const [artifacts, setArtifacts] = useState<ProjectArtifact[]>([]);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [isSignup, setIsSignup] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [newTitle, setNewTitle] = useState('');
  const [newDescription, setNewDescription] = useState('');
  const [newPlatform, setNewPlatform] = useState<PlatformType>('ANDROID');
  const [messageText, setMessageText] = useState('');
  const [prdAnswers, setPrdAnswers] = useState('');
  const [buildStatus, setBuildStatus] = useState('');
  const [quoteAmount, setQuoteAmount] = useState('');
  const [quoteSummary, setQuoteSummary] = useState('');
  const [projectSpec, setProjectSpec] = useState<{
    spec: ProjectSpec;
    status: 'PRD_READY' | 'APPROVED';
    approved_at: string | null;
  } | null>(null);

  const api = useCallback(async <T,>(route: string, init: RequestInit = {}): Promise<T> => {
    if (!session?.access_token) throw new Error('سجّل الدخول أولاً');
    const response = await fetch(route, {
      ...init,
      headers: {
        Authorization: `Bearer ${session.access_token}`,
        apikey: config?.anonKey || '',
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init.headers || {}),
      },
    });
    if (response.status === 401) {
      localStorage.removeItem(SESSION_KEY);
      setSession(null);
      setIdentity(null);
      throw new Error('انتهت الجلسة؛ سجّل الدخول مرة أخرى');
    }
    return readJson<T>(response);
  }, [session, config?.anonKey]);

  const loadWorkspace = useCallback(async () => {
    if (!session) return;
    const [me, rows] = await Promise.all([
      api<Identity>(workspaceEndpoint('identity')),
      api<any[]>(workspaceEndpoint('projects')),
    ]);
    setIdentity(me);
    const mapped = rows.map(mapProject);
    setProjects(mapped);
    setSelected((current) => mapped.find((item) => item.id === current?.id) || mapped[0] || null);
  }, [api, session]);

  useEffect(() => {
    let active = true;
    const publicUrl = import.meta.env.VITE_SUPABASE_URL as string | undefined;
    const publicAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined;
    if (publicUrl && publicAnonKey) {
      setConfig({ enabled: true, url: publicUrl, anonKey: publicAnonKey });
    } else {
      // Public Supabase configuration is served by the Edge Function, so
      // static hosting does not need the legacy Express auth-config route.
      void fetch(workspaceEndpoint('config'))
        .then((response) => readJson<PublicAuthConfig>(response))
        .then((value) => { if (active) setConfig(value); })
        .catch((reason) => {
          if (active) {
            setConfig({ enabled: false });
            setError(reason instanceof Error ? reason.message : 'تعذر تحميل إعدادات الدخول');
          }
        });
    }
    const stored = localStorage.getItem(SESSION_KEY);
    if (stored) {
      try { setSession(JSON.parse(stored) as Session); } catch { localStorage.removeItem(SESSION_KEY); }
    }
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!session) return;
    void loadWorkspace().catch((reason) => setError(reason instanceof Error ? reason.message : 'تعذر تحميل المشاريع'));
  }, [session?.access_token, loadWorkspace]);

  useEffect(() => {
    if (!session || !selected) { setProjectSpec(null); return; }
    let active = true;
    void api<{
      project_id: string;
      spec: ProjectSpec;
      status: 'PRD_READY' | 'APPROVED';
      approved_at: string | null;
    } | null>(workspaceEndpoint('spec', selected.id))
      .then((row) => { if (active) setProjectSpec(row ? {
        spec: row.spec, status: row.status, approved_at: row.approved_at,
      } : null); })
      .catch((reason) => { if (active) setError(reason instanceof Error ? reason.message : 'تعذر تحميل وثيقة PRD'); });
    return () => { active = false; };
  }, [api, selected?.id, session?.access_token]);

  useEffect(() => {
    if (!session || !selected) { setArtifacts([]); return; }
    let active = true;
    const loadArtifacts = async () => {
      try {
        const rows = await api<ProjectArtifact[]>(
          workspaceEndpoint('artifacts', selected.id),
        );
        if (active) setArtifacts(rows);
      } catch (reason) {
        if (active) setError(reason instanceof Error ? reason.message : 'تعذر تحميل ملفات التسليم');
      }
    };
    void loadArtifacts();
    const interval = window.setInterval(() => void loadArtifacts(), 10000);
    return () => { active = false; window.clearInterval(interval); };
  }, [api, selected?.id, session?.access_token]);

  useEffect(() => {
    if (!session || !selected) { setJobs([]); return; }
    let active = true;
    const loadJobs = async () => {
      try {
        const rows = await api<ProjectJobStatus[]>(
          workspaceEndpoint('jobs', selected.id),
        );
        if (active) setJobs(rows);
      } catch (reason) {
        if (active) setError(reason instanceof Error ? reason.message : 'تعذر تحميل تقدم البناء');
      }
    };
    void loadJobs();
    const interval = window.setInterval(() => void loadJobs(), 5000);
    return () => { active = false; window.clearInterval(interval); };
  }, [api, selected?.id, session?.access_token]);

  useEffect(() => {
    if (!session || !selected) { setGenerationTask(null); return; }
    let active = true;
    const loadGeneration = async () => {
      try {
        const row = await api<GenerationTaskStatus | null>(workspaceEndpoint('generation', selected.id));
        if (active) setGenerationTask(row);
      } catch (reason) {
        if (active) setError(reason instanceof Error ? reason.message : 'تعذر تحميل حالة توليد BANJAR');
      }
    };
    void loadGeneration();
    const interval = window.setInterval(() => void loadGeneration(), 5000);
    return () => { active = false; window.clearInterval(interval); };
  }, [api, selected?.id, session?.access_token]);

  useEffect(() => {
    if (!session || !selected) { setMessages([]); return; }
    let active = true;
    const load = async () => {
      try {
        const rows = await api<ChatMessage[]>(workspaceEndpoint('messages', selected.id));
        if (active) setMessages(rows.map(mapMessage));
      } catch (reason) {
        if (active) setError(reason instanceof Error ? reason.message : 'تعذر تحميل المحادثة');
      }
    };
    void load();
    const interval = window.setInterval(() => void load(), 5000);
    return () => { active = false; window.clearInterval(interval); };
  }, [api, selected?.id, session?.access_token]);

  const authenticate = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!config?.url || !config.anonKey) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const endpoint = isSignup ? '/auth/v1/signup' : '/auth/v1/token?grant_type=password';
      const response = await fetch(`${config.url}${endpoint}`, {
        method: 'POST',
        headers: { apikey: config.anonKey, 'Content-Type': 'application/json' },
        body: JSON.stringify(isSignup
          ? { email: email.trim(), password, data: { name: displayName.trim() } }
          : { email: email.trim(), password }),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.msg || result.message || result.error_description || 'بيانات الدخول غير صحيحة');
      if (!result.access_token) {
        setNotice('تم إنشاء الحساب. افحص بريدك لتأكيده، ثم سجّل الدخول.');
        setIsSignup(false);
      } else {
        const next = result as Session;
        localStorage.setItem(SESSION_KEY, JSON.stringify(next));
        setSession(next);
        setPassword('');
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'فشل تسجيل الدخول');
    } finally { setBusy(false); }
  };

  const createProject = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true); setError('');
    try {
      const result = await api<{ project: any }>('/functions/v1/create-project', {
        method: 'POST',
        body: JSON.stringify({ title: newTitle, description: newDescription, platform: newPlatform }),
      });
      const created = mapProject(result.project);
      setProjects((items) => [created, ...items]);
      setSelected(created);
      setNewTitle(''); setNewDescription('');
      setNotice('تم حفظ المشروع في قاعدة البيانات.');
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'تعذر إنشاء المشروع'); }
    finally { setBusy(false); }
  };

  const sendMessage = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!selected || !messageText.trim()) return;
    setBusy(true); setError('');
    try {
      const result = await api<{ message: ChatMessage; banjar: ChatMessage }>('/functions/v1/workspace-action', {
        method: 'POST',
        body: JSON.stringify({ action: 'send-message', projectId: selected.id, text: messageText.trim() }),
      });
      setMessages((items) => [...items, result.message, result.banjar]);
      setMessageText('');
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'تعذر إرسال الرسالة'); }
    finally { setBusy(false); }
  };

  const issueVipQuote = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!selected) return;
    setBusy(true); setError('');
    try {
      const result = await api<{ project: any; message: ChatMessage }>('/functions/v1/workspace-action', {
        method: 'POST',
        body: JSON.stringify({
          action: 'issue-vip-quote', projectId: selected.id,
          amountUsd: Number(quoteAmount), featuresSummary: quoteSummary,
        }),
      });
      const updatedProject = mapProject(result.project);
      setProjects((items) => items.map((item) => item.id === updatedProject.id ? updatedProject : item));
      setSelected(updatedProject);
      setMessages((items) => [...items, result.message]);
      setNotice('تم إرسال عرض السعر إلى عميل VIP للمراجعة والموافقة.');
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'تعذر إصدار عرض السعر'); }
    finally { setBusy(false); }
  };

  const approveVipQuote = async () => {
    if (!selected) return;
    setBusy(true); setError('');
    try {
      const result = await api<{ project: any; message: ChatMessage }>('/functions/v1/workspace-action', {
        method: 'POST',
        body: JSON.stringify({ action: 'approve-vip-quote', projectId: selected.id }),
      });
      const updatedProject = mapProject(result.project);
      setProjects((items) => items.map((item) => item.id === updatedProject.id ? updatedProject : item));
      setSelected(updatedProject);
      setMessages((items) => [...items, result.message]);
      setNotice('تم اعتماد عرض السعر. يمكنك الآن استكمال PRD.');
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'تعذر اعتماد عرض السعر'); }
    finally { setBusy(false); }
  };

  const generatePrd = async () => {
    if (!selected || !prdAnswers.trim()) return;
    setBusy(true); setError('');
    try {
      const result = await api<{
        spec: { spec: ProjectSpec; status: 'PRD_READY' | 'APPROVED'; approved_at: string | null };
        message: ChatMessage;
      }>('/functions/v1/workspace-action', {
        method: 'POST',
        body: JSON.stringify({
          action: 'generate-prd', projectId: selected.id,
          answers: { customerNotes: prdAnswers.trim() },
        }),
      });
      setProjectSpec(result.spec);
      setMessages((items) => [...items, result.message]);
      setPrdAnswers('');
      setNotice('جهّز BANJAR وثيقة PRD. راجعها واعتمدها قبل البناء.');
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'تعذر إنشاء وثيقة PRD'); }
    finally { setBusy(false); }
  };

  const approvePrd = async () => {
    if (!selected || !projectSpec || projectSpec.status !== 'PRD_READY') return;
    setBusy(true); setError('');
    try {
      const result = await api<{
        spec: { spec: ProjectSpec; status: 'PRD_READY' | 'APPROVED'; approved_at: string | null };
        message: ChatMessage;
      }>('/functions/v1/workspace-action', {
        method: 'POST',
        body: JSON.stringify({ action: 'approve-prd', projectId: selected.id }),
      });
      setProjectSpec(result.spec);
      setMessages((items) => [...items, result.message]);
      setNotice('تم اعتماد PRD. يمكنك الآن إرسال طلب توليد BANJAR إلى الطابور الخلفي.');
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'تعذر اعتماد PRD'); }
    finally { setBusy(false); }
  };

  const generateAndBuild = async () => {
    if (!selected || projectSpec?.status !== 'APPROVED') return;
    setBusy(true); setError(''); setBuildStatus('');
    try {
      const result = await api<{
        taskId: string;
        status: string;
        workerDispatched: boolean;
        message: string;
      }>(`/functions/v1/enqueue-generation`, { method: 'POST', body: JSON.stringify({ projectId: selected.id }) });
      setBuildStatus(`مهمة BANJAR ${result.taskId} · ${result.status}`);
      setNotice(result.message);
      await loadWorkspace();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'تعذر بدء البناء');
    } finally { setBusy(false); }
  };

  const changeJobState = async (action: 'pause' | 'resume') => {
    if (!selected || !jobs[0]) return;
    setBusy(true); setError('');
    try {
      const result = await api<{ jobId: string; status: string }>(
        '/functions/v1/workspace-action',
        { method: 'POST', body: JSON.stringify({
          action: 'job-state', state: action, projectId: selected.id, jobId: jobs[0].id,
        }) },
      );
      setJobs((items) => items.map((job, index) => index === 0
        ? { ...job, status: result.status, current_step_message: action === 'pause'
          ? 'تم إيقاف المهمة مؤقتاً قبل بدء العامل' : 'أُعيدت المهمة إلى قائمة البناء' }
        : job));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'تعذر تغيير حالة المهمة');
    } finally { setBusy(false); }
  };

  const downloadArtifact = async (artifactId: string) => {
    if (!selected) return;
    setBusy(true); setError('');
    try {
      const result = await api<{ url: string }>(
        '/functions/v1/workspace-action',
        { method: 'POST', body: JSON.stringify({
          action: 'artifact-download', projectId: selected.id, artifactId,
        }) },
      );
      window.location.assign(result.url);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'تعذر تنزيل الملف');
    } finally { setBusy(false); }
  };

  const signOut = () => {
    localStorage.removeItem(SESSION_KEY);
    setSession(null); setIdentity(null); setProjects([]); setSelected(null); setMessages([]); setJobs([]); setArtifacts([]); setProjectSpec(null);
    setNotice('تم تسجيل الخروج من هذا الجهاز.');
  };

  if (!config) return <div className="min-h-screen bg-slate-950 text-slate-200 grid place-items-center" dir="rtl">جارٍ التحقق من إعدادات منصة مُطوّري...</div>;
  if (!config.enabled || !config.url || !config.anonKey) return <div className="min-h-screen bg-slate-950 text-slate-100 grid place-items-center p-6" dir="rtl"><div className="max-w-lg text-center"><Bot className="mx-auto mb-4 text-amber-400" size={42}/><h1 className="text-2xl font-bold">إعداد Supabase غير مكتمل</h1><p className="mt-3 text-slate-400">أضف SUPABASE_URL وSUPABASE_ANON_KEY إلى إعدادات خادم MOTAWERI، ثم أعد تشغيله. لم يتم تعطيل النظام القديم.</p>{error && <p className="mt-3 text-rose-300">{error}</p>}</div></div>;

  if (!session || !identity) return (
    <main className="min-h-screen bg-slate-950 text-slate-100 flex items-center justify-center p-4" dir="rtl">
      <form onSubmit={authenticate} className="w-full max-w-md rounded-3xl border border-slate-800 bg-slate-900 p-7 shadow-2xl">
        <div className="flex items-center gap-3 mb-6"><div className="rounded-xl bg-amber-500 p-3 text-slate-950"><Bot size={28}/></div><div><h1 className="text-2xl font-black">مُطوّري | MOTAWERI</h1><p className="text-sm text-slate-400">تسجيل دخول آمن عبر Supabase</p></div></div>
        <div className="flex gap-2 mb-5"><button type="button" onClick={() => setIsSignup(false)} className={`flex-1 rounded-xl p-2 ${!isSignup ? 'bg-amber-500 text-slate-950 font-bold' : 'bg-slate-800'}`}>دخول</button><button type="button" onClick={() => setIsSignup(true)} className={`flex-1 rounded-xl p-2 ${isSignup ? 'bg-amber-500 text-slate-950 font-bold' : 'bg-slate-800'}`}>إنشاء حساب</button></div>
        {isSignup && <label className="block text-sm mb-3">الاسم<input required value={displayName} onChange={(e) => setDisplayName(e.target.value)} className="mt-1 w-full rounded-xl bg-slate-950 border border-slate-700 p-3" maxLength={80}/></label>}
        <label className="block text-sm mb-3">البريد الإلكتروني<input required type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} className="mt-1 w-full rounded-xl bg-slate-950 border border-slate-700 p-3"/></label>
        <label className="block text-sm mb-5">كلمة المرور<input required type="password" minLength={8} autoComplete={isSignup ? 'new-password' : 'current-password'} value={password} onChange={(e) => setPassword(e.target.value)} className="mt-1 w-full rounded-xl bg-slate-950 border border-slate-700 p-3"/></label>
        {error && <p className="mb-3 rounded-lg bg-rose-950/50 p-3 text-sm text-rose-300">{error}</p>}{notice && <p className="mb-3 rounded-lg bg-emerald-950/50 p-3 text-sm text-emerald-300">{notice}</p>}
        <button disabled={busy} className="w-full rounded-xl bg-amber-500 p-3 font-bold text-slate-950 disabled:opacity-50">{busy ? 'جارٍ التنفيذ...' : isSignup ? 'إنشاء حساب عميل' : 'تسجيل الدخول'}</button>
        <p className="mt-4 flex items-center justify-center gap-2 text-xs text-slate-500"><LockKeyhole size={14}/> صلاحية العميل لا يمكن تغييرها من شاشة التسجيل.</p>
      </form>
    </main>
  );

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100" dir="rtl">
      <header className="sticky top-0 z-20 flex items-center justify-between border-b border-slate-800 bg-slate-950/95 px-4 py-3">
        <div className="flex items-center gap-3"><Bot className="text-amber-400" size={30}/><div><b className="font-black">مُطوّري | MOTAWERI</b><p className="text-xs text-slate-400">{identity.name || identity.email} · {identity.role}</p></div></div>
        <div className="flex gap-2"><button onClick={() => void loadWorkspace()} className="rounded-lg bg-slate-800 p-2" title="تحديث"><RefreshCw size={18}/></button><button onClick={signOut} className="flex items-center gap-2 rounded-lg bg-slate-800 px-3 py-2 text-sm"><LogOut size={16}/> خروج</button></div>
      </header>
      <main className="mx-auto grid max-w-6xl gap-5 p-4 md:grid-cols-[300px_1fr]">
        <aside className="rounded-2xl border border-slate-800 bg-slate-900 p-4">
          <h2 className="mb-3 font-bold">مشاريعي ({projects.length})</h2>
          <div className="space-y-2">{projects.map((project) => <button key={project.id} onClick={() => setSelected(project)} className={`w-full rounded-xl border p-3 text-right ${selected?.id === project.id ? 'border-amber-500 bg-amber-500/10' : 'border-slate-800 bg-slate-950'}`}><b className="block truncate">{project.title}</b><span className="text-xs text-slate-400">{project.platform === 'ANDROID' ? 'Android' : 'Website'} · {project.currentJobId ? 'مهمة بناء مرتبطة' : 'لا توجد مهمة بناء'}</span></button>)}</div>
          <form onSubmit={createProject} className="mt-5 border-t border-slate-800 pt-4">
            <h3 className="mb-3 flex items-center gap-2 font-bold"><Plus size={17}/> مشروع جديد</h3>
            <input required value={newTitle} onChange={(e) => setNewTitle(e.target.value)} placeholder="اسم المشروع" maxLength={120} className="mb-2 w-full rounded-lg border border-slate-700 bg-slate-950 p-2.5 text-sm"/>
            <textarea required value={newDescription} onChange={(e) => setNewDescription(e.target.value)} placeholder="اشرح فكرتك ومتطلباتك" maxLength={10000} rows={4} className="mb-2 w-full rounded-lg border border-slate-700 bg-slate-950 p-2.5 text-sm"/>
            <select value={newPlatform} onChange={(e) => setNewPlatform(e.target.value as PlatformType)} className="mb-3 w-full rounded-lg border border-slate-700 bg-slate-950 p-2.5 text-sm"><option value="ANDROID">تطبيق Android</option><option value="WEBSITE">موقع ويب</option></select>
            <button disabled={busy} className="w-full rounded-lg bg-amber-500 p-2.5 font-bold text-slate-950 disabled:opacity-50">حفظ المشروع</button>
          </form>
        </aside>
        <section className="flex min-h-[65vh] flex-col rounded-2xl border border-slate-800 bg-slate-900">
          {selected ? <><div className="border-b border-slate-800 p-4"><h2 className="font-bold text-lg">{selected.title}</h2><p className="text-sm text-slate-400">{selected.description}</p></div><div className="flex-1 space-y-3 overflow-y-auto p-4">{messages.map((message) => <div key={message.id} className={`max-w-[85%] rounded-2xl p-3 ${message.sender === 'USER' ? 'mr-auto bg-sky-950/70' : 'ml-auto bg-slate-800'}`}><p className="mb-1 text-xs text-amber-300">{message.sender}</p><p className="whitespace-pre-wrap text-sm">{message.text}</p></div>)}{messages.length === 0 && <p className="text-center text-sm text-slate-500">ابدأ المحادثة بإرسال متطلبات مشروعك.</p>}</div>
            {selected.assignedToRole === 'VIP_CLIENT' && <div className="border-b border-slate-800 bg-slate-950/60 p-4 space-y-3">
              <h3 className="font-bold text-amber-300">عرض سعر مشروع VIP</h3>
              {selected.quote ? <div className="rounded-xl border border-slate-700 p-3">
                <p className="text-lg font-black">${selected.quote.amountUsd.toLocaleString()} USD</p>
                <p className="mt-1 text-sm text-slate-300">{selected.quote.featuresSummary}</p>
                <p className="mt-2 text-xs text-slate-400">الحالة: {selected.quote.approved ? 'تمت الموافقة' : 'بانتظار موافقة العميل'}</p>
                {identity.role === 'VIP_CLIENT' && !selected.quote.approved && <button type="button" disabled={busy} onClick={() => void approveVipQuote()}
                  className="mt-3 w-full rounded-xl bg-emerald-700 p-3 font-bold disabled:opacity-50">الموافقة على عرض السعر</button>}
              </div> : <p className="text-sm text-slate-400">لم يصدر المالك عرض السعر بعد؛ لن يبدأ البناء قبل تحديد السعر وموافقتك.</p>}
              {identity.role === 'OWNER' && (!selected.quote || !selected.quote.approved) && <form onSubmit={issueVipQuote} className="space-y-2 rounded-xl border border-slate-700 p-3">
                <label className="block text-sm">السعر بالدولار<input required type="number" min="1" max="100000" step="1" value={quoteAmount} onChange={(e) => setQuoteAmount(e.target.value)} className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 p-2"/></label>
                <label className="block text-sm">نطاق العمل والمميزات<textarea required minLength={10} maxLength={1000} rows={3} value={quoteSummary} onChange={(e) => setQuoteSummary(e.target.value)} className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 p-2"/></label>
                <button disabled={busy} className="w-full rounded-xl bg-amber-500 p-3 font-bold text-slate-950 disabled:opacity-50">إرسال عرض السعر للعميل</button>
              </form>}
            </div>}
            {generationTask && <div className="border-b border-slate-800 bg-slate-950/60 p-4">
              <div className="flex items-center justify-between gap-2 text-sm">
                <b>حالة توليد BANJAR: {({ GENERATION_QUEUED: 'في قائمة الانتظار', GENERATING: 'جارٍ إنشاء ملفات المصدر', SOURCE_READY: 'اكتمل توليد المصدر', FAILED: 'فشل التوليد', CANCELLED: 'أُلغي التوليد' } as Record<string, string>)[generationTask.status] || generationTask.status}</b>
                <span className="text-xs text-slate-400">{generationTask.attempts}/{generationTask.max_attempts} محاولات</span>
              </div>
              {generationTask.last_error && <p className="mt-2 text-xs text-rose-300">{generationTask.last_error}</p>}
              {generationTask.build_job_id && <p className="mt-2 text-xs text-emerald-300">تم إنشاء مهمة البناء: {generationTask.build_job_id}</p>}
            </div>}
            {jobs[0] && <div className="border-b border-slate-800 bg-slate-950/60 p-4">
              <div className="mb-2 flex items-center justify-between gap-2 text-sm">
                <b>حالة البناء: {jobs[0].status}</b>
                <span className="text-amber-300 tabular-nums">{jobs[0].progress_percent}%</span>
              </div>
              <div className="h-2 overflow-hidden rounded-full bg-slate-800">
                <div className="h-full rounded-full bg-amber-500 transition-all" style={{ width: `${Math.max(0, Math.min(100, jobs[0].progress_percent))}%` }}/>
              </div>
              <p className="mt-2 text-xs text-slate-400">{jobs[0].last_error || jobs[0].current_step_message}</p>
              {jobs[0].status === 'BUILD_QUEUED' && <button type="button" disabled={busy} onClick={() => void changeJobState('pause')}
                className="mt-2 rounded-lg bg-slate-700 px-3 py-2 text-xs font-bold disabled:opacity-50">إيقاف مؤقت للمهمة</button>}
              {jobs[0].status === 'PAUSED' && <button type="button" disabled={busy} onClick={() => void changeJobState('resume')}
                className="mt-2 rounded-lg bg-sky-700 px-3 py-2 text-xs font-bold disabled:opacity-50">استئناف المهمة</button>}
            </div>}
            {artifacts.length > 0 && <div className="border-b border-slate-800 p-4">
              <h3 className="mb-3 font-bold text-emerald-300">ملفات التسليم والتحقق</h3>
              <div className="space-y-2">{artifacts.map((artifact) => <div key={artifact.id} className="flex items-center justify-between gap-3 rounded-xl bg-slate-950 p-3">
                <div className="min-w-0"><b className="block truncate text-sm">{artifact.file_name}</b>
                  <p className="text-xs text-slate-400">{artifact.kind} · {Math.max(1, Math.round(artifact.size_bytes / 1024))} KB · {artifact.verified ? 'تم التحقق' : 'بانتظار التحقق'}</p>
                </div>
                <button type="button" disabled={busy || !artifact.verified} onClick={() => void downloadArtifact(artifact.id)}
                  className="shrink-0 rounded-lg bg-emerald-700 px-3 py-2 text-xs font-bold disabled:opacity-40">تنزيل</button>
              </div>)}</div>
            </div>}
            <div className="border-t border-slate-800 p-4 space-y-3">
              <h3 className="font-bold text-amber-300">استكمال استشارة BANJAR</h3>
              <textarea value={prdAnswers} onChange={(e) => setPrdAnswers(e.target.value)} rows={3} maxLength={5000}
                placeholder="اكتب إجاباتك وتفاصيل المتطلبات التي تريدها في وثيقة PRD..."
                className="w-full rounded-xl border border-slate-700 bg-slate-950 p-3 text-sm"/>
              <button type="button" disabled={busy || !prdAnswers.trim()} onClick={() => void generatePrd()}
                className="w-full rounded-xl bg-sky-700 p-3 font-bold disabled:opacity-50">إنشاء وثيقة PRD للمراجعة</button>
              {projectSpec && <div className="rounded-xl border border-slate-700 bg-slate-950 p-4 space-y-2">
                <div className="flex items-center justify-between gap-2"><b>وثيقة المتطلبات: {projectSpec.spec.appName}</b>
                  <span className={projectSpec.status === 'APPROVED' ? 'text-emerald-300 text-xs' : 'text-amber-300 text-xs'}>{projectSpec.status === 'APPROVED' ? 'معتمدة' : 'بانتظار اعتمادك'}</span></div>
                <p className="text-sm text-slate-300">{projectSpec.spec.summary}</p>
                <p className="text-xs text-slate-400">المعمارية: {projectSpec.spec.architecture}</p>
                <ul className="list-disc pr-5 text-sm text-slate-300">{projectSpec.spec.features.map((feature, index) => <li key={index}>{feature}</li>)}</ul>
                <p className="text-xs text-slate-500">مصدر التوليد: {projectSpec.spec.generationOrigin === 'fallback' ? 'قالب احتياطي' : 'AI'}</p>
                {projectSpec.status === 'PRD_READY' && <button type="button" disabled={busy} onClick={() => void approvePrd()}
                  className="w-full rounded-xl bg-emerald-700 p-3 font-bold disabled:opacity-50">اعتماد وثيقة PRD</button>}
                {projectSpec.status === 'APPROVED' && <div className="space-y-2">
                  <p className="text-sm text-emerald-300">تم اعتماد PRD. يمكنك الآن توليد ملفات المصدر وإرسالها إلى عامل البناء.</p>
                  <button type="button" disabled={busy} onClick={() => void generateAndBuild()}
                    className="w-full rounded-xl bg-emerald-600 p-3 font-bold text-white disabled:opacity-50">توليد ملفات المشروع وبدء البناء</button>
                  {buildStatus && <p className="text-xs text-sky-300">{buildStatus}</p>}
                </div>}
              </div>}
            </div>
            <form onSubmit={sendMessage} className="flex gap-2 border-t border-slate-800 p-3"><input value={messageText} onChange={(e) => setMessageText(e.target.value)} placeholder="اكتب رسالتك..." className="min-w-0 flex-1 rounded-xl border border-slate-700 bg-slate-950 p-3 text-sm"/><button disabled={busy || !messageText.trim()} className="rounded-xl bg-amber-500 px-4 text-slate-950 disabled:opacity-50"><Send size={18}/></button></form></> : <div className="grid flex-1 place-items-center p-8 text-center"><div><Bot className="mx-auto mb-3 text-amber-400" size={42}/><h2 className="font-bold">مرحباً بك في مُطوّري</h2><p className="mt-2 text-sm text-slate-400">أنشئ مشروعك الأول من القائمة.</p></div></div>}
        </section>
        {(error || notice) && <div className={`md:col-span-2 rounded-xl p-3 text-sm ${error ? 'bg-rose-950/50 text-rose-300' : 'bg-emerald-950/50 text-emerald-300'}`}>{error || notice}</div>}
      </main>
    </div>
  );
};
