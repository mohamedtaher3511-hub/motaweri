import crypto from 'crypto';
import fs from 'fs';
import type {
  ArtifactKind,
  ArtifactRecord,
  BuildLease,
  BuildLimitsConfig,
  PlatformType,
  TestResultReport,
  WorkerCapabilities,
} from '../src/server/types.ts';
import type { WorkerConfig } from './config.ts';

export interface ClaimedJobResponse {
  jobId: string;
  projectId: string;
  platform: PlatformType;
  lease: BuildLease;
  buildAab: boolean;
  sourceDownloadUrl: string;
  sourceDownloadToken: string;
  expectedSourceSha256: string;
  sourceSizeBytes: number;
  heartbeatIntervalSeconds?: number;
  limits: BuildLimitsConfig;
}

export interface LeaseRenewResult {
  ok: boolean;
  status: number;
  leaseLost: boolean;
  expiresAt?: string;
  limits?: BuildLimitsConfig;
  error?: string;
}

export interface WorkerApi {
  heartbeat(name: string, capabilities: WorkerCapabilities): Promise<{ limits?: BuildLimitsConfig; heartbeatIntervalSeconds?: number }>;
  renewJobLease(jobId: string, leaseId: string, status?: 'BUILDING' | 'TESTING', logs?: string[]): Promise<LeaseRenewResult>;
  claimJob(capabilities: WorkerCapabilities): Promise<ClaimedJobResponse | null>;
  downloadSourceArchive(sourceDownloadUrl: string, sourceDownloadToken: string, destPath: string): Promise<{ bytes: number; headerSha256: string }>;
  reportProgress(jobId: string, leaseId: string, status: 'BUILDING' | 'TESTING', message: string, logs?: string[], progressPercent?: number, callbackId?: string): Promise<void>;
  uploadArtifact(jobId: string, leaseId: string, kind: ArtifactKind, filePath: string, fileName: string, sha256: string, opts?: { signed?: boolean; signingDetails?: string; callbackId?: string }): Promise<ArtifactRecord>;
  completeJob(jobId: string, leaseId: string, testReport: Partial<TestResultReport>, logs: string[], callbackId?: string): Promise<void>;
  failJob(jobId: string, leaseId: string, error: string, retryable: boolean, logs: string[], callbackId?: string): Promise<void>;
}

function makeCallbackId(prefix: string): string {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
}

export class WorkerApiClient implements WorkerApi {
  private readonly baseUrl: string;
  private readonly token: string;

  constructor(config: WorkerConfig) {
    this.baseUrl = config.serverUrl.replace(/\/+$/, '');
    this.token = config.workerToken;
  }

