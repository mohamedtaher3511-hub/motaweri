import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { BanjarAgent } from '../src/server/agent.ts';
import { createConfiguredAiProvider } from '../src/server/aiProvider.ts';
import type { ProjectSpec } from '../src/server/types.ts';

const supabaseUrl = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
const workerName = process.env.MOTAWERI_GENERATION_WORKER_NAME || 'github-actions-banjar';
const idlePolls = Math.max(1, Math.min(12, Number(process.env.MOTAWERI_GENERATION_IDLE_POLLS || 3)));
const pollMs = Math.max(1000, Math.min(15000, Number(process.env.MOTAWERI_GENERATION_POLL_MS || 5000)));

if (!supabaseUrl || !serviceKey) throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required');
const provider = createConfiguredAiProvider();
if (!provider.status.configured) throw new Error('BANJAR AI provider is not configured; set GEMINI_API_KEY as a GitHub Actions secret');

async function rpc<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const response = await fetch(`${supabaseUrl}/rest/v1/rpc/${name}`, {
    method: 'POST',
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(args),
  });
  const raw = await response.text();
  let data: any = null;
  try { data = raw ? JSON.parse(raw) : null; } catch { data = raw; }
  if (!response.ok) throw new Error(`Supabase RPC ${name} failed (${response.status}): ${String(data?.message || data?.msg || '').slice(0, 300)}`);
  return data as T;
}

async function recordBanjarMessage(projectId: string, body: string, metadata: Record<string, unknown>) {
  await fetch(`${supabaseUrl}/rest/v1/motaweri_messages`, {
    method: 'POST',
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      'Content-Type': 'application/json',
      Prefer: 'return=minimal',
    },
    body: JSON.stringify({
      id: `msg_${crypto.randomUUID()}`,
      project_id: projectId,
      sender: 'BANJAR',
      body: body.slice(0, 4000),
      metadata,
    }),
  }).then(async response => {
    if (!response.ok) throw new Error(`Could not record BANJAR project message (${response.status})`);
  });
}

function safePath(root: string, relative: string): string {
  if (!relative || path.isAbsolute(relative) || relative.includes('\\') || relative.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error('Generated file contains an unsafe relative path');
  }
  const resolved = path.resolve(root, relative);
  if (!resolved.startsWith(path.resolve(root) + path.sep)) throw new Error('Generated file escaped its temporary workspace');
  return resolved;
}

