import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { PlatformType, WorkerCapabilities } from '../src/server/types.ts';
import type { WorkerConfig } from './config.ts';

export type DockerStage = 'deps' | 'build';

export interface DockerRunSpec {
  containerName: string;
  image: string;
  phase: DockerStage;
  workspaceDir: string;
  outDir: string;
  depsCacheDir?: string;
  command: string[];
  /** Used ONLY when phase === 'deps'. phase === 'build' is ALWAYS forced to 'none'. */
  networkMode?: string;
  cpus: string;
  memory: string;
  pidsLimit: string;
  extraEnv?: Record<string, string>;
}

export interface DockerExecutionResult {
  exitCode: number;
  timedOut: boolean;
  aborted: boolean;
  logs: string[];
}

export function redactSecrets(input: string): string {
  return String(input || '')
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED_GOOGLE_KEY]')
    .replace(/mwk_[a-zA-Z0-9_]+\.[A-Za-z0-9_-]{12,}/g, '[REDACTED_WORKER_TOKEN]')
    .replace(/sk-[0-9A-Za-z_-]{16,}/g, '[REDACTED_API_KEY]')
    .replace(/ghp_[0-9A-Za-z]{20,}/g, '[REDACTED_GITHUB_TOKEN]')
    .replace(/Bearer\s+[A-Za-z0-9._-]{16,}/gi, 'Bearer [REDACTED_TOKEN]')
    .replace(
      /(GEMINI_API_KEY|LOCAL_AI_API_KEY|MOTAWERI_WORKER_TOKEN|MOTAWERI_BUILD_WORKER_TOKEN|SESSION_SECRET|SOURCE_TOKEN_SECRET|PASSWORD)\s*[:=]\s*[^\s"']+/gi,
      '$1=[REDACTED]'
    );
}

function hasDockerImage(imageName: string): boolean {
  const res = spawnSync('docker', ['image', 'inspect', imageName], {
    timeout: 8000,
    stdio: 'ignore',
  });
  return res.status === 0;
}

export function detectDockerCapabilities(config: WorkerConfig): WorkerCapabilities {
  const hostOs = os.platform();
  const hostArch = os.arch();
  const info = spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], {
    timeout: 6000,
    encoding: 'utf8',
  });

  if (info.status !== 0 || !info.stdout?.trim()) {
    return {
      dockerAvailable: false,
      androidImageAvailable: false,
      websiteImageAvailable: false,
      supportedPlatforms: [],
      hostOs,
      hostArch,
      note: 'Docker daemon is unavailable on this host. Worker will stay UNAVAILABLE and will never claim jobs.',
    };
  }

  const androidImageAvailable = hasDockerImage(config.androidImage);
  const websiteImageAvailable = hasDockerImage(config.websiteImage);
  const supportedPlatforms: PlatformType[] = [];
  if (androidImageAvailable) supportedPlatforms.push('ANDROID');
  if (websiteImageAvailable) supportedPlatforms.push('WEBSITE');

  let note = `Docker ${info.stdout.trim()} ready (depsNetwork=${config.dockerDepsNetwork}, buildNetwork=none).`;
  if (supportedPlatforms.length === 0) {
    note = `Docker ${info.stdout.trim()} detected, but neither ${config.androidImage} nor ${config.websiteImage} image is built yet.`;
  }

  return {
    dockerAvailable: true,
    androidImageAvailable,
    websiteImageAvailable,
    supportedPlatforms,
    hostOs,
    hostArch,
    note,
  };
}

/**
 * Pure builder for hardened two-stage Docker run arguments:
 * - phase === 'deps': bounded network (default 'bridge', or 'none' for strict offline caches),
 *   writable /deps-cache ONLY for resolving npm/Gradle dependencies with scripts disabled.
 * - phase === 'build': ALWAYS enforces '--network none' with /deps-cache mounted read-only!
 * - Both stages enforce: non-root (1000:1000), --cap-drop=ALL, --security-opt=no-new-privileges,
 *   --read-only rootfs, bounded tmpfs, CPU/memory/swap/PID limits, NO Docker socket, NO secrets.
 */
export function buildDockerRunArgs(spec: DockerRunSpec): string[] {
  const resolvedWs = path.resolve(spec.workspaceDir);
  const resolvedOut = path.resolve(spec.outDir);

  // Build stage is strictly offline; only dependency preparation may use bridge networking
  const safeNetwork =
    spec.phase === 'deps' && spec.networkMode === 'bridge' ? 'bridge' : 'none';

  const args: string[] = [
    'run',
    '--rm',
    '--name',
    spec.containerName,
    '--user',
    '1000:1000',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--read-only',
    '--tmpfs',
    '/tmp:rw,nosuid,size=1g',
    '--tmpfs',
    '/home/builder:rw,nosuid,size=1g',
    '--network',
    safeNetwork,
    '--cpus',
    spec.cpus,
    '--memory',
    spec.memory,
    '--memory-swap',
    spec.memory,
    '--pids-limit',
    spec.pidsLimit,
    '--env',
    'HOME=/home/builder',
    '--env',
    spec.depsCacheDir ? 'GRADLE_USER_HOME=/deps-cache/gradle' : 'GRADLE_USER_HOME=/home/builder/.gradle',
    '--env',
    spec.depsCacheDir ? 'npm_config_cache=/deps-cache/npm' : 'npm_config_cache=/home/builder/.npm',
    '--volume',
    `${resolvedWs}:/workspace:rw`,
    '--volume',
    `${resolvedOut}:/out:rw`,
  ];

  if (spec.depsCacheDir) {
    const resolvedCache = path.resolve(spec.depsCacheDir);
    const cacheMode = spec.phase === 'deps' ? 'rw' : 'ro';
    args.push('--volume', `${resolvedCache}:/deps-cache:${cacheMode}`);
  }

  args.push('--workdir', '/workspace');

  // Allow only explicitly whitelisted non-secret build variables
  const allowedEnvKeys = new Set(['BUILD_AAB', 'JOB_ID', 'CI', 'MOTAWERI_STAGE']);
  if (spec.extraEnv) {
    for (const [k, v] of Object.entries(spec.extraEnv)) {
      if (allowedEnvKeys.has(k)) {
        args.push('--env', `${k}=${v}`);
      }
    }
  }
  args.push('--env', `MOTAWERI_STAGE=${spec.phase}`);

  args.push(spec.image, ...spec.command);
  return args;
}

