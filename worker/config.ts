import os from 'os';
import path from 'path';
import type { BuildLimitsConfig } from '../src/server/types.ts';

export const DEFAULT_DEPS_ALLOWED_HOSTS: string[] = [
  'registry.npmjs.org',
  'repo.maven.apache.org',
  'dl.google.com',
  'plugins.gradle.org',
  'services.gradle.org',
];

export interface WorkerConfig {
  serverUrl: string;
  workerName: string;
  workerToken: string;
  pollIntervalMs: number;
  heartbeatIntervalMs: number;
  workDir: string;
  androidImage: string;
  websiteImage: string;
  /**
   * Network mode for Stage 1 dependency preparation container only.
   * Defaults to dedicated isolated 'motaweri-deps' network (ICC disabled + egress rules).
   * Accepts 'none', 'bridge' (explicit opt-in), or 'motaweri-*' restricted network name.
   */
  dockerDepsNetwork: string;
  /** Allowlisted package registry hostnames permitted for Stage 1 dependency resolution. */
  dockerDepsAllowedHosts: string[];
  /** Optional internal egress-filtering HTTPS CONNECT proxy URL for Stage 1 only. */
  depsProxyUrl?: string;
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
 * Validates Stage 1 dependency preparation network mode.
 * Rejects unsafe modes such as 'host' or 'container:*' by falling back to 'none'.
 */
export function sanitizeDepsNetworkMode(raw: string | undefined): string {
  const mode = (raw || '').trim();
  if (!mode) return 'motaweri-deps';
  if (mode === 'none' || mode === 'bridge') return mode;
  if (/^motaweri-[a-z0-9-]{2,40}$/.test(mode)) return mode;
  return 'none';
}

/**
 * Validates an allowlist of registry hostnames (blocks wildcards, IPs, localhost, schemes, paths).
 */
export function validateAllowedDepsHosts(raw: string | undefined): string[] {
  const entries = raw
    ? raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
    : DEFAULT_DEPS_ALLOWED_HOSTS;
  const safe: string[] = [];
  for (const host of entries) {
    if (host.includes('*') || host.includes('/') || host.includes(':') || host.includes(' ')) continue;
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) continue;
    if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) continue;
    if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(host)) continue;
    safe.push(host);
  }
  return Array.from(new Set(safe.length > 0 ? safe : DEFAULT_DEPS_ALLOWED_HOSTS));
}

/**
 * Validates the internal Stage 1 egress proxy URL (HTTP only, no credentials/path/query).
 */
export function sanitizeDepsProxyUrl(raw: string | undefined): string | undefined {
  const value = String(raw || '').trim();
  if (!value) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`Invalid MOTAWERI_DEPS_PROXY_URL: ${value}`);
  }
  if (parsed.protocol !== 'http:') {
    throw new Error('MOTAWERI_DEPS_PROXY_URL must use http:// on the internal deps network');
  }
  if (parsed.username || parsed.password) {
    throw new Error('MOTAWERI_DEPS_PROXY_URL must not contain embedded credentials');
  }
  if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    throw new Error('MOTAWERI_DEPS_PROXY_URL must not contain path, query, or fragment');
  }
  const port = parsed.port || '3128';
  return `http://${parsed.hostname}:${port}`;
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
  const dockerDepsNetwork = sanitizeDepsNetworkMode(
    env.MOTAWERI_DOCKER_DEPS_NETWORK || env.MOTAWERI_DOCKER_NETWORK
  );
  const dockerDepsAllowedHosts = validateAllowedDepsHosts(env.MOTAWERI_DEPS_ALLOWED_HOSTS);
  const depsProxyUrl = sanitizeDepsProxyUrl(env.MOTAWERI_DEPS_PROXY_URL);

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
    dockerDepsAllowedHosts,
    depsProxyUrl,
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