async function processOne(): Promise<boolean> {
  const claims = await rpc<Array<{
    task: {
      id: string;
      project_id: string;
      user_id: string;
      payload: { platform: 'ANDROID' | 'WEBSITE'; spec: ProjectSpec; answers: Record<string, string> };
    };
    lease_token: string;
  }>>('motaweri_claim_generation_task', { p_worker_name: workerName });
  const claim = claims?.[0];
  if (!claim?.task?.id || !claim.lease_token) return false;

  const task = claim.task;
  const lease = claim.lease_token;
  let workspace = '';
  let leaseLost = false;
  const heartbeat = setInterval(() => {
    void rpc<boolean>('motaweri_renew_generation_lease', {
      p_task_id: task.id,
      p_lease_token: lease,
    }).then(renewed => {
      if (!renewed) {
        leaseLost = true;
        process.stderr.write(`GENERATION_LEASE_LOST task=${task.id}\\n`);
      }
    }).catch(error => {
      process.stderr.write(`GENERATION_LEASE_RENEW_WARNING task=${task.id}: ${error instanceof Error ? error.message : String(error)}\\n`);
    });
  }, 10 * 60 * 1000);
  heartbeat.unref?.();
  try {
    if (!task.payload?.spec || !['ANDROID', 'WEBSITE'].includes(task.payload.platform)) {
      throw new Error('Generation task payload is missing an approved PRD or supported platform');
    }
    if (task.payload.spec.targetPlatform !== task.payload.platform) {
      throw new Error('Approved PRD platform does not match the project platform');
    }

    const generated = await BanjarAgent.generateFiles(
      task.payload.spec,
      task.payload.answers || {},
      { allowFallback: false },
    );
    if (!generated.files.length) throw new Error('BANJAR returned no source files');

    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'motaweri-banjar-'));
    for (const file of generated.files) {
      const target = safePath(workspace, file.path);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, file.content, { encoding: 'utf8', flag: 'wx' });
    }

    const archivePath = path.join(os.tmpdir(), `motaweri-${task.id}-source.tar.gz`);
    const tar = spawnSync('tar', ['-czf', archivePath, '-C', workspace, '.'], { timeout: 60000, maxBuffer: 2 * 1024 * 1024 });
    if (tar.status !== 0 || !fs.existsSync(archivePath)) {
      throw new Error(`Could not package generated source: ${tar.stderr?.toString('utf8').slice(0, 300) || 'tar failed'}`);
    }
    const archive = fs.readFileSync(archivePath);
    if (!archive.length || archive.length > 50 * 1024 * 1024) throw new Error('Generated source archive is empty or exceeds 50 MB');
    const digest = crypto.createHash('sha256').update(archive).digest('hex');
    const storagePath = `${task.user_id}/${task.project_id}/${task.id}/source.tar.gz`;
    const encoded = storagePath.split('/').map(encodeURIComponent).join('/');
    const upload = await fetch(`${supabaseUrl}/storage/v1/object/motaweri-private/${encoded}`, {
      method: 'POST',
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        'Content-Type': 'application/gzip',
        'x-upsert': 'false',
      },
      body: archive,
    });
    if (!upload.ok) throw new Error(`Private source archive upload failed (${upload.status})`);

    if (leaseLost) throw new Error('BANJAR generation lease was lost before source archive completion');
    const completed = await rpc<boolean>('motaweri_complete_generation', {
      p_task_id: task.id,
      p_lease_token: lease,
      p_archive_path: storagePath,
      p_sha256: digest,
      p_size_bytes: archive.length,
      p_metadata: {
        provider: generated.metadata.provider,
        model: generated.metadata.model,
        origin: generated.metadata.origin,
        fallbackUsed: generated.metadata.fallbackUsed,
        fileCount: generated.files.length,
        totalSourceBytes: generated.files.reduce((sum, file) => sum + Buffer.byteLength(file.content, 'utf8'), 0),
      },
    });
    if (!completed) throw new Error('Supabase rejected source generation completion because the lease expired or changed');

    // Read the stored bytes back and verify the digest before creating a build job.
    const readBack = await fetch(`${supabaseUrl}/storage/v1/object/motaweri-private/${encoded}`, {
      headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` },
    });
    if (!readBack.ok) throw new Error('Generated source archive could not be read back from private storage');
    const storedBytes = Buffer.from(await readBack.arrayBuffer());
    const storedDigest = crypto.createHash('sha256').update(storedBytes).digest('hex');
    if (storedDigest !== digest) throw new Error('Stored generated source archive failed SHA-256 verification');

    const buildJobId = await rpc<string>('motaweri_enqueue_build_from_generation', {
      p_task_id: task.id,
    });
    if (!buildJobId) throw new Error('Supabase did not return the idempotent build job reference');

    // Dispatch the existing isolated compile worker. The durable build job remains
    // queued if GitHub dispatch is unavailable and can be retried independently.
    const githubToken = (process.env.MOTAWERI_GITHUB_TOKEN || '').trim();
    const repository = (process.env.MOTAWERI_GITHUB_REPOSITORY || '').trim();
    let buildDispatched = false;
    if (githubToken && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
      const dispatch = await fetch(`https://api.github.com/repos/${repository}/dispatches`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${githubToken}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ event_type: 'motaweri-build-queued', client_payload: { jobId: buildJobId } }),
      });
      buildDispatched = dispatch.status === 204;
      if (!buildDispatched) process.stderr.write(`BUILD_DISPATCH_PENDING job=${buildJobId} http=${dispatch.status}\n`);
    }

    fs.rmSync(archivePath, { force: true });
    await recordBanjarMessage(
      task.project_id,
      buildDispatched
        ? `اكتمل توليد ${generated.files.length} ملفاً مصدرياً والتحقق من الأرشيف. أُرسلت مهمة البناء ${buildJobId} إلى العامل المعزول.`
        : `اكتمل توليد ${generated.files.length} ملفاً مصدرياً والتحقق من الأرشيف. مهمة البناء ${buildJobId} محفوظة في الطابور، لكن تشغيل العامل لم يتأكد بعد.`,
      { type: 'SOURCE_GENERATED_AND_BUILD_QUEUED', generationTaskId: task.id, jobId: buildJobId, sha256: digest, fileCount: generated.files.length, workerDispatched: buildDispatched },
    ).catch(error => process.stderr.write(`BANJAR_MESSAGE_WARNING: ${error instanceof Error ? error.message : String(error)}\n`));
    process.stdout.write(`SOURCE_READY task=${task.id} buildJob=${buildJobId} dispatched=${buildDispatched} files=${generated.files.length} sha256=${digest}\n`);
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await rpc<string>('motaweri_fail_generation', {
      p_task_id: task.id,
      p_lease_token: lease,
      p_error: message.slice(0, 1800),
      p_retryable: true,
    }).catch(() => undefined);
    await recordBanjarMessage(
      task.project_id,
      `تعذر على BANJAR إكمال توليد ملفات المصدر في هذه المحاولة: ${message.slice(0, 900)}`,
      { type: 'SOURCE_GENERATION_FAILED', generationTaskId: task.id },
    ).catch(() => undefined);
    process.stderr.write(`GENERATION_FAILED task=${task.id}: ${message.slice(0, 500)}\n`);
    return true;
  } finally {
    clearInterval(heartbeat);
    if (workspace) fs.rmSync(workspace, { recursive: true, force: true });
  }
}

let idle = 0;
while (idle < idlePolls) {
  const processed = await processOne();
  idle = processed ? 0 : idle + 1;
  if (idle < idlePolls) await new Promise(resolve => setTimeout(resolve, pollMs));
}
process.stdout.write('BANJAR generation queue is idle; exiting ephemeral worker.\n');
