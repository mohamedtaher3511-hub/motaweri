import express from 'express';
import crypto from 'crypto';
import { gzipSync } from 'node:zlib';
import fs from 'fs';
import path from 'path';
import { Store, store as defaultStore } from './store.ts';
import { BanjarAgent } from './agent.ts';
import { BuildEngine } from './buildEngine.ts';
import { createConfiguredAiProvider } from './aiProvider.ts';
import { assertProductionSecrets, resolveRequiredSigningKey, sanitizeIdentifier, sha256Hex } from './security.ts';
import {
  generateWorkerCredentials,
  redactSecrets,
  sanitizeArtifactFilename,
  sanitizePublicWorker,
  signSourceDownloadToken,
  verifyAndroidArtifactSignatureOnServer,
  verifyHashConstantTime,
  verifySourceDownloadToken,
  verifyUploadedArtifactContent,
} from './workerAuth.ts';
import {
  ArtifactKind,
  ArtifactRecord,
  ChatMessage,
  JobStatus,
  PlatformType,
  Project,
  ProjectJob,
  ProjectSpec,
  TestResultReport,
  UserAccount,
  WorkerCapabilities,
  WorkerRecord,
} from './types.ts';
import {
  authenticateSupabaseToken,
  createSupabaseMessage,
  createSupabaseBanjarMessage,
  createSupabaseArtifactSignedUrl,
  getSupabaseProjectSpec,
  saveSupabaseProjectSpec,
  approveSupabaseProjectSpec,
  createSupabaseProject,
  enqueueSupabaseBuild,
  listSupabaseMessages,
  listSupabaseProjectJobs,
  listSupabaseProjectArtifacts,
  setSupabaseJobQueueState,
  setSupabaseProjectQuote,
  listSupabaseProjects,
  SupabaseGatewayError,
  SupabaseIdentity,
  SupabaseMessageRow,
  SupabaseProjectRow,
} from './supabaseGateway.ts';


function createSourceTarGzip(files: Array<{ path: string; content: string }>): Buffer {
  if (!Array.isArray(files) || files.length === 0 || files.length > 500) {
    throw new Error('Generated source file count is outside the allowed range');
  }
  const chunks: Buffer[] = [];
  const writeText = (target: Buffer, offset: number, length: number, value: string) => {
    target.write(value.slice(0, length), offset, length, 'utf8');
  };
  const octal = (value: number, width: number) => {
    const encoded = value.toString(8).padStart(width - 1, '0');
    if (encoded.length >= width) throw new Error('Generated source archive entry is too large');
    return `${encoded}\0`;
  };

  for (const file of files) {
    const normalized = String(file.path || '').replace(/\\/g, '/');
    if (!normalized || normalized.startsWith('/') || normalized.split('/').some((part) =>
      !part || part === '.' || part === '..' || part.includes('\0')
    )) {
      throw new Error('BANJAR generated an unsafe source path');
    }
    const name = normalized.split('/').pop() || '';
    const prefix = normalized.slice(0, normalized.length - name.length - (normalized.includes('/') ? 1 : 0));
    if (Buffer.byteLength(name) > 100 || Buffer.byteLength(prefix) > 155) {
      throw new Error('Generated source path exceeds the archive format limit');
    }
    const body = Buffer.from(String(file.content ?? ''), 'utf8');
    const header = Buffer.alloc(512, 0);
    writeText(header, 0, 100, name);
    writeText(header, 100, 8, octal(0o644, 8));
    writeText(header, 108, 8, octal(0, 8));
    writeText(header, 116, 8, octal(0, 8));
    writeText(header, 124, 12, octal(body.length, 12));
    writeText(header, 136, 12, octal(Math.floor(Date.now() / 1000), 12));
    header.fill(0x20, 148, 156);
    header[156] = 0x30;
    writeText(header, 257, 6, 'ustar\0');
    writeText(header, 263, 2, '00');
    writeText(header, 345, 155, prefix);
    const checksum = header.reduce((sum, byte) => sum + byte, 0);
    writeText(header, 148, 8, `${checksum.toString(8).padStart(6, '0')}\0 `);
    chunks.push(header, body);
    const remainder = body.length % 512;
    if (remainder) chunks.push(Buffer.alloc(512 - remainder, 0));
  }
  chunks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(chunks), { level: 9 });
}

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const SESSION_SIGNING_KEY = resolveRequiredSigningKey('SESSION_SECRET', 'session-token');

const ARTIFACT_SLUG_TO_KIND: Record<string, { kind: ArtifactKind; mime: string }> = {
  apk: { kind: 'APK', mime: 'application/vnd.android.package-archive' },
  aab: { kind: 'AAB', mime: 'application/octet-stream' },
  'website-dist': { kind: 'WEBSITE_DIST', mime: 'application/gzip' },
  'build-report': { kind: 'BUILD_REPORT', mime: 'application/json' },
  source: { kind: 'SOURCE_ARCHIVE', mime: 'application/gzip' },
};

const ARTIFACT_KIND_TO_SLUG: Record<ArtifactKind, string> = {
  APK: 'apk',
  AAB: 'aab',
  WEBSITE_DIST: 'website-dist',
  BUILD_REPORT: 'build-report',
  SOURCE_ARCHIVE: 'source',
};

const MAX_WORKER_LOGS = 500;
const MAX_CALLBACK_IDS = 200;

interface TokenPayload {
  sub: string;
  role: string;
  iat: number;
  exp: number;
}

