import {
  ConsultationQuestion,
  GeneratedFile,
  GenerationMetadata,
  GenerationOrigin,
  PlatformType,
  ProjectJob,
  ProjectSpec,
} from './types.ts';
import { store } from './store.ts';
import { BuildEngine } from './buildEngine.ts';
import { BanjarAiProvider, createConfiguredAiProvider } from './aiProvider.ts';
import {
  buildAndroidFallbackProject,
  buildWebsiteFallbackProject,
} from './projectTemplates.ts';
import {
  detectLanguageFromPath,
  extractSdkVersion,
  sanitizeAndroidPackageName,
  scanContentForSecrets,
  sha256Hex,
  validateSafeProjectPath,
} from './security.ts';

const CONSULTATION_SCHEMA = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      question: { type: 'string' },
      category: { type: 'string', enum: ['features', 'design', 'architecture', 'monetization'] },
      options: { type: 'array', items: { type: 'string' } },
    },
    required: ['id', 'question', 'category', 'options'],
  },
};

const SPEC_SCHEMA = {
  type: 'object',
  properties: {
    appName: { type: 'string' },
    packageName: { type: 'string' },
    targetPlatform: { type: 'string', enum: ['ANDROID', 'WEBSITE'] },
    minAndroidVersion: { type: 'string' },
    targetAndroidVersion: { type: 'string' },
    minSdkLevel: { type: 'integer' },
    targetSdkLevel: { type: 'integer' },
    summary: { type: 'string' },
    features: { type: 'array', items: { type: 'string' } },
    architecture: { type: 'string' },
    uiScreens: { type: 'array', items: { type: 'string' } },
    dependencies: { type: 'array', items: { type: 'string' } },
    securityNote: { type: 'string' },
    playProtectNote: { type: 'string' },
    estimatedBuildMinutes: { type: 'integer' },
  },
  required: ['appName', 'packageName', 'targetPlatform', 'summary', 'features', 'architecture', 'uiScreens'],
};

const GENERATED_PROJECT_SCHEMA = {
  type: 'object',
  properties: {
    files: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          language: { type: 'string' },
          content: { type: 'string' },
        },
        required: ['path', 'language', 'content'],
      },
    },
  },
  required: ['files'],
};

export interface CodeGenerationOptions {
  providerOverride?: BanjarAiProvider;
  allowFallback?: boolean;
}

export interface CodeGenerationResult {
  files: GeneratedFile[];
  metadata: GenerationMetadata;
}

function buildFallbackConsultation(platform: PlatformType): ConsultationQuestion[] {
  if (platform === 'ANDROID') {
    return [
      {
        id: 'q1',
        question: 'ما هو النمط التصميمي المفضل لواجهات التطبيق؟',
        category: 'design',
        options: [
          'تصميم عصري داكن (Dark Material 3)',
          'تصميم نظيف فاتح (Clean Minimal Material 3)',
          'تصميم بألوان هوية العلامة التجارية',
        ],
      },
      {
        id: 'q2',
        question: 'كيف ترغب في معالجة البيانات عند انقطاع الاتصال بالإنترنت؟',
        category: 'architecture',
        options: [
          'تخزين محلي داخل الجهاز (Offline First)',
          'تخزين مؤقت للبيانات في الذاكرة فقط',
          'عرض حالة انقطاع الاتصال بوضوح',
        ],
      },
      {
        id: 'q3',
        question: 'ما هي آلية التنبيهات المطلوبة؟',
        category: 'features',
        options: [
          'إشعارات محلية داخل الجهاز',
          'بدون إشعارات في الإصدار الأول',
        ],
      },
    ];
  }

  return [
    {
      id: 'q1',
      question: 'ما هو النمط اللوني الأنسب للموقع؟',
      category: 'design',
      options: [
        'الوضع الليلي عالي التباين',
        'الوضع الفاتح النظيف',
        'دعم التبديل بين الفاتح والداكن',
      ],
    },
    {
      id: 'q2',
      question: 'ما نوع هيكل الموقع المطلوب؟',
      category: 'architecture',
      options: [
        'موقع صفحة واحدة متجاوب وسريع',
        'لوحة تحكم متعددة الأقسام والتبويبات',
      ],
    },
    {
      id: 'q3',
      question: 'كيف ترغب في حفظ تفضيلات المستخدم؟',
      category: 'features',
      options: [
        'تخزين محلي في المتصفح (localStorage)',
        'بدون تخزين دائم في هذا الإصدار',
      ],
    },
  ];
}

