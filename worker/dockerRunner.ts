import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { PlatformType, WorkerCapabilities } from '../src/server/types.ts';
import {
  sanitizeDepsNetworkMode,
  sanitizeDepsProxyUrl,
  validateAllowedDepsHosts,
  type WorkerConfig,
} from './config.ts';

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
  /** Optional allowlisted registry hosts for Stage 1 dependency prep only. */
  depsAllowedHosts?: string[];
  /** Optional internal egress-filtering proxy URL for Stage 1 dependency prep only. */
  depsProxyUrl?: string;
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
      /(GEMINI_API_KEY|LOCAL_AI_API_KEY|MOTAWERI_WORKER_TOKEN|MOTAWERI_BUILD_WORKER_TOKEN|SESSION_SECRET|SOURCE_TOKEN_SECRET|PASSWORD|DOCKER_HOST)\s*[:=]\s*[^\s"']+/gi,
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

const FORBIDDEN_MOUNT_PREFIXES = ['/etc', '/proc', '/sys', '/dev', '/boot', '/var/run', '/run', '/root'];

function assertSafeBindMountPath(label: string, rawPath: string): string {
  const resolved = path.resolve(rawPath);
  const canonical = fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved;
  if (canonical === '/' || canonical.toLowerCase().includes('docker.sock')) {
    throw new Error(`Unsafe Docker bind mount rejected for ${label}: ${canonical}`);
  }
  for (const prefix of FORBIDDEN_MOUNT_PREFIXES) {
    if (canonical === prefix || canonical.startsWith(prefix + path.sep)) {
      throw new Error(`Forbidden system path rejected for Docker bind mount ${label}: ${canonical}`);
    }
  }
  return canonical;
}

export interface DepUrlCheckResult {
  allowed: boolean;
  blockedUrls: string[];
}

/**
 * Inspects package/Gradle manifests before Stage 1 dependency preparation and blocks
 * direct dependency URLs (http/https/git+/ssh) whose host is outside the registry allowlist.
 */
export function validateWorkspaceDependencyUrls(
  workspaceDir: string,
  allowedHosts: string[]
): DepUrlCheckResult {
  const safeHostSet = new Set(validateAllowedDepsHosts(allowedHosts.join(',')));
  const blocked = new Set<string>();

  const checkUrl = (rawUrl: string) => {
    const cleaned = rawUrl.trim().replace(/^git\+/, '');
    if (/^(?:ssh|git|ftp|file|github|gitlab|bitbucket):/i.test(cleaned)) {
      blocked.add(rawUrl.trim().slice(0, 160));
      return;
    }
    try {
      const parsed = new URL(cleaned);
      if (parsed.protocol !== 'https:') {
        blocked.add(cleaned.slice(0, 160));
        return;
      }
      if (!safeHostSet.has(parsed.hostname.toLowerCase())) {
        blocked.add(cleaned.slice(0, 160));
      }
    } catch {
      blocked.add(cleaned.slice(0, 160));
    }
  };

  // 1. Check package.json dependency values strictly
  const pkgPath = path.join(workspaceDir, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as Record<string, any>;
      for (const section of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
        const deps = pkg?.[section];
        if (!deps || typeof deps !== 'object') continue;
        for (const spec of Object.values(deps)) {
          if (
            typeof spec === 'string' &&
            /^(?:https?:|git\+|(?:git|ssh|ftp|file|github|gitlab|bitbucket):)/i.test(spec.trim())
          ) {
            checkUrl(spec);
          }
        }
      }
    } catch {
      // Malformed JSON will fail naturally during npm ci/install
    }
  }

  // 2. Check package-lock.json resolved URLs (if lockfile is provided)
  const lockPath = path.join(workspaceDir, 'package-lock.json');
  if (fs.existsSync(lockPath)) {
    const lockText = fs.readFileSync(lockPath, 'utf8');
    const urlMatches = lockText.match(/"resolved"\s*:\s*"([^"]+)"/g) || [];
    for (const m of urlMatches) {
      const extracted = m.match(/"resolved"\s*:\s*"([^"]+)"/)?.[1];
      if (extracted) checkUrl(extracted);
    }
  }

  // 3. Check Gradle repository URLs
  for (const rel of [
    'settings.gradle.kts',
    'settings.gradle',
    'build.gradle.kts',
    'build.gradle',
    path.join('app', 'build.gradle.kts'),
    path.join('app', 'build.gradle'),
  ]) {
    const full = path.join(workspaceDir, rel);
    if (!fs.existsSync(full)) continue;
    const content = fs.readFileSync(full, 'utf8');
    const repoUrls = content.match(/(?:https?|ftp):\/\/[^\s"'`)]+/gi) || [];
    for (const u of repoUrls) {
      // Ignore standard XML schema URLs in comments or docs
      if (/^https?:\/\/(?:www\.)?w3\.org\b|^https?:\/\/schemas\.android\.com\b/i.test(u)) continue;
      checkUrl(u);
    }
  }

  return {
    allowed: blocked.size === 0,
    blockedUrls: Array.from(blocked),
  };
}

/**
 * Pure builder for hardened two-stage Docker run arguments:
 * - phase === 'deps': restricted network ONLY ('motaweri-deps' / 'motaweri-*', 'none', or explicit 'bridge'),
 *   rejects 'host'/'container:*', blocks internal/metadata hosts via --add-host, writable /deps-cache ONLY.
 * - phase === 'build': ALWAYS enforces '--network none' with /deps-cache mounted read-only!
 * - Both stages enforce: non-root (1000:1000), --cap-drop=ALL, --security-opt=no-new-privileges,
 *   --read-only rootfs, bounded tmpfs, CPU/memory/swap/PID limits, NO Docker socket, NO DOCKER_HOST, NO secrets.
 */
export function buildDockerRunArgs(spec: DockerRunSpec): string[] {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,100}$/.test(spec.containerName)) {
    throw new Error(`Invalid Docker container name rejected: ${spec.containerName}`);
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,200}$/.test(spec.image)) {
    throw new Error(`Invalid Docker image name rejected: ${spec.image}`);
  }

  const resolvedWs = assertSafeBindMountPath('workspaceDir', spec.workspaceDir);
  const resolvedOut = assertSafeBindMountPath('outDir', spec.outDir);

  // Build stage is strictly offline; deps stage allows only validated restricted networks (never 'host'/'container:*')
  const safeNetwork =
    spec.phase === 'deps' ? sanitizeDepsNetworkMode(spec.networkMode) : 'none';

  const args: string[] = [
    'run',
    '--rm',
    '--name',
    spec.containerName,
    '--label',
    'motaweri.managed=true',
    '--label',
    `motaweri.stage=${spec.phase}`,
    '--user',
    '1000:1000',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--read-only',
    '--tmpfs',
    '/tmp:rw,nosuid,noexec,size=1g',
    '--tmpfs',
    '/home/builder:rw,nosuid,size=1g,uid=1000,gid=1000,mode=0700',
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

  // Block cloud metadata and internal orchestration control-plane hosts inside Stage 1 dependency prep
  if (spec.phase === 'deps' && safeNetwork !== 'none') {
    const blockedHosts = [
      'metadata.google.internal',
      'instance-data',
      'motaweri-server',
      'docker-socket-proxy',
    ];
    for (const h of blockedHosts) {
      args.push('--add-host', `${h}:127.0.0.1`);
    }
    const allowedHosts = validateAllowedDepsHosts(spec.depsAllowedHosts?.join(','));
    args.push('--env', `MOTAWERI_DEPS_ALLOWED_HOSTS=${allowedHosts.join(',')}`);
    const safeProxy = sanitizeDepsProxyUrl(spec.depsProxyUrl);
    if (safeProxy) {
      args.push(
        '--env', `HTTP_PROXY=${safeProxy}`,
        '--env', `HTTPS_PROXY=${safeProxy}`,
        '--env', `http_proxy=${safeProxy}`,
        '--env', `https_proxy=${safeProxy}`,
        '--env', `npm_config_proxy=${safeProxy}`,
        '--env', `npm_config_https_proxy=${safeProxy}`,
        '--env', 'npm_config_strict_ssl=true',
        '--env', 'NO_PROXY=localhost,127.0.0.1'
      );
    }
  }

  if (spec.depsCacheDir) {
    const resolvedCache = assertSafeBindMountPath('depsCacheDir', spec.depsCacheDir);
    const cacheMode = spec.phase === 'deps' ? 'rw' : 'ro';
    args.push('--volume', `${resolvedCache}:/deps-cache:${cacheMode}`);
  }

  args.push('--workdir', '/workspace');

  // Allow only explicitly whitelisted non-secret build variables (never DOCKER_HOST or API keys)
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
  const logs: string[] = [];
  const pushText = (value: string) => {
    for (const line of String(value || '').split(/\r?\n/)) {
      const trimmed = redactSecrets(line.trim());
      if (trimmed) {
        logs.push(trimmed.slice(0, 800));
        if (logs.length > 400) logs.shift();
      }
    }
  };
  const runSync = (commandArgs: string[], label: string) => {
    const result = spawnSync('docker', commandArgs, {
      encoding: 'utf8',
      timeout: 30_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    if (result.error || result.status !== 0) {
      pushText(result.stderr || result.error?.message || `docker ${label} failed (exit ${result.status})`);
      return false;
    }
    pushText(result.stdout || '');
    return true;
  };

  // Avoid `docker run`'s attach-before-start handshake through the HTTP policy proxy.
  // Create and start explicitly, then wait and fetch logs through separately authorized API calls.
  const createArgs = [...args];
  if (createArgs[0] !== 'run') {
    pushText('Invalid Docker invocation: expected docker run arguments.');
    return { exitCode: 1, timedOut: false, aborted: false, logs };
  }
  createArgs[0] = 'create';
  const rmIndex = createArgs.indexOf('--rm');
  if (rmIndex >= 0) createArgs.splice(rmIndex, 1);

  if (abortSignal?.aborted) {
    return { exitCode: 130, timedOut: false, aborted: true, logs };
  }
  const created = spawnSync('docker', createArgs, {
    encoding: 'utf8',
    timeout: 30_000,
    maxBuffer: 1024 * 1024,
  });
  if (created.error || created.status !== 0 || !created.stdout?.trim()) {
    pushText(created.stderr || created.error?.message || 'docker create failed without returning a container ID');
    return { exitCode: 1, timedOut: false, aborted: false, logs };
  }
  const containerId = created.stdout.trim().split(/\s+/).pop() || containerName;
  pushText(`[MOTAWERI WORKER] Created build container ${containerId.slice(0, 12)}; starting explicitly.`);

  const removeContainer = () => {
    spawnSync('docker', ['rm', '-f', containerId], { timeout: 10_000, stdio: 'ignore' });
  };
  const onAbort = () => {
    spawnSync('docker', ['kill', containerId], { timeout: 10_000, stdio: 'ignore' });
  };
  if (abortSignal) abortSignal.addEventListener('abort', onAbort, { once: true });

  if (!runSync(['start', containerId], 'start')) {
    if (abortSignal) abortSignal.removeEventListener('abort', onAbort);
    removeContainer();
    return { exitCode: 1, timedOut: false, aborted: false, logs };
  }

  let timedOut = false;
  let aborted = false;
  const waitChild = spawn('docker', ['wait', containerId], { stdio: ['ignore', 'pipe', 'pipe'] });
  let waitOutput = '';
  waitChild.stdout?.on('data', (chunk: Buffer) => { waitOutput += chunk.toString('utf8'); });
  waitChild.stderr?.on('data', pushText);

  const outcome = await new Promise<{ code: number | null; error?: Error }>((resolve) => {
    const timer = setTimeout(() => {
      timedOut = true;
      pushText(`[MOTAWERI WORKER] Build container timed out after ${timeoutSeconds}s — terminating.`);
      spawnSync('docker', ['kill', containerId], { timeout: 10_000, stdio: 'ignore' });
      waitChild.kill('SIGKILL');
      resolve({ code: 124 });
    }, Math.max(10, timeoutSeconds) * 1000);
    const abortHandler = () => {
      aborted = true;
      pushText('[MOTAWERI WORKER] Build container aborted (lease lost or shutdown requested).');
      spawnSync('docker', ['kill', containerId], { timeout: 10_000, stdio: 'ignore' });
      waitChild.kill('SIGKILL');
      clearTimeout(timer);
      resolve({ code: 130 });
    };
    abortSignal?.addEventListener('abort', abortHandler, { once: true });
    waitChild.once('error', (error) => {
      clearTimeout(timer);
      abortSignal?.removeEventListener('abort', abortHandler);
      resolve({ code: 1, error });
    });
    waitChild.once('close', (code) => {
      clearTimeout(timer);
      abortSignal?.removeEventListener('abort', abortHandler);
      resolve({ code });
    });
  });

  if (abortSignal) abortSignal.removeEventListener('abort', onAbort);
  if (outcome.error) pushText(outcome.error.message);
  const logsResult = spawnSync('docker', ['logs', containerId], {
    encoding: 'utf8',
    timeout: 20_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  pushText(logsResult.stdout || '');
  pushText(logsResult.stderr || '');
  const parsedExit = Number(waitOutput.trim().split(/\s+/).pop());
  removeContainer();

  return {
    exitCode: timedOut ? 124 : aborted ? 130 : Number.isFinite(parsedExit) ? parsedExit : outcome.code ?? 1,
    timedOut,
    aborted,
    logs,
  };
}
