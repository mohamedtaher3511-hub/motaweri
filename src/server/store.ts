import { UserAccount, Project, ProjectJob, ChatMessage, PlatformQuotas, UserRole } from './types.ts';

// In-Memory store simulating the persistent backend database (Firestore representation)
class Store {
  users: Map<string, UserAccount> = new Map();
  projects: Map<string, Project> = new Map();
  jobs: Map<string, ProjectJob> = new Map();
  messages: Map<string, ChatMessage[]> = new Map(); // projectId -> messages
  quotas: PlatformQuotas = {
    gemini: {
      requestsToday: 42,
      maxRequestsPerDay: 1500,
      rpmCurrent: 1,
      rpmMax: 15,
      tokensThisMinute: 4200,
      tokensMaxPerMinute: 1000000,
    },
    githubActions: {
      minutesUsedThisMonth: 184,
      maxFreeMinutes: 2000,
    },
    storage: {
      mbUsed: 142.5,
      maxMb: 5120, // 5GB free tier
    },
  };

  constructor() {
    this.seedInitialData();
  }

  private seedInitialData() {
    // 1. Owner account
    const owner: UserAccount = {
      id: 'usr_owner',
      name: 'محمد طاهر (المالك)',
      email: 'owner@motaweri.com',
      role: 'OWNER',
      freeTrialUsed: { androidApp: true, website: true },
      createdAt: new Date().toISOString(),
    };

    // 2. Regular Client account (Free Trial active)
    const regular: UserAccount = {
      id: 'usr_regular_1',
      name: 'أحمد السعيد (عميل عادي)',
      email: 'ahmed@client.com',
      role: 'REGULAR_CLIENT',
      freeTrialUsed: { androidApp: false, website: false },
      createdAt: new Date().toISOString(),
    };

    // 3. VIP Client account (Direct Banjar access)
    const vip: UserAccount = {
      id: 'usr_vip_1',
      name: 'سارة خالد (عميل مميز VIP)',
      email: 'sara.tech@company.com',
      role: 'VIP_CLIENT',
      freeTrialUsed: { androidApp: true, website: true },
      createdAt: new Date().toISOString(),
    };

    this.users.set(owner.id, owner);
    this.users.set(regular.id, regular);
    this.users.set(vip.id, vip);

    // Initial demo project for the VIP client to demonstrate Banjar's capabilities
    const demoProject: Project = {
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
      versions: [
        {
          versionCode: 1,
          versionName: '1.0.0',
          releaseDate: '2026-12-08',
          apkUrl: '/downloads/demo_store_v1.0.0.apk',
          aabUrl: '/downloads/demo_store_v1.0.0.aab',
          changes: ['الإصدار الأولي المستقر', 'تصميم واجهات حديثة بتوافق Android 5.0+'],
        },
      ],
      createdAt: new Date(Date.now() - 86400000).toISOString(),
      updatedAt: new Date().toISOString(),
    };

    this.projects.set(demoProject.id, demoProject);

    // Seed initial messages for demo project
    this.messages.set(demoProject.id, [
      {
        id: 'msg_1',
        projectId: demoProject.id,
        sender: 'BANJAR',
        text: 'مرحباً سارة! أنا بَنْجَر (BANJAR)، وكيلك البرمجي المستقل. قمت بتحليل فكرة تطبيق متجر العطور وأعددت وثيقة المواصفات الفنية وبنيت الإصدار الأول بنجاح.',
        timestamp: new Date(Date.now() - 3600000).toISOString(),
      },
      {
        id: 'msg_2',
        projectId: demoProject.id,
        sender: 'BANJAR',
        text: 'تم بناء ملف APK وتوقيعه بنجاح واجتياز فحوصات Robolectric وLint بنسبة 100%. يمكنك تنزيل الـ APK وتجربته، أو طلب إنشاء AAB لنشره على متجر Google Play.',
        timestamp: new Date(Date.now() - 1800000).toISOString(),
        metadata: {
          type: 'DELIVERY_CARD',
          data: {
            versionName: '1.0.0',
            apkSizeMb: 18.4,
            sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
            apkUrl: '/downloads/demo_store_v1.0.0.apk',
            aabReady: true,
            aabUrl: '/downloads/demo_store_v1.0.0.aab',
          },
        },
      },
    ]);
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
  }

  recordGitHubMinutes(minutes: number = 3) {
    this.quotas.githubActions.minutesUsedThisMonth += minutes;
  }
}

export const store = new Store();