function buildFallbackSpec(
  idea: string,
  platform: PlatformType,
  answers: Record<string, string>
): ProjectSpec {
  const appName = (idea || '').trim().slice(0, 40) || (platform === 'ANDROID' ? 'تطبيق مُطوّري' : 'موقع مُطوّري');
  const asciiSlug = appName
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 15);
  const packageName = sanitizeAndroidPackageName(`com.motaweri.${asciiSlug || 'clientapp'}`);
  const answerSummary = Object.values(answers || {}).filter(Boolean).join(' • ');

  return {
    appName,
    packageName,
    targetPlatform: platform,
    minAndroidVersion: 'Android 5.0 (API 21)',
    targetAndroidVersion: 'Android 15 (API 35)',
    minSdkLevel: 21,
    targetSdkLevel: 35,
    summary: `مشروع ${platform === 'ANDROID' ? 'Android' : 'ويب'} مبني وفق الفكرة: ${idea}${answerSummary ? ` (${answerSummary})` : ''}`,
    features: [
      'واجهات مستخدم عربية RTL متجاوبة',
      'فصل واضح بين الواجهات والبيانات',
      'خلو الكود من أي مفاتيح API أو أسرار',
      platform === 'ANDROID'
        ? 'دعم Kotlin وJetpack Compose وMaterial 3'
        : 'بنية React وTypeScript وVite جاهزة للبناء',
    ],
    architecture:
      platform === 'ANDROID'
        ? 'Kotlin + Jetpack Compose + Material 3'
        : 'React + TypeScript + Vite',
    uiScreens:
      platform === 'ANDROID'
        ? ['الرئيسية (HomeScreen)', 'قائمة المميزات', 'التفاصيل']
        : ['الرئيسية', 'المميزات', 'الأقسام'],
    dependencies:
      platform === 'ANDROID'
        ? ['androidx.core:core-ktx', 'androidx.activity:activity-compose', 'androidx.compose.material3']
        : ['react', 'react-dom', 'vite', 'typescript'],
    securityNote: 'لا يتم تضمين أي مفاتيح API أو أسرار داخل الكود الناتج، مع فحص المسارات النسبية لمنع الخروج من مساحة العمل.',
    playProtectNote: 'لم يُبنَ ملف APK بعد. قد يظهر تحذير Play Protect الروتيني عند التثبيت اليدوي (Sideload) بعد البناء الفعلي.',
    estimatedBuildMinutes: platform === 'ANDROID' ? 4 : 1,
    generationOrigin: 'fallback',
    generationModel: 'fallback-template',
  };
}

function validateGeneratedFilesPayload(
  rawPayload: any,
  origin: GenerationOrigin
): { accepted: GeneratedFile[]; rejectedPaths: string[]; secretFindings: string[] } {
  const accepted: GeneratedFile[] = [];
  const rejectedPaths: string[] = [];
  const secretFindings: string[] = [];
  const seenPaths = new Set<string>();

  if (!rawPayload || !Array.isArray(rawPayload.files)) {
    throw new Error('Generated code payload must be a JSON object with a "files" array');
  }

  for (const item of rawPayload.files) {
    if (!item || typeof item !== 'object') {
      rejectedPaths.push('<non-object-entry>');
      continue;
    }
    const rawPath = typeof item.path === 'string' ? item.path : '';
    const content = typeof item.content === 'string' ? item.content : null;
    if (content === null || !rawPath) {
      rejectedPaths.push(rawPath || '<missing-path-or-content>');
      continue;
    }

    const pathCheck = validateSafeProjectPath(rawPath);
    if (!pathCheck.valid || !pathCheck.normalizedPath) {
      rejectedPaths.push(`${rawPath} (${pathCheck.reason})`);
      continue;
    }

    const normalizedPath = pathCheck.normalizedPath;
    if (seenPaths.has(normalizedPath)) {
      continue;
    }

    const secrets = scanContentForSecrets(normalizedPath, content);
    if (secrets.length > 0) {
      secretFindings.push(...secrets);
      rejectedPaths.push(`${normalizedPath} (hardcoded secret detected)`);
      continue;
    }

    const finalContent = content.endsWith('\n') ? content : `${content}\n`;
    const language =
      typeof item.language === 'string' && item.language.trim()
        ? item.language.trim().toLowerCase()
        : detectLanguageFromPath(normalizedPath);

    seenPaths.add(normalizedPath);
    accepted.push({
      path: normalizedPath,
      language,
      content: finalContent,
      size: Buffer.byteLength(finalContent, 'utf8'),
      sha256: sha256Hex(finalContent),
      origin,
    });
  }

  return { accepted, rejectedPaths, secretFindings };
}

