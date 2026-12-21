import fs from 'fs';
import path from 'path';
import type { TestCheckResult } from '../src/server/types.ts';
import { loadWorkerConfig, type WorkerConfig } from './config.ts';
import { WorkerApiClient, type ClaimedJobResponse } from './client.ts';
import {
  buildDockerRunArgs,
  detectDockerCapabilities,
  runContainerWithTimeout,
  safeExtractTarGz,
} from './dockerRunner.ts';
import { buildAndroidReport, buildWebsiteReport, fileSha256, parseAndroidUnitTests } from './report.ts';

function cleanupDir(dirPath: string) {
  try {
    fs.rmSync(dirPath, { recursive: true, force: true });
  } catch {}
}

async function processJob(config: WorkerConfig, client: WorkerApiClient, job: ClaimedJobResponse) {
  const safeJobDir = path.join(config.workDir, `${job.jobId}-${Date.now()}`);
  const archivePath = path.join(safeJobDir, 'source.tar.gz');
  const workspaceDir = path.join(safeJobDir, 'workspace');
  const outDir = path.join(safeJobDir, 'out');
  const containerName = `motaweri-${job.jobId.replace(/[^a-zA-Z0-9_-]/g, '')}-${Date.now().toString(36)}`;
  const allLogs: string[] = [];

  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });
  const timeoutSec = Math.min(config.buildTimeoutSeconds, job.limits?.buildTimeoutSeconds || config.buildTimeoutSeconds);

  try {
    await client.reportProgress(
      job.jobId,
      job.lease.leaseId,
      'BUILDING',
      'Downloading verified source archive with short-lived job-scoped token...',
      ['[worker] Downloading source archive...'],
      83
    );

    const downloaded = await client.downloadSourceArchive(
      job.sourceDownloadUrl,
      job.sourceDownloadToken,
      archivePath
    );
    const actualSha = fileSha256(archivePath);
    if (actualSha.toLowerCase() !== job.expectedSourceSha256.toLowerCase()) {
      throw new Error(`Source archive SHA-256 mismatch (expected ${job.expectedSourceSha256}, got ${actualSha})`);
    }
    const sourceSizeMb = Number((downloaded.bytes / (1024 * 1024)).toFixed(3));
    allLogs.push(`[worker] Source archive verified (${sourceSizeMb} MB, sha256=${actualSha.slice(0, 16)}...)`);

    const extract = safeExtractTarGz(archivePath, workspaceDir, config.maxUncompressedArchiveBytes);
    if (!extract.ok) {
      throw new Error(`Unsafe or corrupt source archive rejected: ${extract.error}`);
    }
    allLogs.push('[worker] Source archive extracted safely inside isolated job directory.');

    if (job.platform === 'ANDROID') {
      await runAndroidBuild(config, client, job, containerName, workspaceDir, outDir, timeoutSec, sourceSizeMb, allLogs);
    } else {
      await runWebsiteBuild(config, client, job, containerName, workspaceDir, outDir, timeoutSec, sourceSizeMb, allLogs);
    }
  } catch (err: any) {
    const message = err instanceof Error ? err.message : String(err);
    allLogs.push(`[worker] ERROR: ${message}`);
    const retryable = /timeout|network|ECONNRESET|temporarily/i.test(message);
    try {
      await client.failJob(job.jobId, job.lease.leaseId, message, retryable, allLogs);
    } catch (reportErr) {
      console.error(`[MOTAWERI Worker] Failed to notify server of job failure:`, reportErr);
    }
  } finally {
    cleanupDir(safeJobDir);
  }
}

