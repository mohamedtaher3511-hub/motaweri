import os from 'os';
import path from 'path';

export interface WorkerConfig {
  serverUrl: string;
  workerName: string;
  workerToken: string;
  pollIntervalMs: number;
  heartbeatIntervalMs: number;
  workDir: string;
  androidImage: string;
  websiteImage: string;
  dockerNetwork: string;
  dockerCpus: string;
  dockerMemory: string;
  dockerPids: string;
  buildTimeoutSeconds: number;
  maxOutputBytes: number;
  maxUncompressedArchiveBytes: number;
}

function parsePositiveInt(val: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function loadWorkerConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  const serverUrl = (env.MOTAWERI_SERVER_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');
  const workerToken = (env.MOTAWERI_WORKER_TOKEN || env.MOTAWERI_BUILD_WORKER_TOKEN || '').trim();
  const dockerNetworkRaw = (env.MOTAWERI_DOCKER_NETWORK || 'none').trim();
  const dockerNetwork = dockerNetworkRaw === 'bridge' ? 'bridge' : 'none';

  return {
    serverUrl,
    workerName: (env.MOTAWERI_WORKER_NAME || `motaweri-worker-${os.hostname()}`).trim().slice(0, 80),
    workerToken,
    pollIntervalMs: parsePositiveInt(env.MOTAWERI_WORKER_POLL_MS, 5000, 1000, 120_000),
    heartbeatIntervalMs: parsePositiveInt(env.MOTAWERI_WORKER_HEARTBEAT_MS, 25_000, 5000, 120_000),
    workDir: path.resolve(env.MOTAWERI_WORKER_DIR || path.join(os.tmpdir(), 'motaweri-worker')),
    androidImage: (env.MOTAWERI_DOCKER_ANDROID_IMAGE || 'motaweri-builder-android:latest').trim(),
    websiteImage: (env.MOTAWERI_DOCKER_WEBSITE_IMAGE || 'motaweri-builder-website:latest').trim(),
    dockerNetwork,
    dockerCpus: (env.MOTAWERI_DOCKER_CPUS || '2').trim(),
    dockerMemory: (env.MOTAWERI_DOCKER_MEMORY || '4g').trim(),
    dockerPids: (env.MOTAWERI_DOCKER_PIDS || '256').trim(),
    buildTimeoutSeconds: parsePositiveInt(env.MOTAWERI_BUILD_TIMEOUT_SEC, 900, 30, 7200),
    maxOutputBytes: parsePositiveInt(env.MOTAWERI_MAX_ARTIFACT_MB, 100, 5, 500) * 1024 * 1024,
    maxUncompressedArchiveBytes: 250 * 1024 * 1024,
  };
}
