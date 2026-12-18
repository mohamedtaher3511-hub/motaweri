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
import { Project, ProjectJob, ChatMessage, UserAccount, PlatformType } from './src/server/types.ts';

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

function canAccessProject(user: UserAccount, project: Project): boolean {
  return user.role === 'OWNER' || project.ownerId === user.id;
}

function buildHealthPayload() {
  return {
    status: 'OK',
    platform: 'مُطوّري | MOTAWERI',
    agent: 'بَنْجَر | BANJAR',
    version: '2.1.0-api',
    model: 'gemini-2.5-flash',
    hasApiKey: !!process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY',
    authMode: 'bearer-hmac',
    serverTime: new Date().toISOString(),
  };
}

async function startServer() {
  const app = express();
  const PORT = process.env.PORT || 3000;

  app.set('trust proxy', 1);
  app.use(express.json({ limit: '1mb' }));

  // Return JSON 400 on malformed JSON request bodies
  app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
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

  // Workspace account directory (no private emails or credentials exposed publicly)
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

  // 4. Projects Management
  app.get('/api/projects', (req, res) => {
    const user = resolveAuthorizedUser(req, res);
    if (!user) return;

    const allProjects = Array.from(store.projects.values());
    if (user.role === 'OWNER') {
      return res.json(allProjects);
    }
    const userProjects = allProjects.filter(p => p.ownerId === user.id);
    res.json(userProjects);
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
    const newProject: Project = {
      id: projectId,
      title,
      description,
      platform: platform as PlatformType,
      ownerId: user.id,
      assignedToRole: user.role,
      quote: user.role === 'VIP_CLIENT' ? {
        amountUsd: platform === 'ANDROID' ? 150 : 80,
        approved: false,
        featuresSummary: 'تطوير مخصص وشامل مع دعم مباشر من بنجر ومراجعات مفتوحة.',
      } : {
        amountUsd: 0,
        approved: true,
        featuresSummary: 'نسخة تجريبية مجانية (Zero-Cost Trial).',
      },
      versions: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    store.projects.set(projectId, newProject);

    const initialGreeting = user.role === 'REGULAR_CLIENT'
      ? `مرحباً بك يا ${user.name}! استلمت فكرتك "${title}". كمشترك في التجربة المجانية، يتم توجيه ومراجعة مشروعك مع المالك، وسيقوم بنجر بتنفيذ العمل بأعلى معايير الجودة.`
      : `مرحباً بك يا ${user.name}! أنا بَنْجَر (BANJAR)، وكيلك البرمجي المستقل. أنا جاهز لتحليل متطلبات "${title}" والبدء فوراً بمرحلة المشاورة الفنية قبل كتابة أي كود.`;

    store.messages.set(projectId, [
      {
        id: 'msg_' + Date.now(),
        projectId,
        sender: user.role === 'REGULAR_CLIENT' ? 'OWNER' : 'BANJAR',
        text: initialGreeting,
        timestamp: new Date().toISOString(),
      },
    ]);

    res.status(201).json(newProject);
  });

  // 5. Chat History & Messaging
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
    const list = store.messages.get(req.params.projectId) || [];
    res.json(list);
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

    res.status(201).json(newMsg);
  });

  // 6. Banjar Consultation Stage (Start questions)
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
      const questions = await BanjarAgent.generateConsultationQuestions(idea || project.description, platform || project.platform);

      const jobId = 'job_' + Date.now();
      const job: ProjectJob = {
        id: jobId,
        projectId,
        userId: project.ownerId,
        userRole: project.assignedToRole,
        status: 'CONSULTATION',
        progressPercent: 15,
        currentStepMessage: 'مرحلة المشاورة الفنية: في انتظار إجابة العميل على خيارات التصميم والمعمارية',
        estimatedSecondsRemaining: 30,
        survivesDisconnection: true,
        checkpoints: [
          {
            timestamp: new Date().toISOString(),
            step: 'CONSULTATION',
            savedState: `تم توليد ${questions.length} أسئلة مشاورة فنية قبل البرمجة`,
          },
        ],
        consultation: {
          completed: false,
          questions,
        },
        files: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      store.jobs.set(jobId, job);
      project.currentJobId = jobId;

      const messages = store.messages.get(projectId) || [];
      messages.push({
        id: 'msg_consult_' + Date.now(),
        projectId,
        sender: 'BANJAR',
        text: 'قبل أن أبدأ بكتابة الكود وتأسيس المشروع، جمعت لك أهم الأسئلة الاستشارية لضمان أن التصميم والمعمارية تلائم متطلباتك بدقة:',
        timestamp: new Date().toISOString(),
        metadata: {
          type: 'CONSULTATION_CARD',
          data: {
            jobId,
            questions,
          },
        },
      });
      store.messages.set(projectId, messages);

      res.json({ jobId, questions });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Consultation failed' });
    }
  });

  // 7. Banjar Submit Consultation & Generate PRD Spec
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

    job.consultation.completed = true;
    job.status = 'SPEC_DRAFTED';
    job.progressPercent = 25;
    job.currentStepMessage = 'إعداد وثيقة المواصفات الفنية (PRD) للاعتماد...';

    const spec = await BanjarAgent.generateSpec(project.description, project.platform, answers);
    job.spec = spec;
    job.checkpoints.push({
      timestamp: new Date().toISOString(),
      step: 'SPEC_DRAFTED',
      savedState: `تمت صياغة وثيقة المواصفات (${spec.appName}) وجاهزة للاعتماد`,
    });

    const messages = store.messages.get(project.id) || [];
    messages.push({
      id: 'msg_spec_' + Date.now(),
      projectId: project.id,
      sender: 'BANJAR',
      text: 'بناءً على مشاوراتنا، أعددت وثيقة المواصفات الفنية (PRD) لمراجعتها واعتمادها. بمجرد موافقتك، سأنطلق في العمل المستقل لتجهيز الكود والبناء واختباره.',
      timestamp: new Date().toISOString(),
      metadata: {
        type: 'PRD_APPROVAL_CARD',
        data: {
          jobId,
          spec,
        },
      },
    });
    store.messages.set(project.id, messages);

    res.json({ jobId, spec });
  });

  // 8. Approve PRD & Trigger Autonomous Build
  app.post('/api/agent/approve-spec-and-build', (req, res) => {
    const user = resolveAuthorizedUser(req, res);
    if (!user) return;
    const { jobId } = req.body;
    const job = store.getJob(jobId);
    if (!job) {
      return res.status(404).json({ error: 'Job not found' });
    }
    const project = store.getProject(job.projectId);
    if (!project || !canAccessProject(user, project)) {
      return res.status(403).json({ error: 'Forbidden: access denied for this project' });
    }

    job.status = 'SPEC_APPROVED';
    job.progressPercent = 30;
    job.currentStepMessage = 'تم اعتماد المواصفات! بَنْجَر يبدأ العمل المستقل في السيرفر السحابي...';
    job.checkpoints.push({
      timestamp: new Date().toISOString(),
      step: 'SPEC_APPROVED',
      savedState: 'اعتمد العميل وثيقة المواصفات رسمياً',
    });

    const messages = store.messages.get(job.projectId) || [];
    messages.push({
      id: 'msg_start_' + Date.now(),
      projectId: job.projectId,
      sender: 'BANJAR',
      text: 'تم اعتماد المواصفات بنجاح. سأتولى الآن كتابة الكود والتجميع وبناء الـ APK وإجراء الفحوصات في السيرفر المستقل. يمكنك إغلاق التطبيق أو فصل الإنترنت وسيكتمل العمل تلقائياً.',
      timestamp: new Date().toISOString(),
    });
    store.messages.set(job.projectId, messages);

    BanjarAgent.runAutonomousJob(jobId);

    res.json({ success: true, job });
  });

  // 9. Job Status & Checkpoints Polling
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

  // 10. Pause / Resume Job (Owner control)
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

    if (job.status === 'PAUSED') {
      job.status = 'GENERATING_CODE';
      job.currentStepMessage = 'تم استئناف المهمة بواسطة المالك...';
      BanjarAgent.runAutonomousJob(job.id);
    } else {
      job.status = 'PAUSED';
      job.currentStepMessage = 'تم إيقاف المهمة مؤقتاً بواسطة المالك.';
    }

    job.checkpoints.push({
      timestamp: new Date().toISOString(),
      step: job.status,
      savedState: `تغيير الحالة إلى ${job.status} بواسطة الإدارة`,
    });

    res.json(job);
  });

  // 11. Request AAB Build (for Android)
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

    const aabReport = BuildEngine.runVerification(job.spec.appName, 'ANDROID', true);
    job.aabDownloadUrl = `/downloads/${job.id}_release.aab`;
    store.recordGitHubMinutes(3);

    const messages = store.messages.get(job.projectId) || [];
    messages.push({
      id: 'msg_aab_' + Date.now(),
      projectId: job.projectId,
      sender: 'BANJAR',
      text: `تم إنشاء حزمة Android App Bundle (AAB) بنجاح بحجم ${aabReport.apkSizeMb}MB وموقعة بشهادة الإنتاج. يمكنك الآن تحميلها ورفعها مباشرة إلى Google Play Console.`,
      timestamp: new Date().toISOString(),
      metadata: {
        type: 'DELIVERY_CARD',
        data: {
          jobId: job.id,
          appName: job.spec.appName,
          platform: 'ANDROID',
          apkSizeMb: aabReport.apkSizeMb,
          sha256: aabReport.sha256,
          apkUrl: job.apkDownloadUrl,
          aabUrl: job.aabDownloadUrl,
          aabReady: true,
          testReport: aabReport,
        },
      },
    });
    store.messages.set(job.projectId, messages);

    res.json({ success: true, aabUrl: job.aabDownloadUrl, report: aabReport });
  });

  // 12. Approve Quote (For VIP Clients)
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
    const messages = store.messages.get(project.id) || [];
    messages.push({
      id: 'msg_quote_ok_' + Date.now(),
      projectId: project.id,
      sender: 'USER',
      text: `وافقت على عرض السعر ($${project.quote.amountUsd}). دعنا نبدأ مرحلة المشاورة وتحديد المواصفات!`,
      timestamp: new Date().toISOString(),
    });
    store.messages.set(project.id, messages);

    res.json(project);
  });

  // Ensure unmatched /api/* and /downloads/* routes always return JSON instead of SPA HTML
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API route not found' });
  });

  app.use('/downloads', (_req, res) => {
    res.status(404).json({ error: 'Build artifact not generated yet; build via GitHub Actions' });
  });

  // JSON error fallback for API/health routes
  app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (req.path.startsWith('/api') || req.path === '/health' || req.path.startsWith('/downloads')) {
      return res.status(500).json({ error: 'Internal server error' });
    }
    return next(err);
  });

  // -------------------------------------------------------------
  // Vite Frontend Middleware / Static Serve
  // -------------------------------------------------------------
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
    console.log(`[MOTAWERI] Server running on port ${portNum}`);
  });
}

startServer();