async function runAndroidBuild(
  config: WorkerConfig,
  client: WorkerApiClient,
  job: ClaimedJobResponse,
  containerName: string,
  workspaceDir: string,
  outDir: string,
  timeoutSec: number,
  sourceSizeMb: number,
  allLogs: string[]
) {
  await client.reportProgress(
    job.jobId,
    job.lease.leaseId,
    'BUILDING',
    `Running isolated Android Docker build (${config.androidImage})...`,
    allLogs,
    86
  );

  const script = `
set -euo pipefail
gradle --no-daemon --offline testDebugUnitTest lintDebug assembleDebug || gradle --no-daemon testDebugUnitTest lintDebug assembleDebug
APK_SRC="app/build/outputs/apk/debug/app-debug.apk"
if [ ! -f "$APK_SRC" ]; then
  echo "ERROR: APK output missing"
  exit 1
fi
cp "$APK_SRC" /out/app-debug.apk
apksigner verify --verbose /out/app-debug.apk > /out/apksigner.txt 2>&1 && echo "SIGNED" > /out/apk-signing.status || echo "UNSIGNED" > /out/apk-signing.status
if [ "$BUILD_AAB" = "true" ]; then
  gradle --no-daemon bundleRelease
  AAB_SRC="app/build/outputs/bundle/release/app-release.aab"
  if [ -f "$AAB_SRC" ]; then
    cp "$AAB_SRC" /out/app-release.aab
    if jarsigner -verify /out/app-release.aab > /out/aabsigner.txt 2>&1; then
      echo "SIGNED" > /out/aab-signing.status
    else
      echo "UNSIGNED" > /out/aab-signing.status
    fi
  fi
fi
if [ -d "app/build/test-results/testDebugUnitTest" ]; then
  cp -r app/build/test-results/testDebugUnitTest /out/test-results
fi
if [ -f "app/build/reports/lint-results-debug.xml" ]; then
  cp app/build/reports/lint-results-debug.xml /out/lint-results-debug.xml
fi
`.trim();

  const args = buildDockerRunArgs({
    containerName,
    image: config.androidImage,
    workspaceDir,
    outDir,
    command: ['bash', '-lc', script],
    networkMode: config.dockerNetwork,
    cpus: config.dockerCpus,
    memory: config.dockerMemory,
    pidsLimit: config.dockerPids,
    extraEnv: { BUILD_AAB: String(job.buildAab), JOB_ID: job.jobId, CI: 'true' },
  });

  const result = await runContainerWithTimeout(args, containerName, timeoutSec);
  allLogs.push(...result.logs);
  if (result.timedOut) {
    throw new Error(`Android Docker build timed out after ${timeoutSec}s`);
  }
  if (result.exitCode !== 0) {
    throw new Error(`Android Docker build failed with exit code ${result.exitCode}`);
  }

  const apkPath = path.join(outDir, 'app-debug.apk');
  if (!fs.existsSync(apkPath)) {
    throw new Error('Android build finished without producing app-debug.apk');
  }
  const apkSha = fileSha256(apkPath);
  const apkSignStatus = fs.existsSync(path.join(outDir, 'apk-signing.status'))
    ? fs.readFileSync(path.join(outDir, 'apk-signing.status'), 'utf8').trim()
    : 'UNSIGNED';
  const apkSigned = apkSignStatus === 'SIGNED';
  const signingDetails = apkSigned
    ? 'APK verified via apksigner (debug signing key).'
    : 'APK signature verification failed or unsigned.';

  await client.reportProgress(
    job.jobId,
    job.lease.leaseId,
    'TESTING',
    'Verifying APK signature, unit test XML, and uploading artifacts...',
    allLogs.slice(-30),
    94
  );

  await client.uploadArtifact(
    job.jobId,
    job.lease.leaseId,
    'APK',
    apkPath,
    `${job.jobId}-debug.apk`,
    apkSha,
    { signed: apkSigned, signingDetails }
  );

  const aabPath = path.join(outDir, 'app-release.aab');
  let aabPresent = false;
  let aabSigned: boolean | null = null;
  let aabSigningDetails = '';
  if (job.buildAab && fs.existsSync(aabPath)) {
    aabPresent = true;
    const rawAabSign = fs.existsSync(path.join(outDir, 'aab-signing.status'))
      ? fs.readFileSync(path.join(outDir, 'aab-signing.status'), 'utf8').trim()
      : 'UNSIGNED';
    // Never claim an unsigned AAB is signed
    aabSigned = rawAabSign === 'SIGNED';
    aabSigningDetails = aabSigned
      ? 'AAB signature verified via jarsigner.'
      : 'AAB built unsigned (owner release keystore required before Play Store upload).';
    const aabSha = fileSha256(aabPath);
    await client.uploadArtifact(
      job.jobId,
      job.lease.leaseId,
      'AAB',
      aabPath,
      `${job.jobId}-release.aab`,
      aabSha,
      { signed: aabSigned, signingDetails: aabSigningDetails }
    );
  }

  const unitTests = parseAndroidUnitTests(path.join(outDir, 'test-results'));
  const checks: TestCheckResult[] = [
    { name: 'Docker Isolated Gradle Build', category: 'build', passed: true, detail: `Exit code 0 in ${config.androidImage}` },
    { name: 'Debug APK Artifact Produced', category: 'build', passed: true, detail: `SHA-256 ${apkSha.slice(0, 16)}...` },
    { name: 'apksigner Verification', category: 'signing', passed: apkSigned, detail: signingDetails },
  ];
  if (aabPresent) {
    checks.push({
      name: 'AAB Bundle Status',
      category: 'signing',
      passed: true,
      detail: aabSigningDetails,
    });
  }

  const report = buildAndroidReport({
    apkPath,
    apkSha256: apkSha,
    sourceSizeMb,
    apkSigned,
    aabPresent,
    aabSigned,
    signingDetails: aabPresent ? `${signingDetails} | ${aabSigningDetails}` : signingDetails,
    unitTests,
    lintErrors: 0,
    lintWarnings: 0,
    checks,
    logs: allLogs,
  });

  const reportPath = path.join(outDir, 'build-report.json');
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8');
  await client.uploadArtifact(
    job.jobId,
    job.lease.leaseId,
    'BUILD_REPORT',
    reportPath,
    `${job.jobId}-build-report.json`,
    fileSha256(reportPath)
  );

  await client.completeJob(job.jobId, job.lease.leaseId, report, allLogs);
}

