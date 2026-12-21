import express from 'express';
import { createServer as createViteServer } from 'vite';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
import { store } from './src/server/store.ts';
import { BanjarAgent } from './src/server/agent.ts';
import { BuildEngine } from './src/server/buildEngine.ts';
import { createConfiguredAiProvider } from './src/server/aiProvider.ts';
import { sanitizeIdentifier } from './src/server/security.ts';
import { Project, ProjectJob, ChatMessage, UserAccount, PlatformType, JobStatus } from './src/server/types.ts';

dotenv.config();

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const SESSION_SIGNING_KEY = (() => {
  const configured = process.env.SESSION_SECRET?.trim();
  if (configured && configured.length >= 16) {
    return crypto.createHash('sha256').update(configured).digest();
  }
  return crypto.randomBytes(32);
})();

interface TokenPayload {
  sub: string;
  role: string;
  iat: number;
  exp: number;
}

function signSessionToken(user: UserAccount): string {
  const now = Date.now();
  const payload: TokenPayload = {
    sub: user.id,
    role: user.role,
    iat: now,
    exp: now + SESSION_TTL_MS,
  };
  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', SESSION_SIGNING_KEY)
    .update(encodedPayload)
    .digest('base64url');
  return `${encodedPayload}.${sig}`;
}

function verifySessionToken(token: string): TokenPayload | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encodedPayload, providedSig] = parts;
  if (!encodedPayload || !providedSig) return null;

  const expectedSig = crypto
    .createHmac('sha256', SESSION_SIGNING_KEY)
    .update(encodedPayload)
    .digest('base64url');

  const providedBuf = Buffer.from(providedSig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
    return null;
  }

  try {
    const parsed = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8')) as TokenPayload;
    if (!parsed.sub || typeof parsed.exp !== 'number' || parsed.exp <= Date.now()) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function safeCompareSecret(provided: string, expected: string): boolean {
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

function sanitizePublicUser(user: UserAccount) {
  const ownerCodeConfigured = Boolean(process.env.OWNER_ACCESS_CODE?.trim());
  return {
    id: user.id,
    name: user.name,
    role: user.role,
    freeTrialUsed: user.freeTrialUsed,
    requiresPasscode: user.role === 'OWNER' && ownerCodeConfigured,
  };
}

function resolveAuthorizedUser(req: express.Request, res: express.Response): UserAccount | null {
  const authHeader = req.header('authorization') || '';
  if (!authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Unauthorized: Bearer session token is required' });
    return null;
  }
  const token = authHeader.slice(7).trim();
  const payload = verifySessionToken(token);
  if (!payload) {
    res.status(401).json({ error: 'Unauthorized: invalid or expired session token' });
    return null;
  }
  const user = store.getUser(payload.sub);
  if (!user) {
    res.status(401).json({ error: 'Unauthorized: unknown user session' });
    return null;
  }
  return user;
}

function resolveWorkerAuth(req: express.Request, res: express.Response): boolean {
  const configuredToken = process.env.MOTAWERI_BUILD_WORKER_TOKEN?.trim();
  if (!configuredToken) {
    res.status(503).json({ error: 'Build worker callback is not configured on this server' });
    return false;
  }
  const authHeader = req.header('authorization') || '';
  if (!authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Unauthorized: worker Bearer token required' });
    return false;
  }
  const provided = authHeader.slice(7).trim();
  if (!safeCompareSecret(provided, configuredToken)) {
    res.status(403).json({ error: 'Forbidden: invalid worker token' });
    return false;
  }
  return true;
}

function canAccessProject(user: UserAccount, project: Project): boolean {
  return user.role === 'OWNER' || project.ownerId === user.id;
}

function buildHealthPayload() {
  const aiStatus = createConfiguredAiProvider().status;
  return {
    status: 'OK',
    platform: 'مُطوّري | MOTAWERI',
    agent: 'بَنْجَر | BANJAR',
    version: '2.2.0-phase1',
    model: aiStatus.model,
    aiProvider: aiStatus.provider,
    aiConfigured: aiStatus.configured,
    isLocalAi: aiStatus.isLocal,
    hasApiKey: !!process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY',
    authMode: 'bearer-hmac',
    persistence: 'self-hosted-file-atomic',
    serverTime: new Date().toISOString(),
  };
}

async function startServer() {
  const app = express();
  const PORT = process.env.PORT || 3000;

  app.set('trust proxy', 1);
  app.use(express.json({ limit: '1mb' }));

  // Return JSON 400 on malformed JSON request bodies
  app.use((err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (err instanceof SyntaxError && 'body' in err) {
      return res.status(400).json({ error: 'Invalid JSON request payload' });
    }
    return next(err);
  });

  // -------------------------------------------------------------
  // Public Health & Authentication Routes (always JSON)
  // -------------------------------------------------------------

  app.get('/health', (_req, res) => {
    res.json(buildHealthPayload());
  });

  app.get('/api/health', (_req, res) => {
    res.json(buildHealthPayload());
  });

  app.get('/api/users', (_req, res) => {
    res.json(Array.from(store.users.values()).map(sanitizePublicUser));
  });

  app.post('/api/auth/login', (req, res) => {
    const userId = typeof req.body?.userId === 'string' ? req.body.userId.trim() : '';
    const passcode = typeof req.body?.passcode === 'string' ? req.body.passcode : '';
    if (!userId) {
      return res.status(400).json({ error: 'userId is required' });
    }
    const user = store.getUser(userId);
    if (!user) {
      return res.status(401).json({ error: 'Unauthorized: invalid account' });
    }

    const ownerAccessCode = process.env.OWNER_ACCESS_CODE?.trim();
    if (user.role === 'OWNER' && ownerAccessCode) {
      if (!passcode || !safeCompareSecret(passcode, ownerAccessCode)) {
        return res.status(401).json({
          error: 'Owner access passcode is required or invalid',
          requiresPasscode: true,
        });
      }
    }

    const token = signSessionToken(user);
    return res.json({
      token,
      tokenType: 'Bearer',
      expiresInSeconds: Math.floor(SESSION_TTL_MS / 1000),
      user,
    });
  });

  app.get('/api/auth/session', (req, res) => {
    const user = resolveAuthorizedUser(req, res);
    if (!user) return;
    res.json({ authenticated: true, user });
  });

  app.post('/api/auth/logout', (_req, res) => {
    res.json({ success: true });
  });

  // -------------------------------------------------------------
  // Authenticated API Routes
  // -------------------------------------------------------------

  app.get('/api/capabilities', (req, res) => {
    const authUser = resolveAuthorizedUser(req, res);
    if (!authUser) return;
    res.json(BuildEngine.detectCapabilities());
  });

  app.get('/api/users/:id', (req, res) => {
    const authUser = resolveAuthorizedUser(req, res);
    if (!authUser) return;
    if (authUser.role !== 'OWNER' && authUser.id !== req.params.id) {
      return res.status(403).json({ error: 'Forbidden: cannot inspect another user profile' });
    }
    const user = store.getUser(req.params.id);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }
    res.json(user);
  });

  app.get('/api/quotas', (req, res) => {
    const authUser = resolveAuthorizedUser(req, res);
    if (!authUser) return;
    res.json(store.quotas);
  });

  // Projects Management
  app.get('/api/projects', (req, res) => {
    const user = resolveAuthorizedUser(req, res);
    if (!user) return;

    const allProjects = Array.from(store.projects.values());
    if (user.role === 'OWNER') {
      return res.json(allProjects);
    }
    res.json(allProjects.filter((p) => p.ownerId === user.id));
  });

  app.post('/api/projects', (req, res) => {
    const user = resolveAuthorizedUser(req, res);
    if (!user) return;

    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
    const description = typeof req.body?.description === 'string' ? req.body.description.trim() : '';
    const platform = req.body?.platform === 'WEBSITE' ? 'WEBSITE' : 'ANDROID';
    if (!title || !description) {
      return res.status(400).json({ error: 'title and description are required' });
    }

    if (user.role === 'REGULAR_CLIENT') {
      const isAndroid = platform === 'ANDROID';
      if (isAndroid && user.freeTrialUsed.androidApp) {
        return res.status(403).json({ error: 'لقد استنفدت التجربة المجانية لتطبيقات Android. تواصل مع المالك للترقية.' });
      }
      if (!isAndroid && user.freeTrialUsed.website) {
        return res.status(403).json({ error: 'لقد استنفدت التجربة المجانية لمواقع الويب. تواصل مع المالك للترقية.' });
      }
    }

    const projectId = 'proj_' + Date.now();
    const now = new Date().toISOString();
    const newProject: Project = {
      id: projectId,
      title,
      description,
      platform: platform as PlatformType,
      ownerId: user.id,
      assignedToRole: user.role,
      quote:
        user.role === 'VIP_CLIENT'
          ? {
              amountUsd: platform === 'ANDROID' ? 150 : 80,
              approved: false,
              featuresSummary: 'تطوير مخصص مع توليد ملفات مصدرية حقيقية وفحصها قبل الإرسال لبيئة البناء المعزولة.',
            }
          : {
              amountUsd: 0,
              approved: true,
              featuresSummary: 'نسخة تجريبية مجانية (Self-Hosted / Zero-Cost Mode).',
            },
      versions: [],
      createdAt: now,
      updatedAt: now,
    };

    store.projects.set(projectId, newProject);

    const initialGreeting =
      user.role === 'REGULAR_CLIENT'
        ? `مرحباً بك يا ${user.name}! استلمت فكرتك "${title}". كمشترك في التجربة المجانية، تتم مراجعة المشروع مع المالك، وسيعمل بَنْجَر على إعداد المواصفات وتوليد ملفات المصدر الحقيقية.`
        : `مرحباً بك يا ${user.name}! أنا بَنْجَر (BANJAR). أنا جاهز لتحليل متطلبات "${title}" والبدء بمرحلة المشاورة الفنية قبل صياغة PRD وتوليد ملفات المصدر.`;

    store.messages.set(projectId, [
      {
        id: 'msg_' + Date.now(),
        projectId,
        sender: user.role === 'REGULAR_CLIENT' ? 'OWNER' : 'BANJAR',
        text: initialGreeting,
        timestamp: now,
      },
    ]);
    store.save();

    res.status(201).json(newProject);
  });

  // Chat History & Messaging
  app.get('/api/projects/:projectId/messages', (req, res) => {
    const user = resolveAuthorizedUser(req, res);
    if (!user) return;
    const project = store.getProject(req.params.projectId);
    if (!project) {
      return res.status(404).json({ error: 'Project not found' });
    }
    if (!canAccessProject(user, project)) {
      return res.status(403).json({ error: 'Forbidden: access denied for this project' });
    }
    res.json(store.messages.get(req.params.projectId) || []);
  });

  app.post('/api/projects/:projectId/messages', (req, res) => {
    const user = resolveAuthorizedUser(req, res);
    if (!user) return;
    const { projectId } = req.params;
    const project = store.getProject(projectId);
    if (!project) {
      return res.status(404).json({ error: 'Project not found' });
    }
    if (!canAccessProject(user, project)) {
      return res.status(403).json({ error: 'Forbidden: access denied for this project' });
    }
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!text) {
      return res.status(400).json({ error: 'Message text is required' });
    }
    const sender = user.role === 'OWNER' ? 'OWNER' : 'USER';

    const list = store.messages.get(projectId) || [];
    const newMsg: ChatMessage = {
      id: 'msg_' + Date.now(),
      projectId,
      sender,
      text,
      timestamp: new Date().toISOString(),
    };
    list.push(newMsg);
    store.messages.set(projectId, list);
    store.save();

    res.status(201).json(newMsg);
  });

  // Banjar Consultation Stage
  app.post('/api/agent/start-consultation', async (req, res) => {
    const user = resolveAuthorizedUser(req, res);
    if (!user) return;
    const { projectId, idea, platform } = req.body;
    const project = store.getProject(projectId);
    if (!project) {
      return res.status(404).json({ error: 'Project not found' });
    }
    if (!canAccessProject(user, project)) {
      return res.status(403).json({ error: 'Forbidden: access denied for this project' });
    }

    try {
      const result = await BanjarAgent.generateConsultationQuestions(
        idea || project.description,
        platform || project.platform
      );

      const jobId = 'job_' + Date.now();
      const now = new Date().toISOString();
      const job: ProjectJob = {
        id: jobId,
        projectId,
        userId: project.ownerId,
        userRole: project.assignedToRole,
        status: 'CONSULTATION',
        progressPercent: 15,
        currentStepMessage: 'مرحلة المشاورة الفنية: في انتظار إجابات العميل',
        estimatedSecondsRemaining: 0,
        survivesDisconnection: true,
        checkpoints: [
          {
            timestamp: now,
            step: 'CONSULTATION',
            savedState: `تم توليد ${result.questions.length} أسئلة مشاورة فنية (المصدر: ${result.origin}/${result.model})`,
          },
        ],
        consultation: {
          completed: false,
          questions: result.questions,
        },
        files: [],
        createdAt: now,
        updatedAt: now,
      };

      store.jobs.set(jobId, job);
      project.currentJobId = jobId;
      project.updatedAt = now;

      const messages = store.messages.get(projectId) || [];
      messages.push({
        id: 'msg_consult_' + Date.now(),
        projectId,
        sender: 'BANJAR',
        text: 'قبل أن أبدأ بتوليد الملفات المصدرية، جمعت لك أهم الأسئلة الاستشارية لضمان مطابقة التصميم والمعمارية لمتطلباتك:',
        timestamp: now,
        metadata: {
          type: 'CONSULTATION_CARD',
          data: {
            jobId,
            questions: result.questions,
            origin: result.origin,
            model: result.model,
          },
        },
      });
      store.messages.set(projectId, messages);
      store.save();

      res.json({ jobId, questions: result.questions, origin: result.origin, model: result.model });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Consultation failed' });
    }
  });

  // Submit Consultation & Generate PRD Spec
  app.post('/api/agent/submit-consultation', async (req, res) => {
    const user = resolveAuthorizedUser(req, res);
    if (!user) return;
    const { jobId, answers } = req.body;
    const job = store.getJob(jobId);
    if (!job) {
      return res.status(404).json({ error: 'Job not found' });
    }

    const project = store.getProject(job.projectId);
    if (!project) {
      return res.status(404).json({ error: 'Project not found' });
    }
    if (!canAccessProject(user, project)) {
      return res.status(403).json({ error: 'Forbidden: access denied for this project' });
    }

    const safeAnswers: Record<string, string> = {};
    if (answers && typeof answers === 'object') {
      for (const [k, v] of Object.entries(answers)) {
        if (typeof v === 'string') {
          safeAnswers[k] = v.slice(0, 500);
        }
      }
    }

    job.consultation.completed = true;
    job.consultation.answers = safeAnswers;
    job.consultation.questions = job.consultation.questions.map((q) => ({
      ...q,
      selectedOption: safeAnswers[q.id] || q.selectedOption,
    }));
    job.status = 'SPEC_DRAFTED';
    job.progressPercent = 25;
    job.currentStepMessage = 'تمت صياغة وثيقة المواصفات الفنية (PRD) وهي بانتظار اعتمادك.';

    const spec = await BanjarAgent.generateSpec(project.description, project.platform, safeAnswers);
    job.spec = spec;
    job.updatedAt = new Date().toISOString();
    job.checkpoints.push({
      timestamp: job.updatedAt,
      step: 'SPEC_DRAFTED',
      savedState: `تمت صياغة PRD (${spec.appName}) — المصدر: ${spec.generationOrigin || 'fallback'}`,
    });

    const messages = store.messages.get(project.id) || [];
    messages.push({
      id: 'msg_spec_' + Date.now(),
      projectId: project.id,
      sender: 'BANJAR',
      text: 'بناءً على مشاوراتنا، أعددت وثيقة المواصفات الفنية (PRD). بعد اعتمادك سأبدأ فوراً بتوليد ملفات المشروع المصدرية الحقيقية وحفظها والتحقق منها.',
      timestamp: job.updatedAt,
      metadata: {
        type: 'PRD_APPROVAL_CARD',
        data: {
          jobId,
          spec,
        },
      },
    });
    store.messages.set(project.id, messages);
    store.save();

    res.json({ jobId, spec });
  });

  // Approve PRD & Run Real Autonomous Code Generation
  app.post('/api/agent/approve-spec-and-build', (req, res) => {
    const user = resolveAuthorizedUser(req, res);
    if (!user) return;
    const { jobId } = req.body;
    const job = store.getJob(jobId);
    if (!job || !job.spec) {
      return res.status(404).json({ error: 'Job or PRD spec not found' });
    }
    const project = store.getProject(job.projectId);
    if (!project || !canAccessProject(user, project)) {
      return res.status(403).json({ error: 'Forbidden: access denied for this project' });
    }

    const now = new Date().toISOString();
    job.status = 'SPEC_APPROVED';
    job.progressPercent = 30;
    job.currentStepMessage = 'تم اعتماد المواصفات! جارٍ تشغيل مولد الكود الحقيقي...';
    job.updatedAt = now;
    job.checkpoints.push({
      timestamp: now,
      step: 'SPEC_APPROVED',
      savedState: 'اعتمد العميل وثيقة المواصفات رسمياً',
    });

    const messages = store.messages.get(job.projectId) || [];
    messages.push({
      id: 'msg_start_' + Date.now(),
      projectId: job.projectId,
      sender: 'BANJAR',
      text: 'تم اعتماد المواصفات بنجاح. سأبدأ الآن توليد ملفات المشروع المصدرية الحقيقية وحفظها في مساحة عمل معزولة ثم إجراء التحقق الثابت منها. لن تُعلن حالة البناء أو الإكمال إلا عند تنفيذ بناء حقيقي.',
      timestamp: now,
    });
    store.messages.set(job.projectId, messages);
    store.save();

    void BanjarAgent.runAutonomousJob(jobId);

    res.json({ success: true, job });
  });

  // Job Status & Checkpoints Polling
  app.get('/api/agent/jobs/:jobId', (req, res) => {
    const user = resolveAuthorizedUser(req, res);
    if (!user) return;
    const job = store.getJob(req.params.jobId);
    if (!job) {
      return res.status(404).json({ error: 'Job not found' });
    }
    const project = store.getProject(job.projectId);
    if (!project || !canAccessProject(user, project)) {
      return res.status(403).json({ error: 'Forbidden: access denied for this project' });
    }
    res.json(job);
  });

  // Inspect generated files for a job
  app.get('/api/agent/jobs/:jobId/files', (req, res) => {
    const user = resolveAuthorizedUser(req, res);
    if (!user) return;
    const job = store.getJob(req.params.jobId);
    if (!job) {
      return res.status(404).json({ error: 'Job not found' });
    }
    const project = store.getProject(job.projectId);
    if (!project || !canAccessProject(user, project)) {
      return res.status(403).json({ error: 'Forbidden: access denied for this project' });
    }
    res.json({
      jobId: job.id,
      status: job.status,
      generationMeta: job.generationMeta,
      files: job.files,
    });
  });

  // Download real source archive (.tar.gz) verified with SHA-256
  app.get('/api/agent/jobs/:jobId/source-archive', (req, res) => {
    const user = resolveAuthorizedUser(req, res);
    if (!user) return;
    const job = store.getJob(req.params.jobId);
    if (!job) {
      return res.status(404).json({ error: 'Job not found' });
    }
    const project = store.getProject(job.projectId);
    if (!project || !canAccessProject(user, project)) {
      return res.status(403).json({ error: 'Forbidden: access denied for this project' });
    }

    const archive = job.artifacts?.find((a) => a.kind === 'SOURCE_ARCHIVE');
    if (!archive || !fs.existsSync(archive.storagePath)) {
      return res.status(404).json({ error: 'Source archive has not been generated for this job yet' });
    }

    const resolvedArchive = path.resolve(archive.storagePath);
    if (!resolvedArchive.startsWith(path.resolve(store.artifactsRoot) + path.sep)) {
      return res.status(403).json({ error: 'Invalid archive storage path' });
    }

    res.setHeader('Content-Type', 'application/gzip');
    res.setHeader('Content-Disposition', `attachment; filename="${sanitizeIdentifier(job.id)}_source.tar.gz"`);
    res.setHeader('X-Artifact-SHA256', archive.sha256);
    res.setHeader('X-Artifact-Size', String(archive.sizeBytes));
    return res.sendFile(resolvedArchive);
  });

  // Retry a PAUSED or FAILED job
  app.post('/api/agent/jobs/:jobId/retry', (req, res) => {
    const user = resolveAuthorizedUser(req, res);
    if (!user) return;
    const job = store.getJob(req.params.jobId);
    if (!job || !job.spec) {
      return res.status(404).json({ error: 'Job or spec not found' });
    }
    const project = store.getProject(job.projectId);
    if (!project || !canAccessProject(user, project)) {
      return res.status(403).json({ error: 'Forbidden: access denied for this project' });
    }
    if (job.status !== 'FAILED' && job.status !== 'PAUSED') {
      return res.status(409).json({ error: `Job cannot be retried from status "${job.status}"` });
    }

    job.retryCount = (job.retryCount || 0) + 1;
    job.status = 'SPEC_APPROVED';
    job.error = undefined;
    job.currentStepMessage = `إعادة المحاولة رقم ${job.retryCount}...`;
    job.updatedAt = new Date().toISOString();
    job.checkpoints.push({
      timestamp: job.updatedAt,
      step: 'SPEC_APPROVED',
      savedState: `إعادة تشغيل المهمة (محاولة #${job.retryCount})`,
    });
    store.save();

    void BanjarAgent.runAutonomousJob(job.id);
    res.json({ success: true, job });
  });

  // Pause / Resume Job (Owner control)
  app.post('/api/agent/jobs/:jobId/toggle-pause', (req, res) => {
    const user = resolveAuthorizedUser(req, res);
    if (!user) return;
    if (user.role !== 'OWNER') {
      return res.status(403).json({ error: 'Forbidden: only the platform owner can pause or resume jobs' });
    }
    const job = store.getJob(req.params.jobId);
    if (!job) {
      return res.status(404).json({ error: 'Job not found' });
    }

    const now = new Date().toISOString();
    if (job.status === 'PAUSED') {
      job.status = 'SPEC_APPROVED';
      job.currentStepMessage = 'تم استئناف المهمة بواسطة المالك...';
      job.checkpoints.push({
        timestamp: now,
        step: job.status,
        savedState: 'استئناف المهمة بواسطة المالك',
      });
      job.updatedAt = now;
      store.save();
      void BanjarAgent.runAutonomousJob(job.id);
    } else {
      job.status = 'PAUSED';
      job.currentStepMessage = 'تم إيقاف المهمة مؤقتاً بواسطة المالك.';
      job.checkpoints.push({
        timestamp: now,
        step: job.status,
        savedState: 'تغيير الحالة إلى PAUSED بواسطة الإدارة',
      });
      job.updatedAt = now;
      store.save();
    }

    res.json(job);
  });

  // Honest AAB Build Request — queues for isolated build worker instead of faking an AAB file
  app.post('/api/agent/jobs/:jobId/request-aab', (req, res) => {
    const user = resolveAuthorizedUser(req, res);
    if (!user) return;
    const job = store.getJob(req.params.jobId);
    if (!job || !job.spec) {
      return res.status(404).json({ error: 'Job or spec not found' });
    }
    const project = store.getProject(job.projectId);
    if (!project || !canAccessProject(user, project)) {
      return res.status(403).json({ error: 'Forbidden: access denied for this project' });
    }
    if (job.spec.targetPlatform !== 'ANDROID') {
      return res.status(400).json({ error: 'AAB builds are only supported for Android projects' });
    }
    if (job.files.length === 0) {
      return res.status(409).json({ error: 'Generate verified source files before queuing an AAB build' });
    }

    const now = new Date().toISOString();
    job.status = 'BUILD_QUEUED';
    job.currentStepMessage = 'تم إدراج طلب بناء AAB في قائمة انتظار عامل البناء المعزول (لم يُنتَج ملف AAB بعد).';
    job.updatedAt = now;
    job.checkpoints.push({
      timestamp: now,
      step: 'BUILD_QUEUED',
      savedState: 'طلب العميل إنشاء حزمة AAB؛ بانتظار تشغيل GitHub Actions أو عامل Gradle معزول',
    });

    const messages = store.messages.get(job.projectId) || [];
    messages.push({
      id: 'msg_aab_queue_' + Date.now(),
      projectId: job.projectId,
      sender: 'BANJAR',
      text: 'تم استلام طلب إنشاء حزمة AAB ووُضع المشروع في حالة BUILD_QUEUED. لن يظهر رابط تنزيل AAB إلا بعد بناء الحزمة فعلياً والتحقق من بصمتها SHA-256.',
      timestamp: now,
    });
    store.messages.set(job.projectId, messages);
    store.save();

    res.status(202).json({
      queued: true,
      status: job.status,
      message: job.currentStepMessage,
      sourceArchiveUrl: job.sourceArchiveUrl,
    });
  });

  // Isolated CI / Self-Hosted Build Worker Callback (authenticated via MOTAWERI_BUILD_WORKER_TOKEN)
  app.post('/api/agent/jobs/:jobId/report-build', (req, res) => {
    if (!resolveWorkerAuth(req, res)) return;
    const job = store.getJob(req.params.jobId);
    if (!job) {
      return res.status(404).json({ error: 'Job not found' });
    }

    const allowedStatuses = new Set<JobStatus>(['BUILDING', 'TESTING', 'COMPLETED', 'FAILED']);
    const incomingStatus = String(req.body?.status || '') as JobStatus;
    if (!allowedStatuses.has(incomingStatus)) {
      return res.status(400).json({ error: 'Invalid build worker status' });
    }

    const sha256 = typeof req.body?.sha256 === 'string' ? req.body.sha256.trim() : '';
    if (incomingStatus === 'COMPLETED') {
      const hasRealSha = /^[a-f0-9]{64}$/i.test(sha256);
      const hasArtifactUrl = Boolean(req.body?.apkDownloadUrl || req.body?.aabDownloadUrl || req.body?.previewUrl);
      if (!hasRealSha || !hasArtifactUrl || req.body?.testReport?.passed !== true) {
        return res.status(400).json({
          error: 'COMPLETED status requires verified 64-char SHA-256, real artifact URL, and passing testReport',
        });
      }
      job.apkDownloadUrl = typeof req.body.apkDownloadUrl === 'string' ? req.body.apkDownloadUrl : job.apkDownloadUrl;
      job.aabDownloadUrl = typeof req.body.aabDownloadUrl === 'string' ? req.body.aabDownloadUrl : job.aabDownloadUrl;
      job.previewUrl = typeof req.body.previewUrl === 'string' ? req.body.previewUrl : job.previewUrl;
      job.testReport = req.body.testReport;
      job.progressPercent = 100;
    } else if (incomingStatus === 'BUILDING') {
      job.progressPercent = 85;
    } else if (incomingStatus === 'TESTING') {
      job.progressPercent = 92;
    } else if (incomingStatus === 'FAILED') {
      job.error = typeof req.body?.error === 'string' ? req.body.error : 'Build worker reported failure';
    }

    const buildMinutes = Number(req.body?.buildMinutes || 0);
    if (Number.isFinite(buildMinutes) && buildMinutes > 0) {
      store.recordGitHubMinutes(buildMinutes);
    }

    job.status = incomingStatus;
    job.ciRunId = typeof req.body?.ciRunId === 'string' ? req.body.ciRunId : job.ciRunId;
    job.ciRunUrl = typeof req.body?.ciRunUrl === 'string' ? req.body.ciRunUrl : job.ciRunUrl;
    job.currentStepMessage =
      typeof req.body?.message === 'string' && req.body.message.trim()
        ? req.body.message.trim()
        : `تحديث عامل البناء المعزول: ${incomingStatus}`;
    job.updatedAt = new Date().toISOString();
    job.checkpoints.push({
      timestamp: job.updatedAt,
      step: incomingStatus,
      savedState: job.currentStepMessage,
    });
    store.save();

    res.json({ success: true, job });
  });

  // Approve Quote (For VIP Clients)
  app.post('/api/projects/:projectId/approve-quote', (req, res) => {
    const user = resolveAuthorizedUser(req, res);
    if (!user) return;
    const project = store.getProject(req.params.projectId);
    if (!project || !project.quote) {
      return res.status(404).json({ error: 'Project or quote not found' });
    }
    if (!canAccessProject(user, project)) {
      return res.status(403).json({ error: 'Forbidden: access denied for this project' });
    }

    project.quote.approved = true;
    project.updatedAt = new Date().toISOString();
    const messages = store.messages.get(project.id) || [];
    messages.push({
      id: 'msg_quote_ok_' + Date.now(),
      projectId: project.id,
      sender: 'USER',
      text: `وافقت على عرض السعر ($${project.quote.amountUsd}). دعنا نبدأ مرحلة المشاورة وتحديد المواصفات!`,
      timestamp: project.updatedAt,
    });
    store.messages.set(project.id, messages);
    store.save();

    res.json(project);
  });

  // Ensure unmatched /api/* and /downloads/* routes always return JSON instead of SPA HTML
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API route not found' });
  });

  app.use('/downloads', (_req, res) => {
    res.status(404).json({ error: 'No built APK/AAB artifact exists yet. Build must execute in an isolated build worker or GitHub Actions.' });
  });

  app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (req.path.startsWith('/api') || req.path === '/health' || req.path.startsWith('/downloads')) {
      return res.status(500).json({ error: 'Internal server error' });
    }
    return next(err);
  });

  // Vite Frontend Middleware / Static Serve
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    if (fs.existsSync(path.join(distPath, 'index.html'))) {
      app.use(express.static(distPath));
      app.get('*', (req, res, next) => {
        if (req.path.startsWith('/api') || req.path === '/health' || req.path.startsWith('/downloads')) {
          return next();
        }
        return res.sendFile(path.resolve(distPath, 'index.html'));
      });
    } else {
      app.get('/', (_req, res) => {
        res.json(buildHealthPayload());
      });
    }
  }

  const portNum = Number(PORT) || 3000;
  app.listen(portNum, '0.0.0.0', () => {
    console.log(`[MOTAWERI] Self-hosted server running on port ${portNum}`);
  });
}

startServer();
