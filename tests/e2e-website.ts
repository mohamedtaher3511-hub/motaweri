import assert from 'assert';
import { spawn, spawnSync, type ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { safeExtractTarGz } from '../worker/dockerRunner.ts';
import { buildWebsiteReport, fileSha256 } from '../worker/report.ts';

function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        return reject(new Error('Could not allocate free port'));
      }
      const port = addr.port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function waitForHealth(baseUrl: string, timeoutMs = 45_000): Promise<void> {
  const start = Date.now();
  let lastErr = '';
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return;
      lastErr = `HTTP ${res.status}`;
    } catch (err: any) {
      lastErr = err?.message || String(err);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`MOTAWERI server did not become healthy at ${baseUrl}/api/health within ${timeoutMs}ms (${lastErr})`);
}

async function apiJson<T = any>(
  baseUrl: string,
  route: string,
  options: RequestInit = {}
): Promise<{ status: number; data: T }> {
  const res = await fetch(`${baseUrl}${route}`, options);
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  return { status: res.status, data };
}

function listTarGzEntries(archivePath: string): string[] {
  const res = spawnSync(
    'python3',
    [
      '-c',
      'import json,sys,tarfile\nwith tarfile.open(sys.argv[1],"r:gz") as tf:\n  print(json.dumps([m.name for m in tf.getmembers()]))',
      archivePath,
    ],
    { encoding: 'utf8', timeout: 15_000 }
  );
  assert.strictEqual(res.status, 0, `Failed to inspect tarball ${archivePath}: ${res.stderr}`);
  return JSON.parse(res.stdout.trim()) as string[];
}