export class BanjarAgent {
  private static readonly activeJobRuns = new Set<string>();

  static async generateConsultationQuestions(
    idea: string,
    platform: PlatformType,
    providerOverride?: BanjarAiProvider
  ): Promise<{ questions: ConsultationQuestion[]; origin: GenerationOrigin; model: string }> {
    const provider = providerOverride || createConfiguredAiProvider();
    if (provider.status.configured) {
      try {
        const result = await provider.generateJson<ConsultationQuestion[]>({
          systemInstruction:
            'أنت المهندس المعماري بَنْجَر (BANJAR) في منصة مُطوّري. أجب دائماً بصيغة JSON مطابقة للمخطط فقط دون أي شرح إضافي.',
          prompt: `فكرة المشروع: "${idea}"
المنصة المستهدفة: ${platform === 'ANDROID' ? 'تطبيق Android (Kotlin + Jetpack Compose)' : 'موقع ويب (React + TypeScript + Vite)'}
المطلوب: توليد 3 أسئلة استشارية دقيقة ومحددة لهذه الفكرة قبل كتابة الكود (التصميم، المعمارية، الميزات).`,
          schema: CONSULTATION_SCHEMA,
          thinkingLevel: 'low',
        });

        if (provider.status.provider === 'gemini') {
          store.recordGeminiCall(result.estimatedTokens);
        }

        if (Array.isArray(result.data) && result.data.length > 0) {
          const valid = result.data.filter(
            (q) => q && typeof q.id === 'string' && typeof q.question === 'string' && Array.isArray(q.options) && q.options.length >= 2
          );
          if (valid.length > 0) {
            return {
              questions: valid.slice(0, 5),
              origin: result.provider,
              model: result.model,
            };
          }
        }
      } catch (err) {
        console.warn('[BANJAR] Consultation AI call failed, using explicit fallback:', err);
      }
    }

    return {
      questions: buildFallbackConsultation(platform),
      origin: 'fallback',
      model: 'fallback-template',
    };
  }

