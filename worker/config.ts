import os from 'os';
import path from 'path';
import type { BuildLimitsConfig } from '../src/server/types.ts';

export interface WorkerConfig {
  serverUrl: string;
  workerName: string;
  workerToken: string;
  pollIntervalMs: number;
  heartbeatIntervalMs: number;
  workDir: string;
  androidImage: string;
  websiteImage: string;
  /** Network mode for Stage 1 dependency preparation container only (default: 'bridge'). */
  dockerDepsNetwork: 'bridge' | 'none';
  /** Network mode for Stage 2 untrusted build container (default & enforced: 'none'). */
  dockerBuildNetwork: 'none';
  dockerCpus: string;
  dockerMemory: string;
  dockerPids: string;
  depsTimeoutSeconds: number;
  buildTimeoutSeconds: number;
  maxOutputBytes: number;
  maxUncompressedArchiveBytes: number;
}

function parsePositiveInt(val: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

/**
 * Computes a safe heartbeat interval guaranteed to renew well before lease expiry
 * (approximately leaseTimeoutSeconds / 4, clamped between 5s and 60s).
 */
export function computeUnifiedHeartbeatMs(leaseTimeoutSeconds: number): number {
  const safeLeaseSec = Math.max(20, leaseTimeoutSeconds);
  const idealSec = Math.floor(safeLeaseSec / 4);
  return Math.max(5, Math.min(60, idealSec)) * 1000;
}

export function reconcileConfigWithLimits(
  config: WorkerConfig,
  limits?: Partial<BuildLimitsConfig>
): { heartbeatIntervalMs: number; buildTimeoutSeconds: number; depsTimeoutSeconds: number } {
  const leaseSec = limits?.leaseTimeoutSeconds || 600;
  const serverBuildTimeoutSec = limits?.buildTimeoutSeconds || config.buildTimeoutSeconds;
  const heartbeatIntervalMs = Math.min(config.heartbeatIntervalMs, computeUnifiedHeartbeatMs(leaseSec));
  const buildTimeoutSeconds = Math.min(config.buildTimeoutSeconds, serverBuildTimeoutSec);
  const depsTimeoutSeconds = Math.min(config.depsTimeoutSeconds, Math.max(60, Math.floor(buildTimeoutSeconds / 2)));
  return { heartbeatIntervalMs, buildTimeoutSeconds, depsTimeoutSeconds };
}

export function loadWorkerConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  const serverUrl = (env.MOTAWERI_SERVER_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');
  const workerToken = (env.MOTAWERI_WORKER_TOKEN || env.MOTAWERI_BUILD_WORKER_TOKEN || '').trim();
  const depsNetworkRaw = (env.MOTAWERI_DOCKER_DEPS_NETWORK || env.MOTAWERI_DOCKER_NETWORK || 'bridge').trim();
  const dockerDepsNetwork: 'bridge' | 'none' = depsNetworkRaw === 'none' ? 'none' : 'bridge';

  return {
    serverUrl,
    workerName: (env.MOTAWERI_WORKER_NAME || `motaweri-worker-${os.hostname()}`).trim().slice(0, 80),
    workerToken,
    pollIntervalMs: parsePositiveInt(env.MOTAWERI_WORKER_POLL_MS, 5000, 1000, 120_000),
    heartbeatIntervalMs: parsePositiveInt(env.MOTAWERI_WORKER_HEARTBEAT_MS, 25_000, 5000, 60_000),
    workDir: path.resolve(env.MOTAWERI_WORKER_DIR || path.join(os.tmpdir(), 'motaweri-worker')),
    androidImage: (env.MOTAWERI_DOCKER_ANDROID_IMAGE || 'motaweri-builder-android:latest').trim(),
    websiteImage: (env.MOTAWERI_DOCKER_WEBSITE_IMAGE || 'motaweri-builder-website:latest').trim(),
    dockerDepsNetwork,
    // Untrusted compilation/test stage is strictly offline after dependency preparation
    dockerBuildNetwork: 'none',
    dockerCpus: (env.MOTAWERI_DOCKER_CPUS || '2').trim(),
    dockerMemory: (env.MOTAWERI_DOCKER_MEMORY || '4g').trim(),
    dockerPids: (env.MOTAWERI_DOCKER_PIDS || '256').trim(),
    depsTimeoutSeconds: parsePositiveInt(env.MOTAWERI_DEPS_TIMEOUT_SEC, 420, 30, 3600),
    buildTimeoutSeconds: parsePositiveInt(env.MOTAWERI_BUILD_TIMEOUT_SEC, 900, 30, 7200),
    maxOutputBytes: parsePositiveInt(env.MOTAWERI_MAX_ARTIFACT_MB, 100, 5, 500) * 1024 * 1024,
    maxUncompressedArchiveBytes: 250 * 1024 * 1024,
  };
}
