import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ArtifactKind,
  ArtifactRecord,
  BuildLimitsConfig,
  PlatformType,
  TestResultReport,
  WorkerCapabilities,
} from '../src/server/types.ts';
import type { WorkerConfig } from './config.ts';
import type { ClaimedJobResponse, LeaseRenewResult, WorkerApi } from './client.ts';

interface JobContext {
  userId: string;
  projectId: string;
}

function encodeStoragePath(value: string): string {
  return value.split('/').map((part) => encodeURIComponent(part)).join('/');
}

function sha256(buffer: Buffer): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

export class SupabaseWorkerApiClient implements WorkerApi {
  private readonly supabaseUrl: string;
  private readonly serviceKey: string;
  private readonly workerName: string;
  private readonly contexts = new Map<string, JobContext>();

  constructor(private readonly config: WorkerConfig, env: NodeJS.ProcessEnv = process.env) {
    this.supabaseUrl = (env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
    this.serviceKey = (env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
    this.workerName = config.workerName;
    if (!this.supabaseUrl || !this.serviceKey) {
      throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required for Supabase worker mode');
    }
  }

  private async request<T>(route: string, init: RequestInit = {}): Promise<T> {
    const response = await fetch(`${this.supabaseUrl}${route}`, {
      ...init,
      headers: {
        apikey: this.serviceKey,
        Authorization: `Bearer ${this.serviceKey}`,
        ...(init.body instanceof Uint8Array ? {} : { 'Content-Type': 'application/json' }),
        ...(init.headers || {}),
      },
    });
    const raw = await response.text();
    let data: any = null;
    try { data = raw ? JSON.parse(raw) : null; } catch { data = raw; }
    if (!response.ok) {
      const message = typeof data?.message === 'string' ? data.message
        : typeof data?.msg === 'string' ? data.msg : `Supabase worker request failed (${response.status})`;
      throw new Error(message);
    }
    return data as T;
  }

  private async signedStorageUrl(storagePath: string, expiresIn: number): Promise<string> {
    const result = await this.request<{ signedURL: string }>(
      `/storage/v1/object/sign/motaweri-private/${encodeStoragePath(storagePath)}`,
      { method: 'POST', body: JSON.stringify({ expiresIn }) },
    );
    if (!result?.signedURL) throw new Error('Supabase did not return a signed storage URL');
    if (/^https?:\/\//i.test(result.signedURL)) return result.signedURL;
    const suffix = result.signedURL.startsWith('/object/')
      ? `/storage/v1${result.signedURL}`
      : `/storage/v1/${result.signedURL.replace(/^\/+/, '')}`;
    return `${this.supabaseUrl}${suffix}`;
  }

  async heartbeat(_name: string, _capabilities: WorkerCapabilities) {
    // Supabase queue leases are the source of truth; no separate worker registry is required.
    return { heartbeatIntervalSeconds: Math.max(5, Math.floor(this.config.heartbeatIntervalMs / 1000)) };
  }

  async claimJob(capabilities: WorkerCapabilities): Promise<ClaimedJobResponse | null> {
    const rows = await this.request<Array<{
      job: {
        id: string;
        project_id: string;
        user_id: string;
        status: string;
        attempts: number;
        payload: Record<string, unknown>;
      };
      lease_token: string;
    }>>('/rest/v1/rpc/motaweri_claim_next_job', {
      method: 'POST',
      body: JSON.stringify({
        p_worker_name: this.workerName,
        p_platforms: capabilities.supportedPlatforms,
      }),
    });
    const claimed = rows?.[0];
    if (!claimed?.job || !claimed.lease_token) return null;

    const row = claimed.job;
    const payload = row.payload || {};
    const platform = payload.platform;
    const sourcePath = payload.source_archive_path;
    const expectedSha = payload.source_sha256;
    if ((platform !== 'ANDROID' && platform !== 'WEBSITE')
      || typeof sourcePath !== 'string'
      || typeof expectedSha !== 'string'
      || !/^[a-f0-9]{64}$/i.test(expectedSha)) {
      await this.failJob(row.id, claimed.lease_token, 'Queued job payload is incomplete or invalid', false, []);
      return null;
    }

    this.contexts.set(row.id, { userId: row.user_id, projectId: row.project_id });
    const sourceDownloadUrl = await this.signedStorageUrl(sourcePath, 60 * 60);
    const now = new Date();
    const limits: BuildLimitsConfig = {
      maxArtifactSizeMb: Math.floor(this.config.maxOutputBytes / (1024 * 1024)),
      leaseTimeoutSeconds: 1800,
      maxBuildAttempts: 3,
      buildTimeoutSeconds: this.config.buildTimeoutSeconds,
      maxStorageMb: 512,
    };
    return {
      jobId: row.id,
      projectId: row.project_id,
      platform,
      lease: {
        workerId: `supabase:${this.workerName}`,
        workerName: this.workerName,
        leaseId: claimed.lease_token,
        claimedAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + 30 * 60 * 1000).toISOString(),
        attempt: row.attempts || 1,
      },
      buildAab: payload.build_aab === true || payload.buildAab === true,
      sourceDownloadUrl,
      sourceDownloadToken: '',
      expectedSourceSha256: expectedSha.toLowerCase(),
      sourceSizeBytes: 0,
      heartbeatIntervalSeconds: Math.max(5, Math.floor(this.config.heartbeatIntervalMs / 1000)),
      limits,
    };
  }

  async renewJobLease(jobId: string, leaseId: string): Promise<LeaseRenewResult> {
    try {
      const renewed = await this.request<boolean>('/rest/v1/rpc/motaweri_renew_job_lease', {
        method: 'POST',
        body: JSON.stringify({ p_job_id: jobId, p_lease_token: leaseId }),
      });
      return renewed
        ? { ok: true, status: 200, leaseLost: false }
        : { ok: false, status: 409, leaseLost: true, error: 'Supabase rejected or expired the job lease' };
    } catch (error) {
      return { ok: false, status: 0, leaseLost: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async downloadSourceArchive(sourceDownloadUrl: string, _sourceDownloadToken: string, destPath: string) {
    const response = await fetch(sourceDownloadUrl);
    if (!response.ok) throw new Error(`Source download failed (${response.status})`);
    const buffer = Buffer.from(await response.arrayBuffer());
    fs.writeFileSync(destPath, buffer);
    return { bytes: buffer.length, headerSha256: (response.headers.get('x-artifact-sha256') || '').toLowerCase() };
  }

  async reportProgress(
    jobId: string,
    leaseId: string,
    status: 'BUILDING' | 'TESTING',
    message: string,
    logs: string[] = [],
    progressPercent = 0,
  ): Promise<void> {
    const updated = await this.request<boolean>('/rest/v1/rpc/motaweri_update_job_progress', {
      method: 'POST',
      body: JSON.stringify({
        p_job_id: jobId,
        p_lease_token: leaseId,
        p_status: status,
        p_progress: progressPercent,
        p_message: message,
        p_logs: logs.slice(-80),
      }),
    });
    if (!updated) throw new Error('Supabase rejected the worker progress update because the lease is no longer active');
  }

  async uploadArtifact(
    jobId: string,
    leaseId: string,
    kind: ArtifactKind,
    filePath: string,
    fileName: string,
    expectedSha256: string,
    opts?: { signed?: boolean; signingDetails?: string; callbackId?: string },
  ): Promise<ArtifactRecord> {
    const context = this.contexts.get(jobId);
    if (!context) throw new Error('Worker has no project context for this job');
    const safeName = path.basename(fileName).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120);
    if (!safeName || safeName === '.' || safeName === '..') throw new Error('Invalid artifact filename');
    const bytes = fs.readFileSync(filePath);
    const actualSha = sha256(bytes);
    if (actualSha.toLowerCase() !== expectedSha256.toLowerCase()) {
      throw new Error('Artifact SHA-256 does not match the worker-reported digest');
    }
    if (bytes.length > this.config.maxOutputBytes) throw new Error('Artifact exceeds the configured worker output limit');

    const storagePath = `${context.userId}/${context.projectId}/${jobId}/${safeName}`;
    const upload = await fetch(
      `${this.supabaseUrl}/storage/v1/object/motaweri-private/${encodeStoragePath(storagePath)}`,
      {
        method: 'POST',
        headers: {
          apikey: this.serviceKey,
          Authorization: `Bearer ${this.serviceKey}`,
          'Content-Type': 'application/octet-stream',
          'x-upsert': 'false',
        },
        body: bytes,
      },
    );
    if (!upload.ok) throw new Error(`Artifact storage upload failed (${upload.status})`);

    const verifyResponse = await fetch(
      `${this.supabaseUrl}/storage/v1/object/motaweri-private/${encodeStoragePath(storagePath)}`,
      { headers: { apikey: this.serviceKey, Authorization: `Bearer ${this.serviceKey}` } },
    );
    if (!verifyResponse.ok) throw new Error('Uploaded artifact could not be read back for verification');
    const verifiedBytes = Buffer.from(await verifyResponse.arrayBuffer());
    const verifiedSha = sha256(verifiedBytes);
    if (verifiedSha !== actualSha) throw new Error('Stored artifact failed SHA-256 read-back verification');

    const artifactId = `art_${crypto.randomUUID()}`;
    const createdAt = new Date().toISOString();
    const rows = await this.request<Array<Record<string, unknown>>>('/rest/v1/motaweri_artifacts', {
      method: 'POST',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify({
        id: artifactId,
        project_id: context.projectId,
        job_id: jobId,
        kind,
        storage_path: storagePath,
        file_name: safeName,
        size_bytes: verifiedBytes.length,
        sha256: verifiedSha,
        verified: true,
        signed: opts?.signed ?? null,
        metadata: { signingDetails: opts?.signingDetails || '', leaseId },
      }),
    });
    if (!rows?.[0]) throw new Error('Artifact metadata was not persisted in Supabase');
    const downloadUrl = await this.signedStorageUrl(storagePath, 24 * 60 * 60);
    return {
      kind,
      fileName: safeName,
      storagePath,
      downloadUrl,
      sizeBytes: verifiedBytes.length,
      sizeMb: Number((verifiedBytes.length / (1024 * 1024)).toFixed(3)),
      sha256: verifiedSha,
      createdAt,
      verifiedBy: 'supabase-worker-readback',
      signed: opts?.signed,
      signingDetails: opts?.signingDetails,
    };
  }

  async completeJob(jobId: string, leaseId: string, testReport: Partial<TestResultReport>, logs: string[], _callbackId?: string): Promise<void> {
    const completed = await this.request<boolean>('/rest/v1/rpc/motaweri_complete_job', {
      method: 'POST',
      body: JSON.stringify({ p_job_id: jobId, p_lease_token: leaseId, p_test_report: testReport, p_logs: logs.slice(-200) }),
    });
    if (!completed) throw new Error('Supabase rejected build completion because the lease or artifact verification is invalid');
    this.contexts.delete(jobId);
  }

  async failJob(jobId: string, leaseId: string, error: string, retryable: boolean, logs: string[], _callbackId?: string): Promise<void> {
    const status = await this.request<string | null>('/rest/v1/rpc/motaweri_fail_job', {
      method: 'POST',
      body: JSON.stringify({
        p_job_id: jobId,
        p_lease_token: leaseId,
        p_error: error.slice(0, 1500),
        p_retryable: retryable,
        p_logs: logs.slice(-200),
      }),
    });
    if (!status) throw new Error('Supabase rejected the failure callback because the lease is no longer active');
    this.contexts.delete(jobId);
  }
}