  static async generateSpec(
    idea: string,
    platform: PlatformType,
    answers: Record<string, string>,
    providerOverride?: BanjarAiProvider
  ): Promise<ProjectSpec> {
    const provider = providerOverride || createConfiguredAiProvider();
    if (provider.status.configured) {
      try {
        const result = await provider.generateJson<Partial<ProjectSpec>>({
          systemInstruction:
            'أنت المهندس المعماري بَنْجَر (BANJAR). قم بإعداد وثيقة مواصفات فنية (PRD) بصيغة JSON مطابقة للمخطط فقط. لا تضع أي مفاتيح API في المواصفات.',
          prompt: `فكرة المشروع: "${idea}"
المنصة المستهدفة: ${platform}
إجابات العميل في المشاورة: ${JSON.stringify(answers || {})}
أنشئ PRD مفصّلة وواقعية. لـ Android استخدم minSdkLevel بين 21 و26 وtargetSdkLevel = 35.`,
          schema: SPEC_SCHEMA,
          thinkingLevel: 'medium',
        });

        if (provider.status.provider === 'gemini') {
          store.recordGeminiCall(result.estimatedTokens);
        }

        const parsed = result.data;
        if (parsed && parsed.appName && Array.isArray(parsed.features) && parsed.features.length > 0) {
          const minSdkLevel = extractSdkVersion(parsed.minSdkLevel ?? parsed.minAndroidVersion, 21);
          const targetSdkLevel = Math.max(minSdkLevel, extractSdkVersion(parsed.targetSdkLevel ?? parsed.targetAndroidVersion, 35));
          return {
            appName: parsed.appName,
            packageName: sanitizeAndroidPackageName(parsed.packageName || 'com.motaweri.generatedapp'),
            targetPlatform: platform,
            minAndroidVersion: parsed.minAndroidVersion || `Android (API ${minSdkLevel})`,
            targetAndroidVersion: parsed.targetAndroidVersion || `Android (API ${targetSdkLevel})`,
            minSdkLevel,
            targetSdkLevel,
            summary: parsed.summary || idea,
            features: parsed.features,
            architecture:
              parsed.architecture ||
              (platform === 'ANDROID' ? 'Kotlin + Jetpack Compose + Material 3' : 'React + TypeScript + Vite'),
            uiScreens: Array.isArray(parsed.uiScreens) && parsed.uiScreens.length > 0 ? parsed.uiScreens : ['HomeScreen'],
            dependencies: Array.isArray(parsed.dependencies) ? parsed.dependencies : [],
            securityNote:
              parsed.securityNote ||
              'لا توجد مفاتيح API أو أسرار داخل الكود الناتج، ويتم التحقق من المسارات النسبية لمنع الخروج من مساحة العمل.',
            playProtectNote:
              parsed.playProtectNote ||
              'لم يُبنَ ملف APK بعد. قد يظهر تحذير Play Protect الروتيني عند التثبيت اليدوي بعد البناء الفعلي.',
            estimatedBuildMinutes:
              typeof parsed.estimatedBuildMinutes === 'number' && parsed.estimatedBuildMinutes > 0
                ? parsed.estimatedBuildMinutes
                : platform === 'ANDROID'
                ? 4
                : 1,
            generationOrigin: result.provider,
            generationModel: result.model,
          };
        }
      } catch (err) {
        console.warn('[BANJAR] Spec AI call failed, using explicit fallback:', err);
      }
    }

    return buildFallbackSpec(idea, platform, answers);
  }

