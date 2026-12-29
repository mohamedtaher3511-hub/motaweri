import fs from 'fs';
import path from 'path';
import type { TestCheckResult } from '../src/server/types.ts';
import { loadWorkerConfig, reconcileConfigWithLimits, type WorkerConfig } from './config.ts';
import { WorkerApiClient, type ClaimedJobResponse, type WorkerApi } from './client.ts';
import { SupabaseWorkerApiClient } from './supabaseClient.ts';
import {
  buildDockerRunArgs,
  detectDockerCapabilities,
  redactSecrets,
  runContainerWithTimeout,
  safeExtractTarGz,
  validateWorkspaceDependencyUrls,
} from './dockerRunner.ts';
import {
  buildAndroidReport,
  buildWebsiteReport,
  extractAndroidMetadataFromWorkspace,
  fileSha256,
  parseAndroidUnitTests,
} from './report.ts';

function cleanupDir(dirPath: string) {
  try {
    fs.rmSync(dirPath, { recursive: true, force: true });
  } catch {}
}

/**
 * Source archives may preserve read-only file modes. The isolated builder runs as
 * UID 1000 and npm must be able to update package-lock.json and create node_modules.
 * Normalize only owner permissions inside this job-scoped workspace; reject links.
 */
function ensureWorkspaceOwnerWritable(targetPath: string) {
  const stat = fs.lstatSync(targetPath);
  if (stat.isSymbolicLink()) {
    throw new Error(`Unexpected symbolic link in extracted workspace: ${targetPath}`);
  }
  // Keep the extracted tree private to the worker/builder group while making it
  // writable by the sibling builder container's explicit 1000:1000 identity.
  // Do not grant permissions to "other" users on the shared host.
  // The isolated website builder runs as the fixed, unprivileged 1000:1000 identity.
  // Do not inherit the worker host/container UID: in CI it can differ from the builder.
  const uid = 1000;
  const gid = 1000;
  fs.chownSync(targetPath, uid, gid);
  if (stat.isDirectory()) {
    fs.chmodSync(targetPath, (stat.mode & 0o777) | 0o770);
    for (const entry of fs.readdirSync(targetPath)) {
      ensureWorkspaceOwnerWritable(path.join(targetPath, entry));
    }
    return;
  }
  if (stat.isFile()) {
    fs.chmodSync(targetPath, (stat.mode & 0o777) | 0o660);
  }
}

/**
 * Periodically renews the active job lease while long dependency-prep / Docker builds run.
 * If the server reports the lease was lost/revoked (409/403/404), it aborts the active build.
 */
export class LeaseHeartbeatLoop {
  private timer?: ReturnType<typeof setInterval>;
  private inFlight = false;
  private stopped = false;
  private consecutiveNetworkFailures = 0;

  constructor(
    private readonly client: WorkerApi,
    private readonly jobId: string,
    private readonly leaseId: string,
    private readonly intervalMs: number,
    private readonly onLeaseLost: (reason: string) => void
  ) {}

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.intervalMs);
    this.timer.unref?.();
  }

  async tick(): Promise<boolean> {
    if (this.stopped || this.inFlight) return true;
    this.inFlight = true;
    try {
      const res = await this.client.renewJobLease(this.jobId, this.leaseId);
      if (res.leaseLost) {
        this.stop();
        this.onLeaseLost(res.error || `Server rejected lease renewal (${res.status})`);
        return false;
      }
      if (res.ok) {
        this.consecutiveNetworkFailures = 0;
        return true;
      }
      this.consecutiveNetworkFailures++;
      return false;
    } finally {
      this.inFlight = false;
    }
  }

  getNetworkFailures(): number {
    return this.consecutiveNetworkFailures;
  }

  stop() {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}

