import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  BuildLimitsConfig,
  ChatMessage,
  PlatformQuotas,
  PlatformType,
  Project,
  ProjectJob,
  StorageBreakdown,
  UserAccount,
  WorkerRecord,
} from './types.ts';

interface PersistedState {
  version: number;
  users: UserAccount[];
  projects: Project[];
  jobs: ProjectJob[];
  messages: Record<string, ChatMessage[]>;
  quotas: PlatformQuotas;
  workers: WorkerRecord[];
  buildLimits: BuildLimitsConfig;
}

const DEFAULT_DATA_DIR =
  process.env.MOTAWERI_DATA_DIR?.trim() || path.resolve(process.cwd(), '.motaweri-data');

const DEFAULT_BUILD_LIMITS: BuildLimitsConfig = {
  maxArtifactSizeMb: 100,
  leaseTimeoutSeconds: 600,
  maxBuildAttempts: 3,
  buildTimeoutSeconds: 900,
  maxStorageMb: 5120,
};

/**
 * Self-hosted persistent store with:
 * - Atomic write-then-rename + backup snapshot (.backup.json)
 * - Serialized write queue to avoid concurrent JSON corruption
 * - Persistent worker registry, job leases, attempts, checkpoints, and build limits
 * - Automatic expired-lease and restart recovery
 * - Safe migration from Phase 1 state files without losing records
 */
export class Store {
  readonly dataDir: string;
  readonly stateFilePath: string;
  readonly backupFilePath: string;
  readonly workspacesRoot: string;
  readonly artifactsRoot: string;

  users: Map<string, UserAccount> = new Map();
  projects: Map<string, Project> = new Map();
  jobs: Map<string, ProjectJob> = new Map();
  messages: Map<string, ChatMessage[]> = new Map();
  workers: Map<string, WorkerRecord> = new Map();
  buildLimits: BuildLimitsConfig = { ...DEFAULT_BUILD_LIMITS };
  quotas: PlatformQuotas = {
    gemini: {
      requestsToday: 0,
      maxRequestsPerDay: 1500,
      rpmCurrent: 0,
      rpmMax: 15,
      tokensThisMinute: 0,
      tokensMaxPerMinute: 1000000,
    },
    githubActions: {
      minutesUsedThisMonth: 0,
      maxFreeMinutes: 2000,
    },
    storage: {
      mbUsed: 0,
      maxMb: 5120,
    },
  };

  private writeLock: boolean = false;
  private pendingWrite: boolean = false;
  private writeChain: Promise<void> = Promise.resolve();
  private leaseSweeper?: ReturnType<typeof setInterval>;

  constructor(customDataDir?: string, enableBackgroundSweeper: boolean = true) {
    this.dataDir = customDataDir || DEFAULT_DATA_DIR;
    this.stateFilePath = path.join(this.dataDir, 'motaweri-state.json');
    this.backupFilePath = path.join(this.dataDir, 'motaweri-state.backup.json');
    this.workspacesRoot = path.join(this.dataDir, 'workspaces');
    this.artifactsRoot = path.join(this.dataDir, 'artifacts');
    this.ensureDirectories();
    this.loadOrSeed();

    if (enableBackgroundSweeper) {
      this.leaseSweeper = setInterval(() => {
        this.recoverExpiredLeases();
      }, 30_000);
      this.leaseSweeper.unref?.();
    }
  }

  stopSweeper() {
    if (this.leaseSweeper) {
      clearInterval(this.leaseSweeper);
      this.leaseSweeper = undefined;
    }
  }