  /**
   * Generates real, validated source files from the approved PRD and consultation answers.
   * Rejects unsafe paths and secrets, never mislabels fallback files as Gemini output.
   */
  static async generateFiles(
    spec: ProjectSpec,
    answers: Record<string, string> = {},
    options: CodeGenerationOptions = {}
  ): Promise<CodeGenerationResult> {
    const provider = options.providerOverride || createConfiguredAiProvider();
    const allowFallback = options.allowFallback ?? true;
    const minSdk = extractSdkVersion(spec.minSdkLevel ?? spec.minAndroidVersion, 21);
    const targetSdk = Math.max(minSdk, extractSdkVersion(spec.targetSdkLevel ?? spec.targetAndroidVersion, 35));

    const fallbackScaffold =
      spec.targetPlatform === 'ANDROID'
        ? buildAndroidFallbackProject({ ...spec, minSdkLevel: minSdk, targetSdkLevel: targetSdk })
        : buildWebsiteFallbackProject(spec);

    let fallbackReason: string | undefined;
    let rejectedPaths: string[] = [];
    let secretFindings: string[] = [];

    if (provider.status.configured) {
      try {
        const platformRequirements =
          spec.targetPlatform === 'ANDROID'
            ? `Generate a complete, buildable Android project using Kotlin + Jetpack Compose + Material 3 with minSdk=${minSdk} and targetSdk=${targetSdk}.
Required files:
- settings.gradle.kts
- build.gradle.kts
- gradle.properties
- gradle/libs.versions.toml
- app/build.gradle.kts
- app/proguard-rules.pro
- app/src/main/AndroidManifest.xml
- app/src/main/res/values/strings.xml
- app/src/main/res/values/themes.xml
- app/src/main/java/<package-path>/MainActivity.kt
- Theme files (Color.kt, Type.kt, Theme.kt) and screen composable files tailored to the PRD
- At least one JUnit unit test under app/src/test/java/<package-path>/`
            : `Generate a complete, buildable React + TypeScript + Vite website runnable via "npm run build".
Required files:
- package.json (with react, react-dom, typescript, vite, @vitejs/plugin-react, @types/react, @types/react-dom, and "build": "tsc --noEmit && vite build")
- tsconfig.json
- vite.config.ts
- index.html (pointing to /src/main.tsx and <div id="root">)
- src/main.tsx
- src/index.css
- src/App.tsx
- Modular UI components under src/components/ tailored to the PRD and Arabic RTL layout.`;

        const result = await provider.generateJson<{ files: Array<{ path: string; language: string; content: string }> }>({
          systemInstruction: `You are BANJAR (بَنْجَر), a senior software engineer in MOTAWERI.
Output ONLY a valid JSON object matching { "files": [ { "path": "...", "language": "...", "content": "..." } ] }.
Strict rules:
- Use ONLY safe relative paths inside the project root (no leading "/", no "..", no backslashes, no .env, no .sh/.exe/.keystore files, no server.ts).
- NEVER include API keys, tokens, credentials, or secrets in any generated file.
- Write complete, syntactically valid source code with no placeholders or TODO stubs.`,
          prompt: `Approved PRD:
${JSON.stringify({
  appName: spec.appName,
  packageName: spec.packageName,
  targetPlatform: spec.targetPlatform,
  minSdkLevel: minSdk,
  targetSdkLevel: targetSdk,
  summary: spec.summary,
  features: spec.features,
  architecture: spec.architecture,
  uiScreens: spec.uiScreens,
}, null, 2)}

Client Consultation Answers:
${JSON.stringify(answers || {}, null, 2)}

${platformRequirements}`,
          schema: GENERATED_PROJECT_SCHEMA,
          thinkingLevel: 'medium',
        });

        if (provider.status.provider === 'gemini') {
          store.recordGeminiCall(result.estimatedTokens);
        }

        const validation = validateGeneratedFilesPayload(result.data, result.provider);
        rejectedPaths = validation.rejectedPaths;
        secretFindings = validation.secretFindings;

        if (validation.accepted.length > 0) {
          // Ensure every essential build config file exists; supplement missing ones explicitly as 'fallback'
          const mergedMap = new Map<string, GeneratedFile>();
          for (const f of validation.accepted) {
            mergedMap.set(f.path, f);
          }

          const supplementedFromFallback: string[] = [];
          for (const baseFile of fallbackScaffold) {
            if (!mergedMap.has(baseFile.path)) {
              mergedMap.set(baseFile.path, baseFile);
              supplementedFromFallback.push(baseFile.path);
            }
          }

          const finalFiles = Array.from(mergedMap.values());
          const totalBytes = finalFiles.reduce((acc, f) => acc + f.size, 0);
          const workspaceSha256 = sha256Hex(
            [...finalFiles]
              .sort((a, b) => a.path.localeCompare(b.path))
              .map((f) => `${f.path}:${f.sha256}`)
              .join('\n')
          );

          return {
            files: finalFiles,
            metadata: {
              provider: result.provider,
              model: result.model,
              origin: result.provider,
              fallbackUsed: supplementedFromFallback.length > 0,
              fallbackReason:
                supplementedFromFallback.length > 0
                  ? `Supplemented ${supplementedFromFallback.length} missing structural config file(s) from fallback scaffold: ${supplementedFromFallback.join(', ')}`
                  : undefined,
              rejectedPaths,
              secretFindings,
              generatedAt: new Date().toISOString(),
              fileCount: finalFiles.length,
              totalBytes,
              workspaceSha256,
            },
          };
        }

        fallbackReason = 'AI provider returned zero valid safe source files after validation.';
      } catch (err: any) {
        fallbackReason = err?.message || 'AI code generation failed';
        console.warn('[BANJAR] AI code generation failed:', fallbackReason);
        if (!allowFallback) {
          throw new Error(fallbackReason);
        }
      }
    } else {
      fallbackReason = 'No AI provider is configured (GEMINI_API_KEY / LOCAL_AI_BASE_URL missing).';
      if (!allowFallback) {
        throw new Error(fallbackReason);
      }
    }

    const totalBytes = fallbackScaffold.reduce((acc, f) => acc + f.size, 0);
    const workspaceSha256 = sha256Hex(
      [...fallbackScaffold]
        .sort((a, b) => a.path.localeCompare(b.path))
        .map((f) => `${f.path}:${f.sha256}`)
        .join('\n')
    );

    return {
      files: fallbackScaffold,
      metadata: {
        provider: 'fallback',
        model: 'fallback-template',
        origin: 'fallback',
        fallbackUsed: true,
        fallbackReason,
        rejectedPaths,
        secretFindings,
        generatedAt: new Date().toISOString(),
        fileCount: fallbackScaffold.length,
        totalBytes,
        workspaceSha256,
      },
    };
  }

