import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { TestCheckResult, TestResultReport } from '../src/server/types.ts';

export interface AndroidProjectMetadata {
  minSdk: number | null;
  targetSdk: number | null;
  compileSdk: number | null;
  applicationId: string | null;
  versionName: string | null;
  versionCode: number | null;
  sourceFile: string | null;
}

export function fileSha256(filePath: string): string {
  const hash = crypto.createHash('sha256');
  const buf = fs.readFileSync(filePath);
  hash.update(buf);
  return hash.digest('hex');
}

/**
 * Extracts actual Android SDK & package metadata from the project's Gradle files.
 * Never returns hardcoded fallback SDK numbers.
 */
export function extractAndroidMetadataFromWorkspace(workspaceDir: string): AndroidProjectMetadata {
  const candidates = [
    path.join(workspaceDir, 'app', 'build.gradle.kts'),
    path.join(workspaceDir, 'app', 'build.gradle'),
  ];
  const gradlePath = candidates.find((p) => fs.existsSync(p));
  if (!gradlePath) {
    return {
      minSdk: null,
      targetSdk: null,
      compileSdk: null,
      applicationId: null,
      versionName: null,
      versionCode: null,
      sourceFile: null,
    };
  }

  const content = fs.readFileSync(gradlePath, 'utf8');
  const parseIntMatch = (re: RegExp): number | null => {
    const m = content.match(re);
    if (!m) return null;
    const n = Number(m[1]);
    return Number.isInteger(n) && n > 0 ? n : null;
  };
  const parseStrMatch = (re: RegExp): string | null => {
    const m = content.match(re);
    return m?.[1]?.trim() || null;
  };

  return {
    minSdk: parseIntMatch(/\bminSdk(?:Version)?\s*(?:=|\s)\s*(\d+)/),
    targetSdk: parseIntMatch(/\btargetSdk(?:Version)?\s*(?:=|\s)\s*(\d+)/),
    compileSdk: parseIntMatch(/\bcompileSdk(?:Version)?\s*(?:=|\s)\s*(\d+)/),
    applicationId: parseStrMatch(/\bapplicationId\s*(?:=|\s)\s*["']([^"']+)["']/),
    versionName: parseStrMatch(/\bversionName\s*(?:=|\s)\s*["']([^"']+)["']/),
    versionCode: parseIntMatch(/\bversionCode\s*(?:=|\s)\s*(\d+)/),
    sourceFile: path.relative(workspaceDir, gradlePath).replace(/\\/g, '/'),
  };
}

export function parseAndroidUnitTests(resultsDir: string): {
  total: number;
  passed: number;
  failed: number;
} {
  if (!fs.existsSync(resultsDir)) {
    return { total: 0, passed: 0, failed: 0 };
  }
  let total = 0;
  let failed = 0;
  for (const name of fs.readdirSync(resultsDir)) {
    if (!name.endsWith('.xml')) continue;
    const xml = fs.readFileSync(path.join(resultsDir, name), 'utf8');
    const testsMatch = xml.match(/tests="(\d+)"/);
    const failMatch = xml.match(/failures="(\d+)"/);
    const errMatch = xml.match(/errors="(\d+)"/);
    const t = testsMatch ? Number(testsMatch[1]) : 0;
    const f = (failMatch ? Number(failMatch[1]) : 0) + (errMatch ? Number(errMatch[1]) : 0);
    total += t;
    failed += f;
  }
  return { total, passed: Math.max(0, total - failed), failed };
}

export function buildWebsiteReport(params: {
  archivePath: string;
  archiveSha256: string;
  sourceSizeMb: number;
  checks: TestCheckResult[];
  logs: string[];
}): TestResultReport {
  const bytes = fs.statSync(params.archivePath).size;
  const passedCount = params.checks.filter((c) => c.passed).length;
  const failedCount = params.checks.length - passedCount;
  return {
    passed: failedCount === 0 && params.checks.length > 0,
    buildExecuted: true,
    verificationMode: 'WORKER_REAL_BUILD',
    totalTests: params.checks.length,
    passedTests: passedCount,
    failedTests: failedCount,
    apkSizeMb: null,
    sourceSizeMb: params.sourceSizeMb,
    artifactSizeBytes: bytes,
    sha256: params.archiveSha256,
    sha256Scope: 'WEBSITE_DIST',
    lintWarnings: 0,
    lintErrors: 0,
    robolectricTestsPassed: null,
    dexMethodCount: null,
    targetSdk: null,
    minSdk: null,
    apkSigned: null,
    aabSigned: null,
    signingDetails: 'Website static distribution archive verified (tar structure + index.html + SHA-256).',
    playProtectNote: 'Not applicable to web applications.',
    checks: params.checks,
    detailedLogs: params.logs.slice(-200),
    executedAt: new Date().toISOString(),
  };
}

export function buildAndroidReport(params: {
  apkPath: string;
  apkSha256: string;
  sourceSizeMb: number;
  apkSigned: boolean;
  aabPresent: boolean;
  aabSigned: boolean | null;
  signingDetails: string;
  androidMeta: AndroidProjectMetadata;
  unitTests: { total: number; passed: number; failed: number };
  lintErrors: number;
  lintWarnings: number;
  checks: TestCheckResult[];
  logs: string[];
}): TestResultReport {
  const bytes = fs.statSync(params.apkPath).size;
  const totalTests = params.checks.length + params.unitTests.total;
  const failedTests = params.checks.filter((c) => !c.passed).length + params.unitTests.failed;
  const passedTests = Math.max(0, totalTests - failedTests);

  return {
    passed: failedTests === 0 && params.lintErrors === 0 && totalTests > 0,
    buildExecuted: true,
    verificationMode: 'WORKER_REAL_BUILD',
    totalTests,
    passedTests,
    failedTests,
    apkSizeMb: Number((bytes / (1024 * 1024)).toFixed(3)),
    sourceSizeMb: params.sourceSizeMb,
    artifactSizeBytes: bytes,
    sha256: params.apkSha256,
    sha256Scope: 'APK',
    lintWarnings: params.lintWarnings,
    lintErrors: params.lintErrors,
    robolectricTestsPassed: params.unitTests.total > 0 ? params.unitTests.failed === 0 : null,
    dexMethodCount: null,
    targetSdk: params.androidMeta.targetSdk,
    minSdk: params.androidMeta.minSdk,
    apkSigned: params.apkSigned,
    aabSigned: params.aabPresent ? params.aabSigned : null,
    signingDetails: params.signingDetails,
    playProtectNote:
      'Debug APK is signed with a disposable debug key for testing only. Release APK/AAB requires an owner-held keystore before Play Store distribution.',
    checks: params.checks,
    detailedLogs: params.logs.slice(-200),
    executedAt: new Date().toISOString(),
  };
}
