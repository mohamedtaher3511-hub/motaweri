import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { TestCheckResult, TestResultReport } from '../src/server/types.ts';

export function fileSha256(filePath: string): string {
  const hash = crypto.createHash('sha256');
  const buf = fs.readFileSync(filePath);
  hash.update(buf);
  return hash.digest('hex');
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
    targetSdk: 35,
    minSdk: 24,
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