/**
 * Safely validates and extracts a gzip tar archive without allowing path traversal,
 * symlinks, hardlinks, device nodes, or excessive uncompressed sizes.
 */
export function safeExtractTarGz(
  archivePath: string,
  destDir: string,
  maxUncompressedBytes: number = 250 * 1024 * 1024
): { ok: boolean; error?: string } {
  fs.mkdirSync(destDir, { recursive: true });
  const pyScript = `
import json, os, sys, tarfile
archive_path, dest_dir, max_bytes = sys.argv[1], os.path.realpath(sys.argv[2]), int(sys.argv[3])
total = 0
try:
    with tarfile.open(archive_path, 'r:gz') as tf:
        members = tf.getmembers()
        for m in members:
            if m.issym() or m.islnk() or m.isdev() or m.ischr() or m.isblk() or m.isfifo():
                print(json.dumps({"ok": False, "error": f"Blocked unsafe tar entry type: {m.name}"}))
                sys.exit(0)
            if m.name.startswith('/') or '\\\\' in m.name or '..' in m.name.split('/'):
                print(json.dumps({"ok": False, "error": f"Blocked unsafe tar path: {m.name}"}))
                sys.exit(0)
            target = os.path.realpath(os.path.join(dest_dir, m.name))
            if target != dest_dir and not target.startswith(dest_dir + os.sep):
                print(json.dumps({"ok": False, "error": f"Blocked archive escape: {m.name}"}))
                sys.exit(0)
            total += m.size
            if total > max_bytes:
                print(json.dumps({"ok": False, "error": f"Archive exceeds max uncompressed size ({max_bytes} bytes)"}))
                sys.exit(0)
        tf.extractall(dest_dir)
    print(json.dumps({"ok": True}))
except Exception as e:
    print(json.dumps({"ok": False, "error": str(e)}))
`;

  const res = spawnSync('python3', ['-c', pyScript, archivePath, destDir, String(maxUncompressedBytes)], {
    timeout: 30_000,
    encoding: 'utf8',
  });

  if (res.status !== 0 || !res.stdout) {
    return { ok: false, error: res.stderr?.trim() || 'Tar extraction helper failed' };
  }

  try {
    return JSON.parse(res.stdout.trim()) as { ok: boolean; error?: string };
  } catch {
    return { ok: false, error: 'Failed to parse extraction response' };
  }
}

export async function runContainerWithTimeout(
  args: string[],
  containerName: string,
  timeoutSeconds: number,
  abortSignal?: AbortSignal
): Promise<DockerExecutionResult> {
  return new Promise((resolve) => {
    const logs: string[] = [];
    const maxLines = 400;
    const pushLines = (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      for (const line of text.split(/\r?\n/)) {
        const trimmed = redactSecrets(line.trim());
        if (trimmed) {
          logs.push(trimmed.slice(0, 800));
          if (logs.length > maxLines) logs.shift();
        }
      }
    };

    const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let timedOut = false;
    let aborted = false;

    const killContainer = () => {
      spawnSync('docker', ['rm', '-f', containerName], { timeout: 10_000, stdio: 'ignore' });
      try {
        child.kill('SIGKILL');
      } catch {}
    };

    const onAbort = () => {
      aborted = true;
      logs.push('[MOTAWERI WORKER] Build container aborted (lease lost or shutdown requested).');
      killContainer();
    };

    if (abortSignal) {
      if (abortSignal.aborted) {
        onAbort();
        return resolve({ exitCode: 130, timedOut: false, aborted: true, logs });
      }
      abortSignal.addEventListener('abort', onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      logs.push(`[MOTAWERI WORKER] Build container timed out after ${timeoutSeconds}s — terminating.`);
      killContainer();
    }, Math.max(10, timeoutSeconds) * 1000);

    const cleanupListeners = () => {
      clearTimeout(timer);
      if (abortSignal) abortSignal.removeEventListener('abort', onAbort);
    };

    child.stdout?.on('data', pushLines);
    child.stderr?.on('data', pushLines);

    child.on('error', (err) => {
      cleanupListeners();
      logs.push(`[MOTAWERI WORKER] Docker spawn error: ${redactSecrets(err.message)}`);
      resolve({ exitCode: 1, timedOut, aborted, logs });
    });

    child.on('close', (code) => {
      cleanupListeners();
      spawnSync('docker', ['rm', '-f', containerName], { timeout: 5000, stdio: 'ignore' });
      resolve({ exitCode: timedOut ? 124 : aborted ? 130 : code ?? 1, timedOut, aborted, logs });
    });
  });
}
