import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import {
  ArtifactRecord,
  BuildCapabilities,
  GeneratedFile,
  PlatformType,
  TestCheckResult,
  TestResultReport,
} from './types.ts';
import {
  computeFileSha256,
  extractSdkVersion,
  resolveInsideBaseDir,
  sanitizeIdentifier,
  scanContentForSecrets,
  sha256Hex,
  validateSafeProjectPath,
} from './security.ts';
import { store } from './store.ts';
import { createConfiguredAiProvider } from './aiProvider.ts';

function commandExists(cmd: string, args: string[] = ['--version']): boolean {
  try {
    const res = spawnSync(cmd, args, {
      stdio: 'ignore',
      timeout: 4000,
    });
    return res.status === 0;
  } catch {
    return false;
  }
}

const REQUIRED_ANDROID_FILES = [
  'settings.gradle.kts',
  'build.gradle.kts',
  'gradle.properties',
  'app/build.gradle.kts',
  'app/src/main/AndroidManifest.xml',
];

const REQUIRED_WEBSITE_FILES = [
  'package.json',
  'index.html',
  'src/App.tsx',
  'src/main.tsx',
  'vite.config.ts',
  'tsconfig.json',
];

function computeWorkspaceDigest(files: GeneratedFile[]): string {
  const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path));
  const combined = sorted.map((f) => `${f.path}:${f.sha256}`).join('\n');
  return sha256Hex(combined);
}

export class BuildEngine {
  /**
   * Honestly probes available local build toolchains and AI provider configuration.
   */
  static detectCapabilities(): BuildCapabilities {
    const javaAvailable = commandExists('java', ['-version']);
    const gradleAvailable = commandExists('gradle', ['--version']);
    const sdkRoot = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || '';
    const androidSdkAvailable = Boolean(sdkRoot && fs.existsSync(sdkRoot));

    const nodeAvailable = commandExists('node', ['--version']);
    const npmAvailable = commandExists('npm', ['--version']);
    const bunAvailable = commandExists('bun', ['--version']);

    const ciDispatchConfigured = Boolean(
      process.env.GITHUB_TOKEN?.trim() && process.env.GITHUB_REPOSITORY?.trim()
    );

    const aiStatus = createConfiguredAiProvider().status;

    return {
      android: {
        javaAvailable,
        gradleAvailable,
        androidSdkAvailable,
        canBuildLocally: javaAvailable && gradleAvailable && androidSdkAvailable,
      },
      website: {
        nodeAvailable,
        npmAvailable,
        bunAvailable,
        canBuildLocally: nodeAvailable && (npmAvailable || bunAvailable),
      },
      ciDispatchConfigured,
      aiProvider: aiStatus,
    };
  }

  static getJobWorkspaceDir(projectId: string, jobId: string): string {
    const safeProject = sanitizeIdentifier(projectId);
    const safeJob = sanitizeIdentifier(jobId);
    const workspaceDir = path.resolve(store.workspacesRoot, safeProject, safeJob);
    if (!workspaceDir.startsWith(path.resolve(store.workspacesRoot) + path.sep)) {
      throw new Error('Workspace path escapes configured workspaces root');
    }
    return workspaceDir;
  }

  static getJobArtifactsDir(projectId: string, jobId: string): string {
    const safeProject = sanitizeIdentifier(projectId);
    const safeJob = sanitizeIdentifier(jobId);
    const artifactsDir = path.resolve(store.artifactsRoot, safeProject, safeJob);
    if (!artifactsDir.startsWith(path.resolve(store.artifactsRoot) + path.sep)) {
      throw new Error('Artifacts path escapes configured artifacts root');
    }
    return artifactsDir;
  }