  /**
   * Executes the real autonomous code-generation & verification pipeline WITHOUT setTimeout simulations.
   * Never marks BUILDING or COMPLETED unless a real build runner/artifact has executed and verified.
   */
  static async runAutonomousJob(jobId: string): Promise<ProjectJob | undefined> {
    if (this.activeJobRuns.has(jobId)) {
      return store.getJob(jobId);
    }

    const job = store.getJob(jobId);
    if (!job || !job.spec) return job;
    if (job.status === 'PAUSED') return job;

    this.activeJobRuns.add(jobId);
    const updateTimestamp = () => {
      job.updatedAt = new Date().toISOString();
      store.save();
    };

    try {
      // Clear any stale/fake download URLs before starting a fresh run
      job.apkDownloadUrl = undefined;
      job.aabDownloadUrl = undefined;
      job.previewUrl = undefined;
      job.error = undefined;

      // Stage 1: Real Code Generation
      job.status = 'GENERATING_CODE';
      job.progressPercent = 35;
      job.estimatedSecondsRemaining = 0;
      job.currentStepMessage = 'جارٍ توليد ملفات المشروع المصدرية والتحقق من أمان المسارات والمخطط...';
      job.checkpoints.push({
        timestamp: new Date().toISOString(),
        step: 'GENERATING_CODE',
        savedState: 'بدأت عملية توليد الكود الحقيقي من وثيقة PRD المعتمدة',
      });
      updateTimestamp();

      const generated = await this.generateFiles(job.spec, job.consultation.answers || {}, {
        allowFallback: true,
      });

      // Respect Owner pause issued during generation
      if ((store.getJob(jobId)?.status) === 'PAUSED') {
        return store.getJob(jobId);
      }

      // Stage 2: Persist isolated workspace & real source archive on disk
      const workspace = BuildEngine.writeProjectWorkspace(job.projectId, job.id, generated.files);
      const sourceArchive = BuildEngine.createSourceArchive(job.projectId, job.id, workspace.workspaceDir);

      job.files = workspace.writtenFiles;
      job.generationMeta = {
        ...generated.metadata,
        fileCount: workspace.writtenFiles.length,
        totalBytes: workspace.totalBytes,
        workspaceSha256: workspace.workspaceSha256,
      };
      job.artifacts = sourceArchive ? [sourceArchive] : [];
      job.sourceArchiveUrl = sourceArchive?.downloadUrl;
      job.status = 'CODE_GENERATED';
      job.progressPercent = 65;
      const originLabel =
        job.generationMeta.origin === 'gemini'
          ? `Gemini (${job.generationMeta.model})`
          : job.generationMeta.origin === 'local'
          ? `Local AI (${job.generationMeta.model})`
          : 'قالب احتياطي (Fallback — لم يُنتَج عبر Gemini)';

      job.currentStepMessage = `تم توليد وحفظ ${job.files.length} ملف مصدري فعلي (${originLabel}).`;
      job.checkpoints.push({
        timestamp: new Date().toISOString(),
        step: 'CODE_GENERATED',
        savedState: `حُفظت ${job.files.length} ملفات (${job.generationMeta.totalBytes} bytes) في مساحة عمل معزولة — المصدر: ${originLabel}`,
      });
      updateTimestamp();

      // Stage 3: Honest Static Source Verification (NOT fake Robolectric or Gradle!)
      const minSdk = extractSdkVersion(job.spec.minSdkLevel ?? job.spec.minAndroidVersion, 21);
      const report = BuildEngine.verifyGeneratedWorkspace(
        job.files,
        job.spec.targetPlatform,
        minSdk,
        sourceArchive
      );
      job.testReport = report;

      if (!report.passed) {
        job.status = 'FAILED';
        job.progressPercent = 65;
        job.error = `فشل التحقق الثابت من ملفات المصدر (${report.failedTests} فحص فشل من أصل ${report.totalTests}).`;
        job.currentStepMessage = job.error;
        job.checkpoints.push({
          timestamp: new Date().toISOString(),
          step: 'FAILED',
          savedState: job.error,
        });
        const msgs = store.messages.get(job.projectId) || [];
        msgs.push({
          id: 'msg_fail_' + Date.now(),
          projectId: job.projectId,
          sender: 'BANJAR',
          text: `${job.error} لا توجد روابط تحميل APK أو معاينة لأن الملفات لم تجتز التحقق.`,
          timestamp: new Date().toISOString(),
          metadata: {
            type: 'FAILURE_CARD',
            data: {
              jobId: job.id,
              reason: job.error,
              testReport: report,
            },
          },
        });
        store.messages.set(job.projectId, msgs);
        updateTimestamp();
        return job;
      }

      // Stage 4: Honest Build Queueing (do NOT fake BUILDING or COMPLETED!)
      const caps = BuildEngine.detectCapabilities();
      const canBuildLocally =
        job.spec.targetPlatform === 'ANDROID' ? caps.android.canBuildLocally : caps.website.canBuildLocally;

      job.status = 'BUILD_QUEUED';
      job.progressPercent = 80;
      job.buildEnvironment = canBuildLocally
        ? 'local-toolchain-available'
        : caps.ciDispatchConfigured
        ? 'github-actions-dispatch-ready'
        : 'awaiting-isolated-build-worker';

      job.currentStepMessage =
        job.spec.targetPlatform === 'ANDROID'
          ? 'تم التحقق من ملفات مشروع Android الحقيقية وحفظ الأرشيف المصدري. المشروع في انتظار بيئة بناء Gradle المعزولة (BUILD_QUEUED) — لم يُبنَ APK بعد.'
          : 'تم التحقق من ملفات مشروع Website الحقيقية وحفظ الأرشيف المصدري. المشروع في انتظار تنفيذ npm run build في بيئة بناء معزولة (BUILD_QUEUED).';

      job.checkpoints.push({
        timestamp: new Date().toISOString(),
        step: 'BUILD_QUEUED',
        savedState: `اجتاز ${report.passedTests}/${report.totalTests} فحوصات مصدرية ثابتة | SHA-256 (${report.sha256Scope}): ${report.sha256.slice(0, 16)}...`,
      });

      const msgs = store.messages.get(job.projectId) || [];
      msgs.push({
        id: 'msg_src_' + Date.now(),
        projectId: job.projectId,
        sender: 'BANJAR',
        text: `تم توليد ${job.files.length} ملف مصدر حقيقي وحفظها بأمان (${originLabel}) واجتياز ${report.passedTests}/${report.totalTests} فحوصات مصدرية ثابتة. الحالة الحالية: BUILD_QUEUED (بانتظار عامل البناء المعزول — لم يُبنَ APK/AAB أو يُنشر موقع بعد).`,
        timestamp: new Date().toISOString(),
        metadata: {
          type: 'SOURCE_READY_CARD',
          data: {
            jobId: job.id,
            appName: job.spec.appName,
            platform: job.spec.targetPlatform,
            fileCount: job.files.length,
            totalBytes: job.generationMeta.totalBytes,
            origin: job.generationMeta.origin,
            model: job.generationMeta.model,
            fallbackUsed: job.generationMeta.fallbackUsed,
            fallbackReason: job.generationMeta.fallbackReason,
            sourceArchiveUrl: job.sourceArchiveUrl,
            sha256: report.sha256,
            sha256Scope: report.sha256Scope,
            buildExecuted: false,
            testReport: report,
          },
        },
      });
      store.messages.set(job.projectId, msgs);
      updateTimestamp();
      return job;
    } catch (err: any) {
      job.status = 'FAILED';
      job.error = err?.message || 'Unexpected error during code generation';
      job.currentStepMessage = `فشلت العملية: ${job.error}`;
      job.checkpoints.push({
        timestamp: new Date().toISOString(),
        step: 'FAILED',
        savedState: job.error || 'Unknown failure',
      });
      const msgs = store.messages.get(job.projectId) || [];
      msgs.push({
        id: 'msg_err_' + Date.now(),
        projectId: job.projectId,
        sender: 'BANJAR',
        text: `تعذر إكمال توليد المشروع: ${job.error}. لم يتم إنشاء أي رابط تنزيل.`,
        timestamp: new Date().toISOString(),
        metadata: {
          type: 'FAILURE_CARD',
          data: {
            jobId: job.id,
            reason: job.error,
          },
        },
      });
      store.messages.set(job.projectId, msgs);
      updateTimestamp();
      return job;
    } finally {
      this.activeJobRuns.delete(jobId);
    }
  }
}