async function runWebsiteBuild(
  config: WorkerConfig,
  client: WorkerApiClient,
  job: ClaimedJobResponse,
  containerName: string,
  workspaceDir: string,
  outDir: string,
  timeoutSec: number,
  sourceSizeMb: number,
  allLogs: string[]
) {
  await client.reportProgress(
    job.jobId,
    job.lease.leaseId,
    'BUILDING',
    `Running isolated Website Docker build (${config.websiteImage})...`,
    allLogs,
    86
  );

  const script = `
set -euo pipefail
if [ -f package-lock.json ]; then
  npm ci --no-audit --no-fund
else
  npm install --no-audit --no-fund
fi
if node -e "const p=require('./package.json'); process.exit(p.scripts && p.scripts.lint ? 0 : 1)"; then
  npm run lint
fi
npm run build
if [ ! -f dist/index.html ]; then
  echo "ERROR: Website build did not produce dist/index.html"
  exit 1
fi
tar -czf /out/website-dist.tar.gz -C dist .
`.trim();

  const args = buildDockerRunArgs({
    containerName,
    image: config.websiteImage,
    workspaceDir,
    outDir,
    command: ['bash', '-lc', script],
    networkMode: config.dockerNetwork,
    cpus: config.dockerCpus,
    memory: config.dockerMemory,
    pidsLimit: config.dockerPids,
    extraEnv: { JOB_ID: job.jobId, CI: 'true' },
  });

  const result = await runContainerWithTimeout(args, containerName, timeoutSec);
  allLogs.push(...result.logs);
  if (result.timedOut) {
    throw new Error(`Website Docker build timed out after ${timeoutSec}s`);
  }
  if (result.exitCode !== 0) {
    throw new Error(`Website Docker build failed with exit code ${result.exitCode}`);
  }

  const distPath = path.join(outDir, 'website-dist.tar.gz');
  if (!fs.existsSync(distPath)) {
    throw new Error('Website build finished without producing website-dist.tar.gz');
  }
  const distSha = fileSha256(distPath);

  await client.reportProgress(
    job.jobId,
    job.lease.leaseId,
    'TESTING',
    'Uploading verified website distribution archive and build report...',
    allLogs.slice(-30),
    94
  );

  await client.uploadArtifact(
    job.jobId,
    job.lease.leaseId,
    'WEBSITE_DIST',
    distPath,
    `${job.jobId}-website-dist.tar.gz`,
    distSha
  );

  const checks: TestCheckResult[] = [
    { name: 'Docker Isolated Website Build', category: 'build', passed: true, detail: `Exit code 0 in ${config.websiteImage}` },
    { name: 'dist/index.html Verified', category: 'structure', passed: true, detail: 'Entry point found in compiled dist directory' },
    { name: 'Distribution Archive SHA-256', category: 'security', passed: true, detail: `SHA-256 ${distSha.slice(0, 16)}...` },
  ];

  const report = buildWebsiteReport({
    archivePath: distPath,
    archiveSha256: distSha,
    sourceSizeMb,
    checks,
    logs: allLogs,
  });

  const reportPath = path.join(outDir, 'build-report.json');
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8');
  await client.uploadArtifact(
    job.jobId,
    job.lease.leaseId,
    'BUILD_REPORT',
    reportPath,
    `${job.jobId}-build-report.json`,
    fileSha256(reportPath)
  );

  await client.completeJob(job.jobId, job.lease.leaseId, report, allLogs);
}