  /**
   * Writes validated project files into an isolated workspace directory on disk,
   * rejecting path traversal and system/server targets, and computes real SHA-256 hashes
   * from the actual written files.
   */
  static writeProjectWorkspace(
    projectId: string,
    jobId: string,
    files: GeneratedFile[]
  ): { workspaceDir: string; writtenFiles: GeneratedFile[]; workspaceSha256: string; totalBytes: number } {
    const workspaceDir = this.getJobWorkspaceDir(projectId, jobId);
    fs.rmSync(workspaceDir, { recursive: true, force: true });
    fs.mkdirSync(workspaceDir, { recursive: true });

    const writtenFiles: GeneratedFile[] = [];
    let totalBytes = 0;

    for (const file of files) {
      const targetPath = resolveInsideBaseDir(workspaceDir, file.path);
      const validation = validateSafeProjectPath(file.path);
      if (!validation.valid || !validation.normalizedPath) {
        throw new Error(`Rejected unsafe file path: ${file.path}`);
      }

      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, file.content, 'utf8');

      // Compute exact SHA-256 and byte length from the actual file written on disk
      const { sha256, sizeBytes } = computeFileSha256(targetPath);
      totalBytes += sizeBytes;

      writtenFiles.push({
        ...file,
        path: validation.normalizedPath,
        size: sizeBytes,
        sha256,
      });
    }

    const workspaceSha256 = computeWorkspaceDigest(writtenFiles);
    store.recalculateStorageUsageMb();