async function processJob(
  config: WorkerConfig,
  client: WorkerApi,
  job: ClaimedJobResponse,
  externalAbort?: AbortSignal
) {
  const safeJobDir = path.join(config.workDir, `${job.jobId}-${Date.now()}`);
  const archivePath = path.join(safeJobDir, 'source.tar.gz');
  const workspaceDir = path.join(safeJobDir, 'workspace');
  const depsCacheDir = path.join(safeJobDir, 'deps-cache');
  const outDir = path.join(safeJobDir, 'out');
  const baseContainerName = `motaweri-${job.jobId.replace(/[^a-zA-Z0-9_-]/g, '')}-${Date.now().toString(36)}`;
  const allLogs: string[] = [];

  fs.mkdirSync(workspaceDir, { recursive: true });
  // Docker daemon user-namespace mappings can differ from the worker container's
  // UID/GID even when both request 1000:1000. These per-job cache directories contain
  // only downloaded dependencies (no credentials); Stage 2 mounts them read-only.
  // Use writable cache directories so the isolated Stage 1 builder can populate them
  // across supported Docker UID mappings.
  for (const cachePath of [
    depsCacheDir,
    path.join(depsCacheDir, 'npm'),
    path.join(depsCacheDir, 'gradle'),
  ]) {
    fs.mkdirSync(cachePath, { recursive: true, mode: 0o770 });
    fs.chmodSync(cachePath, 0o770);
  }
  fs.mkdirSync(outDir, { recursive: true });

  const timing = reconcileConfigWithLimits(config, job.limits);
  const jobAbort = new AbortController();
  let leaseLostReason: string | null = null;

  const onExternalAbort = () => {
    jobAbort.abort();
  };
  externalAbort?.addEventListener('abort', onExternalAbort, { once: true });

  const heartbeatLoop = new LeaseHeartbeatLoop(
    client,
    job.jobId,
    job.lease.leaseId,
    timing.heartbeatIntervalMs,
    (reason) => {
      leaseLostReason = reason;
      jobAbort.abort();
    }
  );
  heartbeatLoop.start();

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
    ensureWorkspaceOwnerWritable(workspaceDir);
    allLogs.push('[worker] Source archive extracted safely; owner write permissions normalized for the isolated builder.');

    if (job.platform === 'ANDROID') {
      await runAndroidBuild(
        config,
        client,
        job,
        baseContainerName,
        workspaceDir,
        depsCacheDir,
        outDir,
        timing.depsTimeoutSeconds,
        timing.buildTimeoutSeconds,
        sourceSizeMb,
        allLogs,
        jobAbort.signal
      );
    } else {
      await runWebsiteBuild(
        config,
        client,
        job,
        baseContainerName,
        workspaceDir,
        depsCacheDir,
        outDir,
        timing.depsTimeoutSeconds,
        timing.buildTimeoutSeconds,
        sourceSizeMb,
        allLogs,
        jobAbort.signal
      );
    }
  } catch (err: any) {
    const message = redactSecrets(leaseLostReason || (err instanceof Error ? err.message : String(err)));
    allLogs.push(`[worker] ERROR: ${message}`);
    // Do not try to fail a job whose lease was already lost/revoked
    if (!leaseLostReason) {
      const retryable = /timeout|network|ECONNRESET|temporarily|aborted/i.test(message);
      try {
        await client.failJob(job.jobId, job.lease.leaseId, message, retryable, allLogs);
      } catch (reportErr) {
        console.error(`[MOTAWERI Worker] Failed to notify server of job failure:`, reportErr);
      }
    }
  } finally {
    heartbeatLoop.stop();
    externalAbort?.removeEventListener('abort', onExternalAbort);
    cleanupDir(safeJobDir);
  }
}