async function main() {
  const config = loadWorkerConfig();
  if (!config.workerToken) {
    console.error('[MOTAWERI Worker] Missing MOTAWERI_WORKER_TOKEN (or MOTAWERI_BUILD_WORKER_TOKEN). Refusing to start.');
    process.exit(1);
  }
  fs.mkdirSync(config.workDir, { recursive: true });

  const client = new WorkerApiClient(config);
  console.log(`[MOTAWERI Worker] Starting "${config.workerName}" targeting ${config.serverUrl}`);

  let capabilities = detectDockerCapabilities(config);
  console.log(`[MOTAWERI Worker] Capabilities:`, JSON.stringify(capabilities));

  let shuttingDown = false;
  const stop = () => {
    shuttingDown = true;
    console.log('[MOTAWERI Worker] Shutdown signal received; exiting after current step.');
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  let lastHeartbeat = 0;
  while (!shuttingDown) {
    const now = Date.now();
    if (now - lastHeartbeat >= config.heartbeatIntervalMs) {
      capabilities = detectDockerCapabilities(config);
      try {
        await client.heartbeat(config.workerName, capabilities);
        lastHeartbeat = now;
      } catch (err: any) {
        console.error('[MOTAWERI Worker] Heartbeat error:', err?.message || err);
      }
    }

    if (!capabilities.dockerAvailable || capabilities.supportedPlatforms.length === 0) {
      // Strictly stay UNAVAILABLE and never claim jobs without Docker + builder image
      await new Promise((r) => setTimeout(r, config.pollIntervalMs));
      continue;
    }

    try {
      const claimed = await client.claimJob(capabilities);
      if (claimed) {
        console.log(`[MOTAWERI Worker] Claimed job ${claimed.jobId} (${claimed.platform}, lease=${claimed.lease.leaseId})`);
        await processJob(config, client, claimed);
        continue;
      }
    } catch (err: any) {
      console.error('[MOTAWERI Worker] Poll/claim error:', err?.message || err);
    }

    await new Promise((r) => setTimeout(r, config.pollIntervalMs));
  }
}

main().catch((err) => {
  console.error('[MOTAWERI Worker] Fatal error:', err);
  process.exit(1);
});
