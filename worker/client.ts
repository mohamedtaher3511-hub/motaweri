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
  limits: BuildLimitsConfig;
}

function makeCallbackId(prefix: string): string {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
}

export class WorkerApiClient {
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

  async heartbeat(name: string, capabilities: WorkerCapabilities): Promise<{ limits?: BuildLimitsConfig }> {
    const res = await this.fetchWithRetry('/api/worker/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, capabilities }),
    });
    if (!res.ok) {
      throw new Error(`Heartbeat failed (${res.status}): ${await res.text()}`);
    }
    return (await res.json()) as { limits?: BuildLimitsConfig };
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
    if (res.status === 204) return null;
    if (res.status === 409) {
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
    progressPercent?: number
  ): Promise<void> {
    const res = await this.fetchWithRetry(`/api/worker/jobs/${jobId}/progress`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Lease-Id': leaseId,
        'X-Callback-Id': makeCallbackId('prog'),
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
    opts?: { signed?: boolean; signingDetails?: string }
  ): Promise<ArtifactRecord> {
    const body = fs.readFileSync(filePath);
    const headers: Record<string, string> = {
      'Content-Type': 'application/octet-stream',
      'X-Lease-Id': leaseId,
      'X-Callback-Id': makeCallbackId(`art_${kind.toLowerCase()}`),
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
    logs: string[]
  ): Promise<void> {
    const res = await this.fetchWithRetry(`/api/worker/jobs/${jobId}/complete`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Lease-Id': leaseId,
        'X-Callback-Id': makeCallbackId('done'),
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
    logs: string[]
  ): Promise<void> {
    await this.fetchWithRetry(`/api/worker/jobs/${jobId}/fail`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Lease-Id': leaseId,
        'X-Callback-Id': makeCallbackId('fail'),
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