    return { workspaceDir, writtenFiles, workspaceSha256, totalBytes };
  }

  /**
   * Packages the isolated workspace directory into a real .tar.gz source archive
   * using safe argument-array execution (no shell), and computes real SHA-256 of the archive file.
   */
  static createSourceArchive(
    projectId: string,
    jobId: string,
    workspaceDir: string
  ): ArtifactRecord | null {
    if (!fs.existsSync(workspaceDir)) {
      return null;
    }

    const artifactsDir = this.getJobArtifactsDir(projectId, jobId);
    fs.mkdirSync(artifactsDir, { recursive: true });

    const fileName = `${sanitizeIdentifier(jobId)}_source.tar.gz`;
    const archivePath = path.resolve(artifactsDir, fileName);
    if (!archivePath.startsWith(path.resolve(store.artifactsRoot) + path.sep)) {
      throw new Error('Archive output path escapes artifacts directory');
    }

    const tarResult = spawnSync('tar', ['-czf', archivePath, '-C', workspaceDir, '.'], {
      timeout: 30000,
    });

    if (tarResult.status !== 0 || !fs.existsSync(archivePath)) {
      console.warn(
        '[BuildEngine] tar archive creation failed:',
        tarResult.stderr?.toString('utf8') || tarResult.error?.message
      );
      return null;
    }

    const { sha256, sizeBytes } = computeFileSha256(archivePath);
    store.recalculateStorageUsageMb();

    return {
      kind: 'SOURCE_ARCHIVE',
      fileName,
      storagePath: archivePath,
      downloadUrl: `/api/agent/jobs/${sanitizeIdentifier(jobId)}/source-archive`,
      sizeBytes,
      sizeMb: Number((sizeBytes / (1024 * 1024)).toFixed(4)),
      sha256,
      createdAt: new Date().toISOString(),
      verifiedBy: 'sha256(disk_file)',
    };
  }

  /**
   * Performs genuine static verification of generated source files.
   * NEVER claims APK/AAB compilation, Robolectric, apksigner, or DEX metrics unless a real build ran.
   */
  static verifyGeneratedWorkspace(
    files: GeneratedFile[],
    platform: PlatformType,
    expectedMinSdk: number = 21,
    sourceArchive?: ArtifactRecord | null
  ): TestResultReport {
    const checks: TestCheckResult[] = [];
    const detailedLogs: string[] = [];
    const executedAt = new Date().toISOString();

    detailedLogs.push(`[${executedAt}] Running real static source verification for ${platform} (${files.length} files)`);

    // 1. Path safety check
    let unsafePathCount = 0;
    for (const f of files) {
      const check = validateSafeProjectPath(f.path);
      if (!check.valid) {
        unsafePathCount++;
        detailedLogs.push(`[FAIL] Unsafe path detected: ${f.path} (${check.reason})`);
      }
    }
    checks.push({
      name: 'Workspace path isolation',
      category: 'security',
      passed: unsafePathCount === 0,
      detail: unsafePathCount === 0 ? `All ${files.length} file paths validated as safe relative paths.` : `${unsafePathCount} unsafe path(s) rejected.`,
    });

    // 2. Secret scan check
    const secretFindings: string[] = [];
    for (const f of files) {
      secretFindings.push(...scanContentForSecrets(f.path, f.content));
    }
    checks.push({
      name: 'No hardcoded API keys or credentials',
      category: 'security',
      passed: secretFindings.length === 0,
      detail: secretFindings.length === 0 ? 'Zero secret patterns detected in generated files.' : `Findings: ${secretFindings.join('; ')}`,
    });
    for (const finding of secretFindings) {
      detailedLogs.push(`[FAIL] Secret pattern detected: ${finding}`);
    }

    // 3. Required project structure check
    const pathSet = new Set(files.map((f) => f.path));
    const requiredList = platform === 'ANDROID' ? REQUIRED_ANDROID_FILES : REQUIRED_WEBSITE_FILES;
    const missingFiles = requiredList.filter((reqPath) => !pathSet.has(reqPath));
    checks.push({
      name: 'Required buildable project structure',
      category: 'structure',
      passed: missingFiles.length === 0,
      detail:
        missingFiles.length === 0
          ? `All ${requiredList.length} required ${platform} config/entry files present.`
          : `Missing required file(s): ${missingFiles.join(', ')}`,
    });
    if (missingFiles.length > 0) {
      detailedLogs.push(`[FAIL] Missing required files: ${missingFiles.join(', ')}`);
    } else {
      detailedLogs.push(`[PASS] Required ${platform} project files verified.`);
    }

    // 4. Platform-specific real syntax & config verification
    let lintWarnings = 0;
    let detectedMinSdk: number | null = null;
    let detectedTargetSdk: number | null = null;

    if (platform === 'ANDROID') {
      const manifest = files.find((f) => f.path === 'app/src/main/AndroidManifest.xml');
      const manifestValid = Boolean(
        manifest &&
          manifest.content.includes('<manifest') &&
          manifest.content.includes('</manifest>') &&
          manifest.content.includes('<application') &&
          manifest.content.includes('</application>')
      );
      checks.push({
        name: 'AndroidManifest.xml well-formed structure',
        category: 'syntax',
        passed: manifestValid,
        detail: manifestValid
          ? 'AndroidManifest.xml contains valid root <manifest> and <application> tags.'
          : 'AndroidManifest.xml is missing or malformed.',
      });

      const appGradle = files.find((f) => f.path === 'app/build.gradle.kts');
      if (appGradle) {
        const minMatch = appGradle.content.match(/minSdk\s*=\s*(\d+)/);
        const targetMatch = appGradle.content.match(/targetSdk\s*=\s*(\d+)/);
        detectedMinSdk = minMatch ? Number(minMatch[1]) : null;
        detectedTargetSdk = targetMatch ? Number(targetMatch[1]) : null;
      }
      const sdkOk = detectedMinSdk !== null && detectedMinSdk >= 21 && detectedMinSdk <= extractSdkVersion(expectedMinSdk, 21);
      checks.push({
        name: 'minSdk compliance check',
        category: 'structure',
        passed: sdkOk,
        detail:
          detectedMinSdk !== null
            ? `Detected minSdk=${detectedMinSdk}, targetSdk=${detectedTargetSdk ?? 'unspecified'} (expected minSdk <= ${expectedMinSdk}).`
            : 'Could not find minSdk definition in app/build.gradle.kts.',
      });

      const ktFiles = files.filter((f) => f.path.endsWith('.kt'));
      const hasTestFile = files.some((f) => f.path.includes('/src/test/') && f.path.endsWith('.kt'));
      checks.push({
        name: 'Kotlin source & unit test files present',
        category: 'structure',
        passed: ktFiles.length >= 2 && hasTestFile,
        detail: `Found ${ktFiles.length} Kotlin file(s); unit test file present: ${hasTestFile}.`,
      });
      if (!hasTestFile) lintWarnings++;
    } else {
      const pkgFile = files.find((f) => f.path === 'package.json');
      let pkgValid = false;
      let hasBuildScript = false;
      if (pkgFile) {
        try {
          const parsedPkg = JSON.parse(pkgFile.content);
          pkgValid = Boolean(parsedPkg && typeof parsedPkg === 'object' && parsedPkg.dependencies?.react);
          hasBuildScript = Boolean(parsedPkg?.scripts?.build);
        } catch {
          pkgValid = false;
        }
      }
      checks.push({
        name: 'package.json valid JSON with React & build script',
        category: 'syntax',
        passed: pkgValid && hasBuildScript,
        detail: pkgValid && hasBuildScript
          ? 'package.json parses cleanly and defines React + build script.'
          : 'package.json is invalid JSON or missing React / build script.',
      });

      const tsconfigFile = files.find((f) => f.path === 'tsconfig.json');
      let tsconfigValid = false;
      if (tsconfigFile) {
        try {
          JSON.parse(tsconfigFile.content);
          tsconfigValid = true;
        } catch {
          tsconfigValid = false;
        }
      }
      checks.push({
        name: 'tsconfig.json valid JSON',
        category: 'syntax',
        passed: tsconfigValid,
        detail: tsconfigValid ? 'tsconfig.json parses cleanly.' : 'tsconfig.json is missing or invalid JSON.',
      });

      const htmlFile = files.find((f) => f.path === 'index.html');
      const htmlValid = Boolean(
        htmlFile && htmlFile.content.includes('id="root"') && htmlFile.content.includes('src/main.tsx')
      );
      checks.push({
        name: 'index.html entry point check',
        category: 'syntax',
        passed: htmlValid,
        detail: htmlValid ? 'index.html includes #root mount node and /src/main.tsx module script.' : 'index.html is missing #root or main.tsx reference.',
      });
    }

    // 5. Real file-level SHA-256 integrity
    const hashMismatches = files.filter((f) => f.sha256 !== sha256Hex(f.content));
    checks.push({
      name: 'Source file SHA-256 integrity',
      category: 'security',
      passed: hashMismatches.length === 0,
      detail:
        hashMismatches.length === 0
          ? `All ${files.length} file checksums match exact file contents.`
          : `${hashMismatches.length} file checksum mismatch(es) detected.`,
    });

    const totalTests = checks.length;
    const passedTests = checks.filter((c) => c.passed).length;
    const failedTests = totalTests - passedTests;
    const allPassed = failedTests === 0;

    const totalSourceBytes = files.reduce((acc, f) => acc + Buffer.byteLength(f.content, 'utf8'), 0);
    const sourceSizeMb = Number((totalSourceBytes / (1024 * 1024)).toFixed(4));

    const sha256 = sourceArchive ? sourceArchive.sha256 : computeWorkspaceDigest(files);
    const sha256Scope = sourceArchive ? 'SOURCE_ARCHIVE' : 'WORKSPACE_FILES';
    const artifactSizeBytes = sourceArchive ? sourceArchive.sizeBytes : totalSourceBytes;

    detailedLogs.push(
      `[INFO] Static source checks: ${passedTests}/${totalTests} passed, ${failedTests} failed.`
    );
    detailedLogs.push(
      `[INFO] ${sha256Scope} SHA-256 (verified from real bytes): ${sha256}`
    );
    detailedLogs.push(
      `[NOTICE] No APK/AAB or compiled runtime binary was built during static source verification. Real compilation must run in an isolated build worker or GitHub Actions.`
    );

    return {
      passed: allPassed,
      buildExecuted: false,
      verificationMode: 'STATIC_SOURCE_CHECK',
      totalTests,
      passedTests,
      failedTests,
      apkSizeMb: null,
      sourceSizeMb,
      artifactSizeBytes,
      sha256,
      sha256Scope,
      lintWarnings,
      lintErrors: failedTests,
      robolectricTestsPassed: null,
      dexMethodCount: null,
      targetSdk: detectedTargetSdk,
      minSdk: detectedMinSdk,
      playProtectNote:
        platform === 'ANDROID'
          ? 'لم يُبنَ ملف APK أو يُوقّع بعد. عند تنفيذ البناء الحقيقي في بيئة Gradle المعزولة وتثبيت الـ APK يدوياً (Sideload)، قد يعرض نظام Android تحذير Play Protect الروتيني للمطور غير المعروف.'
          : 'لم يُنفذ نشر للمعاينة الحية بعد. ملفات المصدر جاهزة للتشغيل عبر npm run build في بيئة بناء معزولة.',
      checks,
      detailedLogs,
      executedAt,
    };
  }
}
