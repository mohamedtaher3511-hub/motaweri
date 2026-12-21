import fs from 'fs';
import path from 'path';
import {
  UserAccount,
  Project,
  ProjectJob,
  ChatMessage,
  PlatformQuotas,
} from './types.ts';

interface PersistedState {
  version: number;
  users: UserAccount[];
  projects: Project[];
  jobs: ProjectJob[];
  messages: Record<string, ChatMessage[]>;
  quotas: PlatformQuotas;
}

const DEFAULT_DATA_DIR = process.env.MOTAWERI_DATA_DIR?.trim() || path.resolve(process.cwd(), '.motaweri-data');

/**
 * Self-hosted persistent JSON store (atomic write-then-rename) so accounts, projects,
 * jobs, checkpoints, messages, and quotas survive server restarts without external paid DBs.
 */
class Store {
  readonly dataDir: string;
  readonly stateFilePath: string;
  readonly workspacesRoot: string;
  readonly artifactsRoot: string;

  users: Map<string, UserAccount> = new Map();
  projects: Map<string, Project> = new Map();
  jobs: Map<string, ProjectJob> = new Map();
  messages: Map<string, ChatMessage[]> = new Map();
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

  constructor(customDataDir?: string) {
    this.dataDir = customDataDir || DEFAULT_DATA_DIR;
    this.stateFilePath = path.join(this.dataDir, 'motaweri-state.json');
    this.workspacesRoot = path.join(this.dataDir, 'workspaces');
    this.artifactsRoot = path.join(this.dataDir, 'artifacts');
    this.ensureDirectories();
    this.loadOrSeed();
  }

  private ensureDirectories() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.mkdirSync(this.workspacesRoot, { recursive: true });
    fs.mkdirSync(this.artifactsRoot, { recursive: true });
  }

  private loadOrSeed() {
    if (fs.existsSync(this.stateFilePath)) {
      try {
        const raw = fs.readFileSync(this.stateFilePath, 'utf8');
        const parsed = JSON.parse(raw) as Partial<PersistedState>;
        this.users = new Map((parsed.users || []).map((u) => [u.id, u]));
        this.projects = new Map((parsed.projects || []).map((p) => [p.id, p]));
        this.jobs = new Map((parsed.jobs || []).map((j) => [j.id, j]));
        this.messages = new Map(Object.entries(parsed.messages || {}));
        if (parsed.quotas) {
          this.quotas = parsed.quotas;
        }
        this.recoverInterruptedJobs();
        if (this.users.size === 0) {
          this.seedAccounts();
          this.save();
        }
        return;
      } catch (err) {
        console.warn('[MOTAWERI Store] Failed to read persisted state, starting clean:', err);
      }
    }

    this.seedAccounts();
    this.seedInitialProject();
    this.save();
  }

  /**
   * Any job left in an active transient phase when the server restarted is moved
   * honestly to PAUSED (recoverable) instead of pretending it completed.
   */
  private recoverInterruptedJobs() {
    let changed = false;
    const now = new Date().toISOString();
    for (const job of this.jobs.values()) {
      if (job.status === 'GENERATING_CODE' || job.status === 'BUILDING' || job.status === 'TESTING') {
        job.status = 'PAUSED';
        job.currentStepMessage = 'تم إيقاف المهمة مؤقتاً بعد إعادة تشغيل الخادم. يمكنك استئنافها من آخر نقطة حفظ.';
        job.updatedAt = now;
        job.checkpoints.push({
          timestamp: now,
          step: 'PAUSED',
          savedState: 'Recovery: Server restarted while job was active; ready to resume or retry.',
        });
        changed = true;
      }
    }
    if (changed) {
      this.save();
    }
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
    // Seed a real project ready for consultation — NO fake APK, NO fake AAB, NO fake SHA-256.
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

  save() {
    try {
      this.ensureDirectories();
      const payload: PersistedState = {
        version: 1,
        users: Array.from(this.users.values()),
        projects: Array.from(this.projects.values()),
        jobs: Array.from(this.jobs.values()),
        messages: Object.fromEntries(this.messages.entries()),
        quotas: this.quotas,
      };
      const tmpPath = `${this.stateFilePath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
      fs.renameSync(tmpPath, this.stateFilePath);
    } catch (err) {
      console.error('[MOTAWERI Store] Failed to persist state:', err);
    }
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

  recalculateStorageUsageMb() {
    let totalBytes = 0;
    const walk = (dir: string) => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile()) {
          totalBytes += fs.statSync(full).size;
        }
      }
    };
    walk(this.workspacesRoot);
    walk(this.artifactsRoot);
    this.quotas.storage.mbUsed = Number((totalBytes / (1024 * 1024)).toFixed(3));
    this.save();
  }
}

export const store = new Store();