export function signSessionToken(user: UserAccount): string {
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

function canAccessProject(user: UserAccount, project: Project): boolean {
  return user.role === 'OWNER' || project.ownerId === user.id;
}

function normalizeCapabilities(input: any): WorkerCapabilities {
  const dockerAvailable = Boolean(input?.dockerAvailable);
  const androidImageAvailable = Boolean(input?.androidImageAvailable);
  const websiteImageAvailable = Boolean(input?.websiteImageAvailable);
  const requestedPlatforms = Array.isArray(input?.supportedPlatforms)
    ? input.supportedPlatforms.filter((p: any): p is PlatformType => p === 'ANDROID' || p === 'WEBSITE')
    : [];
  const supportedPlatforms: PlatformType[] = requestedPlatforms.length > 0
    ? requestedPlatforms
    : [
        ...(androidImageAvailable ? (['ANDROID'] as PlatformType[]) : []),
        ...(websiteImageAvailable ? (['WEBSITE'] as PlatformType[]) : []),
      ];

  return {
    dockerAvailable,
    androidImageAvailable,
    websiteImageAvailable,
    supportedPlatforms,
    hostOs: typeof input?.hostOs === 'string' ? input.hostOs.slice(0, 64) : undefined,
    hostArch: typeof input?.hostArch === 'string' ? input.hostArch.slice(0, 32) : undefined,
    note: typeof input?.note === 'string' ? input.note.slice(0, 240) : undefined,
  };
}

function eligiblePlatformsForWorker(worker: WorkerRecord, requested?: any): PlatformType[] {
  if (!worker.capabilities.dockerAvailable) return [];
  const base = new Set<PlatformType>();
  if (worker.capabilities.supportedPlatforms.includes('ANDROID') && worker.capabilities.androidImageAvailable) {
    base.add('ANDROID');
  }
  if (worker.capabilities.supportedPlatforms.includes('WEBSITE') && worker.capabilities.websiteImageAvailable) {
    base.add('WEBSITE');
  }
  if (Array.isArray(requested) && requested.length > 0) {
    return requested.filter((p: any): p is PlatformType => (p === 'ANDROID' || p === 'WEBSITE') && base.has(p));
  }
  return Array.from(base);
}

function appendBoundedLogs(job: ProjectJob, lines: unknown) {
  if (!Array.isArray(lines) || lines.length === 0) return;
  const cleaned = lines
    .filter((l): l is string => typeof l === 'string' && l.trim().length > 0)
    .map((l) => redactSecrets(l).slice(0, 1000));
  if (cleaned.length === 0) return;
  job.workerLogs = [...(job.workerLogs || []), ...cleaned].slice(-MAX_WORKER_LOGS);
}

function isLocalArtifactPath(jobId: string, url: unknown): boolean {
  if (url === undefined || url === null || url === '') return true;
  if (typeof url !== 'string') return false;
  return url.startsWith(`/api/agent/jobs/${jobId}/artifacts/`);
}

function resolveContainedFile(rootDir: string, storagePath: string): string | null {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(storagePath);
  if (!resolvedTarget.startsWith(resolvedRoot + path.sep)) {
    return null;
  }
  if (!fs.existsSync(resolvedTarget) || !fs.statSync(resolvedTarget).isFile()) {
    return null;
  }
  return resolvedTarget;
}

export interface MotaweriAppOptions {
  store?: Store;
  workerBootstrapToken?: string;
}

export function createMotaweriApp(options: MotaweriAppOptions = {}): express.Express {
  assertProductionSecrets();
  const appStore = options.store || defaultStore;
  const getBootstrapWorkerToken = () =>
    (options.workerBootstrapToken !== undefined
      ? options.workerBootstrapToken
      : process.env.MOTAWERI_BUILD_WORKER_TOKEN || ''
    ).trim();

  const app = express();
  app.set('trust proxy', 1);

  // Scoped raw binary upload route MUST be mounted before express.json() or use its own parser
  const jsonParser = express.json({ limit: '1mb' });
  const artifactRawParser = express.raw({
    type: ['application/octet-stream', 'application/gzip', 'application/zip', 'application/json'],
    limit: '200mb',
  });

  app.use((req, res, next) => {
    if (req.method === 'POST' && /^\/api\/worker\/jobs\/[^/]+\/artifacts\/?$/.test(req.path)) {
      return next();
    }
    return jsonParser(req, res, next);
  });

  // Return JSON 400 on malformed JSON request bodies
  app.use((err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (err instanceof SyntaxError && 'body' in err) {
      return res.status(400).json({ error: 'Invalid JSON request payload' });
    }
    return next(err);
  });

  function resolveAuthorizedUser(req: express.Request, res: express.Response): UserAccount | null {
    const authHeader = req.header('authorization') || '';
    if (!authHeader.startsWith('Bearer ')) {
      res.status(401).json({ error: 'Unauthorized: Bearer session token is required' });
      return null;
    }
    const token = authHeader.slice(7).trim();
    if (token.startsWith('mwk_')) {
      res.status(401).json({ error: 'Unauthorized: worker tokens cannot access user endpoints' });
      return null;
    }
    const payload = verifySessionToken(token);
    if (!payload) {
      res.status(401).json({ error: 'Unauthorized: invalid or expired session token' });
      return null;
    }
    const user = appStore.getUser(payload.sub);
    if (!user) {
      res.status(401).json({ error: 'Unauthorized: unknown user session' });
      return null;
    }
    return user;
  }

  function resolveOwner(req: express.Request, res: express.Response): UserAccount | null {
    const user = resolveAuthorizedUser(req, res);
    if (!user) return null;
    if (user.role !== 'OWNER') {
      res.status(403).json({ error: 'Forbidden: owner privileges required' });
      return null;
    }
    return user;
  }

  function resolveAuthorizedWorker(req: express.Request, res: express.Response): WorkerRecord | null {
    const authHeader = req.header('authorization') || '';
    if (!authHeader.startsWith('Bearer ')) {
      res.status(401).json({ error: 'Unauthorized: worker Bearer token required' });
      return null;
    }
    const provided = authHeader.slice(7).trim();
    if (!provided) {
      res.status(401).json({ error: 'Unauthorized: empty worker token' });
      return null;
    }

    // 1. Registered worker token (mwk_<workerId>.<secret>)
    if (provided.startsWith('mwk_')) {
      const dotIdx = provided.indexOf('.');
      const workerId = dotIdx > 4 ? provided.slice(4, dotIdx) : '';
      const candidate = workerId ? appStore.getWorker(workerId) : undefined;
      if (candidate && verifyHashConstantTime(provided, candidate.tokenHash)) {
        if (candidate.revoked) {
          res.status(403).json({ error: 'Forbidden: worker token has been revoked' });
          return null;
        }
        return candidate;
      }
      // Fallback scan (constant-time per entry) in case worker id prefix changed
      for (const w of appStore.workers.values()) {
        if (verifyHashConstantTime(provided, w.tokenHash)) {
          if (w.revoked) {
            res.status(403).json({ error: 'Forbidden: worker token has been revoked' });
            return null;
          }
          return w;
        }
      }
      res.status(403).json({ error: 'Forbidden: invalid worker token' });
      return null;
    }

    // 2. Optional env-configured bootstrap worker token (never accepts user JWT/HMAC session tokens)
    const bootstrapToken = getBootstrapWorkerToken();
    if (bootstrapToken && safeCompareSecret(provided, bootstrapToken)) {
      const bootstrapId = 'wrk_env_bootstrap';
      let record = appStore.getWorker(bootstrapId);
      if (!record) {
        const now = new Date().toISOString();
        record = {
          id: bootstrapId,
          name: 'Self-Hosted Bootstrap Worker',
          tokenHash: sha256Hex(bootstrapToken),
          tokenPrefix: 'env:bootstrap...',
          status: 'OFFLINE',
          capabilities: {
            dockerAvailable: false,
            androidImageAvailable: false,
            websiteImageAvailable: false,
            supportedPlatforms: [],
            note: 'Awaiting first heartbeat from worker process',
          },
          revoked: false,
          createdAt: now,
          updatedAt: now,
        };
        appStore.workers.set(bootstrapId, record);
        appStore.save();
      }
      if (record.revoked) {
        res.status(403).json({ error: 'Forbidden: bootstrap worker has been revoked' });
        return null;
      }
      return record;
    }

    res.status(403).json({ error: 'Forbidden: invalid worker token' });
    return null;
  }

  function validateWorkerLeaseAndCallback(
    req: express.Request,
    res: express.Response,
    worker: WorkerRecord,
    jobId: string,
    opts?: { allowTerminalRead?: boolean; skipCallbackRecord?: boolean }
  ): ProjectJob | null {
    appStore.recoverExpiredLeases();
    const job = appStore.getJob(jobId);
    if (!job) {
      res.status(404).json({ error: 'Job not found' });
      return null;
    }
    const leaseId = String(req.header('x-lease-id') || req.body?.leaseId || '').trim();
    if (!job.lease || !leaseId || job.lease.leaseId !== leaseId || job.lease.workerId !== worker.id) {
      res.status(409).json({ error: 'Conflict: invalid, expired, or unauthorized job lease' });
      return null;
    }
    const expMs = new Date(job.lease.expiresAt).getTime();
    if (!Number.isFinite(expMs) || expMs <= Date.now()) {
      res.status(409).json({ error: 'Conflict: job lease has expired' });
      return null;
    }
    if (!opts?.allowTerminalRead && job.status !== 'BUILDING' && job.status !== 'TESTING') {
      res.status(409).json({ error: `Conflict: job status "${job.status}" does not accept worker updates` });
      return null;
    }

    if (!opts?.skipCallbackRecord) {
      const callbackId = String(req.header('x-callback-id') || req.body?.callbackId || '').trim();
      if (callbackId) {
        if (callbackId.length > 128) {
          res.status(400).json({ error: 'callbackId is too long' });
          return null;
        }
        job.processedCallbackIds = job.processedCallbackIds || [];
        if (job.processedCallbackIds.includes(callbackId)) {
          res.status(409).json({ error: 'Duplicate callbackId rejected (replay protection)', duplicate: true });
          return null;
        }
        job.processedCallbackIds.push(callbackId);
        if (job.processedCallbackIds.length > MAX_CALLBACK_IDS) {
          job.processedCallbackIds = job.processedCallbackIds.slice(-MAX_CALLBACK_IDS);
        }
      }
    }

    return job;
  }

  function sendVerifiedArtifact(req: express.Request, res: express.Response, kind: ArtifactKind, mime: string) {
    const user = resolveAuthorizedUser(req, res);
    if (!user) return;
    const job = appStore.getJob(req.params.jobId);
    if (!job) {
      return res.status(404).json({ error: 'Job not found' });
    }
    const project = appStore.getProject(job.projectId);
    if (!project || !canAccessProject(user, project)) {
      return res.status(403).json({ error: 'Forbidden: access denied for this project' });
    }

    const artifact = job.artifacts?.find((a) => a.kind === kind);
    if (!artifact) {
      return res.status(404).json({ error: `Artifact "${kind}" is not available for this job` });
    }

    const resolvedPath = resolveContainedFile(appStore.artifactsRoot, artifact.storagePath);
    if (!resolvedPath) {
      return res.status(404).json({ error: `Verified "${kind}" artifact file is missing on server storage` });
    }

    const safeFileName = sanitizeArtifactFilename(
      artifact.fileName,
      `${sanitizeIdentifier(job.id)}_${kind.toLowerCase()}`
    );
    res.setHeader('Content-Type', mime);
    res.setHeader('Content-Disposition', `attachment; filename="${safeFileName}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Artifact-SHA256', artifact.sha256);
    res.setHeader('X-Artifact-Size', String(artifact.sizeBytes));
    res.setHeader('X-Artifact-Signed', artifact.signed === undefined ? 'unknown' : String(artifact.signed));
    return res.sendFile(resolvedPath);
  }

  function buildHealthPayload() {
    const aiStatus = createConfiguredAiProvider().status;
    const publicWorkers = Array.from(appStore.workers.values()).map(sanitizePublicWorker);
    const jobs = Array.from(appStore.jobs.values());
    return {
      status: 'OK',
      platform: 'مُطوّري | MOTAWERI',
      agent: 'بَنْجَر | BANJAR',
      version: '2.3.1-phase2.1',
      model: aiStatus.model,
      aiProvider: aiStatus.provider,
      aiConfigured: aiStatus.configured,
      isLocalAi: aiStatus.isLocal,
      hasApiKey: !!process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY',
      authMode: 'bearer-hmac',
      persistence: 'self-hosted-file-atomic',
      workerProtocol: 'v2-lease-scoped',
      workersOnline: publicWorkers.filter((w) => w.status === 'ONLINE').length,
      workersUnavailable: publicWorkers.filter((w) => w.status === 'UNAVAILABLE').length,
      queuedJobs: jobs.filter((j) => j.status === 'BUILD_QUEUED').length,
      activeBuilds: jobs.filter((j) => j.status === 'BUILDING' || j.status === 'TESTING').length,
      buildLimits: appStore.buildLimits,
      serverTime: new Date().toISOString(),
    };
  }

  // -------------------------------------------------------------
  // Public Health & Authentication Routes (always JSON)
  // -------------------------------------------------------------

  app.get('/health', (_req, res) => res.json(buildHealthPayload()));
  app.get('/api/health', (_req, res) => res.json(buildHealthPayload()));

  app.get('/api/users', (_req, res) => {
    res.json(Array.from(appStore.users.values()).map(sanitizePublicUser));
  });

  app.post('/api/auth/login', (req, res) => {
    const userId = typeof req.body?.userId === 'string' ? req.body.userId.trim() : '';
    const passcode = typeof req.body?.passcode === 'string' ? req.body.passcode : '';
    if (!userId) {
      return res.status(400).json({ error: 'userId is required' });
    }
    const user = appStore.getUser(userId);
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
  // Dedicated Self-Hosted Build Worker Protocol (/api/worker/*)
  // Separate auth from user sessions; enforces leases, replay guard,
  // short-lived job-scoped source tokens, and artifact verification.
  // -------------------------------------------------------------

  app.get('/api/worker/health', (req, res) => {
    const worker = resolveAuthorizedWorker(req, res);
    if (!worker) return;
    const queuedJobsCount = Array.from(appStore.jobs.values()).filter(
      (j) => j.status === 'BUILD_QUEUED'
    ).length;
    res.json({
      status: 'OK',
      worker: sanitizePublicWorker(worker),
      limits: appStore.buildLimits,
      heartbeatIntervalSeconds: appStore.getHeartbeatIntervalSeconds(),
      queuedJobsCount,
      serverTime: new Date().toISOString(),
    });
  });

  app.post('/api/worker/heartbeat', (req, res) => {
    const worker = resolveAuthorizedWorker(req, res);
    if (!worker) return;

    const now = new Date().toISOString();
    if (req.body?.capabilities) {
      worker.capabilities = normalizeCapabilities(req.body.capabilities);
    }
    if (typeof req.body?.name === 'string' && req.body.name.trim()) {
      worker.name = req.body.name.trim().slice(0, 80);
    }
    worker.lastSeenAt = now;
    worker.updatedAt = now;
    worker.status = worker.capabilities.dockerAvailable ? 'ONLINE' : 'UNAVAILABLE';
    appStore.save();

    res.json({
      ok: true,
      worker: sanitizePublicWorker(worker),
      limits: appStore.buildLimits,
      heartbeatIntervalSeconds: appStore.getHeartbeatIntervalSeconds(),
      serverTime: now,
    });
  });

  /**
   * Dedicated atomic job-lease heartbeat called periodically during long builds.
   * Rejects with 409 if the lease expired, was revoked, or belongs to another worker.
   */
  app.post('/api/worker/jobs/:jobId/heartbeat', (req, res) => {
    const worker = resolveAuthorizedWorker(req, res);
    if (!worker) return;

    const leaseId = String(req.header('x-lease-id') || req.body?.leaseId || '').trim();
    if (!leaseId) {
      return res.status(400).json({ error: 'X-Lease-Id header or leaseId body field is required' });
    }

    const renewed = appStore.renewJobLease(req.params.jobId, worker.id, leaseId);
    if (!renewed.ok || !renewed.job || !renewed.job.lease) {
      return res.status(409).json({
        ok: false,
        leaseLost: true,
        error: renewed.reason || 'Lease renewal rejected',
      });
    }

    const job = renewed.job;
    const statusRaw = typeof req.body?.status === 'string' ? req.body.status : undefined;
    if (statusRaw === 'BUILDING' || statusRaw === 'TESTING') {
      job.status = statusRaw;
    }
    appendBoundedLogs(job, req.body?.logs);
    appStore.save();

    res.json({
      ok: true,
      status: job.status,
      lease: job.lease,
      limits: appStore.buildLimits,
      heartbeatIntervalSeconds: appStore.getHeartbeatIntervalSeconds(),
      serverTime: new Date().toISOString(),
    });
  });

  app.post('/api/worker/claim', (req, res) => {
    const worker = resolveAuthorizedWorker(req, res);
    if (!worker) return;

    const now = new Date().toISOString();
    if (req.body?.capabilities) {
      worker.capabilities = normalizeCapabilities(req.body.capabilities);
    }
    worker.lastSeenAt = now;
    worker.updatedAt = now;

    if (!worker.capabilities.dockerAvailable) {
      worker.status = 'UNAVAILABLE';
      appStore.save();
      return res.status(409).json({
        error: 'Worker unavailable: Docker isolation is required before claiming untrusted build jobs.',
        workerStatus: 'UNAVAILABLE',
      });
    }

    worker.status = 'ONLINE';
    if (worker.activeJobId) {
      const existing = appStore.getJob(worker.activeJobId);
      if (existing && (existing.status === 'BUILDING' || existing.status === 'TESTING') && existing.lease?.workerId === worker.id) {
        appStore.save();
        return res.status(409).json({
          error: `Worker already holds an active lease for job ${existing.id}`,
          activeJobId: existing.id,
        });
      }
      worker.activeJobId = undefined;
    }

    const platforms = eligiblePlatformsForWorker(worker, req.body?.platforms);
    if (platforms.length === 0) {
      appStore.save();
      return res.status(409).json({
        error: 'Worker has no available build images matching requested platforms',
      });
    }

    const claimed = appStore.claimNextQueuedJob(worker.id, worker.name, platforms);
    if (!claimed || !claimed.lease) {
      appStore.save();
      return res.status(204).end();
    }

    const sourceArtifact = claimed.artifacts?.find((a) => a.kind === 'SOURCE_ARCHIVE');
    if (!sourceArtifact) {
      return res.status(500).json({ error: 'Claimed job is missing verified SOURCE_ARCHIVE' });
    }

    const sourceDownloadToken = signSourceDownloadToken(
      claimed.id,
      worker.id,
      claimed.lease.leaseId,
      appStore.buildLimits.leaseTimeoutSeconds
    );

    res.json({
      jobId: claimed.id,
      projectId: claimed.projectId,
      platform: claimed.spec?.targetPlatform || 'WEBSITE',
      lease: claimed.lease,
      buildAab: Boolean(claimed.buildAabRequested),
      sourceDownloadUrl: `/api/worker/jobs/${claimed.id}/source`,
      sourceDownloadToken,
      expectedSourceSha256: sourceArtifact.sha256,
      sourceSizeBytes: sourceArtifact.sizeBytes,
      heartbeatIntervalSeconds: appStore.getHeartbeatIntervalSeconds(),
      limits: appStore.buildLimits,
    });
  });

  app.get('/api/worker/jobs/:jobId/source', (req, res) => {
    const authHeader = req.header('authorization') || '';
    const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const rawToken =
      (req.header('x-source-token') || '').trim() ||
      (typeof req.query.token === 'string' ? req.query.token.trim() : '') ||
      bearerToken;

    if (!rawToken) {
      return res.status(401).json({ error: 'Unauthorized: short-lived job-scoped source token required' });
    }

    const tokenPayload = verifySourceDownloadToken(rawToken);
    if (!tokenPayload) {
      return res.status(401).json({ error: 'Unauthorized: invalid or expired source download token' });
    }

    if (tokenPayload.jobId !== req.params.jobId) {
      return res.status(403).json({ error: 'Forbidden: source token is not scoped to this job' });
    }

    const worker = appStore.getWorker(tokenPayload.workerId);
    if (!worker || worker.revoked) {
      return res.status(403).json({ error: 'Forbidden: worker is unknown or revoked' });
    }

    const job = appStore.getJob(req.params.jobId);
    if (!job || !job.lease) {
      return res.status(404).json({ error: 'Job or active build lease not found' });
    }
    if (
      job.lease.leaseId !== tokenPayload.leaseId ||
      job.lease.workerId !== tokenPayload.workerId
    ) {
      return res.status(403).json({ error: 'Forbidden: source token lease does not match active lease' });
    }
    if (new Date(job.lease.expiresAt).getTime() <= Date.now()) {
      return res.status(403).json({ error: 'Forbidden: job lease has expired' });
    }

    const archive = job.artifacts?.find((a) => a.kind === 'SOURCE_ARCHIVE');
    if (!archive) {
      return res.status(404).json({ error: 'Source archive missing for job' });
    }

    const resolvedPath = resolveContainedFile(appStore.artifactsRoot, archive.storagePath);
    if (!resolvedPath) {
      return res.status(404).json({ error: 'Source archive file missing on storage' });
    }

    res.setHeader('Content-Type', 'application/gzip');
    res.setHeader('Content-Disposition', `attachment; filename="${sanitizeIdentifier(job.id)}_source.tar.gz"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Artifact-SHA256', archive.sha256);
    res.setHeader('X-Artifact-Size', String(archive.sizeBytes));
    return res.sendFile(resolvedPath);
  });

  app.post('/api/worker/jobs/:jobId/progress', (req, res) => {
    const worker = resolveAuthorizedWorker(req, res);
    if (!worker) return;
    const job = validateWorkerLeaseAndCallback(req, res, worker, req.params.jobId);
    if (!job || !job.lease) return;

    const statusRaw = typeof req.body?.status === 'string' ? req.body.status : job.status;
    if (statusRaw !== 'BUILDING' && statusRaw !== 'TESTING') {
      return res.status(400).json({ error: 'Progress status must be BUILDING or TESTING' });
    }

    const now = new Date();
    const nowIso = now.toISOString();
    job.status = statusRaw;
    if (typeof req.body?.progressPercent === 'number' && Number.isFinite(req.body.progressPercent)) {
      job.progressPercent = Math.max(82, Math.min(98, Math.round(req.body.progressPercent)));
    } else {
      job.progressPercent = statusRaw === 'TESTING' ? 92 : 86;
    }
    if (typeof req.body?.message === 'string' && req.body.message.trim()) {
      job.currentStepMessage = req.body.message.trim().slice(0, 500);
    }
    appendBoundedLogs(job, req.body?.logs);

    // Atomically extend active lease while worker is reporting progress
    const renewed = appStore.renewJobLease(job.id, worker.id, job.lease.leaseId);
    if (!renewed.ok || !renewed.job?.lease) {
      return res.status(409).json({
        error: renewed.reason || 'Conflict: unable to extend job lease',
        leaseLost: true,
      });
    }

    res.json({
      ok: true,
      status: renewed.job.status,
      lease: renewed.job.lease,
      heartbeatIntervalSeconds: appStore.getHeartbeatIntervalSeconds(),
    });
  });

  app.post('/api/worker/jobs/:jobId/artifacts', artifactRawParser, (req, res) => {
    const worker = resolveAuthorizedWorker(req, res);
    if (!worker) return;
    const job = validateWorkerLeaseAndCallback(req, res, worker, req.params.jobId, {
      skipCallbackRecord: true,
    });
    if (!job) return;

    const kindRaw = String(req.header('x-artifact-kind') || '').trim().toUpperCase();
    if (!['APK', 'AAB', 'WEBSITE_DIST', 'BUILD_REPORT'].includes(kindRaw)) {
      return res.status(400).json({
        error: 'X-Artifact-Kind header must be one of: APK, AAB, WEBSITE_DIST, BUILD_REPORT',
      });
    }
    const kind = kindRaw as ArtifactKind;

    const callbackId = String(req.header('x-callback-id') || req.body?.callbackId || '').trim();
    if (callbackId && callbackId.length > 128) {
      return res.status(400).json({ error: 'callbackId is too long' });
    }

    const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const maxBytes = appStore.buildLimits.maxArtifactSizeMb * 1024 * 1024;
    if (buffer.length === 0) {
      return res.status(400).json({ error: 'Artifact upload body is empty' });
    }
    if (buffer.length > maxBytes) {
      return res.status(413).json({
        error: `Artifact exceeds server limit of ${appStore.buildLimits.maxArtifactSizeMb} MB`,
      });
    }

    const expectedSha = String(req.header('x-artifact-sha256') || '').trim().toLowerCase();
    const requestSha = sha256Hex(buffer);

    // Idempotent retry handling: if the exact same callbackId already uploaded the exact same artifact bytes,
    // return 200 with the existing record instead of duplicating files or failing the retry.
    if (callbackId && (job.processedCallbackIds || []).includes(callbackId)) {
      const existing = job.artifacts?.find((a) => a.kind === kind && a.sha256 === requestSha);
      if (existing && resolveContainedFile(appStore.artifactsRoot, existing.storagePath)) {
        return res.status(200).json({ ok: true, artifact: existing, idempotent: true });
      }
      return res.status(409).json({
        error: 'Duplicate callbackId rejected (replay protection)',
        duplicate: true,
      });
    }

    if (expectedSha && (!/^[a-f0-9]{64}$/.test(expectedSha) || expectedSha !== requestSha)) {
      return res.status(422).json({
        error: 'Artifact SHA-256 verification failed on server',
        expectedSha256: expectedSha,
        actualSha256: requestSha,
      });
    }

    const defaultName =
      kind === 'APK'
        ? `${sanitizeIdentifier(job.id)}-debug.apk`
        : kind === 'AAB'
          ? `${sanitizeIdentifier(job.id)}-release.aab`
          : kind === 'WEBSITE_DIST'
            ? `${sanitizeIdentifier(job.id)}-website-dist.tar.gz`
            : `${sanitizeIdentifier(job.id)}-build-report.json`;
    const fileName = sanitizeArtifactFilename(req.header('x-artifact-filename') || '', defaultName);

    const artifactDir = path.resolve(
      appStore.artifactsRoot,
      sanitizeIdentifier(job.projectId),
      sanitizeIdentifier(job.id)
    );
    const resolvedRoot = path.resolve(appStore.artifactsRoot);
    if (!artifactDir.startsWith(resolvedRoot + path.sep)) {
      return res.status(400).json({ error: 'Invalid artifact storage directory' });
    }
    fs.mkdirSync(artifactDir, { recursive: true });

    const finalPath = path.join(artifactDir, fileName);
    const tmpPath = `${finalPath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    fs.writeFileSync(tmpPath, buffer);

    // Re-read bytes from disk and re-compute SHA-256 after persisting to temp file
    const diskBuffer = fs.readFileSync(tmpPath);
    const computedSha = sha256Hex(diskBuffer);
    if (computedSha !== requestSha || (expectedSha && expectedSha !== computedSha)) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {}
      return res.status(422).json({
        error: 'On-disk artifact SHA-256 verification failed after write',
        expectedSha256: expectedSha || requestSha,
        actualSha256: computedSha,
      });
    }

    const validation = verifyUploadedArtifactContent(kind, tmpPath, diskBuffer);
    if (!validation.valid) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {}
      return res.status(422).json({
        error: `Artifact verification failed: ${validation.error}`,
        verifiedBy: validation.verifiedBy,
      });
    }

    const signingDetailsRaw = redactSecrets(
      String(req.header('x-artifact-signing-details') || '').trim()
    ).slice(0, 300);
    const claimedSigned = String(req.header('x-artifact-signed') || '').trim().toLowerCase() === 'true';

    let verifiedSigned: boolean | undefined;
    let effectiveSigningDetails = signingDetailsRaw || undefined;
    let effectiveVerifiedBy = validation.verifiedBy;

    if (kind === 'APK' || kind === 'AAB') {
      const serverSig = verifyAndroidArtifactSignatureOnServer(kind, tmpPath);
      if (serverSig.toolAvailable && serverSig.verified !== null) {
        // Server tool is authoritative whenever installed on host
        verifiedSigned = serverSig.verified;
        effectiveVerifiedBy = `${validation.verifiedBy}+${serverSig.tool}`;
        effectiveSigningDetails = serverSig.details.slice(0, 300);
      } else {
        // Server lacks apksigner/jarsigner: NEVER mark AAB signed without explicit verified signing details
        verifiedSigned =
          kind === 'AAB'
            ? claimedSigned &&
              /signed|jarsigner|apksigner|verified/i.test(signingDetailsRaw) &&
              !/unsigned/i.test(signingDetailsRaw)
            : claimedSigned && !/unsigned/i.test(signingDetailsRaw);
        effectiveSigningDetails = [signingDetailsRaw, serverSig.details]
          .filter(Boolean)
          .join(' | ')
          .slice(0, 300);
      }
    }

    fs.renameSync(tmpPath, finalPath);

    if (callbackId) {
      job.processedCallbackIds = job.processedCallbackIds || [];
      job.processedCallbackIds.push(callbackId);
      if (job.processedCallbackIds.length > MAX_CALLBACK_IDS) {
        job.processedCallbackIds = job.processedCallbackIds.slice(-MAX_CALLBACK_IDS);
      }
    }

    const slug = ARTIFACT_KIND_TO_SLUG[kind];
    const downloadUrl = `/api/agent/jobs/${job.id}/artifacts/${slug}`;
    const now = new Date().toISOString();
    const record: ArtifactRecord = {
      kind,
      fileName,
      storagePath: finalPath,
      downloadUrl,
      sizeBytes: diskBuffer.length,
      sizeMb: Number((diskBuffer.length / (1024 * 1024)).toFixed(3)),
      sha256: computedSha,
      createdAt: now,
      verifiedBy: effectiveVerifiedBy,
      signed: verifiedSigned,
      signingDetails: effectiveSigningDetails,
    };

    job.artifacts = (job.artifacts || []).filter((a) => a.kind !== kind);
    job.artifacts.push(record);
    if (kind === 'APK') job.apkDownloadUrl = downloadUrl;
    if (kind === 'AAB') job.aabDownloadUrl = downloadUrl;
    if (kind === 'WEBSITE_DIST') job.websiteDistUrl = downloadUrl;
    if (kind === 'BUILD_REPORT') job.buildReportUrl = downloadUrl;

    job.updatedAt = now;
    worker.lastSeenAt = now;
    worker.updatedAt = now;
    appStore.recalculateStorageUsageMb();

    res.status(201).json({ ok: true, artifact: record });
  });

  app.post('/api/worker/jobs/:jobId/complete', (req, res) => {
    const worker = resolveAuthorizedWorker(req, res);
    if (!worker) return;
    const job = validateWorkerLeaseAndCallback(req, res, worker, req.params.jobId);
    if (!job) return;

    // Reject fabricated/external artifact URLs
    if (
      !isLocalArtifactPath(job.id, req.body?.apkDownloadUrl) ||
      !isLocalArtifactPath(job.id, req.body?.aabDownloadUrl) ||
      !isLocalArtifactPath(job.id, req.body?.websiteDistUrl) ||
      !isLocalArtifactPath(job.id, req.body?.previewUrl)
    ) {
      return res.status(400).json({
        error: 'External or fabricated artifact URLs are rejected. Upload verified binaries via POST /api/worker/jobs/:jobId/artifacts first.',
      });
    }

    const platform = job.spec?.targetPlatform || 'WEBSITE';
    const requiredKind: ArtifactKind = platform === 'ANDROID' ? 'APK' : 'WEBSITE_DIST';
    const primaryArtifact = job.artifacts?.find((a) => a.kind === requiredKind);
    const resolvedPrimaryPath = primaryArtifact
      ? resolveContainedFile(appStore.artifactsRoot, primaryArtifact.storagePath)
      : null;
    if (!primaryArtifact || !resolvedPrimaryPath) {
      return res.status(400).json({
        error: `Cannot mark COMPLETED without an uploaded and verified ${requiredKind} artifact on server storage.`,
      });
    }

    // Re-verify actual primary artifact bytes on disk before allowing COMPLETED
    const actualDiskSha = sha256Hex(fs.readFileSync(resolvedPrimaryPath));
    if (actualDiskSha !== primaryArtifact.sha256) {
      return res.status(422).json({
        error: 'Cannot mark COMPLETED: on-disk primary artifact SHA-256 no longer matches verified record.',
      });
    }

    const incomingReport = req.body?.testReport as Partial<TestResultReport> | undefined;
    if (
      !incomingReport ||
      incomingReport.buildExecuted !== true ||
      incomingReport.passed !== true ||
      typeof incomingReport.totalTests !== 'number' ||
      incomingReport.totalTests <= 0 ||
      Number(incomingReport.failedTests || 0) > 0
    ) {
      return res.status(400).json({
        error: 'Cannot mark COMPLETED without a passing real build testReport (buildExecuted=true, passed=true, totalTests>0, failedTests=0).',
      });
    }

    const aabArtifact = job.artifacts?.find((a) => a.kind === 'AAB');
    const aabExists = Boolean(aabArtifact && resolveContainedFile(appStore.artifactsRoot, aabArtifact.storagePath));
    const now = new Date().toISOString();

    const verifiedReport: TestResultReport = {
      passed: true,
      buildExecuted: true,
      verificationMode: 'WORKER_REAL_BUILD',
      totalTests: incomingReport.totalTests,
      passedTests: typeof incomingReport.passedTests === 'number' ? incomingReport.passedTests : incomingReport.totalTests,
      failedTests: 0,
      apkSizeMb: platform === 'ANDROID' ? primaryArtifact.sizeMb : null,
      sourceSizeMb:
        job.artifacts?.find((a) => a.kind === 'SOURCE_ARCHIVE')?.sizeMb || 0,
      artifactSizeBytes: primaryArtifact.sizeBytes,
      sha256: primaryArtifact.sha256,
      sha256Scope: platform === 'ANDROID' ? 'APK' : 'WEBSITE_DIST',
      lintWarnings: Number(incomingReport.lintWarnings || 0),
      lintErrors: 0,
      robolectricTestsPassed:
        typeof incomingReport.robolectricTestsPassed === 'boolean'
          ? incomingReport.robolectricTestsPassed
          : null,
      dexMethodCount:
        typeof incomingReport.dexMethodCount === 'number' ? incomingReport.dexMethodCount : null,
      targetSdk:
        typeof incomingReport.targetSdk === 'number' ? incomingReport.targetSdk : null,
      minSdk:
        typeof incomingReport.minSdk === 'number' ? incomingReport.minSdk : null,
      apkSigned: platform === 'ANDROID' ? Boolean(primaryArtifact.signed) : null,
      aabSigned: aabExists ? Boolean(aabArtifact?.signed) : null,
      signingDetails:
        aabArtifact?.signingDetails ||
        primaryArtifact.signingDetails ||
        (platform === 'ANDROID'
          ? primaryArtifact.signed
            ? 'Signed artifact verified by worker.'
            : 'Unsigned / debug artifact — not release signed.'
          : 'Website archive verified via SHA-256 and tar structure inspection.'),
      playProtectNote:
        job.spec?.playProtectNote ||
        'Release builds require an owner-held Android signing keystore before Play Store distribution.',
      checks: Array.isArray(incomingReport.checks) ? incomingReport.checks.slice(0, 50) : [],
      detailedLogs: Array.isArray(incomingReport.detailedLogs)
        ? incomingReport.detailedLogs.map((l) => redactSecrets(String(l)).slice(0, 1000)).slice(-200)
        : [],
      executedAt: now,
    };

    appendBoundedLogs(job, req.body?.logs);
    job.testReport = verifiedReport;
    job.status = 'COMPLETED';
    job.progressPercent = 100;
    job.completedAt = now;
    job.error = undefined;
    job.buildAabRequested = false;
    job.lease = undefined;
    job.currentStepMessage =
      platform === 'ANDROID'
        ? `اكتمل البناء المعزول والتحقق من ملف APK (${primaryArtifact.sizeMb} MB).`
        : `اكتمل بناء الموقع المعزول والتحقق من حزمة التوزيع (${primaryArtifact.sizeMb} MB).`;
    job.updatedAt = now;
    job.checkpoints.push({
      timestamp: now,
      step: 'COMPLETED',
      savedState: `Verified ${requiredKind} artifact stored on server (SHA-256: ${primaryArtifact.sha256.slice(0, 16)}...)`,
    });

    worker.activeJobId = undefined;
    worker.lastSeenAt = now;
    worker.updatedAt = now;

    const project = appStore.getProject(job.projectId);
    if (project) {
      const nextVer = (project.versions?.length || 0) + 1;
      project.versions = project.versions || [];
      project.versions.push({
        versionCode: nextVer,
        versionName: `1.${nextVer - 1}.0`,
        releaseDate: now,
        apkUrl: job.apkDownloadUrl,
        aabUrl: job.aabDownloadUrl,
        websiteDistUrl: job.websiteDistUrl,
        sourceArchiveUrl: job.sourceArchiveUrl,
        sha256: primaryArtifact.sha256,
        changes: [
          `بناء معزول حقيقي عبر عامل البناء (${worker.name})`,
          `تم التحقق من البصمة SHA-256 والمحتوى الفعلي للحزمة`,
        ],
      });
      project.updatedAt = now;

      const messages = appStore.messages.get(project.id) || [];
      messages.push({
        id: 'msg_delivery_' + Date.now(),
        projectId: project.id,
        sender: 'BANJAR',
        text:
          platform === 'ANDROID'
            ? `اكتمل بناء حزمة Android فعلياً داخل عامل البناء المعزول وتم التحقق من بصمة SHA-256.`
            : `اكتمل بناء الموقع فعلياً داخل عامل البناء المعزول وتم التحقق من سلامة حزمة dist.`,
        timestamp: now,
        metadata: {
          type: 'DELIVERY_CARD',
          data: {
            jobId: job.id,
            platform,
            workerName: worker.name,
            completedAt: now,
            sha256: primaryArtifact.sha256,
            sizeMb: primaryArtifact.sizeMb,
            sizeBytes: primaryArtifact.sizeBytes,
            apkDownloadUrl: job.apkDownloadUrl,
            apkSigned: platform === 'ANDROID' ? Boolean(primaryArtifact.signed) : undefined,
            aabDownloadUrl: job.aabDownloadUrl,
            aabSigned: aabExists ? Boolean(aabArtifact?.signed) : undefined,
            websiteDistUrl: job.websiteDistUrl,
            buildReportUrl: job.buildReportUrl,
            sourceArchiveUrl: job.sourceArchiveUrl,
            signingDetails: verifiedReport.signingDetails,
            passedTests: verifiedReport.passedTests,
            totalTests: verifiedReport.totalTests,
          },
        },
      });
      appStore.messages.set(project.id, messages);
    }

    appStore.recalculateStorageUsageMb();
    res.json({ ok: true, job });
  });

  app.post('/api/worker/jobs/:jobId/fail', (req, res) => {
    const worker = resolveAuthorizedWorker(req, res);
    if (!worker) return;
    const job = validateWorkerLeaseAndCallback(req, res, worker, req.params.jobId);
    if (!job) return;

    const now = new Date().toISOString();
    const errorMsg =
      typeof req.body?.error === 'string' && req.body.error.trim()
        ? redactSecrets(req.body.error.trim()).slice(0, 1500)
        : 'Isolated build worker reported build failure.';
    const retryable = Boolean(req.body?.retryable);
    appendBoundedLogs(job, req.body?.logs);

    worker.activeJobId = undefined;
    worker.lastSeenAt = now;
    worker.updatedAt = now;
    job.lease = undefined;
    job.updatedAt = now;

    const attempts = job.buildAttempts || 1;
    const maxAttempts = job.maxBuildAttempts || appStore.buildLimits.maxBuildAttempts;
    if (retryable && attempts < maxAttempts) {
      job.status = 'BUILD_QUEUED';
      job.progressPercent = 80;
      job.error = errorMsg;
      job.currentStepMessage = `فشلت المحاولة ${attempts}/${maxAttempts} وأُعيدت المهمة إلى قائمة الانتظار: ${errorMsg}`;
      job.checkpoints.push({
        timestamp: now,
        step: 'BUILD_QUEUED',
        savedState: `Retryable worker failure (${attempts}/${maxAttempts}): ${errorMsg}`,
      });
    } else {
      job.status = 'FAILED';
      job.error = errorMsg;
      job.currentStepMessage = `فشل البناء المعزول: ${errorMsg}`;
      job.checkpoints.push({
        timestamp: now,
        step: 'FAILED',
        savedState: `Build failed (attempt ${attempts}/${maxAttempts}): ${errorMsg}`,
      });

      const messages = appStore.messages.get(job.projectId) || [];
      messages.push({
        id: 'msg_fail_' + Date.now(),
        projectId: job.projectId,
        sender: 'BANJAR',
        text: `فشل تنفيذ البناء داخل عامل البناء المعزول: ${errorMsg}`,
        timestamp: now,
        metadata: {
          type: 'FAILURE_CARD',
          data: {
            jobId: job.id,
            error: errorMsg,
            attempts,
            maxAttempts,
          },
        },
      });
      appStore.messages.set(job.projectId, messages);
    }

    appStore.save();
    res.json({ ok: true, job });
  });

  // -------------------------------------------------------------
  // Owner-Only Platform Operations & Worker Administration Routes
  // -------------------------------------------------------------

  app.get('/api/owner/workers', (req, res) => {
    if (!resolveOwner(req, res)) return;
    const workers = Array.from(appStore.workers.values()).map(sanitizePublicWorker);
    res.json({ workers });
  });

  app.post('/api/owner/workers', (req, res) => {
    if (!resolveOwner(req, res)) return;
    const name = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 80) : '';
    if (!name) {
      return res.status(400).json({ error: 'Worker name is required' });
    }
    const id = `wrk_${crypto.randomBytes(6).toString('hex')}`;
    const creds = generateWorkerCredentials(id);
    const now = new Date().toISOString();
    const record: WorkerRecord = {
      id,
      name,
      tokenHash: creds.tokenHash,
      tokenPrefix: creds.tokenPrefix,
      status: 'OFFLINE',
      capabilities: {
        dockerAvailable: false,
        androidImageAvailable: false,
        websiteImageAvailable: false,
        supportedPlatforms: Array.isArray(req.body?.supportedPlatforms)
          ? req.body.supportedPlatforms.filter((p: any): p is PlatformType => p === 'ANDROID' || p === 'WEBSITE')
          : ['ANDROID', 'WEBSITE'],
        note: 'Registered; awaiting worker heartbeat',
      },
      revoked: false,
      createdAt: now,
      updatedAt: now,
    };
    appStore.workers.set(id, record);
    appStore.save();

    res.status(201).json({
      worker: sanitizePublicWorker(record),
      token: creds.rawToken,
      warning: 'Store this worker token securely now. It will not be shown again.',
    });
  });

  app.post('/api/owner/workers/:workerId/revoke', (req, res) => {
    if (!resolveOwner(req, res)) return;
    const worker = appStore.getWorker(req.params.workerId);
    if (!worker) {
      return res.status(404).json({ error: 'Worker not found' });
    }
    worker.revoked = true;
    worker.status = 'REVOKED';
    worker.activeJobId = undefined;
    worker.updatedAt = new Date().toISOString();
    const releasedJobs = appStore.releaseWorkerLeases(worker.id);
    appStore.save();

    res.json({
      ok: true,
      worker: sanitizePublicWorker(worker),
      releasedJobs,
    });
  });

  app.get('/api/owner/queue', (req, res) => {
    if (!resolveOwner(req, res)) return;
    appStore.recoverExpiredLeases();
    const jobs = Array.from(appStore.jobs.values()).sort(
      (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
    );
    const summary = {
      queued: jobs.filter((j) => j.status === 'BUILD_QUEUED').length,
      building: jobs.filter((j) => j.status === 'BUILDING').length,
      testing: jobs.filter((j) => j.status === 'TESTING').length,
      paused: jobs.filter((j) => j.status === 'PAUSED').length,
      failed: jobs.filter((j) => j.status === 'FAILED').length,
      completed: jobs.filter((j) => j.status === 'COMPLETED').length,
    };
    res.json({ jobs, summary });
  });

  app.get('/api/owner/storage', (req, res) => {
    if (!resolveOwner(req, res)) return;
    res.json(appStore.getStorageBreakdown());
  });

  app.put('/api/owner/limits', (req, res) => {
    if (!resolveOwner(req, res)) return;
    const body = req.body || {};
    const clampInt = (val: unknown, fallback: number, min: number, max: number) => {
      const n = Number(val);
      if (!Number.isFinite(n)) return fallback;
      return Math.max(min, Math.min(max, Math.round(n)));
    };
    appStore.buildLimits = {
      maxArtifactSizeMb: clampInt(body.maxArtifactSizeMb, appStore.buildLimits.maxArtifactSizeMb, 5, 500),
      leaseTimeoutSeconds: clampInt(body.leaseTimeoutSeconds, appStore.buildLimits.leaseTimeoutSeconds, 60, 3600),
      maxBuildAttempts: clampInt(body.maxBuildAttempts, appStore.buildLimits.maxBuildAttempts, 1, 10),
      buildTimeoutSeconds: clampInt(body.buildTimeoutSeconds, appStore.buildLimits.buildTimeoutSeconds, 60, 7200),
      maxStorageMb: clampInt(body.maxStorageMb, appStore.buildLimits.maxStorageMb, 100, 102400),
    };
    appStore.quotas.storage.maxMb = appStore.buildLimits.maxStorageMb;
    appStore.save();
    res.json({ ok: true, limits: appStore.buildLimits });
  });

  // Owner-only direct download of the unmodified Phase 2 export deliverables
  const PHASE2_EXPORT_DIR = path.resolve(
    process.cwd(),
    '.aistudio',
    'artifacts',
    'brain',
    'c0a0b4f1-7afd-4a27-bb1a-a3bdf405dcc9'
  );
  const PHASE2_EXPORT_ALLOWLIST: Record<string, string> = {
    'motaweri-phase2-export.zip': 'application/zip',
    'motaweri-phase2-from-baseline.diff': 'text/plain; charset=utf-8',
    'motaweri-phase2-manifest.md': 'text/markdown; charset=utf-8',
    'motaweri-phase3.1-final-export.zip': 'application/zip',
    'motaweri-phase3.1-final-manifest.md': 'text/markdown; charset=utf-8',
  };

  app.get('/api/owner/exports/:filename', (req, res) => {
    if (!resolveOwner(req, res)) return;
    const requested = String(req.params.filename || '').trim();
    const mime = PHASE2_EXPORT_ALLOWLIST[requested];
    if (!mime) {
      return res.status(404).json({ error: 'Export file not found' });
    }
    const resolvedPath = resolveContainedFile(PHASE2_EXPORT_DIR, path.join(PHASE2_EXPORT_DIR, requested));
    if (!resolvedPath) {
      return res.status(404).json({ error: 'Export file is unavailable on server disk' });
    }
    const fileBuf = fs.readFileSync(resolvedPath);
    res.setHeader('Content-Type', mime);
    res.setHeader('Content-Disposition', `attachment; filename="${requested}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Artifact-SHA256', sha256Hex(fileBuf));
    res.setHeader('X-Artifact-Size', String(fileBuf.length));
    return res.sendFile(resolvedPath);
  });

  // -------------------------------------------------------------
  // Authenticated User API Routes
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
    const user = appStore.getUser(req.params.id);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }
    res.json(user);
  });

  app.get('/api/quotas', (req, res) => {
    const authUser = resolveAuthorizedUser(req, res);
    if (!authUser) return;
    res.json(appStore.quotas);
  });

  // Public Supabase browser configuration. The anon key is intentionally public;
  // service-role credentials are never returned by this endpoint.
  app.get('/api/v2/auth/config', (_req, res) => {
    const url = process.env.SUPABASE_URL?.trim().replace(/\/+$/, '') || '';
    const anonKey = process.env.SUPABASE_ANON_KEY?.trim() || '';
    return res.json({ enabled: Boolean(url && anonKey), ...(url && anonKey ? { url, anonKey } : {}) });
  });

  // Supabase JWT API (v2). This runs alongside the legacy session API while
  // account linking and the frontend auth migration are completed.
  function getSupabaseBearer(req: express.Request, res: express.Response): string | null {
    const header = req.header('authorization') || '';
    if (!header.startsWith('Bearer ')) {
      res.status(401).json({ error: 'Supabase Bearer token is required' });
      return null;
    }
    return header.slice(7).trim();
  }

  function sendSupabaseError(res: express.Response, err: unknown) {
    if (err instanceof SupabaseGatewayError) {
      return res.status(err.status).json({ error: err.message });
    }
    return res.status(502).json({ error: 'Supabase service request failed' });
  }

  function mapSupabaseProject(row: SupabaseProjectRow): Project {
    return {
      id: row.id,
      title: row.title,
      description: row.description,
      platform: row.platform,
      ownerId: row.owner_id,
      assignedToRole: row.assigned_to_role,
      currentJobId: row.current_job_id || undefined,
      quote: row.quote || undefined,
      versions: (row.versions || []) as Project['versions'],
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  function mapSupabaseMessage(row: SupabaseMessageRow): ChatMessage {
    return {
      id: row.id,
      projectId: row.project_id,
      sender: row.sender,
      text: row.body,
      timestamp: row.created_at,
      metadata: row.metadata as ChatMessage['metadata'],
    };
  }

  app.get('/api/v2/me', async (req, res) => {
    const token = getSupabaseBearer(req, res);
    if (!token) return;
    try {
      const identity = await authenticateSupabaseToken(token);
      return res.json(identity);
    } catch (err) {
      return sendSupabaseError(res, err);
    }
  });

  app.get('/api/v2/projects', async (req, res) => {
    const token = getSupabaseBearer(req, res);
    if (!token) return;
    try {
      await authenticateSupabaseToken(token);
      const projects = await listSupabaseProjects(token);
      return res.json(projects.map(mapSupabaseProject));
    } catch (err) {
      return sendSupabaseError(res, err);
    }
  });

  app.post('/api/v2/projects', async (req, res) => {
    const token = getSupabaseBearer(req, res);
    if (!token) return;
    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
    const description = typeof req.body?.description === 'string' ? req.body.description.trim() : '';
    const platform = req.body?.platform;
    if (!title || !description || !['ANDROID', 'WEBSITE'].includes(String(platform))) {
      return res.status(400).json({ error: 'title, description, and a supported platform are required' });
    }
    try {
      await authenticateSupabaseToken(token);
      const project = await createSupabaseProject(token, {
        title,
        description,
        platform: platform as PlatformType,
      });
      return res.status(201).json(mapSupabaseProject(project));
    } catch (err) {
      return sendSupabaseError(res, err);
    }
  });

  app.post('/api/v2/projects/:projectId/quote', async (req, res) => {
    const token = getSupabaseBearer(req, res);
    if (!token) return;
    try {
      const identity = await authenticateSupabaseToken(token);
      if (identity.role !== 'OWNER') return res.status(403).json({ error: 'Owner privileges required to issue a VIP quote' });
      const projects = await listSupabaseProjects(token);
      const project = projects.find((item) => item.id === req.params.projectId);
      if (!project || project.assigned_to_role !== 'VIP_CLIENT') {
        return res.status(404).json({ error: 'VIP project not found' });
      }
      const amountUsd = Number(req.body?.amountUsd);
      const featuresSummary = typeof req.body?.featuresSummary === 'string' ? req.body.featuresSummary.trim() : '';
      if (!Number.isFinite(amountUsd) || amountUsd <= 0 || amountUsd > 100000
        || featuresSummary.length < 10 || featuresSummary.length > 1000) {
        return res.status(400).json({ error: 'A quote amount between 1 and 100000 USD and a 10-1000 character scope summary are required' });
      }
      const updated = await setSupabaseProjectQuote(project.id, { amountUsd, approved: false, featuresSummary });
      const message = await createSupabaseMessage(token, identity, project.id,
        `أصدر المالك عرض سعر للمشروع بقيمة ${amountUsd}. راجع نطاق العمل ووافق عليه قبل بدء التنفيذ.`);
      return res.status(200).json({ project: mapSupabaseProject(updated), message: mapSupabaseMessage(message) });
    } catch (err) {
      return sendSupabaseError(res, err);
    }
  });

  app.post('/api/v2/projects/:projectId/quote/approve', async (req, res) => {
    const token = getSupabaseBearer(req, res);
    if (!token) return;
    try {
      const identity = await authenticateSupabaseToken(token);
      if (identity.role !== 'VIP_CLIENT') return res.status(403).json({ error: 'Only the VIP project owner can approve this quote' });
      const projects = await listSupabaseProjects(token);
      const project = projects.find((item) => item.id === req.params.projectId);
      if (!project || project.owner_id !== identity.id || project.assigned_to_role !== 'VIP_CLIENT') {
        return res.status(404).json({ error: 'VIP project not found' });
      }
      if (!project.quote || project.quote.amountUsd <= 0) {
        return res.status(409).json({ error: 'The owner has not issued a quote yet' });
      }
      if (project.quote.approved) return res.status(409).json({ error: 'This quote has already been approved' });
      const updated = await setSupabaseProjectQuote(project.id, { ...project.quote, approved: true });
      const message = await createSupabaseMessage(token, identity, project.id,
        `وافقت على عرض السعر (${project.quote.amountUsd}) ونطاق العمل المحدد. يمكن الآن استكمال وثيقة PRD.`);
      return res.json({ project: mapSupabaseProject(updated), message: mapSupabaseMessage(message) });
    } catch (err) {
      return sendSupabaseError(res, err);
    }
  });

  app.get('/api/v2/projects/:projectId/spec', async (req, res) => {
    const token = getSupabaseBearer(req, res);
    if (!token) return;
    try {
      await authenticateSupabaseToken(token);
      const projects = await listSupabaseProjects(token);
      if (!projects.some((project) => project.id === req.params.projectId)) {
        return res.status(404).json({ error: 'Project not found' });
      }
      const spec = await getSupabaseProjectSpec(req.params.projectId);
      return res.json(spec);
    } catch (err) {
      return sendSupabaseError(res, err);
    }
  });

  app.post('/api/v2/projects/:projectId/spec', async (req, res) => {
    const token = getSupabaseBearer(req, res);
    if (!token) return;
    const rawAnswers = req.body?.answers;
    if (!rawAnswers || typeof rawAnswers !== 'object' || Array.isArray(rawAnswers)) {
      return res.status(400).json({ error: 'Consultation answers must be an object' });
    }
    const answerEntries = Object.entries(rawAnswers as Record<string, unknown>);
    if (answerEntries.length > 30 || answerEntries.some(([key, value]) =>
      !key.trim() || key.length > 100 || typeof value !== 'string' || value.length > 1000
    )) {
      return res.status(400).json({ error: 'Consultation answers exceed the allowed limits' });
    }
    const answers = Object.fromEntries(answerEntries) as Record<string, string>;
    try {
      const identity = await authenticateSupabaseToken(token);
      const projects = await listSupabaseProjects(token);
      const project = projects.find((item) => item.id === req.params.projectId);
      if (!project) return res.status(404).json({ error: 'Project not found' });
      if (!process.env.SUPABASE_SERVICE_ROLE_KEY?.trim()) {
        throw new SupabaseGatewayError(503, 'BANJAR PRD persistence is not configured on the server');
      }
      const spec = await BanjarAgent.generateSpec(
        `${project.title}: ${project.description}`,
        project.platform,
        answers,
      );
      const saved = await saveSupabaseProjectSpec({
        projectId: project.id,
        userId: identity.id,
        answers,
        spec: spec as unknown as Record<string, unknown>,
      });
      const summary = [
        'وثيقة PRD جاهزة للمراجعة. لم يبدأ البناء بعد.',
        `اسم المشروع: ${spec.appName}`,
        `الملخص: ${spec.summary}`,
        `المميزات: ${spec.features.join('، ')}`,
        `المعمارية: ${spec.architecture}`,
        `الشاشات: ${spec.uiScreens.join('، ')}`,
        `الاعتماد: ${spec.generationOrigin === 'fallback' ? 'قالب احتياطي معلن' : 'مولّد AI'}`,
      ].join('\\n\\n');
      const message = await createSupabaseBanjarMessage(project.id, summary, {
        type: 'PRD_READY',
        generationOrigin: spec.generationOrigin || 'unknown',
        generationModel: spec.generationModel || 'unknown',
      });
      return res.status(201).json({ spec: saved, message: mapSupabaseMessage(message) });
    } catch (err) {
      return sendSupabaseError(res, err);
    }
  });

  app.post('/api/v2/projects/:projectId/spec/approve', async (req, res) => {
    const token = getSupabaseBearer(req, res);
    if (!token) return;
    try {
      await authenticateSupabaseToken(token);
      const projects = await listSupabaseProjects(token);
      if (!projects.some((project) => project.id === req.params.projectId)) {
        return res.status(404).json({ error: 'Project not found' });
      }
      if (!process.env.SUPABASE_SERVICE_ROLE_KEY?.trim()) {
        throw new SupabaseGatewayError(503, 'BANJAR approval persistence is not configured on the server');
      }
      const approved = await approveSupabaseProjectSpec(req.params.projectId);
      const message = await createSupabaseBanjarMessage(
        req.params.projectId,
        'تم اعتماد وثيقة PRD. أصبح المشروع مؤهلاً لإرسال ملفات المصدر إلى عامل البناء؛ لم يبدأ البناء تلقائياً.',
        { type: 'PRD_APPROVED', approvedAt: approved.approved_at },
      );
      return res.json({ spec: approved, message: mapSupabaseMessage(message) });
    } catch (err) {
      return sendSupabaseError(res, err);
    }
  });

  app.post('/api/v2/projects/:projectId/source/build', async (req, res) => {
    const token = getSupabaseBearer(req, res);
    if (!token) return;
    try {
      const identity = await authenticateSupabaseToken(token);
      const projects = await listSupabaseProjects(token);
      const project = projects.find((item) => item.id === req.params.projectId);
      if (!project) return res.status(404).json({ error: 'Project not found' });
      if (project.assigned_to_role === 'VIP_CLIENT' && (!project.quote || project.quote.approved !== true)) {
        return res.status(409).json({ error: 'Owner-issued VIP quote approval is required before source generation' });
      }
      if (!process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() || !process.env.SUPABASE_URL?.trim()) {
        throw new SupabaseGatewayError(503, 'Server-side Supabase storage is not configured');
      }
      const savedSpec = await getSupabaseProjectSpec(project.id);
      if (!savedSpec || savedSpec.status !== 'APPROVED') {
        throw new SupabaseGatewayError(409, 'Approve the BANJAR PRD before generating source files');
      }

      const generated = await BanjarAgent.generateFiles(
        savedSpec.spec as unknown as ProjectSpec,
        savedSpec.answers,
      );
      const archive = createSourceTarGzip(generated.files);
      if (archive.length > 50 * 1024 * 1024) {
        throw new SupabaseGatewayError(413, 'Generated source archive exceeds the 50 MB build limit');
      }
      const sourceSha256 = crypto.createHash('sha256').update(archive).digest('hex');
      const storagePath = `${identity.id}/${project.id}/source-${Date.now()}.tar.gz`;
      const storageUrl = process.env.SUPABASE_URL!.trim().replace(/\/+$/, '');
      const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY!.trim();
      const encodedPath = storagePath.split('/').map(encodeURIComponent).join('/');
      const archiveBody = new ArrayBuffer(archive.length);
      new Uint8Array(archiveBody).set(archive);
      const uploadResponse = await fetch(
        `${storageUrl}/storage/v1/object/motaweri-private/${encodedPath}`,
        {
          method: 'POST',
          headers: {
            apikey: serviceKey,
            Authorization: `Bearer ${serviceKey}`,
            'Content-Type': 'application/gzip',
            'x-upsert': 'false',
          },
          body: archiveBody,
        },
      );
      if (!uploadResponse.ok) {
        throw new SupabaseGatewayError(502, 'Could not upload generated source archive to private storage');
      }

      let job: Awaited<ReturnType<typeof enqueueSupabaseBuild>>;
      try {
        job = await enqueueSupabaseBuild(token, {
          projectId: project.id,
          platform: project.platform,
          sourceArchivePath: storagePath,
          sourceSha256,
        });
      } catch (enqueueError) {
        await fetch(`${storageUrl}/storage/v1/object/motaweri-private`, {
          method: 'DELETE',
          headers: {
            apikey: serviceKey,
            Authorization: `Bearer ${serviceKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ prefixes: [storagePath] }),
        }).catch(() => undefined);
        throw enqueueError;
      }

      const message = await createSupabaseBanjarMessage(
        project.id,
        `اكتمل توليد ملفات المصدر ورفعها إلى التخزين الخاص. حالة مهمة البناء: ${job.status}. ${job.message}`,
        {
          type: 'SOURCE_GENERATED_AND_QUEUED',
          jobId: job.jobId,
          sourceSha256,
          fileCount: generated.files.length,
          generationOrigin: generated.metadata.origin,
          generationModel: generated.metadata.model,
          fallbackUsed: generated.metadata.fallbackUsed,
        },
      );
      return res.status(202).json({
        job,
        source: { sha256: sourceSha256, fileCount: generated.files.length },
        generation: generated.metadata,
        message: mapSupabaseMessage(message),
      });
    } catch (err) {
      return sendSupabaseError(res, err);
    }
  });

  app.post('/api/v2/projects/:projectId/builds', async (req, res) => {
    const token = getSupabaseBearer(req, res);
    if (!token) return;
    const platform = req.body?.platform;
    const sourceArchivePath = typeof req.body?.sourceArchivePath === 'string'
      ? req.body.sourceArchivePath.trim() : '';
    const sourceSha256 = typeof req.body?.sourceSha256 === 'string'
      ? req.body.sourceSha256.trim().toLowerCase() : '';
    if (!['ANDROID', 'WEBSITE'].includes(String(platform))
      || !/^[A-Za-z0-9._-]+\.tar\.gz$/.test(sourceArchivePath.split('/').pop() || '')
      || !/^[a-f0-9]{64}$/.test(sourceSha256)) {
      return res.status(400).json({ error: 'Valid platform, private source archive path, and SHA-256 are required' });
    }
    try {
      await authenticateSupabaseToken(token);
      const result = await enqueueSupabaseBuild(token, {
        projectId: req.params.projectId,
        platform: platform as PlatformType,
        sourceArchivePath,
        sourceSha256,
      });
      return res.status(202).json(result);
    } catch (err) {
      return sendSupabaseError(res, err);
    }
  });

  app.post('/api/v2/projects/:projectId/jobs/:jobId/:action', async (req, res) => {
    const token = getSupabaseBearer(req, res);
    if (!token) return;
    const action = req.params.action;
    if (action !== 'pause' && action !== 'resume') {
      return res.status(400).json({ error: 'Unsupported queue action' });
    }
    try {
      await authenticateSupabaseToken(token);
      const projects = await listSupabaseProjects(token);
      if (!projects.some((project) => project.id === req.params.projectId)) {
        return res.status(404).json({ error: 'Project not found' });
      }
      const status = await setSupabaseJobQueueState(token, req.params.jobId, action);
      return res.json({ jobId: req.params.jobId, status });
    } catch (err) {
      return sendSupabaseError(res, err);
    }
  });

  app.get('/api/v2/projects/:projectId/artifacts', async (req, res) => {
    const token = getSupabaseBearer(req, res);
    if (!token) return;
    try {
      await authenticateSupabaseToken(token);
      const projects = await listSupabaseProjects(token);
      if (!projects.some((project) => project.id === req.params.projectId)) {
        return res.status(404).json({ error: 'Project not found' });
      }
      const artifacts = await listSupabaseProjectArtifacts(token, req.params.projectId);
      return res.json(artifacts);
    } catch (err) {
      return sendSupabaseError(res, err);
    }
  });

  app.get('/api/v2/projects/:projectId/artifacts/:artifactId/download', async (req, res) => {
    const token = getSupabaseBearer(req, res);
    if (!token) return;
    try {
      await authenticateSupabaseToken(token);
      const projects = await listSupabaseProjects(token);
      if (!projects.some((project) => project.id === req.params.projectId)) {
        return res.status(404).json({ error: 'Project not found' });
      }
      const artifacts = await listSupabaseProjectArtifacts(token, req.params.projectId);
      const artifact = artifacts.find((item) => item.id === req.params.artifactId);
      if (!artifact) return res.status(404).json({ error: 'Artifact not found' });
      if (!artifact.verified) return res.status(409).json({ error: 'Artifact has not passed verification' });
      const url = await createSupabaseArtifactSignedUrl(artifact.storage_path);
      return res.json({ url, expiresInSeconds: 300, fileName: artifact.file_name });
    } catch (err) {
      return sendSupabaseError(res, err);
    }
  });

  app.get('/api/v2/projects/:projectId/jobs', async (req, res) => {
    const token = getSupabaseBearer(req, res);
    if (!token) return;
    try {
      await authenticateSupabaseToken(token);
      const projects = await listSupabaseProjects(token);
      if (!projects.some((project) => project.id === req.params.projectId)) {
        return res.status(404).json({ error: 'Project not found' });
      }
      const jobs = await listSupabaseProjectJobs(token, req.params.projectId);
      return res.json(jobs);
    } catch (err) {
      return sendSupabaseError(res, err);
    }
  });

  app.get('/api/v2/projects/:projectId/messages', async (req, res) => {
    const token = getSupabaseBearer(req, res);
    if (!token) return;
    try {
      await authenticateSupabaseToken(token);
      const projects = await listSupabaseProjects(token);
      if (!projects.some((project) => project.id === req.params.projectId)) {
        return res.status(404).json({ error: 'Project not found' });
      }
      const messages = await listSupabaseMessages(token, req.params.projectId);
      return res.json(messages.map(mapSupabaseMessage));
    } catch (err) {
      return sendSupabaseError(res, err);
    }
  });

  app.post('/api/v2/projects/:projectId/messages', async (req, res) => {
    const token = getSupabaseBearer(req, res);
    if (!token) return;
    const body = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!body) return res.status(400).json({ error: 'Message text is required' });
    try {
      const identity = await authenticateSupabaseToken(token);
      const projects = await listSupabaseProjects(token);
      if (!projects.some((project) => project.id === req.params.projectId)) {
        return res.status(404).json({ error: 'Project not found' });
      }
      const project = projects.find((item) => item.id === req.params.projectId)!;
      if (!process.env.SUPABASE_SERVICE_ROLE_KEY?.trim()) {
        throw new SupabaseGatewayError(503, "BANJAR chat is not enabled: configure SUPABASE_SERVICE_ROLE_KEY on the server");
      }
      const message = await createSupabaseMessage(token, identity, req.params.projectId, body);

      // BANJAR begins a real consultation on every client message. Replies are
      // generated server-side and persisted with service-role credentials only.
      // If admin persistence is not configured, do not fabricate a BANJAR reply.
      const consultation = await BanjarAgent.generateConsultationQuestions(
        `${project.title}: ${project.description}\nرسالة العميل: ${body}`,
        project.platform,
      );
      const questionsText = consultation.questions
        .map((question, index) => `${index + 1}. ${question.question}\n${question.options.map((option) => `   • ${option}`).join("\n")}`)
        .join("\n\n");
      const banjarMessage = await createSupabaseBanjarMessage(
        req.params.projectId,
        `أنا بَنْجَر. لن أبدأ البناء قبل اكتمال المتطلبات واعتماد وثيقة PRD. أحتاج توضيح النقاط التالية:\n\n${questionsText}`,
        {
          type: "CONSULTATION_QUESTIONS",
          origin: consultation.origin,
          model: consultation.model,
          questions: consultation.questions,
        },
      );
      return res.status(201).json({
        message: mapSupabaseMessage(message),
        banjar: mapSupabaseMessage(banjarMessage),
      });
    } catch (err) {
      return sendSupabaseError(res, err);
    }
  });

  // Projects Management
  app.get('/api/projects', (req, res) => {
    const user = resolveAuthorizedUser(req, res);
    if (!user) return;
    const allProjects = Array.from(appStore.projects.values());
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
              featuresSummary: 'نسخة تجريبية مجانية (Self-Hosted Mode).',
            },
      versions: [],
      createdAt: now,
      updatedAt: now,
    };

    appStore.projects.set(projectId, newProject);

    const initialGreeting =
      user.role === 'REGULAR_CLIENT'
        ? `مرحباً بك يا ${user.name}! استلمت فكرتك "${title}". كمشترك في التجربة المجانية، تتم مراجعة المشروع مع المالك، وسيعمل بَنْجَر على إعداد المواصفات وتوليد ملفات المصدر الحقيقية.`
        : `مرحباً بك يا ${user.name}! أنا بَنْجَر (BANJAR). أنا جاهز لتحليل متطلبات "${title}" والبدء بمرحلة المشاورة الفنية قبل صياغة PRD وتوليد ملفات المصدر.`;

    appStore.messages.set(projectId, [
      {
        id: 'msg_' + Date.now(),
        projectId,
        sender: user.role === 'REGULAR_CLIENT' ? 'OWNER' : 'BANJAR',
        text: initialGreeting,
        timestamp: now,
      },
    ]);
    appStore.save();

    res.status(201).json(newProject);
  });

  // Chat History & Messaging
  app.get('/api/projects/:projectId/messages', (req, res) => {
    const user = resolveAuthorizedUser(req, res);
    if (!user) return;
    const project = appStore.getProject(req.params.projectId);
    if (!project) {
      return res.status(404).json({ error: 'Project not found' });
    }
    if (!canAccessProject(user, project)) {
      return res.status(403).json({ error: 'Forbidden: access denied for this project' });
    }
    res.json(appStore.messages.get(req.params.projectId) || []);
  });

  app.post('/api/projects/:projectId/messages', (req, res) => {
    const user = resolveAuthorizedUser(req, res);
    if (!user) return;
    const { projectId } = req.params;
    const project = appStore.getProject(projectId);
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

    const list = appStore.messages.get(projectId) || [];
    const newMsg: ChatMessage = {
      id: 'msg_' + Date.now(),
      projectId,
      sender,
      text,
      timestamp: new Date().toISOString(),
    };
    list.push(newMsg);
    appStore.messages.set(projectId, list);
    appStore.save();

    res.status(201).json(newMsg);
  });

  // Banjar Consultation Stage
  app.post('/api/agent/start-consultation', async (req, res) => {
    const user = resolveAuthorizedUser(req, res);
    if (!user) return;
    const { projectId, idea, platform } = req.body;
    const project = appStore.getProject(projectId);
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
        buildAttempts: 0,
        maxBuildAttempts: appStore.buildLimits.maxBuildAttempts,
        createdAt: now,
        updatedAt: now,
      };

      appStore.jobs.set(jobId, job);
      project.currentJobId = jobId;
      project.updatedAt = now;

      const messages = appStore.messages.get(projectId) || [];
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
      appStore.messages.set(projectId, messages);
      appStore.save();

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
    const job = appStore.getJob(jobId);
    if (!job) {
      return res.status(404).json({ error: 'Job not found' });
    }

    const project = appStore.getProject(job.projectId);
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

    const messages = appStore.messages.get(project.id) || [];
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
    appStore.messages.set(project.id, messages);
    appStore.save();

    res.json({ jobId, spec });
  });

  // Approve PRD & Run Real Autonomous Code Generation
  app.post('/api/agent/approve-spec-and-build', (req, res) => {
    const user = resolveAuthorizedUser(req, res);
    if (!user) return;
    const { jobId } = req.body;
    const job = appStore.getJob(jobId);
    if (!job || !job.spec) {
      return res.status(404).json({ error: 'Job or PRD spec not found' });
    }
    const project = appStore.getProject(job.projectId);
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

    const messages = appStore.messages.get(job.projectId) || [];
    messages.push({
      id: 'msg_start_' + Date.now(),
      projectId: job.projectId,
      sender: 'BANJAR',
      text: 'تم اعتماد المواصفات بنجاح. سأبدأ الآن توليد ملفات المشروع المصدرية الحقيقية وحفظها في مساحة عمل معزولة ثم إجراء التحقق الثابت منها وإدراجها في قائمة انتظار عامل البناء المعزول.',
      timestamp: now,
    });
    appStore.messages.set(job.projectId, messages);
    appStore.save();

    void BanjarAgent.runAutonomousJob(jobId);

    res.json({ success: true, job });
  });

  // Job Status & Checkpoints Polling
  app.get('/api/agent/jobs/:jobId', (req, res) => {
    const user = resolveAuthorizedUser(req, res);
    if (!user) return;
    appStore.recoverExpiredLeases();
    const job = appStore.getJob(req.params.jobId);
    if (!job) {
      return res.status(404).json({ error: 'Job not found' });
    }
    const project = appStore.getProject(job.projectId);
    if (!project || !canAccessProject(user, project)) {
      return res.status(403).json({ error: 'Forbidden: access denied for this project' });
    }
    res.json(job);
  });

  // Inspect generated files for a job
  app.get('/api/agent/jobs/:jobId/files', (req, res) => {
    const user = resolveAuthorizedUser(req, res);
    if (!user) return;
    const job = appStore.getJob(req.params.jobId);
    if (!job) {
      return res.status(404).json({ error: 'Job not found' });
    }
    const project = appStore.getProject(job.projectId);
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

  // Authenticated Artifact Downloads (APK, AAB, WEBSITE_DIST, BUILD_REPORT, SOURCE_ARCHIVE)
  app.get('/api/agent/jobs/:jobId/artifacts/:kind', (req, res) => {
    const entry = ARTIFACT_SLUG_TO_KIND[String(req.params.kind || '').toLowerCase()];
    if (!entry) {
      return res.status(404).json({ error: 'Unknown artifact kind' });
    }
    return sendVerifiedArtifact(req, res, entry.kind, entry.mime);
  });

  // Legacy source archive download route
  app.get('/api/agent/jobs/:jobId/source-archive', (req, res) => {
    return sendVerifiedArtifact(req, res, 'SOURCE_ARCHIVE', 'application/gzip');
  });

  // Retry a PAUSED or FAILED job (re-queues directly to worker if verified source archive exists)
  app.post('/api/agent/jobs/:jobId/retry', (req, res) => {
    const user = resolveAuthorizedUser(req, res);
    if (!user) return;
    const job = appStore.getJob(req.params.jobId);
    if (!job || !job.spec) {
      return res.status(404).json({ error: 'Job or spec not found' });
    }
    const project = appStore.getProject(job.projectId);
    if (!project || !canAccessProject(user, project)) {
      return res.status(403).json({ error: 'Forbidden: access denied for this project' });
    }
    if (job.status !== 'FAILED' && job.status !== 'PAUSED') {
      return res.status(409).json({ error: `Job cannot be retried from status "${job.status}"` });
    }

    const now = new Date().toISOString();
    job.retryCount = (job.retryCount || 0) + 1;
    job.error = undefined;
    job.lease = undefined;
    job.updatedAt = now;

    const hasSourceArchive = Boolean(
      job.sourceArchiveUrl &&
        (job.artifacts || []).some((a) => a.kind === 'SOURCE_ARCHIVE' && resolveContainedFile(appStore.artifactsRoot, a.storagePath))
    );

    if (hasSourceArchive && req.body?.mode !== 'regenerate') {
      job.status = 'BUILD_QUEUED';
      job.buildAttempts = 0;
      job.progressPercent = 80;
      job.currentStepMessage = `تمت إعادة جدولة البناء في قائمة الانتظار (محاولة #${job.retryCount}).`;
      job.checkpoints.push({
        timestamp: now,
        step: 'BUILD_QUEUED',
        savedState: `Re-queued for isolated build worker (retry #${job.retryCount})`,
      });
      appStore.save();
      return res.json({ success: true, job, requeued: true });
    }

    job.status = 'SPEC_APPROVED';
    job.currentStepMessage = `إعادة المحاولة رقم ${job.retryCount}...`;
    job.checkpoints.push({
      timestamp: now,
      step: 'SPEC_APPROVED',
      savedState: `إعادة تشغيل توليد الكود (محاولة #${job.retryCount})`,
    });
    appStore.save();

    void BanjarAgent.runAutonomousJob(job.id);
    return res.json({ success: true, job, requeued: false });
  });

  // Pause / Resume Job (Owner control)
  app.post('/api/agent/jobs/:jobId/toggle-pause', (req, res) => {
    const user = resolveOwner(req, res);
    if (!user) return;
    const job = appStore.getJob(req.params.jobId);
    if (!job) {
      return res.status(404).json({ error: 'Job not found' });
    }

    const now = new Date().toISOString();
    if (job.status === 'PAUSED') {
      const hasSource = Boolean(job.sourceArchiveUrl && (job.artifacts || []).some((a) => a.kind === 'SOURCE_ARCHIVE'));
      if (hasSource) {
        job.status = 'BUILD_QUEUED';
        job.lease = undefined;
        job.currentStepMessage = 'تم استئناف المهمة وإعادتها إلى قائمة انتظار البناء.';
        job.checkpoints.push({ timestamp: now, step: 'BUILD_QUEUED', savedState: 'Resumed to BUILD_QUEUED by owner' });
        job.updatedAt = now;
        appStore.save();
      } else {
        job.status = 'SPEC_APPROVED';
        job.currentStepMessage = 'تم استئناف المهمة بواسطة المالك...';
        job.checkpoints.push({ timestamp: now, step: 'SPEC_APPROVED', savedState: 'Resumed by owner' });
        job.updatedAt = now;
        appStore.save();
        void BanjarAgent.runAutonomousJob(job.id);
      }
    } else {
      if (job.lease) {
        const w = appStore.getWorker(job.lease.workerId);
        if (w && w.activeJobId === job.id) {
          w.activeJobId = undefined;
          w.updatedAt = now;
        }
        job.lease = undefined;
      }
      job.status = 'PAUSED';
      job.currentStepMessage = 'تم إيقاف المهمة مؤقتاً بواسطة المالك.';
      job.checkpoints.push({
        timestamp: now,
        step: 'PAUSED',
        savedState: 'تغيير الحالة إلى PAUSED بواسطة الإدارة',
      });
      job.updatedAt = now;
      appStore.save();
    }

    res.json(job);
  });

  // Honest AAB Build Request — queues for isolated build worker with buildAabRequested flag
  app.post('/api/agent/jobs/:jobId/request-aab', (req, res) => {
    const user = resolveAuthorizedUser(req, res);
    if (!user) return;
    const job = appStore.getJob(req.params.jobId);
    if (!job || !job.spec) {
      return res.status(404).json({ error: 'Job or spec not found' });
    }
    const project = appStore.getProject(job.projectId);
    if (!project || !canAccessProject(user, project)) {
      return res.status(403).json({ error: 'Forbidden: access denied for this project' });
    }
    if (job.spec.targetPlatform !== 'ANDROID') {
      return res.status(400).json({ error: 'AAB builds are only supported for Android projects' });
    }
    if (job.files.length === 0 || !(job.artifacts || []).some((a) => a.kind === 'SOURCE_ARCHIVE')) {
      return res.status(409).json({ error: 'Generate verified source files before queuing an AAB build' });
    }

    const now = new Date().toISOString();
    job.buildAabRequested = true;
    job.buildAttempts = 0;
    job.lease = undefined;
    job.status = 'BUILD_QUEUED';
    job.currentStepMessage = 'تم إدراج طلب بناء AAB في قائمة انتظار عامل البناء المعزول (لم يُنتَج ملف AAB بعد).';
    job.updatedAt = now;
    job.checkpoints.push({
      timestamp: now,
      step: 'BUILD_QUEUED',
      savedState: 'طلب العميل إنشاء حزمة AAB؛ بانتظار عامل Gradle معزول',
    });

    const messages = appStore.messages.get(job.projectId) || [];
    messages.push({
      id: 'msg_aab_queue_' + Date.now(),
      projectId: job.projectId,
      sender: 'BANJAR',
      text: 'تم استلام طلب إنشاء حزمة AAB ووُضع المشروع في قائمة انتظار عامل البناء المعزول. لن يظهر رابط تنزيل AAB إلا بعد بنائه فعلياً والتحقق من بصمته SHA-256 وحالة توقيعه.',
      timestamp: now,
    });
    appStore.messages.set(job.projectId, messages);
    appStore.save();

    res.status(202).json({
      queued: true,
      status: job.status,
      buildAabRequested: true,
      message: job.currentStepMessage,
      sourceArchiveUrl: job.sourceArchiveUrl,
    });
  });

  // Strict legacy compatibility endpoint: never accepts external/fabricated completions
  app.post('/api/agent/jobs/:jobId/report-build', (req, res) => {
    const worker = resolveAuthorizedWorker(req, res);
    if (!worker) return;
    const job = appStore.getJob(req.params.jobId);
    if (!job) {
      return res.status(404).json({ error: 'Job not found' });
    }

    const allowedStatuses = new Set<JobStatus>(['BUILDING', 'TESTING', 'COMPLETED', 'FAILED']);
    const incomingStatus = String(req.body?.status || '') as JobStatus;
    if (!allowedStatuses.has(incomingStatus)) {
      return res.status(400).json({ error: 'Invalid build worker status' });
    }

    if (incomingStatus === 'COMPLETED') {
      return res.status(400).json({
        error: 'Use the Phase 2 worker protocol: upload verified artifacts to POST /api/worker/jobs/:jobId/artifacts and finalize via POST /api/worker/jobs/:jobId/complete.',
      });
    }

    if (incomingStatus === 'FAILED') {
      job.status = 'FAILED';
      job.error = typeof req.body?.error === 'string' ? req.body.error.slice(0, 1000) : 'Build worker reported failure';
    } else {
      job.status = incomingStatus;
      job.progressPercent = incomingStatus === 'TESTING' ? 92 : 85;
    }

    const buildMinutes = Number(req.body?.buildMinutes || 0);
    if (Number.isFinite(buildMinutes) && buildMinutes > 0) {
      appStore.recordGitHubMinutes(buildMinutes);
    }

    job.ciRunId = typeof req.body?.ciRunId === 'string' ? req.body.ciRunId.slice(0, 120) : job.ciRunId;
    job.ciRunUrl = typeof req.body?.ciRunUrl === 'string' ? req.body.ciRunUrl.slice(0, 300) : job.ciRunUrl;
    job.currentStepMessage =
      typeof req.body?.message === 'string' && req.body.message.trim()
        ? req.body.message.trim().slice(0, 500)
        : `تحديث عامل البناء: ${incomingStatus}`;
    job.updatedAt = new Date().toISOString();
    job.checkpoints.push({
      timestamp: job.updatedAt,
      step: incomingStatus,
      savedState: job.currentStepMessage,
    });
    appStore.save();

    res.json({ success: true, job });
  });

  // Approve Quote (For VIP Clients)
  app.post('/api/projects/:projectId/approve-quote', (req, res) => {
    const user = resolveAuthorizedUser(req, res);
    if (!user) return;
    const project = appStore.getProject(req.params.projectId);
    if (!project || !project.quote) {
      return res.status(404).json({ error: 'Project or quote not found' });
    }
    if (!canAccessProject(user, project)) {
      return res.status(403).json({ error: 'Forbidden: access denied for this project' });
    }

    project.quote.approved = true;
    project.updatedAt = new Date().toISOString();
    const messages = appStore.messages.get(project.id) || [];
    messages.push({
      id: 'msg_quote_ok_' + Date.now(),
      projectId: project.id,
      sender: 'USER',
      text: `وافقت على عرض السعر ($${project.quote.amountUsd}). دعنا نبدأ مرحلة المشاورة وتحديد المواصفات!`,
      timestamp: project.updatedAt,
    });
    appStore.messages.set(project.id, messages);
    appStore.save();

    res.json(project);
  });

  // Ensure unmatched /api/* and /downloads/* routes always return JSON instead of SPA HTML
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API route not found' });
  });

  app.use('/downloads', (_req, res) => {
    res.status(404).json({
      error: 'Direct unauthenticated /downloads access is disabled. Use authenticated /api/agent/jobs/:jobId/artifacts/:kind after a real worker build completes.',
    });
  });

  app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (req.path.startsWith('/api') || req.path === '/health' || req.path.startsWith('/downloads')) {
      if (err?.type === 'entity.too.large') {
        return res.status(413).json({ error: 'Request payload exceeds server limit' });
      }
      return res.status(500).json({ error: 'Internal server error' });
    }
    return next(err);
  });

  return app;
}
