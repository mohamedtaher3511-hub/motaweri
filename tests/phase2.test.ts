import assert from 'assert';
import { spawnSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { createMotaweriApp } from '../src/server/app.ts';
import { Store } from '../src/server/store.ts';
import { inspectTarGzArchive } from '../src/server/workerAuth.ts';
import {
  buildDockerRunArgs,
  redactSecrets as redactWorkerSecrets,
  safeExtractTarGz,
  validateWorkspaceDependencyUrls,
} from '../worker/dockerRunner.ts';
import {
  computeUnifiedHeartbeatMs,
  loadWorkerConfig,
  reconcileConfigWithLimits,
  sanitizeDepsNetworkMode,
  sanitizeDepsProxyUrl,
  validateAllowedDepsHosts,
} from '../worker/config.ts';
import {
  createEgressProxyServer,
  isDisallowedIpAddress,
  validateRedirectTarget,
} from '../worker/egressProxy.ts';
import { createDockerApiPolicyProxy } from '../worker/dockerApiPolicy.ts';
import { WorkerApiClient } from '../worker/client.ts';
import { extractAndroidMetadataFromWorkspace } from '../worker/report.ts';
import { LeaseHeartbeatLoop } from '../worker/worker.ts';
import { assertProductionSecrets } from '../src/server/security.ts';
import type { Project, ProjectJob } from '../src/server/types.ts';

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function makeTarGzFromEntries(targetPath: string, spec: Record<string, string>) {
  const py = `
import io, json, sys, tarfile
out_path, data_json = sys.argv[1], sys.argv[2]
data = json.loads(data_json)
with tarfile.open(out_path, 'w:gz') as tf:
    for name, body in data.items():
        if name.startswith('__SYMLINK__:'):
            real_name, link_target = name.split(':', 2)[1], body
            info = tarfile.TarInfo(name=real_name)
            info.type = tarfile.SYMTYPE
            info.linkname = link_target
            tf.addfile(info)
        else:
            raw = body.encode('utf-8')
            info = tarfile.TarInfo(name=name)
            info.size = len(raw)
            tf.addfile(info, io.BytesIO(raw))
`;
  const res = spawnSync('python3', ['-c', py, targetPath, JSON.stringify(spec)], { encoding: 'utf8' });
  assert.strictEqual(res.status, 0, `tar creation failed: ${res.stderr}`);
}

function makeZipFromEntries(targetPath: string, spec: Record<string, string>) {
  const py = `
import json, sys, zipfile
out_path, data_json = sys.argv[1], sys.argv[2]
data = json.loads(data_json)
with zipfile.ZipFile(out_path, 'w', compression=zipfile.ZIP_DEFLATED) as zf:
    for name, body in data.items():
        zf.writestr(name, body.encode('utf-8'))
`;
  const res = spawnSync('python3', ['-c', py, targetPath, JSON.stringify(spec)], { encoding: 'utf8' });
  assert.strictEqual(res.status, 0, `zip creation failed: ${res.stderr}`);
}

async function runTests() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'motaweri-phase2-test-'));
  const dataDir = path.join(tmpRoot, 'server-data');
  const tempWorkDir = path.join(tmpRoot, 'work');
  fs.mkdirSync(tempWorkDir, { recursive: true });

  const testStore = new Store(dataDir, false);
  const app = createMotaweriApp({ store: testStore, workerBootstrapToken: 'bootstrap-secret-token-xyz' });
  const server = http.createServer(app);

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address === 'object', 'Failed to bind ephemeral server port');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const passed: string[] = [];
  const check = async (name: string, fn: () => Promise<void> | void) => {
    await fn();
    passed.push(name);
    console.log(`[PASS] ${name}`);
  };

  try {
    // Seed login tokens
    const login = async (userId: string) => {
      const res = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId }),
      });
      assert.strictEqual(res.status, 200);
      const data = await res.json();
      return data.token as string;
    };

    const ownerToken = await login('usr_owner');
    const vipToken = await login('usr_vip_1');
    const regularToken = await login('usr_regular_1');

    // Helper: seed queued job with verified source archive on disk
    const seedQueuedJob = (projectId: string, ownerId: string, jobId: string, platform: 'ANDROID' | 'WEBSITE') => {
      const now = new Date().toISOString();
      const proj: Project = {
        id: projectId,
        title: `Test ${platform} ${jobId}`,
        description: 'Automated Phase 2 verification project',
        platform,
        ownerId,
        assignedToRole: ownerId === 'usr_vip_1' ? 'VIP_CLIENT' : 'REGULAR_CLIENT',
        currentJobId: jobId,
        versions: [],
        createdAt: now,
        updatedAt: now,
      };
      testStore.projects.set(projectId, proj);

      const artDir = path.join(testStore.artifactsRoot, projectId, jobId);
      fs.mkdirSync(artDir, { recursive: true });
      const archivePath = path.join(artDir, `${jobId}_source.tar.gz`);
      makeTarGzFromEntries(archivePath, {
        'package.json': JSON.stringify({ name: 'test-site', version: '1.0.0' }),
        'index.html': '<!doctype html><html><body>OK</body></html>',
      });
      const buf = fs.readFileSync(archivePath);
      const archiveSha = sha256(buf);

      const job: ProjectJob = {
        id: jobId,
        projectId,
        userId: ownerId,
        userRole: proj.assignedToRole,
        status: 'BUILD_QUEUED',
        progressPercent: 80,
        currentStepMessage: 'Queued for worker',
        estimatedSecondsRemaining: 0,
        survivesDisconnection: true,
        checkpoints: [{ timestamp: now, step: 'BUILD_QUEUED', savedState: 'Seeded' }],
        consultation: { completed: true, questions: [] },
        spec: {
          appName: `App ${jobId}`,
          packageName: 'com.motaweri.testapp',
          targetPlatform: platform,
          minAndroidVersion: 'Android 7.0',
          targetAndroidVersion: 'Android 15',
          summary: 'Test',
          features: ['Core'],
          architecture: 'Test',
          uiScreens: ['Home'],
          dependencies: [],
          securityNote: 'Safe',
          playProtectNote: 'Safe',
          estimatedBuildMinutes: 1,
        },
        files: [],
        artifacts: [
          {
            kind: 'SOURCE_ARCHIVE',
            fileName: `${jobId}_source.tar.gz`,
            storagePath: archivePath,
            downloadUrl: `/api/agent/jobs/${jobId}/artifacts/source`,
            sizeBytes: buf.length,
            sizeMb: Number((buf.length / (1024 * 1024)).toFixed(4)),
            sha256: archiveSha,
            createdAt: now,
            verifiedBy: 'sha256+tar',
          },
        ],
        sourceArchiveUrl: `/api/agent/jobs/${jobId}/artifacts/source`,
        buildAttempts: 0,
        maxBuildAttempts: 2,
        createdAt: now,
        updatedAt: now,
      };
      testStore.jobs.set(jobId, job);
      testStore.save();
      return { proj, job, archiveSha };
    };

    // 1. Auth separation & unauthenticated access
    await check('1. Unauthenticated & cross-realm auth strictly rejected', async () => {
      assert.strictEqual((await fetch(`${baseUrl}/api/worker/health`)).status, 401);
      assert.strictEqual((await fetch(`${baseUrl}/api/owner/workers`)).status, 401);
      assert.strictEqual(
        (await fetch(`${baseUrl}/api/worker/health`, { headers: { Authorization: `Bearer ${ownerToken}` } })).status,
        403
      );
      assert.strictEqual(
        (await fetch(`${baseUrl}/api/projects`, { headers: { Authorization: `Bearer bootstrap-secret-token-xyz` } })).status,
        401
      );
    });

    // 2. Customer vs Owner RBAC
    await check('2. Customer/VIP denied owner admin endpoints (403)', async () => {
      for (const tok of [vipToken, regularToken]) {
        assert.strictEqual((await fetch(`${baseUrl}/api/owner/workers`, { headers: { Authorization: `Bearer ${tok}` } })).status, 403);
        assert.strictEqual((await fetch(`${baseUrl}/api/owner/queue`, { headers: { Authorization: `Bearer ${tok}` } })).status, 403);
        assert.strictEqual((await fetch(`${baseUrl}/api/owner/storage`, { headers: { Authorization: `Bearer ${tok}` } })).status, 403);
        assert.strictEqual(
          (await fetch(`${baseUrl}/api/owner/limits`, {
            method: 'PUT',
            headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ maxArtifactSizeMb: 50 }),
          })).status,
          403
        );
      }
      assert.strictEqual((await fetch(`${baseUrl}/api/owner/workers`, { headers: { Authorization: `Bearer ${ownerToken}` } })).status, 200);
    });

    // 3. Register workers & verify token hash never leaks
    let workerAToken = '';
    let workerAId = '';
    let workerBToken = '';
    let workerBId = '';

    await check('3. Worker registration issues one-time token and hides tokenHash', async () => {
      const resA = await fetch(`${baseUrl}/api/owner/workers`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'worker-alpha', supportedPlatforms: ['WEBSITE', 'ANDROID'] }),
      });
      assert.strictEqual(resA.status, 201);
      const dataA = await resA.json();
      assert(dataA.token.startsWith('mwk_'));
      workerAToken = dataA.token;
      workerAId = dataA.worker.id;

      const resB = await fetch(`${baseUrl}/api/owner/workers`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'worker-beta', supportedPlatforms: ['WEBSITE', 'ANDROID'] }),
      });
      const dataB = await resB.json();
      workerBToken = dataB.token;
      workerBId = dataB.worker.id;

      // User endpoints must reject mwk_ worker tokens
      assert.strictEqual((await fetch(`${baseUrl}/api/projects`, { headers: { Authorization: `Bearer ${workerAToken}` } })).status, 401);

      const listRes = await fetch(`${baseUrl}/api/owner/workers`, { headers: { Authorization: `Bearer ${ownerToken}` } });
      const list = await listRes.json();
      assert(list.workers.length >= 2);
      assert.strictEqual(list.workers[0].tokenHash, undefined);
      assert.strictEqual(list.workers[0].token, undefined);
    });

    // 4. Docker-unavailable gating
    await check('4. Worker with dockerAvailable=false marked UNAVAILABLE and blocked from claiming (409)', async () => {
      seedQueuedJob('proj_web_1', 'usr_vip_1', 'job_web_1', 'WEBSITE');
      const hb = await fetch(`${baseUrl}/api/worker/heartbeat`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${workerAToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          capabilities: {
            dockerAvailable: false,
            androidImageAvailable: false,
            websiteImageAvailable: false,
            supportedPlatforms: [],
          },
        }),
      });
      assert.strictEqual(hb.status, 200);
      const hbData = await hb.json();
      assert.strictEqual(hbData.worker.status, 'UNAVAILABLE');

      const claimRes = await fetch(`${baseUrl}/api/worker/claim`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${workerAToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          capabilities: {
            dockerAvailable: false,
            androidImageAvailable: false,
            websiteImageAvailable: false,
            supportedPlatforms: [],
          },
        }),
      });
      assert.strictEqual(claimRes.status, 409);
    });

    // 5. Docker isolation arg hardening
    await check('5. Docker runner enforces non-root, cap-drop=ALL, read-only, network=none, limits, no secrets', () => {
      const args = buildDockerRunArgs({
        containerName: 'motaweri-test-c',
        image: 'motaweri-builder-website:latest',
        phase: 'build',
        workspaceDir: tempWorkDir,
        outDir: tempWorkDir,
        depsCacheDir: path.join(tempWorkDir, 'deps-cache'),
        command: ['echo', 'ok'],
        networkMode: 'bridge', // Must be overridden to 'none' in phase='build'!
        cpus: '2',
        memory: '4g',
        pidsLimit: '256',
        extraEnv: { JOB_ID: 'job_1', GEMINI_API_KEY: 'SHOULD_NOT_LEAK' } as any,
      });
      const joined = args.join(' ');
      assert(joined.includes('--user 1000:1000'));
      assert(joined.includes('--cap-drop=ALL'));
      assert(joined.includes('--security-opt=no-new-privileges'));
      assert(joined.includes('--read-only'));
      assert(joined.includes('--network none'));
      assert(!joined.includes('--network bridge'));
      assert(joined.includes(':/deps-cache:ro'));
      assert(joined.includes('--cpus 2'));
      assert(joined.includes('--memory 4g'));
      assert(joined.includes('--pids-limit 256'));
      assert(!joined.includes('docker.sock'));
      assert(!joined.includes('--privileged'));
      assert(!joined.includes('GEMINI_API_KEY'));
      assert(!joined.includes('SHOULD_NOT_LEAK'));
    });

    // 6. Unsafe tar extraction / inspection defense
    await check('6. Tar archive validator blocks path traversal, absolute paths, and symlinks', () => {
      const travPath = path.join(tempWorkDir, 'evil_trav.tar.gz');
      makeTarGzFromEntries(travPath, { '../escape.txt': 'pwn' });
      assert.strictEqual(inspectTarGzArchive(travPath).safe, false);
      assert.strictEqual(safeExtractTarGz(travPath, path.join(tempWorkDir, 'ext1')).ok, false);

      const symPath = path.join(tempWorkDir, 'evil_sym.tar.gz');
      makeTarGzFromEntries(symPath, { '__SYMLINK__:link': '/etc/passwd' });
      assert.strictEqual(inspectTarGzArchive(symPath).safe, false);
      assert.strictEqual(safeExtractTarGz(symPath, path.join(tempWorkDir, 'ext2')).ok, false);

      const absPath = path.join(tempWorkDir, 'evil_abs.tar.gz');
      makeTarGzFromEntries(absPath, { '/etc/evil': 'bad' });
      assert.strictEqual(inspectTarGzArchive(absPath).safe, false);
    });

    // 7. Concurrent claim race safety
    let claimedJob: any = null;
    await check('7. Concurrent worker claims allow only one winner on a queued job', async () => {
      const caps = {
        dockerAvailable: true,
        androidImageAvailable: false,
        websiteImageAvailable: true,
        supportedPlatforms: ['WEBSITE'],
      };
      const [r1, r2] = await Promise.all([
        fetch(`${baseUrl}/api/worker/claim`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${workerAToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ capabilities: caps, platforms: ['WEBSITE'] }),
        }),
        fetch(`${baseUrl}/api/worker/claim`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${workerBToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ capabilities: caps, platforms: ['WEBSITE'] }),
        }),
      ]);
      const statuses = [r1.status, r2.status].sort();
      assert.deepStrictEqual(statuses, [200, 204], `Expected [200, 204], got ${JSON.stringify(statuses)}`);
      const winnerRes = r1.status === 200 ? r1 : r2;
      claimedJob = await winnerRes.json();
      claimedJob._winnerToken = r1.status === 200 ? workerAToken : workerBToken;
      claimedJob._loserToken = r1.status === 200 ? workerBToken : workerAToken;
      assert.strictEqual(claimedJob.jobId, 'job_web_1');
    });

    // 8. Short-lived job-scoped source download token
    await check('8. Source download enforces job-scoped token and rejects wrong job/missing token', async () => {
      assert.strictEqual((await fetch(`${baseUrl}${claimedJob.sourceDownloadUrl}`)).status, 401);
      assert.strictEqual(
        (await fetch(`${baseUrl}/api/worker/jobs/job_other/source`, {
          headers: { 'X-Source-Token': claimedJob.sourceDownloadToken },
        })).status,
        403
      );
      const okRes = await fetch(`${baseUrl}${claimedJob.sourceDownloadUrl}`, {
        headers: { 'X-Source-Token': claimedJob.sourceDownloadToken },
      });
      assert.strictEqual(okRes.status, 200);
      const downloadedBuf = Buffer.from(await okRes.arrayBuffer());
      assert.strictEqual(sha256(downloadedBuf), claimedJob.expectedSourceSha256);
    });

    // 9. Replay protection & stale lease rejection
    await check('9. Duplicate callbackId and wrong-worker leaseId rejected (409)', async () => {
      const p1 = await fetch(`${baseUrl}/api/worker/jobs/${claimedJob.jobId}/progress`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${claimedJob._winnerToken}`,
          'Content-Type': 'application/json',
          'X-Lease-Id': claimedJob.lease.leaseId,
          'X-Callback-Id': 'cb_unique_1',
        },
        body: JSON.stringify({ status: 'BUILDING', message: 'Step 1', logs: ['log line 1'] }),
      });
      assert.strictEqual(p1.status, 200);

      const pDup = await fetch(`${baseUrl}/api/worker/jobs/${claimedJob.jobId}/progress`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${claimedJob._winnerToken}`,
          'Content-Type': 'application/json',
          'X-Lease-Id': claimedJob.lease.leaseId,
          'X-Callback-Id': 'cb_unique_1',
        },
        body: JSON.stringify({ status: 'BUILDING', message: 'Replay' }),
      });
      assert.strictEqual(pDup.status, 409);

      const pWrongWorker = await fetch(`${baseUrl}/api/worker/jobs/${claimedJob.jobId}/progress`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${claimedJob._loserToken}`,
          'Content-Type': 'application/json',
          'X-Lease-Id': claimedJob.lease.leaseId,
          'X-Callback-Id': 'cb_wrong_worker',
        },
        body: JSON.stringify({ status: 'BUILDING', message: 'Hijack' }),
      });
      assert.strictEqual(pWrongWorker.status, 409);
    });

    // 10. Fabricated completion & invalid artifact rejection
    await check('10. Rejects fabricated completions, external URLs, corrupted artifacts, and legacy complete', async () => {
      // Complete before uploading any artifact
      const noArt = await fetch(`${baseUrl}/api/worker/jobs/${claimedJob.jobId}/complete`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${claimedJob._winnerToken}`,
          'Content-Type': 'application/json',
          'X-Lease-Id': claimedJob.lease.leaseId,
          'X-Callback-Id': 'cb_noart',
        },
        body: JSON.stringify({
          testReport: { buildExecuted: true, passed: true, totalTests: 1, passedTests: 1, failedTests: 0 },
        }),
      });
      assert.strictEqual(noArt.status, 400);

      // External fabricated URL
      const extUrl = await fetch(`${baseUrl}/api/worker/jobs/${claimedJob.jobId}/complete`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${claimedJob._winnerToken}`,
          'Content-Type': 'application/json',
          'X-Lease-Id': claimedJob.lease.leaseId,
          'X-Callback-Id': 'cb_exturl',
        },
        body: JSON.stringify({
          websiteDistUrl: 'https://evil.example/fake.tar.gz',
          testReport: { buildExecuted: true, passed: true, totalTests: 1, passedTests: 1, failedTests: 0 },
        }),
      });
      assert.strictEqual(extUrl.status, 400);

      // Legacy report-build COMPLETED blocked
      const legacy = await fetch(`${baseUrl}/api/agent/jobs/${claimedJob.jobId}/report-build`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${claimedJob._winnerToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'COMPLETED' }),
      });
      assert.strictEqual(legacy.status, 400);

      // Bad SHA-256 on artifact upload
      const badShaBuf = Buffer.from('not a gzip');
      const badShaRes = await fetch(`${baseUrl}/api/worker/jobs/${claimedJob.jobId}/artifacts`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${claimedJob._winnerToken}`,
          'Content-Type': 'application/octet-stream',
          'X-Lease-Id': claimedJob.lease.leaseId,
          'X-Artifact-Kind': 'WEBSITE_DIST',
          'X-Artifact-Filename': 'bad.tar.gz',
          'X-Artifact-SHA256': '0'.repeat(64),
        },
        body: badShaBuf,
      });
      assert.strictEqual(badShaRes.status, 422);

      // WEBSITE_DIST missing index.html rejected
      const noIdxPath = path.join(tempWorkDir, 'no_index.tar.gz');
      makeTarGzFromEntries(noIdxPath, { 'style.css': 'body{}' });
      const noIdxBuf = fs.readFileSync(noIdxPath);
      const noIdxRes = await fetch(`${baseUrl}/api/worker/jobs/${claimedJob.jobId}/artifacts`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${claimedJob._winnerToken}`,
          'Content-Type': 'application/octet-stream',
          'X-Lease-Id': claimedJob.lease.leaseId,
          'X-Artifact-Kind': 'WEBSITE_DIST',
          'X-Artifact-Filename': 'no_index.tar.gz',
          'X-Artifact-SHA256': sha256(noIdxBuf),
        },
        body: noIdxBuf,
      });
      assert.strictEqual(noIdxRes.status, 422);
    });

    // 11. Real Website build (`vite build` via existing project) -> tar -> upload -> verify -> complete -> auth download
    await check('11. Real Website build artifact upload, COMPLETED transition, and RBAC-protected download', async () => {
      const siteDistDir = path.join(tempWorkDir, 'real-site-dist');
      fs.mkdirSync(siteDistDir, { recursive: true });
      const siteSrcDir = path.join(tempWorkDir, 'real-site-src');
      fs.mkdirSync(siteSrcDir, { recursive: true });
      fs.writeFileSync(
        path.join(siteSrcDir, 'index.html'),
        '<!doctype html><html><head><title>Motaweri Real Test</title></head><body><h1>Phase 2 OK</h1><script type="module" src="./main.js"></script></body></html>'
      );
      fs.writeFileSync(path.join(siteSrcDir, 'main.js'), 'console.log("built-by-vite");');
      const viteBin = path.resolve(process.cwd(), 'node_modules/.bin/vite');
      const viteRes = spawnSync(viteBin, ['build', siteSrcDir, '--outDir', siteDistDir, '--emptyOutDir'], {
        encoding: 'utf8',
        timeout: 30_000,
      });
      assert.strictEqual(viteRes.status, 0, `vite build failed: ${viteRes.stderr || viteRes.stdout}`);
      assert(fs.existsSync(path.join(siteDistDir, 'index.html')));

      const distArchivePath = path.join(tempWorkDir, 'real-website-dist.tar.gz');
      const tarRes = spawnSync('tar', ['-czf', distArchivePath, '-C', siteDistDir, '.'], { encoding: 'utf8' });
      assert.strictEqual(tarRes.status, 0, `tar pack failed: ${tarRes.stderr}`);
      const distBuf = fs.readFileSync(distArchivePath);
      const distSha = sha256(distBuf);

      const upRes = await fetch(`${baseUrl}/api/worker/jobs/${claimedJob.jobId}/artifacts`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${claimedJob._winnerToken}`,
          'Content-Type': 'application/octet-stream',
          'X-Lease-Id': claimedJob.lease.leaseId,
          'X-Callback-Id': 'cb_upload_real_dist',
          'X-Artifact-Kind': 'WEBSITE_DIST',
          'X-Artifact-Filename': `${claimedJob.jobId}-website-dist.tar.gz`,
          'X-Artifact-SHA256': distSha,
        },
        body: distBuf,
      });
      assert.strictEqual(upRes.status, 201);

      const completeRes = await fetch(`${baseUrl}/api/worker/jobs/${claimedJob.jobId}/complete`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${claimedJob._winnerToken}`,
          'Content-Type': 'application/json',
          'X-Lease-Id': claimedJob.lease.leaseId,
          'X-Callback-Id': 'cb_complete_real_dist',
        },
        body: JSON.stringify({
          testReport: {
            buildExecuted: true,
            passed: true,
            totalTests: 2,
            passedTests: 2,
            failedTests: 0,
            checks: [
              { name: 'Vite build exit 0', category: 'build', passed: true, detail: 'Built dist/index.html' },
              { name: 'SHA-256 verified', category: 'security', passed: true, detail: distSha },
            ],
          },
          logs: ['[PASS] Vite build finished'],
        }),
      });
      assert.strictEqual(completeRes.status, 200);
      const completedData = await completeRes.json();
      assert.strictEqual(completedData.job.status, 'COMPLETED');
      assert.strictEqual(completedData.job.testReport.sha256, distSha);

      // Unauthenticated download blocked
      assert.strictEqual((await fetch(`${baseUrl}/api/agent/jobs/${claimedJob.jobId}/artifacts/website-dist`)).status, 401);
      // Other customer blocked
      assert.strictEqual(
        (await fetch(`${baseUrl}/api/agent/jobs/${claimedJob.jobId}/artifacts/website-dist`, {
          headers: { Authorization: `Bearer ${regularToken}` },
        })).status,
        403
      );
      // Owning VIP customer succeeds and hashes match byte-for-byte
      const dlRes = await fetch(`${baseUrl}/api/agent/jobs/${claimedJob.jobId}/artifacts/website-dist`, {
        headers: { Authorization: `Bearer ${vipToken}` },
      });
      assert.strictEqual(dlRes.status, 200);
      assert.strictEqual(dlRes.headers.get('x-artifact-sha256'), distSha);
      const dlBuf = Buffer.from(await dlRes.arrayBuffer());
      assert.strictEqual(sha256(dlBuf), distSha);
    });

    // 12. Unsigned AAB is NEVER falsely marked signed + invalid APK magic rejected
    await check('12. Invalid APK magic rejected (422) and unsigned AAB never mislabeled signed', async () => {
      seedQueuedJob('proj_and_1', 'usr_vip_1', 'job_and_1', 'ANDROID');
      const claimRes = await fetch(`${baseUrl}/api/worker/claim`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${workerAToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          capabilities: {
            dockerAvailable: true,
            androidImageAvailable: true,
            websiteImageAvailable: false,
            supportedPlatforms: ['ANDROID'],
          },
          platforms: ['ANDROID'],
        }),
      });
      assert.strictEqual(claimRes.status, 200);
      const cJob = await claimRes.json();

      // Reject non-ZIP APK
      const badApk = Buffer.from('FAKE-APK-NOT-ZIP');
      const badApkRes = await fetch(`${baseUrl}/api/worker/jobs/${cJob.jobId}/artifacts`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${workerAToken}`,
          'Content-Type': 'application/octet-stream',
          'X-Lease-Id': cJob.lease.leaseId,
          'X-Artifact-Kind': 'APK',
          'X-Artifact-Filename': 'bad.apk',
          'X-Artifact-SHA256': sha256(badApk),
        },
        body: badApk,
      });
      assert.strictEqual(badApkRes.status, 422);

      // Reject truncated 10-byte fake PK\x03\x04 ZIP header (Phase 2.1 strict CRC/structure check)
      const truncatedZip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x00, 0x00]);
      const truncAabRes = await fetch(`${baseUrl}/api/worker/jobs/${cJob.jobId}/artifacts`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${workerAToken}`,
          'Content-Type': 'application/octet-stream',
          'X-Lease-Id': cJob.lease.leaseId,
          'X-Artifact-Kind': 'AAB',
          'X-Artifact-Filename': 'truncated.aab',
          'X-Artifact-SHA256': sha256(truncatedZip),
        },
        body: truncatedZip,
      });
      assert.strictEqual(truncAabRes.status, 422);

      // Reject valid ZIP pretending to be APK when missing AndroidManifest.xml
      const noManifestPath = path.join(tempWorkDir, 'no_manifest.apk');
      makeZipFromEntries(noManifestPath, { 'classes.dex': 'stub' });
      const noManifestBuf = fs.readFileSync(noManifestPath);
      const noManifestRes = await fetch(`${baseUrl}/api/worker/jobs/${cJob.jobId}/artifacts`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${workerAToken}`,
          'Content-Type': 'application/octet-stream',
          'X-Lease-Id': cJob.lease.leaseId,
          'X-Artifact-Kind': 'APK',
          'X-Artifact-Filename': 'no-manifest.apk',
          'X-Artifact-SHA256': sha256(noManifestBuf),
        },
        body: noManifestBuf,
      });
      assert.strictEqual(noManifestRes.status, 422);

      // Valid ZIP structure for AAB marked unsigned -> server keeps signed=false even if header claims true!
      const validAabPath = path.join(tempWorkDir, 'valid_unsigned.aab');
      makeZipFromEntries(validAabPath, {
        'BundleConfig.pb': 'config-placeholder',
        'base/manifest/AndroidManifest.xml': '<manifest/>',
      });
      const validAabBuf = fs.readFileSync(validAabPath);
      const aabRes = await fetch(`${baseUrl}/api/worker/jobs/${cJob.jobId}/artifacts`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${workerAToken}`,
          'Content-Type': 'application/octet-stream',
          'X-Lease-Id': cJob.lease.leaseId,
          'X-Artifact-Kind': 'AAB',
          'X-Artifact-Filename': 'app-release.aab',
          'X-Artifact-SHA256': sha256(validAabBuf),
          'X-Artifact-Signed': 'true',
          'X-Artifact-Signing-Details': 'unsigned release bundle',
        },
        body: validAabBuf,
      });
      assert.strictEqual(aabRes.status, 201);
      const aabData = await aabRes.json();
      assert.strictEqual(aabData.artifact.signed, false);

      // Revoking worker A must release job_and_1 back to BUILD_QUEUED
      const revokeRes = await fetch(`${baseUrl}/api/owner/workers/${workerAId}/revoke`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      assert.strictEqual(revokeRes.status, 200);
      const revData = await revokeRes.json();
      assert.strictEqual(revData.releasedJobs, 1);
      assert.strictEqual(testStore.getJob('job_and_1')?.status, 'BUILD_QUEUED');

      // Revoked worker token now rejected with 403
      assert.strictEqual(
        (await fetch(`${baseUrl}/api/worker/health`, { headers: { Authorization: `Bearer ${workerAToken}` } })).status,
        403
      );
    });

    // 13. Expired lease & restart recovery + Phase 1 backup snapshot
    await check('13. Expired lease recovery and atomic persistence survive Store restart', () => {
      const job = testStore.getJob('job_and_1')!;
      job.status = 'BUILDING';
      job.buildAttempts = 1;
      job.maxBuildAttempts = 2;
      job.lease = {
        workerId: workerBId,
        workerName: 'worker-beta',
        leaseId: 'lease_expired_test',
        claimedAt: new Date(Date.now() - 600_000).toISOString(),
        expiresAt: new Date(Date.now() - 10_000).toISOString(),
        attempt: 1,
      };
      testStore.save();
      assert(fs.existsSync(testStore.backupFilePath), 'Expected atomic backup snapshot file');

      const reloaded = new Store(dataDir, false);
      const rec1 = reloaded.getJob('job_and_1')!;
      assert.strictEqual(rec1.status, 'BUILD_QUEUED');
      assert.strictEqual(rec1.lease, undefined);

      // Now expire on final attempt -> FAILED
      rec1.status = 'BUILDING';
      rec1.buildAttempts = 2;
      rec1.lease = {
        workerId: workerBId,
        workerName: 'worker-beta',
        leaseId: 'lease_expired_final',
        claimedAt: new Date(Date.now() - 600_000).toISOString(),
        expiresAt: new Date(Date.now() - 10_000).toISOString(),
        attempt: 2,
      };
      const count = reloaded.recoverExpiredLeases();
      assert.strictEqual(count, 1);
      assert.strictEqual(reloaded.getJob('job_and_1')?.status, 'FAILED');
      reloaded.stopSweeper();
    });

    // 14. Phase 2.1: Two-stage Docker networking (deps vs offline build) & unified timeouts
    await check('14. Two-stage Docker deps allows bounded bridge while build enforces offline + unified timing', () => {
      const depsArgs = buildDockerRunArgs({
        containerName: 'motaweri-deps-c',
        image: 'motaweri-builder-website:latest',
        phase: 'deps',
        workspaceDir: tempWorkDir,
        outDir: tempWorkDir,
        depsCacheDir: path.join(tempWorkDir, 'deps-cache'),
        command: ['sh', '-c', 'npm ci --ignore-scripts'],
        networkMode: 'bridge',
        cpus: '2',
        memory: '4g',
        pidsLimit: '256',
      }).join(' ');
      assert(depsArgs.includes('--network bridge'));
      assert(depsArgs.includes(':/deps-cache:rw'));
      assert(depsArgs.includes('--user 1000:1000'));
      assert(depsArgs.includes('--cap-drop=ALL'));
      assert(!depsArgs.includes('docker.sock'));

      const cfg = loadWorkerConfig({
        MOTAWERI_SERVER_URL: baseUrl,
        MOTAWERI_WORKER_TOKEN: 'mwk_dummy',
        MOTAWERI_DOCKER_DEPS_NETWORK: 'bridge',
        MOTAWERI_DEPS_TIMEOUT_SEC: '420',
        MOTAWERI_BUILD_TIMEOUT_SEC: '600',
        MOTAWERI_WORKER_HEARTBEAT_MS: '60000',
      });
      assert.strictEqual(cfg.dockerDepsNetwork, 'bridge');
      assert.strictEqual(cfg.dockerBuildNetwork, 'none');
      const reconciled = reconcileConfigWithLimits(cfg, {
        leaseTimeoutSeconds: 120,
        buildTimeoutSeconds: 500,
      });
      assert.strictEqual(computeUnifiedHeartbeatMs(120), 30_000);
      assert.strictEqual(reconciled.heartbeatIntervalMs, 30_000);
      assert.strictEqual(reconciled.buildTimeoutSeconds, 500);
      assert.strictEqual(reconciled.depsTimeoutSeconds, 250);
    });

    // 15. Phase 2.1: Dynamic Android SDK extraction from Gradle (no hardcoded fallback)
    await check('15. Android SDK metadata parsed dynamically from Gradle and null when absent', () => {
      const missingDir = path.join(tempWorkDir, 'no-gradle');
      fs.mkdirSync(missingDir, { recursive: true });
      const emptyMeta = extractAndroidMetadataFromWorkspace(missingDir);
      assert.strictEqual(emptyMeta.minSdk, null);
      assert.strictEqual(emptyMeta.targetSdk, null);
      assert.strictEqual(emptyMeta.compileSdk, null);

      const gradleDir = path.join(tempWorkDir, 'has-gradle');
      fs.mkdirSync(path.join(gradleDir, 'app'), { recursive: true });
      fs.writeFileSync(
        path.join(gradleDir, 'app', 'build.gradle.kts'),
        `
android {
    compileSdk = 34
    defaultConfig {
        applicationId = "com.motaweri.dynamic"
        minSdk = 26
        targetSdk = 34
        versionCode = 7
        versionName = "2.1.0"
    }
}
`
      );
      const parsed = extractAndroidMetadataFromWorkspace(gradleDir);
      assert.strictEqual(parsed.minSdk, 26);
      assert.strictEqual(parsed.targetSdk, 34);
      assert.strictEqual(parsed.compileSdk, 34);
      assert.strictEqual(parsed.applicationId, 'com.motaweri.dynamic');
      assert.strictEqual(parsed.versionCode, 7);
      assert.strictEqual(parsed.versionName, '2.1.0');
      assert.strictEqual(parsed.sourceFile, 'app/build.gradle.kts');
    });

    // 16. Phase 2.1: Atomic periodic lease heartbeat + abort on lease loss (409)
    await check('16. Live LeaseHeartbeatLoop renews active lease and aborts immediately on 409 lease loss', async () => {
      // Register a fresh worker C for Phase 2.1 live tests
      const regC = await fetch(`${baseUrl}/api/owner/workers`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'worker-gamma', supportedPlatforms: ['WEBSITE', 'ANDROID'] }),
      });
      const { token: workerCToken, worker: workerC } = await regC.json();

      seedQueuedJob('proj_p21_hb', 'usr_vip_1', 'job_p21_hb', 'WEBSITE');
      const claimRes = await fetch(`${baseUrl}/api/worker/claim`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${workerCToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          capabilities: {
            dockerAvailable: true,
            androidImageAvailable: false,
            websiteImageAvailable: true,
            supportedPlatforms: ['WEBSITE'],
          },
        }),
      });
      assert.strictEqual(claimRes.status, 200);
      const claimed = await claimRes.json();
      assert(typeof claimed.heartbeatIntervalSeconds === 'number' && claimed.heartbeatIntervalSeconds >= 5);

      // Push expiresAt slightly closer to confirm renewal actually extends it forward
      const liveJob = testStore.getJob('job_p21_hb')!;
      const shortExpiry = new Date(Date.now() + 20_000).toISOString();
      liveJob.lease!.expiresAt = shortExpiry;
      testStore.save();

      // Wrong worker cannot renew
      const hijackRes = await fetch(`${baseUrl}/api/worker/jobs/job_p21_hb/heartbeat`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${workerBToken}`,
          'Content-Type': 'application/json',
          'X-Lease-Id': claimed.lease.leaseId,
        },
        body: JSON.stringify({}),
      });
      assert.strictEqual(hijackRes.status, 409);

      const clientC = new WorkerApiClient(
        loadWorkerConfig({ MOTAWERI_SERVER_URL: baseUrl, MOTAWERI_WORKER_TOKEN: workerCToken })
      );
      let abortedReason = '';
      const loop = new LeaseHeartbeatLoop(
        clientC,
        'job_p21_hb',
        claimed.lease.leaseId,
        50,
        (reason) => {
          abortedReason = reason;
        }
      );
      const renewedOk = await loop.tick();
      assert.strictEqual(renewedOk, true);
      assert(
        new Date(testStore.getJob('job_p21_hb')!.lease!.expiresAt).getTime() >
          new Date(shortExpiry).getTime() + 60_000,
        'Expected atomic lease heartbeat to extend expiry forward'
      );

      // Now revoke worker C -> next heartbeat MUST return leaseLost and fire onLeaseLost abort callback
      await fetch(`${baseUrl}/api/owner/workers/${workerC.id}/revoke`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      const afterRevokeOk = await loop.tick();
      loop.stop();
      assert.strictEqual(afterRevokeOk, false);
      assert(abortedReason.length > 0, 'Expected LeaseHeartbeatLoop to invoke onLeaseLost');
      assert.strictEqual(testStore.getJob('job_p21_hb')?.status, 'BUILD_QUEUED');
    });

    // 17. Phase 2.1: Idempotent artifact retry + tampered on-disk artifact blocks COMPLETED
    await check('17. Idempotent artifact upload retry prevents duplicates & tampered disk file blocks COMPLETED', async () => {
      const claimRes = await fetch(`${baseUrl}/api/worker/claim`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${workerBToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          capabilities: {
            dockerAvailable: true,
            androidImageAvailable: false,
            websiteImageAvailable: true,
            supportedPlatforms: ['WEBSITE'],
          },
        }),
      });
      assert.strictEqual(claimRes.status, 200);
      const claimed = await claimRes.json();

      const validSitePath = path.join(tempWorkDir, 'p21_idemp_site.tar.gz');
      makeTarGzFromEntries(validSitePath, { 'index.html': '<!doctype html><html><body>OK</body></html>' });
      const buf = fs.readFileSync(validSitePath);
      const digest = sha256(buf);
      const cbId = `art_${claimed.jobId}_${claimed.lease.leaseId}_website_dist_${digest.slice(0, 12)}`;

      // First upload -> 201
      const up1 = await fetch(`${baseUrl}/api/worker/jobs/${claimed.jobId}/artifacts`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${workerBToken}`,
          'Content-Type': 'application/octet-stream',
          'X-Lease-Id': claimed.lease.leaseId,
          'X-Callback-Id': cbId,
          'X-Artifact-Kind': 'WEBSITE_DIST',
          'X-Artifact-Filename': 'site.tar.gz',
          'X-Artifact-SHA256': digest,
        },
        body: buf,
      });
      assert.strictEqual(up1.status, 201);

      // Exact same retry -> 200 idempotent: true, still only one WEBSITE_DIST record
      const upRetry = await fetch(`${baseUrl}/api/worker/jobs/${claimed.jobId}/artifacts`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${workerBToken}`,
          'Content-Type': 'application/octet-stream',
          'X-Lease-Id': claimed.lease.leaseId,
          'X-Callback-Id': cbId,
          'X-Artifact-Kind': 'WEBSITE_DIST',
          'X-Artifact-Filename': 'site.tar.gz',
          'X-Artifact-SHA256': digest,
        },
        body: buf,
      });
      assert.strictEqual(upRetry.status, 200);
      const retryData = await upRetry.json();
      assert.strictEqual(retryData.idempotent, true);
      const distCount = (testStore.getJob(claimed.jobId)!.artifacts || []).filter(
        (a) => a.kind === 'WEBSITE_DIST'
      ).length;
      assert.strictEqual(distCount, 1);

      // Same callbackId with DIFFERENT content -> 409 replay rejection
      const diffPath = path.join(tempWorkDir, 'p21_diff_site.tar.gz');
      makeTarGzFromEntries(diffPath, { 'index.html': '<!doctype html><html><body>DIFF</body></html>' });
      const diffBuf = fs.readFileSync(diffPath);
      const upConflict = await fetch(`${baseUrl}/api/worker/jobs/${claimed.jobId}/artifacts`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${workerBToken}`,
          'Content-Type': 'application/octet-stream',
          'X-Lease-Id': claimed.lease.leaseId,
          'X-Callback-Id': cbId,
          'X-Artifact-Kind': 'WEBSITE_DIST',
          'X-Artifact-Filename': 'site.tar.gz',
          'X-Artifact-SHA256': sha256(diffBuf),
        },
        body: diffBuf,
      });
      assert.strictEqual(upConflict.status, 409);

      // Tamper with stored file on disk -> COMPLETED MUST be rejected with 422!
      const storedArt = testStore.getJob(claimed.jobId)!.artifacts!.find((a) => a.kind === 'WEBSITE_DIST')!;
      fs.writeFileSync(storedArt.storagePath, Buffer.from('TAMPERED-BYTES'));
      const tamperedComplete = await fetch(`${baseUrl}/api/worker/jobs/${claimed.jobId}/complete`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${workerBToken}`,
          'Content-Type': 'application/json',
          'X-Lease-Id': claimed.lease.leaseId,
          'X-Callback-Id': 'cb_complete_tampered',
        },
        body: JSON.stringify({
          testReport: { buildExecuted: true, passed: true, totalTests: 1, passedTests: 1, failedTests: 0 },
        }),
      });
      assert.strictEqual(tamperedComplete.status, 422);
      assert.notStrictEqual(testStore.getJob(claimed.jobId)!.status, 'COMPLETED');

      // Restore original bytes -> COMPLETED succeeds and does NOT fabricate minSdk/targetSdk
      fs.writeFileSync(storedArt.storagePath, buf);
      const okComplete = await fetch(`${baseUrl}/api/worker/jobs/${claimed.jobId}/complete`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${workerBToken}`,
          'Content-Type': 'application/json',
          'X-Lease-Id': claimed.lease.leaseId,
          'X-Callback-Id': 'cb_complete_restored',
        },
        body: JSON.stringify({
          testReport: { buildExecuted: true, passed: true, totalTests: 1, passedTests: 1, failedTests: 0 },
          logs: ['token leak check mwk_wrk1.supersecretvalue123456'],
        }),
      });
      assert.strictEqual(okComplete.status, 200);
      const doneData = await okComplete.json();
      assert.strictEqual(doneData.job.status, 'COMPLETED');
      assert.strictEqual(doneData.job.testReport.minSdk, null);
      assert.strictEqual(doneData.job.testReport.targetSdk, null);
    });

    // 18. Phase 2.1: Secret redaction in worker and server logs
    await check('18. Secret values redacted in both worker runner and server logs', () => {
      const sample = 'GEMINI_API_KEY=AIzaSyTestFakeKey1234567890123456 Bearer eyJhbGciOiJIUzI1NiJ9.abcdef mwk_wrk1.secretToken123456789';
      const cleanedWorker = redactWorkerSecrets(sample);
      assert(!cleanedWorker.includes('AIzaSyTestFakeKey1234567890123456'));
      assert(!cleanedWorker.includes('secretToken123456789'));

      const completedJob = testStore.getJob('job_p21_hb')!;
      const joinedServerLogs = (completedJob.workerLogs || []).join('\n');
      assert(!joinedServerLogs.includes('supersecretvalue123456'));
      assert(joinedServerLogs.includes('[REDACTED]'));
    });

    // 19. Phase 2.1: Connection loss during build / server restart preserves active lease
    await check('19. Server restart preserves active unexpired lease and recovers disconnected network gracefully', async () => {
      seedQueuedJob('proj_p21_rst', 'usr_vip_1', 'job_p21_rst', 'WEBSITE');
      const rJob = testStore.getJob('job_p21_rst')!;
      rJob.status = 'BUILDING';
      rJob.buildAttempts = 1;
      rJob.maxBuildAttempts = 2;
      rJob.lease = {
        workerId: workerBId,
        workerName: 'worker-beta',
        leaseId: 'lease_active_restart',
        claimedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
        attempt: 1,
      };
      testStore.save();

      const reloaded = new Store(dataDir, false);
      const afterRestart = reloaded.getJob('job_p21_rst')!;
      assert.strictEqual(afterRestart.status, 'BUILDING');
      assert.strictEqual(afterRestart.lease?.leaseId, 'lease_active_restart');
      reloaded.stopSweeper();

      // Simulate unreachable backend during lease heartbeat: loop records network failure without falsely aborting
      const deadClient = new WorkerApiClient(
        loadWorkerConfig({
          MOTAWERI_SERVER_URL: 'http://127.0.0.1:1',
          MOTAWERI_WORKER_TOKEN: workerBToken,
        })
      );
      let falseAbort = false;
      const netLoop = new LeaseHeartbeatLoop(deadClient, 'job_p21_rst', 'lease_active_restart', 50, () => {
        falseAbort = true;
      });
      const netOk = await netLoop.tick();
      netLoop.stop();
      assert.strictEqual(netOk, false);
      assert.strictEqual(falseAbort, false, 'Transient network error must NOT be treated as 409 lease loss');
      assert.strictEqual(netLoop.getNetworkFailures(), 1);
    });

    // 20. Phase 3 Security: Docker Worker & Socket Proxy hardening
    await check('20. Docker worker isolated behind two-tier socket policy proxy with non-root & no DOCKER_HOST leak into builds', () => {
      const compose = fs.readFileSync(path.resolve(process.cwd(), 'docker-compose.yml'), 'utf8');
      assert(compose.includes('docker-socket-proxy:'), 'Expected docker-socket-proxy service');
      assert(compose.includes('motaweri-docker-policy:'), 'Expected motaweri-docker-policy service');
      assert(compose.includes('motaweri-deps-proxy:'), 'Expected motaweri-deps-proxy service');
      assert(compose.includes('internal: true'), 'Expected internal-only networks');
      assert(compose.includes('ALLOW_START: "1"') && compose.includes('EXEC: "0"') && compose.includes('VOLUMES: "0"'));
      const workerBlock = compose.split('\n  motaweri-worker:\n')[1]?.split('\n  builder-website:\n')[0] || '';
      assert(workerBlock.length > 100, 'Expected complete motaweri-worker service block');
      assert(!workerBlock.includes('/var/run/docker.sock'), 'Worker must NOT mount docker.sock directly');
      assert(workerBlock.includes('user: "1000:1000"'), 'Worker must run non-root');
      assert(workerBlock.includes('DOCKER_HOST: tcp://motaweri-docker-policy:2375'));
      assert(workerBlock.includes('MOTAWERI_DEPS_PROXY_URL: ${MOTAWERI_DEPS_PROXY_URL:-http://motaweri-deps-proxy:3128}'));
      const depsNetBlock = compose.split('\n  motaweri_deps_net:\n')[1]?.split('\n  motaweri_egress_wan:\n')[0] || '';
      assert(depsNetBlock.includes('internal: true'), 'motaweri_deps_net must be internal: true');
      assert(depsNetBlock.includes('enable_ipv6: false'), 'motaweri_deps_net must disable IPv6');

      assert.throws(() =>
        buildDockerRunArgs({
          containerName: '../bad-name',
          image: 'motaweri-builder-website:latest',
          phase: 'build',
          workspaceDir: tempWorkDir,
          outDir: tempWorkDir,
          command: ['echo', 'x'],
          cpus: '1',
          memory: '1g',
          pidsLimit: '64',
        })
      );

      const safeBuildArgs = buildDockerRunArgs({
        containerName: 'motaweri-sec-build',
        image: 'motaweri-builder-website:latest',
        phase: 'build',
        workspaceDir: tempWorkDir,
        outDir: tempWorkDir,
        command: ['echo', 'ok'],
        cpus: '1',
        memory: '1g',
        pidsLimit: '64',
        extraEnv: { DOCKER_HOST: 'tcp://docker-socket-proxy:2375', JOB_ID: 'j1' } as any,
      }).join(' ');
      assert(!safeBuildArgs.includes('DOCKER_HOST'));
      assert(!safeBuildArgs.includes('docker-socket-proxy'));
      assert(safeBuildArgs.includes('motaweri.managed=true'));
      assert(safeBuildArgs.includes('noexec'));

      // Forbidden host bind mounts must be rejected for workspace, outDir, and depsCacheDir
      for (const badPath of ['/etc', '/var/run/docker.sock', '/root/secret']) {
        assert.throws(() =>
          buildDockerRunArgs({
            containerName: 'motaweri-bad-ws',
            image: 'motaweri-builder-website:latest',
            phase: 'build',
            workspaceDir: badPath,
            outDir: tempWorkDir,
            command: ['echo', 'x'],
            cpus: '1',
            memory: '1g',
            pidsLimit: '64',
          })
        );
        assert.throws(() =>
          buildDockerRunArgs({
            containerName: 'motaweri-bad-out',
            image: 'motaweri-builder-website:latest',
            phase: 'build',
            workspaceDir: tempWorkDir,
            outDir: badPath,
            command: ['echo', 'x'],
            cpus: '1',
            memory: '1g',
            pidsLimit: '64',
          })
        );
        assert.throws(() =>
          buildDockerRunArgs({
            containerName: 'motaweri-bad-cache',
            image: 'motaweri-builder-website:latest',
            phase: 'deps',
            workspaceDir: tempWorkDir,
            outDir: tempWorkDir,
            depsCacheDir: badPath,
            command: ['echo', 'x'],
            cpus: '1',
            memory: '1g',
            pidsLimit: '64',
          })
        );
      }
    });

    // 21. Phase 3 Security: Restricted Stage 1 dependency prep network & registry host allowlist
    await check('21. Stage 1 deps network rejects host/container modes, blocks metadata/internal hosts, and sanitizes allowlist', () => {
      assert.strictEqual(sanitizeDepsNetworkMode(undefined), 'motaweri-deps');
      assert.strictEqual(sanitizeDepsNetworkMode('motaweri-deps'), 'motaweri-deps');
      assert.strictEqual(sanitizeDepsNetworkMode('none'), 'none');
      assert.strictEqual(sanitizeDepsNetworkMode('bridge'), 'bridge');
      assert.strictEqual(sanitizeDepsNetworkMode('host'), 'none');
      assert.strictEqual(sanitizeDepsNetworkMode('container:motaweri-server'), 'none');
      assert.strictEqual(sanitizeDepsNetworkMode('arbitrary-untrusted'), 'none');

      const hosts = validateAllowedDepsHosts(
        'registry.npmjs.org,*,localhost,127.0.0.1,169.254.169.254,http://evil.com,foo.internal,dl.google.com'
      );
      assert.deepStrictEqual(hosts, ['registry.npmjs.org', 'dl.google.com']);

      const depsArgs = buildDockerRunArgs({
        containerName: 'motaweri-sec-deps',
        image: 'motaweri-builder-website:latest',
        phase: 'deps',
        workspaceDir: tempWorkDir,
        outDir: tempWorkDir,
        depsCacheDir: path.join(tempWorkDir, 'deps-cache'),
        command: ['echo', 'ok'],
        networkMode: 'host', // Must be forced to 'none'
        depsAllowedHosts: hosts,
        cpus: '1',
        memory: '1g',
        pidsLimit: '64',
      }).join(' ');
      assert(depsArgs.includes('--network none'));

      const restrictedDepsArgs = buildDockerRunArgs({
        containerName: 'motaweri-sec-deps-net',
        image: 'motaweri-builder-website:latest',
        phase: 'deps',
        workspaceDir: tempWorkDir,
        outDir: tempWorkDir,
        depsCacheDir: path.join(tempWorkDir, 'deps-cache'),
        command: ['echo', 'ok'],
        networkMode: 'motaweri-deps',
        depsAllowedHosts: hosts,
        cpus: '1',
        memory: '1g',
        pidsLimit: '64',
      }).join(' ');
      assert(restrictedDepsArgs.includes('--network motaweri-deps'));
      assert(restrictedDepsArgs.includes('--add-host metadata.google.internal:127.0.0.1'));
      assert(restrictedDepsArgs.includes('--add-host motaweri-server:127.0.0.1'));
      assert(restrictedDepsArgs.includes('--add-host docker-socket-proxy:127.0.0.1'));
      assert(restrictedDepsArgs.includes('MOTAWERI_DEPS_ALLOWED_HOSTS=registry.npmjs.org,dl.google.com'));

      // Verify compose disables IPv6 on motaweri_deps_net and script blocks special IPv4 ranges
      const composeText = fs.readFileSync(path.resolve(process.cwd(), 'docker-compose.yml'), 'utf8');
      assert(composeText.includes('enable_ipv6: false'), 'Expected enable_ipv6: false on motaweri_deps_net');
      const scriptText = fs.readFileSync(path.resolve(process.cwd(), 'scripts/self-hosted.sh'), 'utf8');
      assert(scriptText.includes('100.64.0.0/10') && scriptText.includes('127.0.0.0/8') && scriptText.includes('224.0.0.0/4'));

      // Verify pre-Stage-1 manifest URL inspection blocks disallowed hosts and insecure protocols
      const safeWs = path.join(tempWorkDir, 'deps-safe-ws');
      fs.mkdirSync(safeWs, { recursive: true });
      fs.writeFileSync(
        path.join(safeWs, 'package-lock.json'),
        JSON.stringify({
          packages: {
            'node_modules/a': { resolved: 'https://registry.npmjs.org/a/-/a-1.0.0.tgz' },
          },
        })
      );
      fs.writeFileSync(
        path.join(safeWs, 'settings.gradle.kts'),
        `dependencyResolutionManagement { repositories { maven { url = uri("https://dl.google.com/dl/android/maven2/") } } }`
      );
      const okCheck = validateWorkspaceDependencyUrls(safeWs, hosts);
      assert.strictEqual(okCheck.allowed, true, `Expected safe deps to pass, got: ${okCheck.blockedUrls.join(', ')}`);

      const badWs = path.join(tempWorkDir, 'deps-bad-ws');
      fs.mkdirSync(badWs, { recursive: true });
      fs.writeFileSync(
        path.join(badWs, 'package.json'),
        JSON.stringify({
          dependencies: {
            evilPkg: 'https://evil.example/pkg.tgz',
            sshPkg: 'git+ssh://git@github.com/org/private.git',
            httpPkg: 'http://registry.npmjs.org/foo/-/foo-1.0.0.tgz',
          },
        })
      );
      fs.writeFileSync(
        path.join(badWs, 'build.gradle'),
        `repositories { maven { url 'https://attacker.example/maven2' } }`
      );
      const badCheck = validateWorkspaceDependencyUrls(badWs, hosts);
      assert.strictEqual(badCheck.allowed, false);
      assert.strictEqual(badCheck.blockedUrls.length, 4);
    });

    // 22. Phase 3 Security: Mandatory strong SESSION_SECRET & SOURCE_TOKEN_SECRET in production
    await check('22. Production mode rejects missing, weak, placeholder, or identical signing secrets (unit + subprocess)', () => {
      const strongA = crypto.randomBytes(32).toString('hex');
      const strongB = crypto.randomBytes(32).toString('hex');

      // Dev mode does not throw when unset
      assert.doesNotThrow(() => assertProductionSecrets({ NODE_ENV: 'development' }));

      // Production rejects every weak case
      assert.throws(() => assertProductionSecrets({ NODE_ENV: 'production' }));
      assert.throws(() => assertProductionSecrets({ NODE_ENV: 'production', SESSION_SECRET: strongA }));
      assert.throws(() => assertProductionSecrets({ NODE_ENV: 'production', SOURCE_TOKEN_SECRET: strongB }));
      assert.throws(() =>
        assertProductionSecrets({ NODE_ENV: 'production', SESSION_SECRET: 'too-short', SOURCE_TOKEN_SECRET: strongB })
      );
      assert.throws(() =>
        assertProductionSecrets({
          NODE_ENV: 'production',
          SESSION_SECRET: 'a'.repeat(40),
          SOURCE_TOKEN_SECRET: strongB,
        })
      );
      assert.throws(() =>
        assertProductionSecrets({
          NODE_ENV: 'production',
          SESSION_SECRET: 'please_changeme_1234567890_abcdef_xyz!',
          SOURCE_TOKEN_SECRET: strongB,
        })
      );
      // Padded low-entropy secret must be rejected by Shannon entropy check (< 3.0 bits/char)
      assert.throws(() =>
        assertProductionSecrets({
          NODE_ENV: 'production',
          SESSION_SECRET: 'MyApp_Prod_Key_1111111111111111111111111',
          SOURCE_TOKEN_SECRET: strongB,
        })
      );
      assert.throws(() =>
        assertProductionSecrets({
          NODE_ENV: 'production',
          SESSION_SECRET: strongA,
          SOURCE_TOKEN_SECRET: strongA,
        })
      );

      // Distinct strong secrets pass
      assert.doesNotThrow(() =>
        assertProductionSecrets({
          NODE_ENV: 'production',
          SESSION_SECRET: strongA,
          SOURCE_TOKEN_SECRET: strongB,
        })
      );

      // Verify server.ts loads dotenv/config BEFORE importing app.ts (so .env secrets apply before module-load checks)
      const serverSrc = fs.readFileSync(path.resolve(process.cwd(), 'server.ts'), 'utf8');
      const dotenvIdx = serverSrc.indexOf("import 'dotenv/config'");
      const appImportIdx = serverSrc.indexOf("from './src/server/app");
      assert(dotenvIdx !== -1 && appImportIdx !== -1 && dotenvIdx < appImportIdx, 'Expected dotenv/config import before app import in server.ts');

      // Real subprocess startup in NODE_ENV=production without secrets MUST abort with non-zero exit code
      const tsxBin = path.resolve(process.cwd(), 'node_modules/.bin/tsx');
      const sub = spawnSync(tsxBin, ['server.ts'], {
        env: { ...process.env, NODE_ENV: 'production', SESSION_SECRET: '', SOURCE_TOKEN_SECRET: '' },
        encoding: 'utf8',
        timeout: 10_000,
      });
      assert.notStrictEqual(sub.status, 0, 'Expected production server to refuse starting without strong secrets');
      assert(
        /SESSION_SECRET|MOTAWERI SECURITY/.test(`${sub.stderr}\n${sub.stdout}`),
        `Expected clear security error, got: ${sub.stderr}`
      );
    });

    // 23. Phase 3.1: Real HTTPS CONNECT egress proxy (allowlist, private/metadata IPs, DNS rebinding, redirects)
    await check('23. Egress proxy enforces strict host allowlist, blocks private/metadata IPs, DNS rebinding, and unsafe redirects', async () => {
      // Direct IP range matrix
      for (const badIp of [
        '0.0.0.0', '10.0.0.1', '100.64.0.1', '127.0.0.1', '169.254.169.254',
        '172.16.0.1', '192.168.1.1', '224.0.0.1', '255.255.255.255',
        '::', '::1', '::ffff:127.0.0.1', '::ffff:169.254.169.254',
        '64:ff9b::169.254.169.254', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'ff02::1',
        '0177.0.0.1', 'not-an-ip',
      ]) {
        assert.strictEqual(isDisallowedIpAddress(badIp), true, `Expected IP to be blocked: ${badIp}`);
      }
      for (const publicIp of ['104.16.25.34', '142.250.185.46', '2606:4700::6810:1922']) {
        assert.strictEqual(isDisallowedIpAddress(publicIp), false, `Expected public IP allowed: ${publicIp}`);
      }

      const allow = ['registry.npmjs.org', 'dl.google.com'];
      const allowSet = new Set(allow);
      let dnsResponses: Record<string, Array<{ address: string; family: number }>> = {
        'registry.npmjs.org': [{ address: '104.16.25.34', family: 4 }],
        'dl.google.com': [{ address: '142.250.185.46', family: 4 }],
      };

      const proxy = createEgressProxyServer({
        allowedHosts: allow,
        dnsLookup: async (h) => dnsResponses[h] || [],
        connectTimeoutMs: 1500,
      });
      await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
      const proxyPort = (proxy.address() as any).port as number;

      const sendRaw = (payload: string): Promise<string> =>
        import('net').then(({ default: netMod }) =>
          new Promise<string>((resolve, reject) => {
            const s = netMod.connect(proxyPort, '127.0.0.1', () => s.write(payload));
            let buf = '';
            s.on('data', (c) => {
              buf += c.toString('utf8');
              if (buf.includes('\r\n\r\n')) {
                s.destroy();
                resolve(buf);
              }
            });
            s.on('error', reject);
          })
        );

      try {
        // Plain HTTP GET rejected
        const getRes = await sendRaw('GET http://registry.npmjs.org/pkg HTTP/1.1\r\nHost: registry.npmjs.org\r\n\r\n');
        assert(getRes.startsWith('HTTP/1.1 403'), `Expected 403 for plain GET, got: ${getRes}`);

        // Unauthorized host, subdomain trick, trailing-dot trick, wrong port, raw metadata/loopback IP rejected
        for (const badTarget of [
          'evil.example:443',
          'sub.registry.npmjs.org:443',
          'registry.npmjs.org.:443',
          'registry.npmjs.org:80',
          'registry.npmjs.org:22',
          'registry.npmjs.org:2375',
          '169.254.169.254:443',
          '127.0.0.1:443',
          'localhost:443',
          'metadata.google.internal:443',
        ]) {
          const res = await sendRaw(`CONNECT ${badTarget} HTTP/1.1\r\nHost: ${badTarget}\r\n\r\n`);
          assert(res.startsWith('HTTP/1.1 403'), `Expected 403 for CONNECT ${badTarget}, got: ${res}`);
        }

        // DNS rebinding / dual-record attack (one public + one metadata/private IP) rejected
        dnsResponses['registry.npmjs.org'] = [
          { address: '104.16.25.34', family: 4 },
          { address: '169.254.169.254', family: 4 },
        ];
        const rebindRes = await sendRaw('CONNECT registry.npmjs.org:443 HTTP/1.1\r\nHost: registry.npmjs.org:443\r\n\r\n');
        assert(rebindRes.startsWith('HTTP/1.1 403'), `Expected 403 for dual-record DNS rebinding, got: ${rebindRes}`);

        // IPv4-mapped IPv6 metadata rebinding rejected
        dnsResponses['registry.npmjs.org'] = [{ address: '::ffff:127.0.0.1', family: 6 }];
        const v6Rebind = await sendRaw('CONNECT registry.npmjs.org:443 HTTP/1.1\r\nHost: registry.npmjs.org:443\r\n\r\n');
        assert(v6Rebind.startsWith('HTTP/1.1 403'), `Expected 403 for IPv4-mapped loopback, got: ${v6Rebind}`);

        // Redirect target validation
        const redirGood = await validateRedirectTarget(
          'https://dl.google.com/dl/android/maven2/',
          allowSet,
          async (h) => (h === 'dl.google.com' ? [{ address: '142.250.185.46', family: 4 }] : [])
        );
        assert.strictEqual(redirGood.ok, true);

        for (const badRedir of [
          'http://dl.google.com/x',
          'https://evil.example/pkg.tgz',
          'https://user:pass@dl.google.com/x',
          'https://dl.google.com:8443/x',
          'https://169.254.169.254/latest/meta-data/',
        ]) {
          const r = await validateRedirectTarget(badRedir, allowSet, async () => [{ address: '142.250.185.46', family: 4 }]);
          assert.strictEqual(r.ok, false, `Expected redirect blocked: ${badRedir}`);
        }
        const rebindRedir = await validateRedirectTarget(
          'https://dl.google.com/x',
          allowSet,
          async () => [{ address: '10.0.0.2', family: 4 }]
        );
        assert.strictEqual(rebindRedir.ok, false);
      } finally {
        proxy.close();
      }
    });

    // 24. Phase 3.1: Stage 1 proxy env injection & Stage 2 strict offline guarantee
    await check('24. Proxy env injected ONLY in Stage 1 deps and rejected on invalid URL or Stage 2 build', () => {
      assert.strictEqual(sanitizeDepsProxyUrl(undefined), undefined);
      assert.strictEqual(sanitizeDepsProxyUrl('http://motaweri-deps-proxy:3128'), 'http://motaweri-deps-proxy:3128');
      assert.throws(() => sanitizeDepsProxyUrl('https://motaweri-deps-proxy:3128'));
      assert.throws(() => sanitizeDepsProxyUrl('http://user:pass@motaweri-deps-proxy:3128'));
      assert.throws(() => sanitizeDepsProxyUrl('http://motaweri-deps-proxy:3128/path'));
      assert.throws(() => sanitizeDepsProxyUrl('http://motaweri-deps-proxy:3128?x=1'));

      const stage1Args = buildDockerRunArgs({
        containerName: 'motaweri-p31-deps',
        image: 'motaweri-builder-website:latest',
        phase: 'deps',
        workspaceDir: tempWorkDir,
        outDir: tempWorkDir,
        depsCacheDir: path.join(tempWorkDir, 'deps-cache'),
        command: ['echo', 'ok'],
        networkMode: 'motaweri-deps',
        depsAllowedHosts: ['registry.npmjs.org'],
        depsProxyUrl: 'http://motaweri-deps-proxy:3128',
        cpus: '1',
        memory: '1g',
        pidsLimit: '64',
      }).join(' ');
      assert(stage1Args.includes('HTTPS_PROXY=http://motaweri-deps-proxy:3128'));
      assert(stage1Args.includes('npm_config_strict_ssl=true'));

      const stage2Args = buildDockerRunArgs({
        containerName: 'motaweri-p31-build',
        image: 'motaweri-builder-website:latest',
        phase: 'build',
        workspaceDir: tempWorkDir,
        outDir: tempWorkDir,
        depsCacheDir: path.join(tempWorkDir, 'deps-cache'),
        command: ['echo', 'ok'],
        networkMode: 'motaweri-deps',
        depsProxyUrl: 'http://motaweri-deps-proxy:3128',
        cpus: '1',
        memory: '1g',
        pidsLimit: '64',
      }).join(' ');
      assert(stage2Args.includes('--network none'));
      assert(!stage2Args.includes('HTTPS_PROXY'));
      assert(!stage2Args.includes('motaweri-deps-proxy'));
    });

    // 25. Phase 3.1: Payload-validating Docker API Policy Proxy (live HTTP proxy regression test)
    await check('25. Docker API policy proxy blocks POST/DELETE /images/*, dangerous endpoints, and unsafe container payloads', async () => {
      const upstreamHits: string[] = [];
      const mockDocker = http.createServer((req, res) => {
        upstreamHits.push(`${req.method} ${req.url}`);
        res.writeHead(req.method === 'POST' ? 201 : 200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, id: 'mock-container-123' }));
      });
      await new Promise<void>((resolve) => mockDocker.listen(0, '127.0.0.1', resolve));
      const mockPort = (mockDocker.address() as any).port as number;

      const policyProxy = createDockerApiPolicyProxy({
        upstreamHost: '127.0.0.1',
        upstreamPort: mockPort,
        allowedImages: ['motaweri-builder-website:latest', 'motaweri-builder-android:latest'],
        allowedWorkerDir: tempWorkDir,
        allowedDepsNetwork: 'motaweri-deps',
      });
      await new Promise<void>((resolve) => policyProxy.listen(0, '127.0.0.1', resolve));
      const policyUrl = `http://127.0.0.1:${(policyProxy.address() as any).port}`;

      const safePayload = () => ({
        Image: 'motaweri-builder-website:latest',
        User: '1000:1000',
        Labels: { 'motaweri.managed': 'true', 'motaweri.stage': 'build' },
        Env: ['CI=true', 'JOB_ID=j1'],
        HostConfig: {
          Privileged: false,
          ReadonlyRootfs: true,
          CapDrop: ['ALL'],
          SecurityOpt: ['no-new-privileges'],
          NetworkMode: 'none',
          Binds: [
            `${path.join(tempWorkDir, 'ws')}:/workspace:rw`,
            `${path.join(tempWorkDir, 'deps-cache')}:/deps-cache:ro`,
          ],
          NanoCpus: 1_000_000_000,
          Memory: 1024 * 1024 * 1024,
          PidsLimit: 128,
        },
      });

      try {
        // Blocked Docker API endpoints (must NEVER reach mockDocker)
        for (const [m, p] of [
          ['POST', '/v1.45/images/create?fromImage=alpine'],
          ['DELETE', '/v1.45/images/motaweri-builder-website:latest'],
          ['GET', '/v1.45/images/json'],
          ['GET', '/v1.45/images/alpine%3Alatest/json'],
          ['POST', '/v1.45/containers/abc/exec'],
          ['GET', '/v1.45/volumes'],
          ['GET', '/v1.45/networks'],
          ['GET', '/v1.45/secrets'],
          ['GET', '/v1.45/containers/../secrets'],
        ] as const) {
          const r = await fetch(`${policyUrl}${p}`, { method: m });
          assert.strictEqual(r.status, 403, `Expected 403 for ${m} ${p}, got ${r.status}`);
        }
        assert.strictEqual(upstreamHits.length, 0, `Denied endpoints must never hit upstream: ${upstreamHits.join(', ')}`);

        // Malformed URL encoding must return 400 (never throw/crash proxy)
        const malformedRes = await fetch(`${policyUrl}/v1.45/images/%E0%A4%A/json`);
        assert.strictEqual(malformedRes.status, 400, `Expected 400 for malformed URI encoding, got ${malformedRes.status}`);

        // Blocked POST /containers/create payloads
        const badMutations: Array<(b: ReturnType<typeof safePayload>) => void> = [
          (b) => { b.HostConfig.Privileged = true; },
          (b) => { b.User = '0:0'; },
          (b) => { b.Image = 'alpine:latest'; },
          (b) => { b.HostConfig.ReadonlyRootfs = false; },
          (b) => { b.HostConfig.CapDrop = []; },
          (b) => { (b.HostConfig as any).CapAdd = ['SYS_ADMIN']; },
          (b) => { b.HostConfig.SecurityOpt = []; },
          (b) => { b.HostConfig.SecurityOpt = ['no-new-privileges', 'seccomp=unconfined']; },
          (b) => { b.HostConfig.NetworkMode = 'host'; },
          (b) => { b.HostConfig.NetworkMode = 'bridge'; },
          (b) => { b.HostConfig.NetworkMode = 'motaweri-deps'; }, // forbidden when stage=build
          (b) => { (b as any).NetworkingConfig = { EndpointsConfig: { bridge: {} } }; },
          (b) => { b.Labels['motaweri.managed'] = 'false'; },
          (b) => { b.HostConfig.Binds = ['/var/run/docker.sock:/var/run/docker.sock:ro']; },
          (b) => { b.HostConfig.Binds = ['/etc:/etc:ro']; },
          (b) => { b.HostConfig.Binds = [`${path.join(tempWorkDir, 'deps-cache')}:/deps-cache:rw`]; }, // must be :ro in build
          (b) => { b.HostConfig.Binds = [`${path.join(tempWorkDir, 'deps-cache')}:/deps-cache/gradle:rw`]; },
          (b) => { (b.HostConfig as any).ExtraHosts = ['registry.npmjs.org:10.0.0.1']; },
          (b) => { (b.HostConfig as any).Links = ['motaweri-server']; },
          (b) => { b.Env.push('DOCKER_HOST=tcp://docker-socket-proxy:2375'); },
          (b) => { b.Env.push('SESSION_SECRET=leaked'); },
          (b) => { (b.HostConfig as any).PidMode = 'host'; },
          (b) => { b.HostConfig.Memory = 0; },
        ];
        for (const mutate of badMutations) {
          const body = safePayload();
          mutate(body);
          const r = await fetch(`${policyUrl}/v1.45/containers/create`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          });
          assert.strictEqual(r.status, 403, `Expected 403 for mutated payload: ${JSON.stringify(body)}`);
        }
        assert.strictEqual(upstreamHits.length, 0);

        // Allowed read-only image inspect & hardened Stage 2 container create
        const imgInspect = await fetch(
          `${policyUrl}/v1.45/images/${encodeURIComponent('motaweri-builder-website:latest')}/json`
        );
        assert.strictEqual(imgInspect.status, 200);

        const okCreate = await fetch(`${policyUrl}/v1.45/containers/create`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(safePayload()),
        });
        assert.strictEqual(okCreate.status, 201);

        // Allowed Stage 1 deps container on motaweri-deps with writable /deps-cache
        const depsCreate = safePayload();
        depsCreate.Labels['motaweri.stage'] = 'deps';
        depsCreate.HostConfig.NetworkMode = 'motaweri-deps';
        depsCreate.HostConfig.Binds = [`${path.join(tempWorkDir, 'deps-cache')}:/deps-cache:rw`];
        const okDepsCreate = await fetch(`${policyUrl}/v1.45/containers/create`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(depsCreate),
        });
        assert.strictEqual(okDepsCreate.status, 201);
        assert.strictEqual(upstreamHits.length, 3);
      } finally {
        policyProxy.close();
        mockDocker.close();
      }
    });

    // 26. Phase 3.1 Final Closure: APK signing report truthfulness & standalone GitHub CI workflow
    await check('26. APK signing workflow ties report strictly to apksigner verify and CI workflow runs full checks without swallowing errors', () => {
      const buildWf = fs.readFileSync(
        path.resolve(process.cwd(), '.github/workflows/build-generated-project.yml'),
        'utf8'
      );
      assert(
        !buildWf.includes('Built APK and verified with apksigner'),
        'Hardcoded APK signing success string must be removed'
      );
      assert(buildWf.includes('require_apk_signature:'), 'Expected require_apk_signature workflow input');
      assert(buildWf.includes('default: true'), 'Expected require_apk_signature to default to true');
      assert(buildWf.includes('apksigner" verify --verbose "$APK"'), 'Expected real apksigner verify --verbose invocation');
      assert(buildWf.includes('REQUIRE_APK_SIGNATURE'), 'Expected signature requirement gate');
      assert(buildWf.includes('signed=false'), 'Expected explicit signed=false reporting when verification fails');

      // Execute the exact embedded Python report-builder script extracted from build-generated-project.yml
      const pyMatch = buildWf.match(/python3 - <<'PY'\n([\s\S]*?)\n\s+PY\n\s+\)/);
      assert(pyMatch && pyMatch[1], 'Expected dynamic Python completion payload builder in build-generated-project.yml');
      const pyCode = pyMatch[1].replace(/^ {10}/gm, '');

      const runPy = (extraEnv: Record<string, string>) => {
        const res = spawnSync('python3', ['-c', pyCode], {
          env: { ...process.env, LEASE_ID: 'lease_ci_test', ...extraEnv },
          encoding: 'utf8',
        });
        assert.strictEqual(res.status, 0, `Python payload builder failed: ${res.stderr}`);
        return JSON.parse(res.stdout);
      };

      // Case A: APK signed -> passed true, apkSigned true
      const signedReport = runPy({
        APK_SIGNED: 'true',
        APK_SIGN_DETAIL: 'apksigner verify passed (signed=true)',
        AAB_INCLUDED: 'false',
        AAB_SIGNED: 'false',
        AAB_NOTE: '',
      }).testReport;
      assert.strictEqual(signedReport.apkSigned, true);
      assert.strictEqual(signedReport.passed, true);
      assert.strictEqual(signedReport.failedTests, 0);

      // Case B: APK unsigned (allowed only when require_apk_signature=false) -> NEVER reports signing passed!
      const unsignedReport = runPy({
        APK_SIGNED: 'false',
        APK_SIGN_DETAIL: 'apksigner verify failed (signed=false)',
        AAB_INCLUDED: 'false',
        AAB_SIGNED: 'false',
        AAB_NOTE: '',
      }).testReport;
      assert.strictEqual(unsignedReport.apkSigned, false);
      assert.strictEqual(unsignedReport.passed, false);
      assert.strictEqual(unsignedReport.failedTests, 1);
      const apkCheck = unsignedReport.checks.find((c: any) => c.name.includes('APK Signature'));
      assert.strictEqual(apkCheck.passed, false);
      assert(apkCheck.detail.includes('signed=false'));

      // Case C: APK signed + AAB unsigned -> AAB signing check accurately marked false
      const aabUnsignedReport = runPy({
        APK_SIGNED: 'true',
        APK_SIGN_DETAIL: 'apksigner verify passed (signed=true)',
        AAB_INCLUDED: 'true',
        AAB_SIGNED: 'false',
        AAB_NOTE: 'AAB unsigned (signed=false); jarsigner verify failed (owner release keystore required).',
      }).testReport;
      assert.strictEqual(aabUnsignedReport.apkSigned, true);
      assert.strictEqual(aabUnsignedReport.aabSigned, false);
      assert.strictEqual(aabUnsignedReport.passed, false);
      assert.strictEqual(aabUnsignedReport.failedTests, 1);

      // Verify standalone GitHub CI workflow & npm ci lockfile readiness
      assert(fs.existsSync(path.resolve(process.cwd(), 'package-lock.json')), 'Expected package-lock.json for npm ci');
      const ciWf = fs.readFileSync(path.resolve(process.cwd(), '.github/workflows/ci.yml'), 'utf8');
      assert(ciWf.includes("node-version: '22'"));
      assert(ciWf.includes('npm ci'));
      assert(ciWf.includes('npm run lint'));
      assert(ciWf.includes('npm run build'));
      assert(ciWf.includes('npm run test:phase2'));
      assert(ciWf.includes('docker compose config --quiet'));
      assert(!ciWf.includes('continue-on-error: true'), 'CI workflow must not suppress failures');
      assert(!ciWf.includes('|| true'), 'CI workflow must not swallow command errors');
    });

    // 27. Phase 3.2: Website builder devDeps fix & separate E2E workflow integrity
    await check('27. Website builder installs devDependencies and E2E workflow isolates Website Docker and Android jobs', () => {
      const webDockerfile = fs.readFileSync(path.resolve(process.cwd(), 'worker/Dockerfile.website'), 'utf8');
      assert(
        !/^\s*ENV\s+[^\n]*NODE_ENV\s*=\s*production/m.test(webDockerfile),
        'worker/Dockerfile.website must not set NODE_ENV=production or Stage 1 skips Vite/TypeScript devDependencies'
      );

      const workerSrc = fs.readFileSync(path.resolve(process.cwd(), 'worker/worker.ts'), 'utf8');
      assert(workerSrc.includes('npm ci --include=dev --ignore-scripts'));
      assert(workerSrc.includes('npm install --include=dev --ignore-scripts'));

      const e2eWf = fs.readFileSync(path.resolve(process.cwd(), '.github/workflows/e2e-build-verification.yml'), 'utf8');
      assert(e2eWf.includes('e2e-website-verification:'), 'Expected dedicated Website Docker E2E job');
      assert(e2eWf.includes('e2e-android-verification:'), 'Expected separate Android E2E job');
      assert(e2eWf.includes('motaweri-docker-policy'), 'Website E2E must run through Docker API policy proxy');
      assert(e2eWf.includes('motaweri-deps-proxy'), 'Website E2E must run through Stage 1 egress proxy');
      assert(e2eWf.includes('apksigner'), 'Android E2E must run real apksigner verify');
      assert(!e2eWf.includes('continue-on-error: true'), 'E2E workflow must not suppress failures');
    });

    console.log(`\nALL ${passed.length}/27 PHASE 3.2 & PHASE 3.1 VERIFICATION CHECKS PASSED.`);
  } finally {
    server.close();
    testStore.stopSweeper();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error('[FAIL]', err);
  process.exit(1);
});