function createTarGzFromDir(srcDir: string, archivePath: string): void {
  const res = spawnSync('tar', ['-czf', archivePath, '-C', srcDir, '.'], {
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.strictEqual(res.status, 0, `tar -czf failed: ${res.stderr}`);
}

function runCommandAsync(
  cmd: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  env?: NodeJS.ProcessEnv
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      env: env || process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    const append = (buf: Buffer) => {
      out += buf.toString('utf8');
      if (out.length > 200_000) out = out.slice(-200_000);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Command timed out after ${timeoutMs}ms: ${cmd} ${args.join(' ')}`));
    }, timeoutMs);
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        return reject(
          new Error(`Command failed (${cmd} ${args.join(' ')}, exit=${code}):\n${out.slice(-2000)}`)
        );
      }
      resolve(out.trim());
    });
  });
}

interface E2ESummary {
  mode: 'EXTERNAL_DOCKER_WORKER' | 'LOCAL_EPHEMERAL_HOST_BUILD';
  serverUrl: string;
  projectId: string;
  jobId: string;
  generationOrigin: string;
  generationFallbackUsed: boolean;
  sourceFileCount: number;
  sourceArchiveSha256: string;
  dockerGate409Verified: boolean | null;
  retryFlowVerified: boolean | null;
  buildExecutionLabel: string;
  websiteArtifactSha256: string;
  websiteArtifactBytes: number;
  websiteEntriesSample: string[];
  finalStatus: string;
  verificationMode: string;
}

async function run() {
  const externalUrl = process.env.E2E_SERVER_URL?.trim().replace(/\/+$/, '');
  const isExternal = Boolean(externalUrl);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'motaweri-e2e-web-'));
  let serverProc: ChildProcess | null = null;

  // Ephemeral secrets — NEVER logged to stdout/stderr
  const ownerAccessCode =
    process.env.OWNER_ACCESS_CODE?.trim() || crypto.randomBytes(24).toString('hex');
  const sessionSecret = crypto.randomBytes(32).toString('hex');
  const sourceTokenSecret = crypto.randomBytes(32).toString('hex');

  const log = (step: string) => console.log(`[E2E-WEBSITE] ${step}`);
  const serverLogs: string[] = [];

  try {
    let baseUrl = externalUrl || '';
    if (!isExternal) {
      const port = await getFreePort();
      baseUrl = `http://127.0.0.1:${port}`;
      const dataDir = path.join(tmpRoot, 'server-data');
      fs.mkdirSync(dataDir, { recursive: true });

      const tsxBin = path.resolve(process.cwd(), 'node_modules/.bin/tsx');
      log(`Spawning ephemeral production MOTAWERI server at ${baseUrl} (isolated MOTAWERI_DATA_DIR)...`);
      serverProc = spawn(tsxBin, ['server.ts'], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          NODE_ENV: 'production',
          PORT: String(port),
          MOTAWERI_DATA_DIR: dataDir,
          SESSION_SECRET: sessionSecret,
          SOURCE_TOKEN_SECRET: sourceTokenSecret,
          OWNER_ACCESS_CODE: ownerAccessCode,
          // Keep GEMINI_API_KEY unset unless explicitly passed so fallback origin stays honest
          BANJAR_AI_PROVIDER: process.env.E2E_BANJAR_AI_PROVIDER || 'auto',
          GEMINI_API_KEY: process.env.E2E_GEMINI_API_KEY || '',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      const capture = (buf: Buffer) => {
        for (const line of buf.toString('utf8').split(/\r?\n/)) {
          if (line.trim()) {
            serverLogs.push(line.trim());
            if (serverLogs.length > 80) serverLogs.shift();
          }
        }
      };
      serverProc.stdout?.on('data', capture);
      serverProc.stderr?.on('data', capture);
      serverProc.on('exit', (code, signal) => {
        serverLogs.push(`[serverProc exit] code=${code} signal=${signal}`);
      });

      try {
        await waitForHealth(baseUrl, 45_000);
      } catch (err) {
        console.error('[E2E-WEBSITE] Ephemeral server logs:\n' + serverLogs.join('\n'));
        throw err;
      }
    } else {
      log(`Connecting to external MOTAWERI server at ${baseUrl}...`);
      await waitForHealth(baseUrl, 60_000);
    }

    // 1. Authenticate Owner & VIP Client
    const ownerLogin = await apiJson(baseUrl, '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'usr_owner', passcode: ownerAccessCode }),
    });
    assert.strictEqual(ownerLogin.status, 200, `Owner login failed (${ownerLogin.status})`);
    const ownerToken = String(ownerLogin.data.token || '');
    assert(ownerToken.length > 20, 'Expected valid owner session token');

    const clientLogin = await apiJson(baseUrl, '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'usr_vip_1' }),
    });
    assert.strictEqual(clientLogin.status, 200, `VIP client login failed (${clientLogin.status})`);
    const clientToken = String(clientLogin.data.token || '');
    const clientHeaders = {
      Authorization: `Bearer ${clientToken}`,
      'Content-Type': 'application/json',
    };
    const ownerHeaders = {
      Authorization: `Bearer ${ownerToken}`,
      'Content-Type': 'application/json',
    };

    // 2. Register worker ONLY when running local ephemeral protocol mode
    //    (In external Docker mode, CI registers and launches the real motaweri-worker container.)
    let workerToken = '';
    if (!isExternal) {
      const reg = await apiJson(baseUrl, '/api/owner/workers', {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({ name: 'e2e-local-protocol-worker', supportedPlatforms: ['WEBSITE'] }),
      });
      assert.strictEqual(reg.status, 201, `Worker registration failed (${reg.status})`);
      workerToken = String(reg.data.token || '');
      assert(workerToken.startsWith('mwk_'), 'Expected one-time mwk_ worker token');
      log(`Registered isolated test worker (${reg.data.worker.id}; token redacted).`);
    }

    // 3. Create Website project + approve quote + BANJAR consultation -> PRD -> approve spec
    const createProj = await apiJson(baseUrl, '/api/projects', {
      method: 'POST',
      headers: clientHeaders,
      body: JSON.stringify({
        title: 'Motaweri E2E Website',
        description: 'موقع تعريفي بسيط باللغة العربية لاختبار دورة التوليد والبناء والتسليم الكاملة.',
        platform: 'WEBSITE',
      }),
    });
    assert.strictEqual(createProj.status, 201, `Project creation failed (${createProj.status})`);
    const projectId = String(createProj.data.id);
    assert.strictEqual(createProj.data.platform, 'WEBSITE');

    if (createProj.data.quote && createProj.data.quote.approved === false) {
      const quoteRes = await apiJson(baseUrl, `/api/projects/${projectId}/approve-quote`, {
        method: 'POST',
        headers: clientHeaders,
      });
      assert.strictEqual(quoteRes.status, 200, `Quote approval failed (${quoteRes.status})`);
      assert.strictEqual(quoteRes.data.quote.approved, true);
    }

    const consultRes = await apiJson(baseUrl, '/api/agent/start-consultation', {
      method: 'POST',
      headers: clientHeaders,
      body: JSON.stringify({
        projectId,
        idea: 'موقع تعريفي باللغة العربية يعرض المميزات وأقسام الخدمة.',
        platform: 'WEBSITE',
      }),
    });
    assert.strictEqual(consultRes.status, 200, `start-consultation failed (${consultRes.status})`);
    const jobId = String(consultRes.data.jobId);
    assert(jobId.startsWith('job_'), 'Expected valid jobId');

    const answers: Record<string, string> = {};
    for (const q of consultRes.data.questions || []) {
      answers[q.id] = q.options?.[0] || 'موافق';
    }

    const submitConsult = await apiJson(baseUrl, '/api/agent/submit-consultation', {
      method: 'POST',
      headers: clientHeaders,
      body: JSON.stringify({ jobId, answers }),
    });
    assert.strictEqual(submitConsult.status, 200, `submit-consultation failed (${submitConsult.status})`);
    assert.ok(submitConsult.data.spec?.appName, 'Expected PRD spec with appName');

    const approveRes = await apiJson(baseUrl, '/api/agent/approve-spec-and-build', {
      method: 'POST',
      headers: clientHeaders,
      body: JSON.stringify({ jobId }),
    });
    assert.strictEqual(approveRes.status, 200, `approve-spec-and-build failed (${approveRes.status})`);
    log(`BANJAR job ${jobId} approved; polling until SOURCE_ARCHIVE verified and status reaches BUILD_QUEUED...`);

    // 4. Wait until BANJAR finishes source generation & static validation
    //    Assert it NEVER jumps directly to COMPLETED before a real worker delivers verified artifacts!
    let queuedJob: any = null;
    const waitQueueDeadline = Date.now() + 60_000;
    while (Date.now() < waitQueueDeadline) {
      const poll = await apiJson(baseUrl, `/api/agent/jobs/${jobId}`, { headers: clientHeaders });
      assert.strictEqual(poll.status, 200, `Job poll failed (${poll.status})`);
      const st = poll.data.status;
      if (st === 'FAILED') {
        throw new Error(`BANJAR job failed before queueing: ${poll.data.error}`);
      }
      if (st === 'COMPLETED' && (!poll.data.testReport || poll.data.testReport.verificationMode !== 'WORKER_REAL_BUILD')) {
        throw new Error('SECURITY VIOLATION: Job marked COMPLETED before WORKER_REAL_BUILD artifact delivery!');
      }
      if (st === 'BUILD_QUEUED' || st === 'BUILDING' || st === 'TESTING' || st === 'COMPLETED') {
        queuedJob = poll.data;
        break;
      }
      await new Promise((r) => setTimeout(r, 400));
    }
    assert(queuedJob, 'Timed out waiting for BANJAR to generate and queue the Website job');

    const generationOrigin = String(queuedJob.generationMeta?.origin || 'unknown');
    const generationFallbackUsed = Boolean(queuedJob.generationMeta?.fallbackUsed);
    const sourceFileCount = Array.isArray(queuedJob.files) ? queuedJob.files.length : 0;
    assert(sourceFileCount >= 5, `Expected real Website source files, got ${sourceFileCount}`);

    // Verify SOURCE_ARCHIVE download + SHA-256 integrity
    const srcArtifact = (queuedJob.artifacts || []).find((a: any) => a.kind === 'SOURCE_ARCHIVE');
    assert(srcArtifact?.sha256, 'Expected SOURCE_ARCHIVE record with SHA-256');
    const srcDl = await fetch(`${baseUrl}/api/agent/jobs/${jobId}/source-archive`, {
      headers: { Authorization: `Bearer ${clientToken}` },
    });
    assert.strictEqual(srcDl.status, 200, `SOURCE_ARCHIVE download failed (${srcDl.status})`);
    const srcBytes = Buffer.from(await srcDl.arrayBuffer());
    const actualSrcSha = sha256Buffer(srcBytes);
    assert.strictEqual(actualSrcSha, srcArtifact.sha256, 'SOURCE_ARCHIVE SHA-256 mismatch');
    const srcCheckPath = path.join(tmpRoot, 'source-check.tar.gz');
    fs.writeFileSync(srcCheckPath, srcBytes);
    const srcEntries = listTarGzEntries(srcCheckPath);
    assert(srcEntries.some((e) => e.endsWith('package.json')), 'SOURCE_ARCHIVE missing package.json');
    log(
      `BANJAR verified: origin=${generationOrigin} fallbackUsed=${generationFallbackUsed} files=${sourceFileCount} srcSha=${actualSrcSha.slice(0, 12)}... status=${queuedJob.status}`
    );

    let dockerGate409Verified: boolean | null = null;
    let retryFlowVerified: boolean | null = null;
    let buildExecutionLabel = 'REAL_DOCKER_WORKER_TWO_STAGE';

    if (!isExternal) {
      const workerHeaders = {
        Authorization: `Bearer ${workerToken}`,
        'Content-Type': 'application/json',
      };

      // 5a. Honest security gate check: dockerAvailable=false MUST be rejected with 409
      const unavailClaim = await apiJson(baseUrl, '/api/worker/claim', {
        method: 'POST',
        headers: workerHeaders,
        body: JSON.stringify({
          platforms: ['WEBSITE'],
          capabilities: {
            dockerAvailable: false,
            androidImageAvailable: false,
            websiteImageAvailable: false,
            supportedPlatforms: [],
          },
        }),
      });
      assert.strictEqual(unavailClaim.status, 409, `Expected 409 when dockerAvailable=false, got ${unavailClaim.status}`);
      dockerGate409Verified = true;
      log('Verified server 409 gate refuses claiming jobs when dockerAvailable=false.');

      // 5b. Protocol test harness capability assertion (explicitly NOT a Docker runtime claim!)
      const protoCaps = {
        dockerAvailable: true,
        androidImageAvailable: false,
        websiteImageAvailable: true,
        supportedPlatforms: ['WEBSITE'],
        note: 'LOCAL_EPHEMERAL_HOST_BUILD protocol harness (Docker unavailable on this sandbox)',
      };

      const claim1 = await apiJson(baseUrl, '/api/worker/claim', {
        method: 'POST',
        headers: workerHeaders,
        body: JSON.stringify({ platforms: ['WEBSITE'], capabilities: protoCaps }),
      });
      assert.strictEqual(claim1.status, 200, `First worker claim failed (${claim1.status})`);
      assert.strictEqual(claim1.data.jobId, jobId);

      // Retryable failure -> must re-queue to BUILD_QUEUED
      const fail1 = await apiJson(baseUrl, `/api/worker/jobs/${jobId}/fail`, {
        method: 'POST',
        headers: workerHeaders,
        body: JSON.stringify({
          leaseId: claim1.data.lease.leaseId,
          callbackId: `cb_fail_retryable_${Date.now()}`,
          error: 'Simulated transient E2E retryable error',
          retryable: true,
          logs: ['[e2e] transient retryable failure test'],
        }),
      });
      assert.strictEqual(fail1.status, 200, `Retryable fail failed (${fail1.status})`);
      assert.strictEqual(fail1.data.job.status, 'BUILD_QUEUED');

      // Re-claim -> non-retryable failure -> must transition to FAILED
      const claim2 = await apiJson(baseUrl, '/api/worker/claim', {
        method: 'POST',
        headers: workerHeaders,
        body: JSON.stringify({ platforms: ['WEBSITE'], capabilities: protoCaps }),
      });
      assert.strictEqual(claim2.status, 200, `Second worker claim failed (${claim2.status})`);

      const fail2 = await apiJson(baseUrl, `/api/worker/jobs/${jobId}/fail`, {
        method: 'POST',
        headers: workerHeaders,
        body: JSON.stringify({
          leaseId: claim2.data.lease.leaseId,
          callbackId: `cb_fail_final_${Date.now()}`,
          error: 'Simulated non-retryable E2E failure',
          retryable: false,
          logs: ['[e2e] non-retryable failure test'],
        }),
      });
      assert.strictEqual(fail2.status, 200, `Non-retryable fail failed (${fail2.status})`);
      assert.strictEqual(fail2.data.job.status, 'FAILED');

      // Client triggers retry -> must re-queue directly to BUILD_QUEUED (reusing verified SOURCE_ARCHIVE)
      const retryRes = await apiJson(baseUrl, `/api/agent/jobs/${jobId}/retry`, {
        method: 'POST',
        headers: clientHeaders,
        body: JSON.stringify({}),
      });
      assert.strictEqual(retryRes.status, 200, `Job retry failed (${retryRes.status})`);
      assert.strictEqual(retryRes.data.requeued, true);
      assert.strictEqual(retryRes.data.job.status, 'BUILD_QUEUED');
      retryFlowVerified = true;
      log('Verified retryable fail -> BUILD_QUEUED, non-retryable fail -> FAILED, and POST /retry -> BUILD_QUEUED.');

      // 5c. Claim for REAL Website build using job-scoped sourceDownloadToken
      const claim3 = await apiJson(baseUrl, '/api/worker/claim', {
        method: 'POST',
        headers: workerHeaders,
        body: JSON.stringify({ platforms: ['WEBSITE'], capabilities: protoCaps }),
      });
      assert.strictEqual(claim3.status, 200, `Third worker claim failed (${claim3.status})`);
      const { lease, sourceDownloadToken, expectedSourceSha256 } = claim3.data;

      const workerSrcRes = await fetch(`${baseUrl}/api/worker/jobs/${jobId}/source`, {
        headers: {
          Authorization: `Bearer ${workerToken}`,
          'X-Source-Token': sourceDownloadToken,
        },
      });
      assert.strictEqual(workerSrcRes.status, 200, `Worker source download failed (${workerSrcRes.status})`);
      const workerSrcBuf = Buffer.from(await workerSrcRes.arrayBuffer());
      assert.strictEqual(sha256Buffer(workerSrcBuf), expectedSourceSha256, 'Worker SOURCE_ARCHIVE SHA-256 mismatch');

      const workerSrcPath = path.join(tmpRoot, 'worker-source.tar.gz');
      const wsDir = path.join(tmpRoot, 'workspace');
      const outDir = path.join(tmpRoot, 'out');
      fs.writeFileSync(workerSrcPath, workerSrcBuf);
      fs.mkdirSync(outDir, { recursive: true });

      const extResult = safeExtractTarGz(workerSrcPath, wsDir);
      assert.strictEqual(extResult.ok, true, `safeExtractTarGz failed: ${extResult.error}`);

      // REAL Website build on host Node.js (explicitly labelled HOST_NODE_BUILD_NO_DOCKER)
      buildExecutionLabel = 'HOST_NODE_BUILD_NO_DOCKER';
      const buildLogs: string[] = [
        '[e2e] buildExecution=HOST_NODE_BUILD_NO_DOCKER (Docker unavailable in this environment)',
      ];
      log('Running REAL npm install --include=dev --ignore-scripts on extracted BANJAR Website project...');
      const installOut = await runCommandAsync(
        'npm',
        ['install', '--include=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline'],
        wsDir,
        180_000,
        { ...process.env, CI: 'true', NODE_ENV: 'development' }
      );
      buildLogs.push(`[npm install] exit 0 (${installOut.length} chars)`);

      log('Running REAL npm run lint (tsc --noEmit) & npm run build (vite build)...');
      await runCommandAsync('npm', ['run', 'lint'], wsDir, 120_000, { ...process.env, CI: 'true' });
      buildLogs.push('[npm run lint] exit 0');
      await runCommandAsync('npm', ['run', 'build'], wsDir, 120_000, { ...process.env, CI: 'true' });
      buildLogs.push('[npm run build] exit 0');

      const distDir = path.join(wsDir, 'dist');
      assert(fs.existsSync(path.join(distDir, 'index.html')), 'Website build did not produce dist/index.html');

      const distArchivePath = path.join(outDir, 'website-dist.tar.gz');
      createTarGzFromDir(distDir, distArchivePath);
      const distBytes = fs.readFileSync(distArchivePath);
      const distSha = fileSha256(distArchivePath);

      // Upload real WEBSITE_DIST artifact via Worker Protocol v2
      const upDist = await fetch(`${baseUrl}/api/worker/jobs/${jobId}/artifacts`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${workerToken}`,
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(distBytes.length),
          Connection: 'close',
          'X-Lease-Id': lease.leaseId,
          'X-Callback-Id': `cb_dist_${Date.now()}`,
          'X-Artifact-Kind': 'WEBSITE_DIST',
          'X-Artifact-Filename': `${jobId}-website-dist.tar.gz`,
          'X-Artifact-SHA256': distSha,
        },
        body: new Uint8Array(distBytes),
      });
      assert.strictEqual(upDist.status, 201, `WEBSITE_DIST upload failed (${upDist.status}): ${await upDist.text()}`);

      const report = buildWebsiteReport({
        archivePath: distArchivePath,
        archiveSha256: distSha,
        sourceSizeMb: Number((workerSrcBuf.length / (1024 * 1024)).toFixed(3)),
        checks: [
          { name: 'Stage 1 npm Install (include=dev, ignore-scripts)', category: 'build', passed: true, detail: buildExecutionLabel },
          { name: 'TypeScript Lint (tsc --noEmit)', category: 'syntax', passed: true, detail: 'Exit 0' },
          { name: 'Vite Production Build (dist/index.html)', category: 'build', passed: true, detail: 'Exit 0' },
          { name: 'WEBSITE_DIST SHA-256 Verified', category: 'security', passed: true, detail: `SHA-256 ${distSha.slice(0, 16)}...` },
        ],
        logs: buildLogs,
      });

      const reportPath = path.join(outDir, 'build-report.json');
      fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8');
      const reportBytes = fs.readFileSync(reportPath);
      const reportSha = fileSha256(reportPath);

      const upReport = await fetch(`${baseUrl}/api/worker/jobs/${jobId}/artifacts`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${workerToken}`,
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(reportBytes.length),
          Connection: 'close',
          'X-Lease-Id': lease.leaseId,
          'X-Callback-Id': `cb_report_${Date.now()}`,
          'X-Artifact-Kind': 'BUILD_REPORT',
          'X-Artifact-Filename': `${jobId}-build-report.json`,
          'X-Artifact-SHA256': reportSha,
        },
        body: new Uint8Array(reportBytes),
      });
      assert.strictEqual(upReport.status, 201, `BUILD_REPORT upload failed (${upReport.status})`);

      const completeRes = await apiJson(baseUrl, `/api/worker/jobs/${jobId}/complete`, {
        method: 'POST',
        headers: workerHeaders,
        body: JSON.stringify({
          leaseId: lease.leaseId,
          callbackId: `cb_complete_${Date.now()}`,
          testReport: report,
          logs: buildLogs,
        }),
      });
      assert.strictEqual(completeRes.status, 200, `Worker complete failed (${completeRes.status}): ${JSON.stringify(completeRes.data)}`);
      log(`Real Website build uploaded & finalized via Worker Protocol v2 (sha=${distSha.slice(0, 12)}...).`);
    } else {
      // External real Docker worker mode: poll until motaweri-worker finishes genuine two-stage Docker build
      log('Waiting for real external motaweri-worker Docker container to claim, build, upload, and complete...');
      const waitCompleteDeadline = Date.now() + Number(process.env.E2E_TIMEOUT_MS || 480_000);
      while (Date.now() < waitCompleteDeadline) {
        const poll = await apiJson(baseUrl, `/api/agent/jobs/${jobId}`, { headers: clientHeaders });
        assert.strictEqual(poll.status, 200, `Job poll failed (${poll.status})`);
        if (poll.data.status === 'FAILED') {
          throw new Error(`External Docker worker failed job ${jobId}: ${poll.data.error}`);
        }
        if (poll.data.status === 'COMPLETED') {
          break;
        }
        await new Promise((r) => setTimeout(r, 3000));
      }
    }

    // 6. Verify final COMPLETED job state, artifact download, SHA-256, and tarball content
    const finalJobRes = await apiJson(baseUrl, `/api/agent/jobs/${jobId}`, { headers: clientHeaders });
    assert.strictEqual(finalJobRes.status, 200, `Final job poll failed (${finalJobRes.status})`);
    const finalJob = finalJobRes.data;
    assert.strictEqual(finalJob.status, 'COMPLETED', `Expected final status COMPLETED, got ${finalJob.status}`);
    assert.strictEqual(finalJob.testReport?.verificationMode, 'WORKER_REAL_BUILD');
    assert.strictEqual(finalJob.testReport?.buildExecuted, true);
    assert.strictEqual(finalJob.testReport?.passed, true);

    const distRecord = (finalJob.artifacts || []).find((a: any) => a.kind === 'WEBSITE_DIST');
    assert(distRecord?.sha256, 'Expected WEBSITE_DIST artifact record on COMPLETED job');

    const dlDist = await fetch(`${baseUrl}/api/agent/jobs/${jobId}/artifacts/website-dist`, {
      headers: { Authorization: `Bearer ${clientToken}` },
    });
    assert.strictEqual(dlDist.status, 200, `Authenticated WEBSITE_DIST download failed (${dlDist.status})`);
    const dlBuf = Buffer.from(await dlDist.arrayBuffer());
    const dlSha = sha256Buffer(dlBuf);
    assert.strictEqual(dlSha, distRecord.sha256, 'Downloaded WEBSITE_DIST SHA-256 mismatch');
    assert.strictEqual(dlSha, finalJob.testReport.sha256, 'testReport SHA-256 mismatch');

    const verifyTarPath = path.join(tmpRoot, 'downloaded-website-dist.tar.gz');
    fs.writeFileSync(verifyTarPath, dlBuf);
    const distEntries = listTarGzEntries(verifyTarPath);
    assert(
      distEntries.some((e) => e === './index.html' || e === 'index.html'),
      `Downloaded WEBSITE_DIST missing index.html (entries: ${distEntries.slice(0, 10).join(', ')})`
    );

    const summary: E2ESummary = {
      mode: isExternal ? 'EXTERNAL_DOCKER_WORKER' : 'LOCAL_EPHEMERAL_HOST_BUILD',
      serverUrl: baseUrl,
      projectId,
      jobId,
      generationOrigin,
      generationFallbackUsed,
      sourceFileCount,
      sourceArchiveSha256: actualSrcSha,
      dockerGate409Verified,
      retryFlowVerified,
      buildExecutionLabel,
      websiteArtifactSha256: dlSha,
      websiteArtifactBytes: dlBuf.length,
      websiteEntriesSample: distEntries.slice(0, 12),
      finalStatus: finalJob.status,
      verificationMode: finalJob.testReport.verificationMode,
    };

    const artifactDir = process.env.E2E_ARTIFACT_DIR?.trim();
    if (artifactDir) {
      fs.mkdirSync(artifactDir, { recursive: true });
      fs.copyFileSync(verifyTarPath, path.join(artifactDir, 'website-dist.tar.gz'));
      fs.writeFileSync(path.join(artifactDir, 'e2e-summary.json'), JSON.stringify(summary, null, 2), 'utf8');
      log(`Saved verified WEBSITE_DIST archive and summary to ${artifactDir}.`);
    }

    console.log('\n=== MOTAWERI WEBSITE E2E RESULT ===');
    console.log(JSON.stringify(summary, null, 2));
    console.log('=== END RESULT ===');
  } catch (err) {
    if (serverLogs.length > 0) {
      console.error('[E2E-WEBSITE] Ephemeral server logs:\n' + serverLogs.join('\n'));
    }
    throw err;
  } finally {
    if (serverProc && !serverProc.killed) {
      serverProc.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 300));
      if (!serverProc.killed) {
        try {
          serverProc.kill('SIGKILL');
        } catch {}
      }
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('[E2E-WEBSITE FAILED]', err?.stack || err);
  if (err?.cause) {
    console.error('[E2E-WEBSITE CAUSE]', err.cause);
  }
  process.exit(1);
});
