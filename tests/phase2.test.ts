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
import { buildDockerRunArgs, safeExtractTarGz } from '../worker/dockerRunner.ts';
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
        workspaceDir: tempWorkDir,
        outDir: tempWorkDir,
        command: ['echo', 'ok'],
        networkMode: 'none',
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

      // Minimal ZIP header for AAB marked unsigned -> server keeps signed=false even if header claims true!
      const fakeZip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x00, 0x00]);
      const aabRes = await fetch(`${baseUrl}/api/worker/jobs/${cJob.jobId}/artifacts`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${workerAToken}`,
          'Content-Type': 'application/octet-stream',
          'X-Lease-Id': cJob.lease.leaseId,
          'X-Artifact-Kind': 'AAB',
          'X-Artifact-Filename': 'app-release.aab',
          'X-Artifact-SHA256': sha256(fakeZip),
          'X-Artifact-Signed': 'true',
          'X-Artifact-Signing-Details': 'unsigned release bundle',
        },
        body: fakeZip,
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

    console.log(`\nALL ${passed.length}/13 PHASE 2 VERIFICATION CHECKS PASSED.`);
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