  private ensureDirectories() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.mkdirSync(this.workspacesRoot, { recursive: true });
    fs.mkdirSync(this.artifactsRoot, { recursive: true });
  }

  private loadFromFile(filePath: string): Partial<PersistedState> | null {
    if (!fs.existsSync(filePath)) return null;
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      return JSON.parse(raw) as Partial<PersistedState>;
    } catch {
      return null;
    }
  }

  private loadOrSeed() {
    const parsed = this.loadFromFile(this.stateFilePath) || this.loadFromFile(this.backupFilePath);
    if (parsed) {
      this.users = new Map((parsed.users || []).map((u) => [u.id, u]));
      this.projects = new Map((parsed.projects || []).map((p) => [p.id, p]));
      this.jobs = new Map((parsed.jobs || []).map((j) => [j.id, j]));
      this.messages = new Map(Object.entries(parsed.messages || {}));
      this.workers = new Map((parsed.workers || []).map((w) => [w.id, w]));
      if (parsed.quotas) {
        this.quotas = parsed.quotas;
      }
      if (parsed.buildLimits) {
        this.buildLimits = { ...DEFAULT_BUILD_LIMITS, ...parsed.buildLimits };
        this.quotas.storage.maxMb = this.buildLimits.maxStorageMb;
      }
      this.recoverInterruptedJobs();
      this.recoverExpiredLeases();
      if (this.users.size === 0) {
        this.seedAccounts();
        this.save();
      }
      return;
    }

    this.seedAccounts();
    this.seedInitialProject();
    this.save();
  }

  /**
   * Any job left in a transient in-process phase after a restart is recovered safely:
   * - GENERATING_CODE -> PAUSED (recoverable/retryable)
   * - BUILDING / TESTING with active lease -> keeps lease until expiry (remote worker may still finish)
   *   unless lease has already expired (handled by recoverExpiredLeases).
   */
  private recoverInterruptedJobs() {
    let changed = false;
    const now = new Date().toISOString();
    for (const job of this.jobs.values()) {
      if (job.status === 'GENERATING_CODE') {
        job.status = 'PAUSED';
        job.currentStepMessage = 'تم إيقاف المهمة مؤقتاً بعد إعادة تشغيل الخادم. يمكنك استئنافها من آخر نقطة حفظ.';
        job.updatedAt = now;
        job.checkpoints.push({
          timestamp: now,
          step: 'PAUSED',
          savedState: 'Recovery: Server restarted while generating code; ready to resume or retry.',
        });
        changed = true;
      } else if ((job.status === 'BUILDING' || job.status === 'TESTING') && !job.lease) {
        job.status = 'BUILD_QUEUED';
        job.currentStepMessage = 'تمت إعادة المهمة إلى قائمة انتظار البناء بعد إعادة تشغيل الخادم.';
        job.updatedAt = now;
        job.checkpoints.push({
          timestamp: now,
          step: 'BUILD_QUEUED',
          savedState: 'Recovery: Re-queued build job with no active worker lease.',
        });
        changed = true;
      }
    }
    if (changed) {
      this.save();
    }
  }

  /**
   * Recovers jobs whose worker lease has expired without completing.
   * Re-queues while buildAttempts < maxBuildAttempts, otherwise transitions honestly to FAILED.
   */
  recoverExpiredLeases(nowMs: number = Date.now()): number {
    let recoveredCount = 0;
    const nowIso = new Date(nowMs).toISOString();

    for (const job of this.jobs.values()) {
      if (!job.lease) continue;
      if (job.status !== 'BUILDING' && job.status !== 'TESTING') {
        // Stale lease on terminal/paused job
        if (job.status === 'COMPLETED' || job.status === 'FAILED' || job.status === 'PAUSED') {
          const w = this.workers.get(job.lease.workerId);
          if (w && w.activeJobId === job.id) {
            w.activeJobId = undefined;
            w.updatedAt = nowIso;
          }
          job.lease = undefined;
          recoveredCount++;
        }
        continue;
      }

      const expMs = new Date(job.lease.expiresAt).getTime();
      if (Number.isFinite(expMs) && expMs <= nowMs) {
        const expiredWorkerId = job.lease.workerId;
        const worker = this.workers.get(expiredWorkerId);
        if (worker && worker.activeJobId === job.id) {
          worker.activeJobId = undefined;
          worker.updatedAt = nowIso;
        }

        const attempts = job.buildAttempts || 1;
        const maxAttempts = job.maxBuildAttempts || this.buildLimits.maxBuildAttempts;
        job.lease = undefined;
        job.updatedAt = nowIso;

        if (attempts < maxAttempts) {
          job.status = 'BUILD_QUEUED';
          job.progressPercent = 80;
          job.currentStepMessage = `انتهت مهلة عامل البناء (${expiredWorkerId}). تمت إعادة جدولة المهمة (المحاولة ${attempts}/${maxAttempts}).`;
          job.checkpoints.push({
            timestamp: nowIso,
            step: 'BUILD_QUEUED',
            savedState: `Expired lease from worker ${expiredWorkerId} recovered; re-queued (${attempts}/${maxAttempts})`,
          });
        } else {
          job.status = 'FAILED';
          job.error = `Worker lease expired after ${attempts}/${maxAttempts} attempt(s).`;
          job.currentStepMessage = job.error;
          job.checkpoints.push({
            timestamp: nowIso,
            step: 'FAILED',
            savedState: job.error,
          });
        }
        recoveredCount++;
      }
    }

    if (recoveredCount > 0) {
      this.save();
    }
    return recoveredCount;
  }

  /**
   * Atomically claims the next BUILD_QUEUED job matching the worker's supported platforms.
   * Synchronous check-and-set prevents race conditions between concurrent claim requests.
   */
  claimNextQueuedJob(
    workerId: string,
    workerName: string,
    supportedPlatforms: PlatformType[]
  ): ProjectJob | null {
    this.recoverExpiredLeases();

    const platformSet = new Set(supportedPlatforms);
    const now = new Date();
    const nowIso = now.toISOString();
    const leaseMs = Math.max(30, this.buildLimits.leaseTimeoutSeconds) * 1000;
    const expiresAt = new Date(now.getTime() + leaseMs).toISOString();

    const candidates = Array.from(this.jobs.values())
      .filter(
        (j) =>
          j.status === 'BUILD_QUEUED' &&
          !j.lease &&
          j.spec &&
          j.sourceArchiveUrl &&
          platformSet.has(j.spec.targetPlatform) &&
          (j.artifacts || []).some((a) => a.kind === 'SOURCE_ARCHIVE')
      )
      .sort((a, b) => new Date(a.updatedAt).getTime() - new Date(b.updatedAt).getTime());

    const chosen = candidates[0];
    if (!chosen) return null;

    const attempt = (chosen.buildAttempts || 0) + 1;
    const maxAttempts = chosen.maxBuildAttempts || this.buildLimits.maxBuildAttempts;
    if (attempt > maxAttempts) {
      chosen.status = 'FAILED';
      chosen.error = `Exceeded maximum build attempts (${maxAttempts}).`;
      chosen.updatedAt = nowIso;
      this.save();
      return null;
    }

    const leaseId = `lease_${crypto.randomBytes(12).toString('hex')}`;
    chosen.status = 'BUILDING';
    chosen.progressPercent = 82;
    chosen.buildAttempts = attempt;
    chosen.maxBuildAttempts = maxAttempts;
    chosen.buildEnvironment = `self-hosted-worker:${workerId}`;
    chosen.lease = {
      workerId,
      workerName,
      leaseId,
      claimedAt: nowIso,
      expiresAt,
      attempt,
    };
    chosen.currentStepMessage = `تم استلام المهمة بواسطة عامل البناء المعزول (${workerName}) — المحاولة ${attempt}/${maxAttempts}.`;
    chosen.updatedAt = nowIso;
    chosen.checkpoints.push({
      timestamp: nowIso,
      step: 'BUILDING',
      savedState: `Claimed by worker ${workerId} (lease=${leaseId}, attempt=${attempt}/${maxAttempts})`,
    });

    const worker = this.workers.get(workerId);
    if (worker) {
      worker.activeJobId = chosen.id;
      worker.lastSeenAt = nowIso;
      worker.updatedAt = nowIso;
    }

    this.save();
    return chosen;
  }

  /**
   * Releases any active leases held by a revoked worker and returns those jobs to BUILD_QUEUED.
   */
  releaseWorkerLeases(workerId: string): number {
    let released = 0;
    const nowIso = new Date().toISOString();
    for (const job of this.jobs.values()) {
      if (job.lease?.workerId === workerId && (job.status === 'BUILDING' || job.status === 'TESTING')) {
        job.lease = undefined;
        job.status = 'BUILD_QUEUED';
        job.progressPercent = 80;
        job.currentStepMessage = `تم إلغاء صلاحية عامل البناء (${workerId}) وإعادة المهمة إلى قائمة الانتظار.`;
        job.updatedAt = nowIso;
        job.checkpoints.push({
          timestamp: nowIso,
          step: 'BUILD_QUEUED',
          savedState: `Worker ${workerId} revoked; job lease released back to queue.`,
        });
        released++;
      }
    }
    if (released > 0) {
      this.save();
    }
    return released;
  }

  getHeartbeatIntervalSeconds(): number {
    const safeLeaseSec = Math.max(20, this.buildLimits.leaseTimeoutSeconds || 600);
    return Math.max(5, Math.min(60, Math.floor(safeLeaseSec / 4)));
  }

  /**
   * Atomically renews an active build lease ONLY if:
   * - the worker exists and is not revoked,
   * - the job is in BUILDING or TESTING,
   * - both workerId and leaseId match the active lease exactly,
   * - the lease has not already expired.
   */
  renewJobLease(
    jobId: string,
    workerId: string,
    leaseId: string,
    nowMs: number = Date.now()
  ): { ok: boolean; job?: ProjectJob; reason?: string } {
    this.recoverExpiredLeases(nowMs);

    const worker = this.workers.get(workerId);
    if (!worker || worker.revoked) {
      return { ok: false, reason: 'Worker is unknown or revoked' };
    }

    const job = this.jobs.get(jobId);
    if (!job) {
      return { ok: false, reason: 'Job not found' };
    }
    if (job.status !== 'BUILDING' && job.status !== 'TESTING') {
      return { ok: false, reason: `Job status "${job.status}" does not hold an active build lease` };
    }
    if (!job.lease || !leaseId || job.lease.workerId !== workerId || job.lease.leaseId !== leaseId) {
      return { ok: false, reason: 'Lease ownership or leaseId mismatch' };
    }

    const expMs = new Date(job.lease.expiresAt).getTime();
    if (!Number.isFinite(expMs) || expMs <= nowMs) {
      return { ok: false, reason: 'Job lease has already expired' };
    }

    const nowIso = new Date(nowMs).toISOString();
    const leaseMs = Math.max(30, this.buildLimits.leaseTimeoutSeconds) * 1000;
    job.lease.expiresAt = new Date(nowMs + leaseMs).toISOString();
    job.updatedAt = nowIso;
    worker.lastSeenAt = nowIso;
    worker.updatedAt = nowIso;
    this.save();
    return { ok: true, job };
  }

  private seedAccounts() {
    const now = new Date().toISOString();
    const owner: UserAccount = {
      id: 'usr_owner',
      name: 'محمد طاهر (المالك)',
      email: 'owner@motaweri.com',
      role: 'OWNER',
      freeTrialUsed: { androidApp: true, website: true },
      createdAt: now,
    };

    const regular: UserAccount = {
      id: 'usr_regular_1',
      name: 'أحمد السعيد (عميل عادي)',
      email: 'ahmed@client.com',
      role: 'REGULAR_CLIENT',
      freeTrialUsed: { androidApp: false, website: false },
      createdAt: now,
    };

    const vip: UserAccount = {
      id: 'usr_vip_1',
      name: 'سارة خالد (عميل مميز VIP)',
      email: 'sara.tech@company.com',
      role: 'VIP_CLIENT',
      freeTrialUsed: { androidApp: true, website: true },
      createdAt: now,
    };

    this.users.set(owner.id, owner);
    this.users.set(regular.id, regular);
    this.users.set(vip.id, vip);
  }

  private seedInitialProject() {
    const vip = this.users.get('usr_vip_1');
    if (!vip) return;

    const now = new Date().toISOString();
    const initialProject: Project = {
      id: 'proj_demo_vip',
      title: 'تطبيق متجر العطور الفاخرة (Android)',
      description: 'تطبيق أندرويد متكامل لتصفح العطور وإتمام الطلبات مع سلة شراء وإشعارات شحن.',
      platform: 'ANDROID',
      ownerId: vip.id,
      assignedToRole: 'VIP_CLIENT',
      quote: {
        amountUsd: 120,
        approved: true,
        featuresSummary: 'تطبيق Android، كود نظيف Kotlin + Jetpack Compose، نظام إشعارات وسلة شراء.',
      },
      versions: [],
      createdAt: new Date(Date.now() - 86400000).toISOString(),
      updatedAt: now,
    };

    this.projects.set(initialProject.id, initialProject);
    this.messages.set(initialProject.id, [
      {
        id: 'msg_welcome_1',
        projectId: initialProject.id,
        sender: 'BANJAR',
        text: 'مرحباً سارة! أنا بَنْجَر (BANJAR). هذا المشروع جاهز لبدء مرحلة المشاورة الفنية وتوليد وثيقة PRD ثم توليد ملفات المصدر الحقيقية القابلة للبناء والتدقيق. لم يُبنَ أي ملف APK بعد.',
        timestamp: now,
      },
    ]);
  }

  private serializePayload(): string {
    const payload: PersistedState = {
      version: 2,
      users: Array.from(this.users.values()),
      projects: Array.from(this.projects.values()),
      jobs: Array.from(this.jobs.values()),
      messages: Object.fromEntries(this.messages.entries()),
      quotas: this.quotas,
      workers: Array.from(this.workers.values()),
      buildLimits: this.buildLimits,
    };
    return JSON.stringify(payload, null, 2);
  }

  private flushSync() {
    this.ensureDirectories();
    const serialized = this.serializePayload();
    const tmpPath = `${this.stateFilePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    const fd = fs.openSync(tmpPath, 'w');
    try {
      fs.writeFileSync(fd, serialized, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (fs.existsSync(this.stateFilePath)) {
      fs.copyFileSync(this.stateFilePath, this.backupFilePath);
    }
    fs.renameSync(tmpPath, this.stateFilePath);
  }

  /**
   * Serialized atomic persistence: prevents overlapping writes from corrupting state JSON.
   */
  save() {
    if (this.writeLock) {
      this.pendingWrite = true;
      return;
    }
    this.writeLock = true;
    try {
      do {
        this.pendingWrite = false;
        this.flushSync();
      } while (this.pendingWrite);
    } catch (err) {
      console.error('[MOTAWERI Store] Failed to persist state:', err);
    } finally {
      this.writeLock = false;
    }
  }

  async saveAsync(): Promise<void> {
    this.writeChain = this.writeChain.then(() => {
      this.save();
    });
    return this.writeChain;
  }

  getUser(id: string) {
    return this.users.get(id);
  }

  getProject(id: string) {
    return this.projects.get(id);
  }

  getJob(id: string) {
    return this.jobs.get(id);
  }

  getWorker(id: string) {
    return this.workers.get(id);
  }

  recordGeminiCall(tokens: number = 500) {
    this.quotas.gemini.requestsToday += 1;
    this.quotas.gemini.tokensThisMinute += tokens;
    this.quotas.gemini.rpmCurrent = Math.min(this.quotas.gemini.rpmMax, this.quotas.gemini.rpmCurrent + 1);
    this.save();
  }

  recordGitHubMinutes(minutes: number) {
    if (minutes > 0) {
      this.quotas.githubActions.minutesUsedThisMonth += minutes;
      this.save();
    }
  }

  getStorageBreakdown(): StorageBreakdown {
    const dirBytes = (dir: string): { bytes: number; files: number } => {
      let bytes = 0;
      let files = 0;
      if (!fs.existsSync(dir)) return { bytes, files };
      const walk = (p: string) => {
        for (const entry of fs.readdirSync(p, { withFileTypes: true })) {
          const full = path.join(p, entry.name);
          if (entry.isDirectory()) walk(full);
          else if (entry.isFile()) {
            bytes += fs.statSync(full).size;
            files++;
          }
        }
      };
      walk(dir);
      return { bytes, files };
    };

    const ws = dirBytes(this.workspacesRoot);
    const art = dirBytes(this.artifactsRoot);
    const stateFileBytes = fs.existsSync(this.stateFilePath)
      ? fs.statSync(this.stateFilePath).size
      : 0;
    const totalBytes = ws.bytes + art.bytes + stateFileBytes;
    const totalMb = Number((totalBytes / (1024 * 1024)).toFixed(3));

    return {
      workspacesBytes: ws.bytes,
      artifactsBytes: art.bytes,
      stateFileBytes,
      totalBytes,
      totalMb,
      maxStorageMb: this.buildLimits.maxStorageMb,
      activeWorkspacesCount: ws.files,
      verifiedArtifactsCount: art.files,
    };
  }

  recalculateStorageUsageMb() {
    const stats = this.getStorageBreakdown();
    this.quotas.storage.mbUsed = stats.totalMb;
    this.quotas.storage.maxMb = this.buildLimits.maxStorageMb;
    this.save();
  }
}

export const store = new Store();
