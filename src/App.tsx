import React, { useState, useEffect } from 'react';
import { SupabaseWorkspace } from './components/SupabaseWorkspace.tsx';
import { UserAccount, Project, ChatMessage, PlatformQuotas, ProjectJob } from './types.ts';
import { Navbar } from './components/Navbar.tsx';
import { ChatRoom } from './components/ChatRoom.tsx';
import { NewProjectModal } from './components/NewProjectModal.tsx';
import { SpecViewerModal } from './components/SpecViewerModal.tsx';
import { TestReportModal } from './components/TestReportModal.tsx';
import { QuotaModal } from './components/QuotaModal.tsx';
import { OwnerAdminPanel } from './components/OwnerAdminPanel.tsx';
import {
  Smartphone,
  Globe,
  Bot,
  Plus,
  Shield,
  Layers,
  Sparkles,
  ChevronLeft,
  CheckCircle,
  Clock,
  LayoutDashboard,
  MessageSquare,
} from 'lucide-react';

function LegacyApp() {
  const [users, setUsers] = useState<UserAccount[]>([]);
  const [currentUser, setCurrentUser] = useState<UserAccount | null>(null);
  const [authToken, setAuthToken] = useState<string | null>(null);
  const [pendingOwnerUser, setPendingOwnerUser] = useState<UserAccount | null>(null);
  const [ownerPasscode, setOwnerPasscode] = useState('');
  const [authError, setAuthError] = useState<string | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [selectedProject, setSelectedProject] = useState<Project | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [quotas, setQuotas] = useState<PlatformQuotas | null>(null);

  // View state for Owner
  const [ownerTab, setOwnerTab] = useState<'CHAT' | 'ADMIN'>('CHAT');

  // Modals
  const [isNewProjectOpen, setIsNewProjectOpen] = useState(false);
  const [isQuotasOpen, setIsQuotasOpen] = useState(false);
  const [viewingSpecJob, setViewingSpecJob] = useState<ProjectJob | null>(null);
  const [viewingTestReportJob, setViewingTestReportJob] = useState<ProjectJob | null>(null);

  const parseJsonIfValid = async <T,>(res: Response): Promise<T | null> => {
    const contentType = res.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) {
      return null;
    }
    return (await res.json()) as T;
  };

  const loginAsUser = async (user: UserAccount, passcode?: string): Promise<boolean> => {
    setAuthError(null);
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: user.id, passcode }),
    });
    const data = await parseJsonIfValid<{
      token?: string;
      user?: UserAccount;
      error?: string;
      requiresPasscode?: boolean;
    }>(res);
    if (!res.ok || !data?.token || !data?.user) {
      if (data?.requiresPasscode) {
        setPendingOwnerUser(user);
        setAuthError(passcode ? 'رمز وصول المالك غير صحيح.' : null);
      } else {
        setAuthError(data?.error || 'فشل تسجيل الدخول');
      }
      return false;
    }
    setPendingOwnerUser(null);
    setOwnerPasscode('');
    setAuthToken(data.token);
    setCurrentUser(data.user);
    setOwnerTab(data.user.role === 'OWNER' ? 'ADMIN' : 'CHAT');

    const quotasRes = await fetch('/api/quotas', {
      headers: { Authorization: `Bearer ${data.token}` },
    });
    if (quotasRes.ok) {
      const qData = await parseJsonIfValid<PlatformQuotas>(quotasRes);
      if (qData) setQuotas(qData);
    }
    return true;
  };

  // 1. Initial Load: Workspace directory & session sign-in
  useEffect(() => {
    const fetchInitial = async () => {
      try {
        const usersRes = await fetch('/api/users');
        if (usersRes.ok) {
          const usersData = await parseJsonIfValid<UserAccount[]>(usersRes);
          if (usersData && usersData.length > 0) {
            setUsers(usersData);
            const defaultUser =
              usersData.find((u) => !u.requiresPasscode && u.role === 'VIP_CLIENT') ||
              usersData.find((u) => !u.requiresPasscode) ||
              usersData[0];
            await loginAsUser(defaultUser);
          }
        }
      } catch (err) {
        console.error('Error fetching initial app data:', err);
      }
    };

    fetchInitial();
  }, []);

  const authHeaders = (tokenOverride?: string | null, extra: Record<string, string> = {}) => {
    const token = tokenOverride ?? authToken;
    return token ? { ...extra, Authorization: `Bearer ${token}` } : extra;
  };

  // 2. Fetch Projects whenever currentUser / authToken changes
  const fetchProjects = async (signal?: AbortSignal) => {
    if (!currentUser || !authToken) return;
    try {
      const res = await fetch('/api/projects', {
        headers: authHeaders(authToken),
        signal,
      });
      if (res.status === 401) {
        if (!currentUser.requiresPasscode) {
          void loginAsUser(currentUser);
        } else {
          setAuthToken(null);
          setPendingOwnerUser(currentUser);
        }
        return;
      }
      if (res.ok) {
        const projs = await parseJsonIfValid<Project[]>(res);
        if (!projs) return;
        setProjects(projs);
        if (projs.length > 0) {
          setSelectedProject((prev) => {
            const found = projs.find((p) => p.id === prev?.id);
            return found || projs[0];
          });
        } else {
          setSelectedProject(null);
        }
      }
    } catch (err: any) {
      if (err?.name === 'AbortError' || err instanceof TypeError) {
        // Ignore aborts and transient network/server-restart blips during background fetches
        return;
      }
      console.warn('Warning fetching projects:', err?.message || err);
    }
  };

  useEffect(() => {
    const controller = new AbortController();
    void fetchProjects(controller.signal);
    return () => controller.abort();
  }, [currentUser?.id, authToken]);

  // 3. Fetch Messages for selected project (overlap-safe, abort-safe, resilient to brief server restarts)
  const fetchMessages = async (signal?: AbortSignal) => {
    if (!selectedProject || !currentUser || !authToken) {
      setMessages([]);
      return;
    }
    try {
      const res = await fetch(`/api/projects/${selectedProject.id}/messages`, {
        headers: authHeaders(authToken),
        signal,
      });
      if (res.status === 401) {
        if (!currentUser.requiresPasscode) {
          void loginAsUser(currentUser);
        } else {
          setAuthToken(null);
          setPendingOwnerUser(currentUser);
        }
        return;
      }
      if (res.ok) {
        const list = await parseJsonIfValid<ChatMessage[]>(res);
        if (list) {
          setMessages(list);
        }
      }
    } catch (err: any) {
      if (err?.name === 'AbortError' || err instanceof TypeError) {
        // Ignore aborts and transient network/server-restart blips; next poll will retry automatically
        return;
      }
      console.warn('Warning fetching messages:', err?.message || err);
    }
  };

  useEffect(() => {
    let active = true;
    let inFlight = false;
    const controller = new AbortController();

    const poll = async () => {
      if (!active || inFlight || document.visibilityState === 'hidden') return;
      inFlight = true;
      try {
        await fetchMessages(controller.signal);
      } finally {
        inFlight = false;
      }
    };

    void poll();
    const interval = setInterval(() => void poll(), 3000);
    return () => {
      active = false;
      controller.abort();
      clearInterval(interval);
    };
  }, [selectedProject?.id, currentUser?.id, authToken]);

  // Handler: Send Message
  const handleSendMessage = async (text: string) => {
    if (!selectedProject || !currentUser || !authToken) return;
    try {
      const res = await fetch(`/api/projects/${selectedProject.id}/messages`, {
        method: 'POST',
        headers: authHeaders(authToken, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ text }),
      });
      if (res.ok) {
        fetchMessages();
      }
    } catch (err) {
      console.error('Failed to send message:', err);
    }
  };

  // Handler: Start Consultation
  const handleStartConsultation = async (projectId: string) => {
    if (!authToken) return;
    try {
      const res = await fetch('/api/agent/start-consultation', {
        method: 'POST',
        headers: authHeaders(authToken, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ projectId }),
      });
      if (res.ok) {
        await fetchProjects();
        await fetchMessages();
      }
    } catch (err) {
      console.error('Failed to start consultation:', err);
    }
  };

  // Handler: Submit Consultation
  const handleSubmitConsultation = async (jobId: string, answers: Record<string, string>) => {
    if (!authToken) return;
    try {
      const res = await fetch('/api/agent/submit-consultation', {
        method: 'POST',
        headers: authHeaders(authToken, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ jobId, answers }),
      });
      if (res.ok) {
        await fetchProjects();
        await fetchMessages();
      }
    } catch (err) {
      console.error('Failed to submit consultation:', err);
    }
  };

  // Handler: Approve Spec and Build
  const handleApproveSpecAndBuild = async (jobId: string) => {
    if (!authToken) return;
    try {
      const res = await fetch('/api/agent/approve-spec-and-build', {
        method: 'POST',
        headers: authHeaders(authToken, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ jobId }),
      });
      if (res.ok) {
        await fetchProjects();
        await fetchMessages();
      }
    } catch (err) {
      console.error('Failed to approve spec:', err);
    }
  };

  // Handler: Request AAB
  const handleRequestAab = async (jobId: string) => {
    if (!authToken) return;
    try {
      const res = await fetch(`/api/agent/jobs/${jobId}/request-aab`, {
        method: 'POST',
        headers: authHeaders(authToken),
      });
      if (res.ok) {
        await fetchProjects();
        await fetchMessages();
      }
    } catch (err) {
      console.error('Failed to request AAB:', err);
    }
  };

  // Handler: Toggle Pause Job (Owner)
  const handleTogglePauseJob = async (jobId: string) => {
    if (!authToken) return;
    try {
      const res = await fetch(`/api/agent/jobs/${jobId}/toggle-pause`, {
        method: 'POST',
        headers: authHeaders(authToken),
      });
      if (res.ok) {
        await fetchProjects();
        await fetchMessages();
      }
    } catch (err) {
      console.error('Failed to toggle pause:', err);
    }
  };

  // Handler: Retry FAILED / PAUSED Job
  const handleRetryJob = async (jobId: string) => {
    if (!authToken) return;
    try {
      const res = await fetch(`/api/agent/jobs/${jobId}/retry`, {
        method: 'POST',
        headers: authHeaders(authToken, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({}),
      });
      if (res.ok) {
        await fetchProjects();
        await fetchMessages();
      }
    } catch (err) {
      console.error('Failed to retry job:', err);
    }
  };

  // Handler: Approve Quote
  const handleApproveQuote = async (projectId: string) => {
    if (!authToken) return;
    try {
      const res = await fetch(`/api/projects/${projectId}/approve-quote`, {
        method: 'POST',
        headers: authHeaders(authToken),
      });
      if (res.ok) {
        await fetchProjects();
        await fetchMessages();
      }
    } catch (err) {
      console.error('Failed to approve quote:', err);
    }
  };

  // Handler: Create Project
  const handleCreateProject = async (data: { title: string; description: string; platform: any }) => {
    if (!currentUser || !authToken) return;
    const res = await fetch('/api/projects', {
      method: 'POST',
      headers: authHeaders(authToken, { 'Content-Type': 'application/json' }),
      body: JSON.stringify(data),
    });
    if (!res.ok) {
      const err = await parseJsonIfValid<{ error?: string }>(res);
      throw new Error(err?.error || 'فشل إنشاء المشروع');
    }
    const created = await parseJsonIfValid<Project>(res);
    if (!created) {
      throw new Error('استجابة غير صالحة من الخادم');
    }
    await fetchProjects();
    setSelectedProject(created);
    setOwnerTab('CHAT');
  };

  if (!currentUser) {
    return (
      <div className="min-h-screen bg-slate-950 text-slate-100 flex items-center justify-center font-sans" dir="rtl">
        <div className="flex items-center gap-3 text-amber-400">
          <div className="w-5 h-5 border-2 border-amber-400 border-t-transparent rounded-full animate-spin"></div>
          <span>جارٍ تشغيل منصة مُطوّري وتحميل الوكيل بَنْجَر...</span>
        </div>
      </div>
    );
  }

  const isOwner = currentUser.role === 'OWNER';
  const isRegular = currentUser.role === 'REGULAR_CLIENT';
  const isVip = currentUser.role === 'VIP_CLIENT';

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col font-sans selection:bg-amber-500/30 selection:text-amber-200">
      
      {/* Navbar */}
      <Navbar
        currentUser={currentUser}
        users={users}
        onSwitchUser={(user) => {
          void loginAsUser(user);
        }}
        onOpenNewProject={() => setIsNewProjectOpen(true)}
        quotas={quotas}
        onOpenQuotasModal={() => setIsQuotasOpen(true)}
        ownerTab={ownerTab}
        onToggleOwnerTab={(tab) => setOwnerTab(tab)}
      />

      {pendingOwnerUser && (
        <div className="bg-amber-950/70 border-b border-amber-500/40 px-4 py-3 text-xs flex flex-wrap items-center justify-center gap-3" dir="rtl">
          <span className="text-amber-200 font-semibold">
            أدخل رمز وصول المالك ({pendingOwnerUser.name}):
          </span>
          <input
            type="password"
            value={ownerPasscode}
            onChange={(e) => setOwnerPasscode(e.target.value)}
            placeholder="رمز الوصول..."
            className="bg-slate-900 border border-slate-700 rounded-lg px-3 py-1.5 text-slate-100"
          />
          <button
            onClick={() => void loginAsUser(pendingOwnerUser, ownerPasscode)}
            className="bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold px-3 py-1.5 rounded-lg cursor-pointer"
          >
            تأكيد الدخول
          </button>
          <button
            onClick={() => {
              setPendingOwnerUser(null);
              setOwnerPasscode('');
              setAuthError(null);
            }}
            className="text-slate-400 hover:text-slate-200 px-2 py-1 cursor-pointer"
          >
            إلغاء
          </button>
          {authError && <span className="text-red-400">{authError}</span>}
        </div>
      )}

      {/* Main Workspace */}
      <div className="flex-1 flex overflow-hidden">
        
        {/* Sidebar: Projects & User Tier Banner */}
        <aside className="w-80 border-l border-slate-800 bg-slate-900/40 hidden md:flex flex-col shrink-0" dir="rtl">
          
          {/* User Tier Status Box */}
          <div className="p-4 border-b border-slate-800 bg-slate-950/40">
            <div className="flex items-center justify-between mb-2">
              <span className="text-xs font-semibold text-slate-400">نوع الحساب:</span>
              <span className={`text-[11px] font-bold px-2 py-0.5 rounded-full border ${
                isOwner
                  ? 'bg-purple-500/10 text-purple-400 border-purple-500/30'
                  : isVip
                  ? 'bg-amber-500/10 text-amber-400 border-amber-500/30'
                  : 'bg-emerald-500/10 text-emerald-400 border-emerald-500/30'
              }`}>
                {isOwner && 'مالك المنصة (Full Admin)'}
                {isVip && 'عميل مميز (VIP Direct)'}
                {isRegular && 'عميل عادي (Free Trial)'}
              </span>
            </div>

            {/* Trial Status for Regular Client */}
            {isRegular && (
              <div className="space-y-1.5 text-xs text-slate-300 bg-slate-950 p-2.5 rounded-xl border border-slate-800">
                <div className="flex items-center justify-between">
                  <span>تطبيق Android مجاني:</span>
                  <span className={currentUser.freeTrialUsed.androidApp ? 'text-red-400' : 'text-emerald-400 font-bold'}>
                    {currentUser.freeTrialUsed.androidApp ? 'مستهلك' : 'متاح (1)'}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span>موقع ويب مجاني:</span>
                  <span className={currentUser.freeTrialUsed.website ? 'text-red-400' : 'text-emerald-400 font-bold'}>
                    {currentUser.freeTrialUsed.website ? 'مستهلك' : 'متاح (1)'}
                  </span>
                </div>
                <div className="text-[10px] text-slate-500 pt-1 border-t border-slate-800">
                  تتواصل مع المالك للإشراف وتوجيه بنجر.
                </div>
              </div>
            )}

            {/* VIP Status summary */}
            {isVip && (
              <div className="text-xs text-amber-200/90 bg-amber-500/10 p-2.5 rounded-xl border border-amber-500/20 leading-relaxed">
                تتحدث مباشرة مع <strong>بَنْجَر</strong>. يتم اعتماد عرض السعر لكل مشروع، مع إنشاء غير محدود لـ APK و AAB.
              </div>
            )}

            {/* Owner Toggle Controls */}
            {isOwner && (
              <div className="flex items-center gap-1 bg-slate-950 p-1 rounded-xl border border-slate-800 mt-2">
                <button
                  onClick={() => setOwnerTab('CHAT')}
                  className={`flex-1 py-1.5 px-2 rounded-lg text-xs font-bold transition flex items-center justify-center gap-1.5 cursor-pointer ${
                    ownerTab === 'CHAT' ? 'bg-amber-500 text-slate-950' : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <MessageSquare className="w-3.5 h-3.5" />
                  <span>المحادثة</span>
                </button>
                <button
                  onClick={() => setOwnerTab('ADMIN')}
                  className={`flex-1 py-1.5 px-2 rounded-lg text-xs font-bold transition flex items-center justify-center gap-1.5 cursor-pointer ${
                    ownerTab === 'ADMIN' ? 'bg-purple-500 text-slate-100' : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <LayoutDashboard className="w-3.5 h-3.5" />
                  <span>لوحة الإشراف</span>
                </button>
              </div>
            )}
          </div>

          {/* Projects List Header */}
          <div className="px-4 py-3 flex items-center justify-between border-b border-slate-800">
            <span className="text-xs font-bold text-slate-400">
              {isOwner ? 'كافة المشاريع السحابية' : 'مشاريعك الحالية'}:
            </span>
            <button
              onClick={() => setIsNewProjectOpen(true)}
              className="text-xs text-amber-400 hover:text-amber-300 flex items-center gap-1 font-bold cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>إضافة</span>
            </button>
          </div>

          {/* Project Items */}
          <div className="flex-1 overflow-y-auto p-3 space-y-2">
            {projects.length === 0 ? (
              <div className="text-center py-8 px-4 text-xs text-slate-500">
                لا توجد مشاريع حتى الآن. انقر على "مشروع جديد" لبدء مشروعك الأول مع بنجر!
              </div>
            ) : (
              projects.map((proj) => {
                const isSelected = selectedProject?.id === proj.id;
                return (
                  <button
                    key={proj.id}
                    onClick={() => {
                      setSelectedProject(proj);
                      setOwnerTab('CHAT');
                    }}
                    className={`w-full text-right p-3 rounded-xl border transition flex items-start gap-3 cursor-pointer ${
                      isSelected
                        ? 'bg-amber-500/10 border-amber-500/40 text-amber-100 shadow-md'
                        : 'bg-slate-950/40 border-slate-800/80 hover:bg-slate-800/50 text-slate-400'
                    }`}
                  >
                    <div className="w-8 h-8 rounded-lg bg-slate-800 border border-slate-700 flex items-center justify-center shrink-0 text-amber-400 mt-0.5">
                      {proj.platform === 'ANDROID' ? <Smartphone className="w-4 h-4" /> : <Globe className="w-4 h-4 text-sky-400" />}
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="font-bold text-xs truncate text-slate-200">{proj.title}</div>
                      <div className="text-[11px] text-slate-500 truncate mt-0.5">{proj.description}</div>
                      <div className="flex items-center gap-2 mt-2 text-[10px]">
                        <span className="font-mono text-slate-400">{proj.platform}</span>
                        {proj.quote && (
                          <span className="text-emerald-400 font-mono">
                            {proj.quote.amountUsd === 0 ? 'مجاني' : `$${proj.quote.amountUsd}`}
                          </span>
                        )}
                      </div>
                    </div>
                  </button>
                );
              })
            )}
          </div>

          {/* Bottom Self-Hosted Notice */}
          <div className="p-3 border-t border-slate-800 bg-slate-950 text-[11px] text-slate-400 flex items-center gap-2">
            <span className="w-2 h-2 rounded-full bg-emerald-400 shrink-0"></span>
            <span>خادم تنفيذ ذاتي الاستضافة + عامل بناء معزول (Self-Hosted)</span>
          </div>

        </aside>

        {/* Central Workspace: Chat Room or Owner Admin Panel */}
        <main className="flex-1 flex flex-col min-w-0 bg-slate-950">
          {isOwner && ownerTab === 'ADMIN' ? (
            <div className="flex-1 overflow-y-auto p-6">
              <OwnerAdminPanel
                projects={projects}
                quotas={quotas}
                users={users}
                authToken={authToken}
                onSelectProject={(p) => {
                  setSelectedProject(p);
                  setOwnerTab('CHAT');
                }}
                onTogglePauseJob={handleTogglePauseJob}
                onRetryJob={handleRetryJob}
                onViewTestReport={(job) => setViewingTestReportJob(job)}
              />
            </div>
          ) : selectedProject ? (
            <ChatRoom
              project={selectedProject}
              currentUser={currentUser}
              authToken={authToken}
              messages={messages}
              onSendMessage={handleSendMessage}
              onStartConsultation={handleStartConsultation}
              onSubmitConsultation={handleSubmitConsultation}
              onApproveSpecAndBuild={handleApproveSpecAndBuild}
              onRequestAab={handleRequestAab}
              onViewSpec={(job) => setViewingSpecJob(job)}
              onViewTestReport={(job) => setViewingTestReportJob(job)}
              onTogglePauseJob={handleTogglePauseJob}
              onRetryJob={handleRetryJob}
              onApproveQuote={handleApproveQuote}
            />
          ) : (
            <div className="flex-1 flex flex-col items-center justify-center p-8 text-center" dir="rtl">
              <div className="w-16 h-16 rounded-3xl bg-amber-500/10 border border-amber-500/20 flex items-center justify-center text-amber-400 mb-4 shadow-xl">
                <Bot className="w-8 h-8" />
              </div>
              <h3 className="text-xl font-bold text-slate-100 mb-2">مرحباً بك في منصة مُطوّري | MOTAWERI</h3>
              <p className="text-sm text-slate-400 max-w-md mb-6 leading-relaxed">
                أنشئ تطبيقات Android ومواقع الويب المتطورة باستخدام الوكيل البرمجي المستقل <strong>بَنْجَر</strong> مع ضمان وضع التكلفة الصفرية (Zero-Cost Mode).
              </p>
              <button
                onClick={() => setIsNewProjectOpen(true)}
                className="bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold px-5 py-2.5 rounded-xl text-sm transition shadow-lg shadow-amber-500/20 flex items-center gap-2 cursor-pointer"
              >
                <Plus className="w-4 h-4" />
                <span>إنشاء مشروعك الأول الآن</span>
              </button>
            </div>
          )}
        </main>

      </div>

      {/* Modals */}
      {isNewProjectOpen && (
        <NewProjectModal
          currentUser={currentUser}
          onClose={() => setIsNewProjectOpen(false)}
          onCreate={handleCreateProject}
        />
      )}

      {isQuotasOpen && quotas && (
        <QuotaModal
          quotas={quotas}
          onClose={() => setIsQuotasOpen(false)}
        />
      )}

      {viewingSpecJob && (
        <SpecViewerModal
          job={viewingSpecJob}
          onClose={() => setViewingSpecJob(null)}
        />
      )}

      {viewingTestReportJob && (
        <TestReportModal
          job={viewingTestReportJob}
          onClose={() => setViewingTestReportJob(null)}
        />
      )}

    </div>
  );
}


// Prefer the authenticated Supabase workspace whenever the server is configured.
// The legacy demo/session UI remains available only as a compatibility fallback.
export default function App() {
  const [mode, setMode] = useState<'checking' | 'supabase' | 'legacy'>('checking');
  useEffect(() => {
    let active = true;
    fetch('/api/v2/auth/config')
      .then((response) => response.ok ? response.json() : null)
      .then((config) => {
        if (active) setMode(config?.enabled === true ? 'supabase' : 'legacy');
      })
      .catch(() => { if (active) setMode('legacy'); });
    return () => { active = false; };
  }, []);

  if (mode === 'checking') {
    return <div className="min-h-screen bg-slate-950 text-slate-200 grid place-items-center" dir="rtl">جارٍ تحميل مساحة العمل الآمنة...</div>;
  }
  return mode === 'supabase' ? <SupabaseWorkspace /> : <LegacyApp />;
}