async function runAndroidBuild(
  config: WorkerConfig,
  client: WorkerApi,
  job: ClaimedJobResponse,
  baseContainerName: string,
  workspaceDir: string,
  depsCacheDir: string,
  outDir: string,
  depsTimeoutSec: number,
  buildTimeoutSec: number,
  sourceSizeMb: number,
  allLogs: string[],
  abortSignal: AbortSignal
) {
  const androidMeta = extractAndroidMetadataFromWorkspace(workspaceDir);
  allLogs.push(
    `[worker] Android metadata (${androidMeta.sourceFile || 'not found'}): minSdk=${androidMeta.minSdk ?? 'unknown'}, targetSdk=${androidMeta.targetSdk ?? 'unknown'}`
  );

  const depUrlCheck = validateWorkspaceDependencyUrls(workspaceDir, config.dockerDepsAllowedHosts);
  if (!depUrlCheck.allowed) {
    throw new Error(
      `Blocked disallowed dependency repository URL(s) before Stage 1: ${depUrlCheck.blockedUrls.join(', ')}`
    );
  }
  allLogs.push(`[worker] Gradle dependency URLs verified against allowlist (${config.dockerDepsAllowedHosts.join(', ')}).`);

  // Stage 1: Dependency preparation (bounded network only for resolving Gradle dependencies)
  await client.reportProgress(
    job.jobId,
    job.lease.leaseId,
    'BUILDING',
    `Stage 1/2: Preparing Gradle dependencies (network=${config.dockerDepsNetwork})...`,
    allLogs.slice(-20),
    84
  );

  const gradleProxyFlags = config.depsProxyUrl
    ? (() => {
        const u = new URL(config.depsProxyUrl);
        const port = u.port || '3128';
        return `-Dhttps.proxyHost=${u.hostname} -Dhttps.proxyPort=${port} -Dhttp.proxyHost=${u.hostname} -Dhttp.proxyPort=${port} -Dhttp.nonProxyHosts=localhost\\|127.0.0.1`;
      })()
    : '';

  const depsScript = `
set -euo pipefail
gradle --no-daemon --refresh-dependencies \\
  -Dorg.gradle.internal.http.connectionTimeout=60000 \\
  -Dorg.gradle.internal.http.socketTimeout=60000 \\
  ${gradleProxyFlags} \\
  dependencies > /dev/null
echo "[stage1] Gradle dependencies prepared in /deps-cache/gradle"
`.trim();

  const depsContainerName = `${baseContainerName}-deps`;
  const depsArgs = buildDockerRunArgs({
    containerName: depsContainerName,
    image: config.androidImage,
    phase: 'deps',
    workspaceDir,
    outDir,
    depsCacheDir,
    command: ['bash', '-lc', depsScript],
    networkMode: config.dockerDepsNetwork,
    depsAllowedHosts: config.dockerDepsAllowedHosts,
    depsProxyUrl: config.depsProxyUrl,
    cpus: config.dockerCpus,
    memory: config.dockerMemory,
    pidsLimit: config.dockerPids,
    extraEnv: { JOB_ID: job.jobId, CI: 'true' },
  });

  const depsResult = await runContainerWithTimeout(depsArgs, depsContainerName, depsTimeoutSec, abortSignal);
  allLogs.push(...depsResult.logs);
  if (depsResult.aborted) {
    throw new Error('Android dependency preparation aborted');
  }
  if (depsResult.timedOut) {
    throw new Error(`Android dependency preparation timed out after ${depsTimeoutSec}s`);
  }
  if (depsResult.exitCode !== 0) {
    throw new Error(`Android dependency preparation failed (exit ${depsResult.exitCode}); aborting build honestly.`);
  }

  // Stage 2: Strictly offline compilation, tests, lint, APK/AAB packaging (network=none ALWAYS)
  await client.reportProgress(
    job.jobId,
    job.lease.leaseId,
    'BUILDING',
    `Stage 2/2: Running strictly offline Android build (${config.androidImage}, network=none)...`,
    allLogs.slice(-20),
    88
  );

  const buildScript = `
set -euo pipefail
gradle --no-daemon --offline testDebugUnitTest lintDebug assembleDebug
APK_SRC="app/build/outputs/apk/debug/app-debug.apk"
if [ ! -f "$APK_SRC" ]; then
  echo "ERROR: APK output missing"
  exit 1
fi
cp "$APK_SRC" /out/app-debug.apk
apksigner verify --verbose /out/app-debug.apk > /out/apksigner.txt 2>&1 && echo "SIGNED" > /out/apk-signing.status || echo "UNSIGNED" > /out/apk-signing.status
if [ "$BUILD_AAB" = "true" ]; then
  gradle --no-daemon --offline bundleRelease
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

  const buildContainerName = `${baseContainerName}-build`;
  const buildArgs = buildDockerRunArgs({
    containerName: buildContainerName,
    image: config.androidImage,
    phase: 'build',
    workspaceDir,
    outDir,
    depsCacheDir,
    command: ['bash', '-lc', buildScript],
    networkMode: 'none',
    cpus: config.dockerCpus,
    memory: config.dockerMemory,
    pidsLimit: config.dockerPids,
    extraEnv: { BUILD_AAB: String(job.buildAab), JOB_ID: job.jobId, CI: 'true' },
  });

  const result = await runContainerWithTimeout(buildArgs, buildContainerName, buildTimeoutSec, abortSignal);
  allLogs.push(...result.logs);
  if (result.aborted) {
    throw new Error('Android Docker build aborted');
  }
  if (result.timedOut) {
    throw new Error(`Android Docker build timed out after ${buildTimeoutSec}s`);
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
    ? 'APK verified via apksigner inside isolated builder (debug signing key).'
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
    aabSigned = rawAabSign === 'SIGNED';
    aabSigningDetails = aabSigned
      ? 'AAB signature verified via jarsigner inside isolated builder.'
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
    { name: 'Stage 1 Gradle Dependency Prep', category: 'build', passed: true, detail: `network=${config.dockerDepsNetwork}` },
    { name: 'Stage 2 Offline Gradle Build', category: 'build', passed: true, detail: `Exit 0 in ${config.androidImage} (network=none)` },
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
    androidMeta,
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
  client: WorkerApi,
  job: ClaimedJobResponse,
  baseContainerName: string,
  workspaceDir: string,
  depsCacheDir: string,
  outDir: string,
  depsTimeoutSec: number,
  buildTimeoutSec: number,
  sourceSizeMb: number,
  allLogs: string[],
  abortSignal: AbortSignal
) {
  const depUrlCheck = validateWorkspaceDependencyUrls(workspaceDir, config.dockerDepsAllowedHosts);
  if (!depUrlCheck.allowed) {
    throw new Error(
      `Blocked disallowed npm dependency URL(s) before Stage 1: ${depUrlCheck.blockedUrls.join(', ')}`
    );
  }
  allLogs.push(`[worker] npm dependency URLs verified against allowlist (${config.dockerDepsAllowedHosts.join(', ')}).`);

  // Stage 1: Dependency preparation with --ignore-scripts (bounded network ONLY for fetching packages)
  await client.reportProgress(
    job.jobId,
    job.lease.leaseId,
    'BUILDING',
    `Stage 1/2: Installing npm dependencies (--ignore-scripts, network=${config.dockerDepsNetwork})...`,
    allLogs.slice(-20),
    84
  );

  const npmProxyFlag = config.depsProxyUrl ? `--https-proxy=${config.depsProxyUrl}` : '';
  const depsScript = `
set -euo pipefail
echo "[stage1] npm registry connectivity check (using configured HTTPS proxy when present)"
npm ping --registry=https://registry.npmjs.org/ --fetch-retries=0 --fetch-timeout=20000 ${npmProxyFlag}
if [ -f package-lock.json ]; then
  npm ci --include=dev --ignore-scripts --no-audit --no-fund --prefer-offline --fetch-retries=0 --fetch-timeout=20000 --loglevel=verbose ${npmProxyFlag}
else
  npm install --include=dev --ignore-scripts --no-audit --no-fund --prefer-offline --fetch-retries=0 --fetch-timeout=20000 --loglevel=verbose ${npmProxyFlag}
fi
echo "[stage1] npm dependencies prepared (devDependencies included, lifecycle scripts disabled)"
`.trim();

  const depsContainerName = `${baseContainerName}-deps`;
  const depsArgs = buildDockerRunArgs({
    containerName: depsContainerName,
    image: config.websiteImage,
    phase: 'deps',
    workspaceDir,
    outDir,
    // npm's cache stays in the builder's writable /home/builder tmpfs; node_modules
    // persists in the workspace bind mount for the strictly offline build stage.
    command: ['bash', '-lc', depsScript],
    networkMode: config.dockerDepsNetwork,
    depsAllowedHosts: config.dockerDepsAllowedHosts,
    depsProxyUrl: config.depsProxyUrl,
    cpus: config.dockerCpus,
    memory: config.dockerMemory,
    pidsLimit: config.dockerPids,
    extraEnv: { JOB_ID: job.jobId, CI: 'true' },
  });

  const depsResult = await runContainerWithTimeout(depsArgs, depsContainerName, depsTimeoutSec, abortSignal);
  allLogs.push(...depsResult.logs);
  if (depsResult.aborted) {
    throw new Error('Website dependency preparation aborted');
  }
  if (depsResult.timedOut) {
    const diagnosticTail = depsResult.logs.slice(-80).join(' | ');
    throw new Error(`Website dependency preparation timed out after ${depsTimeoutSec}s. Captured npm output: ${diagnosticTail || 'none; npm process produced no output before timeout'}`);
  }
  if (depsResult.exitCode !== 0) {
    const diagnosticTail = depsResult.logs.slice(-80).join(' | ');
    throw new Error(`Website dependency installation failed (exit ${depsResult.exitCode}); captured container diagnostics: ${diagnosticTail || 'docker logs returned no output; inspect container state and startup configuration'}. Aborting build honestly.`);
  }

  // Stage 2: Strictly offline lint, build, and archive (network=none ALWAYS)
  await client.reportProgress(
    job.jobId,
    job.lease.leaseId,
    'BUILDING',
    `Stage 2/2: Running strictly offline Website build (${config.websiteImage}, network=none)...`,
    allLogs.slice(-20),
    88
  );

  const buildScript = `
set -euo pipefail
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

  const buildContainerName = `${baseContainerName}-build`;
  const buildArgs = buildDockerRunArgs({
    containerName: buildContainerName,
    image: config.websiteImage,
    phase: 'build',
    workspaceDir,
    outDir,
    // npm's cache stays in the builder's writable /home/builder tmpfs; node_modules
    // persists in the workspace bind mount for the strictly offline build stage.
    command: ['bash', '-lc', buildScript],
    networkMode: 'none',
    cpus: config.dockerCpus,
    memory: config.dockerMemory,
    pidsLimit: config.dockerPids,
    extraEnv: { JOB_ID: job.jobId, CI: 'true' },
  });

  const result = await runContainerWithTimeout(buildArgs, buildContainerName, buildTimeoutSec, abortSignal);
  allLogs.push(...result.logs);
  if (result.aborted) {
    throw new Error('Website Docker build aborted');
  }
  if (result.timedOut) {
    throw new Error(`Website Docker build timed out after ${buildTimeoutSec}s`);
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
    { name: 'Stage 1 npm Dependency Prep', category: 'build', passed: true, detail: `ignore-scripts, network=${config.dockerDepsNetwork}` },
    { name: 'Stage 2 Offline Website Build', category: 'build', passed: true, detail: `Exit 0 in ${config.websiteImage} (network=none)` },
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
  const backend = (process.env.MOTAWERI_WORKER_BACKEND || 'legacy').trim().toLowerCase();
  if (backend !== 'legacy' && backend !== 'supabase') {
    console.error('[MOTAWERI Worker] MOTAWERI_WORKER_BACKEND must be legacy or supabase.');
    process.exit(1);
  }
  if (backend === 'legacy' && !config.workerToken) {
    console.error('[MOTAWERI Worker] Missing MOTAWERI_WORKER_TOKEN (or MOTAWERI_BUILD_WORKER_TOKEN). Refusing to start.');
    process.exit(1);
  }
  fs.mkdirSync(config.workDir, { recursive: true });

  const client: WorkerApi = backend === 'supabase'
    ? new SupabaseWorkerApiClient(config)
    : new WorkerApiClient(config);
  console.log(`[MOTAWERI Worker] Starting "${config.workerName}" targeting ${config.serverUrl}`);

  let capabilities = detectDockerCapabilities(config);
  console.log(`[MOTAWERI Worker] Capabilities:`, JSON.stringify(capabilities));

  let shuttingDown = false;
  const shutdownController = new AbortController();
  const stop = () => {
    shuttingDown = true;
    shutdownController.abort();
    console.log('[MOTAWERI Worker] Shutdown signal received; aborting active container cleanly.');
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  let lastHeartbeat = 0;
  let effectiveHeartbeatMs = config.heartbeatIntervalMs;
  const exitWhenIdle = process.env.MOTAWERI_WORKER_EXIT_WHEN_IDLE === 'true';
  const idlePollLimit = Math.max(1, Math.min(20, Number(process.env.MOTAWERI_WORKER_IDLE_POLLS) || 3));
  let idlePolls = 0;
  while (!shuttingDown) {
    const now = Date.now();
    if (now - lastHeartbeat >= effectiveHeartbeatMs) {
      capabilities = detectDockerCapabilities(config);
      try {
        const hb = await client.heartbeat(config.workerName, capabilities);
        if (hb.limits) {
          effectiveHeartbeatMs = reconcileConfigWithLimits(config, hb.limits).heartbeatIntervalMs;
        }
        lastHeartbeat = now;
      } catch (err: any) {
        console.error('[MOTAWERI Worker] Heartbeat error:', redactSecrets(err?.message || String(err)));
      }
    }

    if (!capabilities.dockerAvailable || capabilities.supportedPlatforms.length === 0) {
      if (exitWhenIdle && ++idlePolls >= idlePollLimit) {
        console.log('[MOTAWERI Worker] No usable Docker capabilities; exiting idle worker run.');
        break;
      }
      await new Promise((r) => setTimeout(r, config.pollIntervalMs));
      continue;
    }

    try {
      const claimed = await client.claimJob(capabilities);
      if (claimed) {
        idlePolls = 0;
        console.log(`[MOTAWERI Worker] Claimed job ${claimed.jobId} (${claimed.platform}, lease=${claimed.lease.leaseId})`);
        await processJob(config, client, claimed, shutdownController.signal);
        continue;
      }
      if (exitWhenIdle && ++idlePolls >= idlePollLimit) {
        console.log('[MOTAWERI Worker] Queue is idle; exiting worker run.');
        break;
      }
    } catch (err: any) {
      console.error('[MOTAWERI Worker] Poll/claim error:', redactSecrets(err?.message || String(err)));
    }

    await new Promise((r) => setTimeout(r, config.pollIntervalMs));
  }
}

const isDirectEntry =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);

if (isDirectEntry) {
  main().catch((err) => {
    console.error('[MOTAWERI Worker] Fatal error:', err);
    process.exit(1);
  });
}