  private async fetchWithRetry(
    urlPath: string,
    init: RequestInit,
    retries: number = 3,
    useWorkerAuth: boolean = true
  ): Promise<Response> {
    const url = `${this.baseUrl}${urlPath}`;
    const headers = new Headers(init.headers || {});
    if (useWorkerAuth) {
      headers.set('Authorization', `Bearer ${this.token}`);
    }

    let lastErr: unknown;
    for (let attempt = 0; attempt < retries; attempt++) {
      try {
        const res = await fetch(url, { ...init, headers });
        if (res.status >= 500 && attempt < retries - 1) {
          await new Promise((r) => setTimeout(r, 500 * Math.pow(2, attempt)));
          continue;
        }
        return res;
      } catch (err) {
        lastErr = err;
        if (attempt < retries - 1) {
          await new Promise((r) => setTimeout(r, 500 * Math.pow(2, attempt)));
          continue;
        }
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('Worker API network error');
  }

  async heartbeat(
    name: string,
    capabilities: WorkerCapabilities
  ): Promise<{ limits?: BuildLimitsConfig; heartbeatIntervalSeconds?: number }> {
    const res = await this.fetchWithRetry('/api/worker/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, capabilities }),
    });
    if (!res.ok) {
      throw new Error(`Heartbeat failed (${res.status}): ${await res.text()}`);
    }
    return (await res.json()) as { limits?: BuildLimitsConfig; heartbeatIntervalSeconds?: number };
  }

  /**
   * Atomically renews the lease for an actively building job.
   * Returns leaseLost=true when the server returns 403/409 so the worker immediately aborts the container.
   */
  async renewJobLease(
    jobId: string,
    leaseId: string,
    status?: 'BUILDING' | 'TESTING',
    logs: string[] = []
  ): Promise<LeaseRenewResult> {
    try {
      const res = await this.fetchWithRetry(
        `/api/worker/jobs/${jobId}/heartbeat`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Lease-Id': leaseId,
          },
          body: JSON.stringify({
            leaseId,
            status,
            logs: logs.slice(-20),
          }),
        },
        2
      );
      if (res.status === 409 || res.status === 403 || res.status === 404) {
        const text = await res.text().catch(() => '');
        return { ok: false, status: res.status, leaseLost: true, error: text || 'Lease lost' };
      }
      if (!res.ok) {
        return { ok: false, status: res.status, leaseLost: false, error: await res.text().catch(() => '') };
      }
      const data = (await res.json()) as { lease?: BuildLease; limits?: BuildLimitsConfig };
      return {
        ok: true,
        status: res.status,
        leaseLost: false,
        expiresAt: data.lease?.expiresAt,
        limits: data.limits,
      };
    } catch (err: any) {
      return {
        ok: false,
        status: 0,
        leaseLost: false,
        error: err?.message || 'Network failure during lease heartbeat',
      };
    }
  }

  async claimJob(capabilities: WorkerCapabilities): Promise<ClaimedJobResponse | null> {
    const res = await this.fetchWithRetry(
      '/api/worker/claim',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          capabilities,
          platforms: capabilities.supportedPlatforms,
        }),
      },
      1
    );
    if (res.status === 204 || res.status === 409) {
      return null;
    }
    if (!res.ok) {
      throw new Error(`Claim failed (${res.status}): ${await res.text()}`);
    }
    return (await res.json()) as ClaimedJobResponse;
  }

  async downloadSourceArchive(
    sourceDownloadUrl: string,
    sourceDownloadToken: string,
    destPath: string
  ): Promise<{ bytes: number; headerSha256: string }> {
    const res = await this.fetchWithRetry(
      sourceDownloadUrl,
      {
        method: 'GET',
        headers: { 'X-Source-Token': sourceDownloadToken },
      },
      3,
      false
    );
    if (!res.ok) {
      throw new Error(`Source download failed (${res.status}): ${await res.text()}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    fs.writeFileSync(destPath, buf);
    return {
      bytes: buf.length,
      headerSha256: (res.headers.get('x-artifact-sha256') || '').toLowerCase(),
    };
  }

  async reportProgress(
    jobId: string,
    leaseId: string,
    status: 'BUILDING' | 'TESTING',
    message: string,
    logs: string[] = [],
    progressPercent?: number,
    callbackId: string = makeCallbackId('prog')
  ): Promise<void> {
    const res = await this.fetchWithRetry(`/api/worker/jobs/${jobId}/progress`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Lease-Id': leaseId,
        'X-Callback-Id': callbackId,
      },
      body: JSON.stringify({
        leaseId,
        status,
        message,
        logs: logs.slice(-80),
        progressPercent,
      }),
    });
    if (!res.ok && res.status !== 409) {
      throw new Error(`Progress update failed (${res.status}): ${await res.text()}`);
    }
  }

  async uploadArtifact(
    jobId: string,
    leaseId: string,
    kind: ArtifactKind,
    filePath: string,
    fileName: string,
    sha256: string,
    opts?: { signed?: boolean; signingDetails?: string; callbackId?: string }
  ): Promise<ArtifactRecord> {
    const body = fs.readFileSync(filePath);
    // Deterministic idempotency key per (job, lease, kind, sha256) so retries never duplicate artifacts
    const deterministicCallbackId =
      opts?.callbackId || `art_${jobId}_${leaseId}_${kind.toLowerCase()}_${sha256.slice(0, 12)}`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/octet-stream',
      'X-Lease-Id': leaseId,
      'X-Callback-Id': deterministicCallbackId,
      'X-Artifact-Kind': kind,
      'X-Artifact-Filename': fileName,
      'X-Artifact-SHA256': sha256,
    };
    if (opts?.signed !== undefined) {
      headers['X-Artifact-Signed'] = String(opts.signed);
    }
    if (opts?.signingDetails) {
      headers['X-Artifact-Signing-Details'] = opts.signingDetails.replace(/[\r\n]+/g, ' ').slice(0, 280);
    }

    const res = await this.fetchWithRetry(`/api/worker/jobs/${jobId}/artifacts`, {
      method: 'POST',
      headers,
      body,
    });
    if (!res.ok) {
      throw new Error(`Artifact upload (${kind}) failed (${res.status}): ${await res.text()}`);
    }
    const parsed = (await res.json()) as { artifact: ArtifactRecord };
    return parsed.artifact;
  }

  async completeJob(
    jobId: string,
    leaseId: string,
    testReport: Partial<TestResultReport>,
    logs: string[],
    callbackId: string = `done_${jobId}_${leaseId}`
  ): Promise<void> {
    const res = await this.fetchWithRetry(`/api/worker/jobs/${jobId}/complete`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Lease-Id': leaseId,
        'X-Callback-Id': callbackId,
      },
      body: JSON.stringify({
        leaseId,
        testReport,
        logs: logs.slice(-200),
      }),
    });
    if (!res.ok) {
      throw new Error(`Complete callback failed (${res.status}): ${await res.text()}`);
    }
  }

  async failJob(
    jobId: string,
    leaseId: string,
    error: string,
    retryable: boolean,
    logs: string[],
    callbackId: string = `fail_${jobId}_${leaseId}`
  ): Promise<void> {
    await this.fetchWithRetry(`/api/worker/jobs/${jobId}/fail`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Lease-Id': leaseId,
        'X-Callback-Id': callbackId,
      },
      body: JSON.stringify({
        leaseId,
        error: error.slice(0, 1500),
        retryable,
        logs: logs.slice(-200),
      }),
    });
  }
}
