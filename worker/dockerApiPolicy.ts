import fs from 'fs';
import http from 'http';
import net from 'net';
import path from 'path';
import { sanitizeDepsNetworkMode } from './config.ts';

export interface DockerApiPolicyConfig {
  allowedImages: string[];
  allowedWorkerDir: string;
  allowedDepsNetwork: string;
  maxMemoryBytes?: number;
  maxNanoCpus?: number;
  maxPidsLimit?: number;
}

export interface DockerApiDecision {
  allowed: boolean;
  statusCode: number;
  reason: string;
}

const FORBIDDEN_SYSTEM_PREFIXES = ['/etc', '/proc', '/sys', '/dev', '/boot', '/var/run', '/run', '/root'];
const FORBIDDEN_ENV_KEYS = new Set([
  'DOCKER_HOST',
  'SESSION_SECRET',
  'SOURCE_TOKEN_SECRET',
  'GEMINI_API_KEY',
  'LOCAL_AI_API_KEY',
  'MOTAWERI_WORKER_TOKEN',
  'MOTAWERI_BUILD_WORKER_TOKEN',
  'OWNER_ACCESS_CODE',
]);

function stripApiVersion(rawPath: string): string {
  const pathOnly = rawPath.split('?')[0];
  return pathOnly.replace(/^\/v\d+\.\d+(?=\/|$)/, '');
}

function isSafeHostMountPath(rawSource: string, allowedWorkerDir: string): boolean {
  if (!rawSource || typeof rawSource !== 'string') return false;
  if (rawSource.includes('\0') || rawSource.toLowerCase().includes('docker.sock')) return false;
  const resolvedBase = path.resolve(allowedWorkerDir);
  const canonicalBase = fs.existsSync(resolvedBase) ? fs.realpathSync(resolvedBase) : resolvedBase;
  const resolved = path.resolve(rawSource);
  const canonical = fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved;

  if (canonical === '/' || canonical.toLowerCase().includes('docker.sock')) return false;
  for (const prefix of FORBIDDEN_SYSTEM_PREFIXES) {
    if (canonical === prefix || canonical.startsWith(prefix + path.sep)) return false;
  }
  return canonical.startsWith(canonicalBase + path.sep);
}

/**
 * Inspects a POST /containers/create JSON payload and enforces strict non-root,
 * unprivileged, bounded, read-only container isolation matching MOTAWERI's worker contract.
 */
export function validateContainerCreatePayload(
  payload: Record<string, any>,
  policy: DockerApiPolicyConfig
): DockerApiDecision {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { allowed: false, statusCode: 400, reason: 'Invalid JSON container create payload' };
  }

  const image = String(payload.Image || '').trim();
  if (!policy.allowedImages.includes(image)) {
    return { allowed: false, statusCode: 403, reason: `Image not in allowlist: ${image || '(empty)'}` };
  }

  const user = String(payload.User || '').trim();
  if (user !== '1000:1000') {
    return { allowed: false, statusCode: 403, reason: `Container must run as 1000:1000 (got "${user || 'empty'}")` };
  }

  const labels = (payload.Labels && typeof payload.Labels === 'object' ? payload.Labels : {}) as Record<string, string>;
  if (String(labels['motaweri.managed'] || '') !== 'true') {
    return { allowed: false, statusCode: 403, reason: 'Container must include label motaweri.managed=true' };
  }
  const stage = String(labels['motaweri.stage'] || '');
  if (stage !== 'deps' && stage !== 'build') {
    return { allowed: false, statusCode: 403, reason: `Missing or invalid motaweri.stage label: "${stage}"` };
  }

  // Block secrets & control-plane env vars from entering any build container
  if (Array.isArray(payload.Env)) {
    for (const entry of payload.Env) {
      if (typeof entry !== 'string') continue;
      const eq = entry.indexOf('=');
      const key = (eq === -1 ? entry : entry.slice(0, eq)).trim().toUpperCase();
      if (FORBIDDEN_ENV_KEYS.has(key)) {
        return { allowed: false, statusCode: 403, reason: `Forbidden env var rejected: ${key}` };
      }
    }
  }

  const hc = payload.HostConfig;
  if (!hc || typeof hc !== 'object') {
    return { allowed: false, statusCode: 403, reason: 'HostConfig is required' };
  }

  if (hc.Privileged === true) {
    return { allowed: false, statusCode: 403, reason: 'Privileged containers are forbidden' };
  }
  if (hc.ReadonlyRootfs !== true) {
    return { allowed: false, statusCode: 403, reason: 'ReadonlyRootfs must be true' };
  }

  const capDrop: string[] = Array.isArray(hc.CapDrop) ? hc.CapDrop.map((c: unknown) => String(c).toUpperCase()) : [];
  if (!capDrop.includes('ALL')) {
    return { allowed: false, statusCode: 403, reason: 'HostConfig.CapDrop must include ALL' };
  }
  if (Array.isArray(hc.CapAdd) && hc.CapAdd.length > 0) {
    return { allowed: false, statusCode: 403, reason: 'HostConfig.CapAdd is forbidden' };
  }

  const secOpt: string[] = Array.isArray(hc.SecurityOpt)
    ? hc.SecurityOpt.map((s: unknown) => String(s).toLowerCase())
    : [];
  if (!secOpt.some((s) => s === 'no-new-privileges' || s === 'no-new-privileges:true')) {
    return { allowed: false, statusCode: 403, reason: 'SecurityOpt no-new-privileges is required' };
  }
  if (secOpt.some((s) => s.includes('unconfined') || s.includes('label=disable'))) {
    return { allowed: false, statusCode: 403, reason: 'Weakened SecurityOpt (unconfined/label=disable) is forbidden' };
  }

  const netMode = String(hc.NetworkMode || '').trim();
  const safeDepsNet = sanitizeDepsNetworkMode(policy.allowedDepsNetwork);
  const netAllowed = netMode === 'none' || (stage === 'deps' && safeDepsNet !== 'none' && netMode === safeDepsNet);
  if (!netAllowed) {
    return {
      allowed: false,
      statusCode: 403,
      reason: `NetworkMode "${netMode}" is forbidden for stage "${stage}"`,
    };
  }

  // Prevent attaching additional networks via NetworkingConfig.EndpointsConfig
  const endpoints = payload?.NetworkingConfig?.EndpointsConfig;
  if (endpoints && typeof endpoints === 'object') {
    for (const netKey of Object.keys(endpoints)) {
      const allowedEndpoint = stage === 'deps' && safeDepsNet !== 'none' && netKey === safeDepsNet;
      if (!allowedEndpoint) {
        return {
          allowed: false,
          statusCode: 403,
          reason: `NetworkingConfig endpoint "${netKey}" is forbidden for stage "${stage}"`,
        };
      }
    }
  }

  for (const field of ['PidMode', 'IpcMode', 'UsernsMode', 'UTSMode', 'CgroupnsMode'] as const) {
    const val = String(hc[field] || '').trim();
    if (val && val !== 'private') {
      return { allowed: false, statusCode: 403, reason: `HostConfig.${field}="${val}" is forbidden` };
    }
  }

  if (Array.isArray(hc.Devices) && hc.Devices.length > 0) {
    return { allowed: false, statusCode: 403, reason: 'Host device passthrough is forbidden' };
  }
  if (Array.isArray(hc.DeviceCgroupRules) && hc.DeviceCgroupRules.length > 0) {
    return { allowed: false, statusCode: 403, reason: 'DeviceCgroupRules are forbidden' };
  }
  if (Array.isArray(hc.VolumesFrom) && hc.VolumesFrom.length > 0) {
    return { allowed: false, statusCode: 403, reason: 'VolumesFrom is forbidden' };
  }
  if (Array.isArray(hc.Links) && hc.Links.length > 0) {
    return { allowed: false, statusCode: 403, reason: 'HostConfig.Links is forbidden' };
  }
  if (typeof hc.CgroupParent === 'string' && hc.CgroupParent.trim()) {
    return { allowed: false, statusCode: 403, reason: 'HostConfig.CgroupParent override is forbidden' };
  }
  if (hc.Sysctls && typeof hc.Sysctls === 'object' && Object.keys(hc.Sysctls).length > 0) {
    return { allowed: false, statusCode: 403, reason: 'HostConfig.Sysctls override is forbidden' };
  }
  if (Array.isArray(hc.ExtraHosts)) {
    for (const eh of hc.ExtraHosts) {
      if (typeof eh !== 'string' || !eh.endsWith(':127.0.0.1')) {
        return { allowed: false, statusCode: 403, reason: `Unsafe ExtraHosts entry rejected: ${String(eh)}` };
      }
    }
  }
  if (hc.Tmpfs && typeof hc.Tmpfs === 'object') {
    for (const tgt of Object.keys(hc.Tmpfs)) {
      if (tgt !== '/tmp' && tgt !== '/home/builder') {
        return { allowed: false, statusCode: 403, reason: `Tmpfs mount target not allowed: ${tgt}` };
      }
    }
  }

  // Validate bind mounts stay strictly inside allowedWorkerDir
  if (Array.isArray(hc.Binds)) {
    for (const bind of hc.Binds) {
      if (typeof bind !== 'string') {
        return { allowed: false, statusCode: 403, reason: 'Invalid bind mount entry' };
      }
      const parts = bind.split(':');
      const source = parts[0] || '';
      if (!isSafeHostMountPath(source, policy.allowedWorkerDir)) {
        return { allowed: false, statusCode: 403, reason: `Unsafe bind mount source rejected: ${source}` };
      }
      // Stage 2 build containers must mount /deps-cache (and any subpath) strictly read-only
      const rawTarget = parts[1] || '';
      const target = rawTarget ? path.posix.normalize(rawTarget) : '';
      const modeOpts = (parts[2] || '').split(',').filter(Boolean);
      if (
        stage === 'build' &&
        (target === '/deps-cache' || target.startsWith('/deps-cache/')) &&
        !modeOpts.includes('ro')
      ) {
        return { allowed: false, statusCode: 403, reason: 'Build stage must mount /deps-cache read-only' };
      }
      if (stage === 'build' && (target === '/deps-cache' || target.startsWith('/deps-cache/')) && modeOpts.includes('rw')) {
        return { allowed: false, statusCode: 403, reason: 'Build stage must not mount /deps-cache read-write' };
      }
    }
  }
  if (Array.isArray(hc.Mounts)) {
    for (const m of hc.Mounts) {
      if (!m || typeof m !== 'object') continue;
      if (m.Type === 'bind') {
        if (!isSafeHostMountPath(String(m.Source || ''), policy.allowedWorkerDir)) {
          return { allowed: false, statusCode: 403, reason: `Unsafe mount source rejected: ${String(m.Source || '')}` };
        }
        const target = path.posix.normalize(String(m.Target || ''));
        if (stage === 'build' && (target === '/deps-cache' || target.startsWith('/deps-cache/')) && m.ReadOnly !== true) {
          return { allowed: false, statusCode: 403, reason: 'Build stage must mount /deps-cache read-only' };
        }
      } else if (m.Type === 'tmpfs') {
        const tgt = String(m.Target || '');
        if (tgt !== '/tmp' && tgt !== '/home/builder') {
          return { allowed: false, statusCode: 403, reason: `Tmpfs mount target not allowed: ${tgt}` };
        }
      } else {
        return { allowed: false, statusCode: 403, reason: `Mount type "${String(m.Type || '')}" is forbidden` };
      }
    }
  }

  // Enforce bounded CPU, memory, and PID limits
  const maxMem = policy.maxMemoryBytes ?? 8 * 1024 * 1024 * 1024;
  const maxCpu = policy.maxNanoCpus ?? 4 * 1e9;
  const maxPids = policy.maxPidsLimit ?? 512;

  const mem = Number(hc.Memory || 0);
  if (!Number.isFinite(mem) || mem <= 0 || mem > maxMem) {
    return { allowed: false, statusCode: 403, reason: `HostConfig.Memory must be between 1 and ${maxMem} bytes` };
  }
  const nanoCpus = Number(hc.NanoCpus || 0);
  if (!Number.isFinite(nanoCpus) || nanoCpus <= 0 || nanoCpus > maxCpu) {
    return { allowed: false, statusCode: 403, reason: `HostConfig.NanoCpus must be between 1 and ${maxCpu}` };
  }
  const pids = Number(hc.PidsLimit || 0);
  if (!Number.isFinite(pids) || pids <= 0 || pids > maxPids) {
    return { allowed: false, statusCode: 403, reason: `HostConfig.PidsLimit must be between 1 and ${maxPids}` };
  }

  return { allowed: true, statusCode: 200, reason: 'Approved container create payload' };
}

/**
 * Evaluates a Docker Engine API HTTP request against MOTAWERI's least-privilege worker policy.
 * Explicitly blocks POST/DELETE/PUT /images/*, /exec, /volumes, /networks, /swarm, /secrets, /build, /commit, /system.
 */
export function validateDockerApiRequest(
  method: string,
  rawUrl: string,
  rawBody: Buffer | string | undefined,
  policy: DockerApiPolicyConfig
): DockerApiDecision {
  const m = String(method || '').toUpperCase();
  const decodedCheck = String(rawUrl || '');
  if (/%2e%2e|\.\.|\/\//i.test(decodedCheck)) {
    return { allowed: false, statusCode: 403, reason: 'Path traversal or double slash rejected' };
  }
  const p = stripApiVersion(decodedCheck);

  // Health & capability endpoints
  if ((m === 'GET' || m === 'HEAD') && p === '/_ping') {
    return { allowed: true, statusCode: 200, reason: 'Ping allowed' };
  }
  if (m === 'GET' && (p === '/version' || p === '/info')) {
    return { allowed: true, statusCode: 200, reason: 'Read-only daemon info allowed' };
  }

  // Read-only image inspect ONLY for allowlisted builder images (POST/DELETE/PUT /images/* DENIED!)
  if (m === 'GET' && /^\/images\/([^/]+)\/json$/.test(p)) {
    const match = p.match(/^\/images\/([^/]+)\/json$/);
    let requestedImg = '';
    try {
      requestedImg = match ? decodeURIComponent(match[1]) : '';
    } catch {
      return { allowed: false, statusCode: 400, reason: 'Malformed URL encoding in image inspect path' };
    }
    if (!policy.allowedImages.includes(requestedImg)) {
      return { allowed: false, statusCode: 403, reason: `Image inspect denied outside allowlist: ${requestedImg}` };
    }
    return { allowed: true, statusCode: 200, reason: 'Read-only image inspect allowed' };
  }

  // Explicitly deny all image mutations (POST /images/create, DELETE /images/*, tag, push, load, etc.)
  if (p === '/images' || p.startsWith('/images/')) {
    return { allowed: false, statusCode: 403, reason: `Docker Images mutation/listing denied (${m} ${p})` };
  }

  // Container create with strict JSON body inspection
  if (m === 'POST' && p === '/containers/create') {
    let parsed: Record<string, any>;
    try {
      const text = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody || '');
      parsed = JSON.parse(text);
    } catch {
      return { allowed: false, statusCode: 400, reason: 'Invalid JSON body on POST /containers/create' };
    }
    return validateContainerCreatePayload(parsed, policy);
  }

  // Scoped container lifecycle endpoints required by `docker run --rm` and timeout cleanup
  const safeContainerId = '[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}';
  if (m === 'GET' && new RegExp(`^/containers/${safeContainerId}/json$`).test(p)) {
    return { allowed: true, statusCode: 200, reason: 'Container inspect allowed' };
  }
  if (m === 'GET' && new RegExp(`^/containers/${safeContainerId}/logs$`).test(p)) {
    return { allowed: true, statusCode: 200, reason: 'Container logs read allowed' };
  }
  if (m === 'POST' && new RegExp(`^/containers/${safeContainerId}/(start|stop|kill|wait|attach)$`).test(p)) {
    return { allowed: true, statusCode: 200, reason: 'Container lifecycle action allowed' };
  }
  if (m === 'DELETE' && new RegExp(`^/containers/${safeContainerId}$`).test(p)) {
    return { allowed: true, statusCode: 200, reason: 'Container removal allowed' };
  }

  // Default deny everything else (/exec, /volumes, /networks, /swarm, /secrets, /configs, /build, /commit, /system, etc.)
  return { allowed: false, statusCode: 403, reason: `Docker API endpoint denied by policy: ${m} ${p}` };
}

export interface DockerApiPolicyProxyOptions extends DockerApiPolicyConfig {
  upstreamHost: string;
  upstreamPort: number;
  maxBodyBytes?: number;
  onDecision?: (decision: { allowed: boolean; method: string; path: string; reason: string }) => void;
}

/**
 * Payload-validating HTTP reverse proxy sitting between motaweri-worker and docker-socket-proxy.
 * Blocks unauthorized endpoints (e.g. POST /images/create, DELETE /images/*, /exec, /volumes)
 * AND inspects every POST /containers/create JSON body before forwarding.
 */
export function createDockerApiPolicyProxy(options: DockerApiPolicyProxyOptions): http.Server {
  const maxBodyBytes = options.maxBodyBytes ?? 2 * 1024 * 1024;

  const sendDenied = (res: http.ServerResponse, statusCode: number, reason: string) => {
    const body = JSON.stringify({ message: `MOTAWERI Docker policy denied: ${reason}` });
    res.writeHead(statusCode, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  };

  const server = http.createServer((req, res) => {
    const method = String(req.method || 'GET').toUpperCase();
    const rawUrl = String(req.url || '/');
    const stripped = stripApiVersion(rawUrl);

    // Only buffer JSON bodies on POST /containers/create; reject oversized payloads immediately
    const needsBodyInspection = method === 'POST' && stripped === '/containers/create';
    if (!needsBodyInspection) {
      const decision = validateDockerApiRequest(method, rawUrl, undefined, options);
      options.onDecision?.({ allowed: decision.allowed, method, path: stripped, reason: decision.reason });
      if (!decision.allowed) {
        sendDenied(res, decision.statusCode, decision.reason);
        return;
      }
      const proxyReq = http.request(
        {
          hostname: options.upstreamHost,
          port: options.upstreamPort,
          path: rawUrl,
          method,
          headers: { ...req.headers, host: `${options.upstreamHost}:${options.upstreamPort}` },
        },
        (proxyRes) => {
          res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
          proxyRes.pipe(res);
        }
      );
      proxyReq.on('error', (err) => {
        if (!res.headersSent) sendDenied(res, 502, `Upstream proxy error: ${err.message}`);
      });
      req.pipe(proxyReq);
      return;
    }

    const chunks: Buffer[] = [];
    let total = 0;
    let aborted = false;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBodyBytes) {
        aborted = true;
        sendDenied(res, 413, 'Container create payload exceeds maximum allowed size');
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (aborted) return;
      const body = Buffer.concat(chunks);
      const decision = validateDockerApiRequest(method, rawUrl, body, options);
      options.onDecision?.({ allowed: decision.allowed, method, path: stripped, reason: decision.reason });
      if (!decision.allowed) {
        sendDenied(res, decision.statusCode, decision.reason);
        return;
      }
      const headers = { ...req.headers, host: `${options.upstreamHost}:${options.upstreamPort}`, 'content-length': String(body.length) };
      delete (headers as Record<string, unknown>)['transfer-encoding'];
      const proxyReq = http.request(
        {
          hostname: options.upstreamHost,
          port: options.upstreamPort,
          path: rawUrl,
          method,
          headers,
        },
        (proxyRes) => {
          res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
          proxyRes.pipe(res);
        }
      );
      proxyReq.on('error', (err) => {
        if (!res.headersSent) sendDenied(res, 502, `Upstream proxy error: ${err.message}`);
      });
      proxyReq.end(body);
    });
  });

  // Pass through TCP-upgraded stream hijacks ONLY for approved POST /containers/{id}/attach
  server.on('upgrade', (req, clientSocket: net.Socket, head: Buffer) => {
    const method = String(req.method || '').toUpperCase();
    const rawUrl = String(req.url || '/');
    const stripped = stripApiVersion(rawUrl);
    const decision = validateDockerApiRequest(method, rawUrl, undefined, options);
    options.onDecision?.({ allowed: decision.allowed, method, path: stripped, reason: decision.reason });
    if (!decision.allowed || !/\/attach$/.test(stripped)) {
      clientSocket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      clientSocket.destroy();
      return;
    }

    const upstream = net.connect(options.upstreamPort, options.upstreamHost, () => {
      const headerLines = [`${method} ${rawUrl} HTTP/1.1`];
      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined) continue;
        if (k.toLowerCase() === 'host') {
          headerLines.push(`Host: ${options.upstreamHost}:${options.upstreamPort}`);
        } else if (Array.isArray(v)) {
          for (const item of v) headerLines.push(`${k}: ${item}`);
        } else {
          headerLines.push(`${k}: ${v}`);
        }
      }
      upstream.write(headerLines.join('\r\n') + '\r\n\r\n');
      if (head && head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    const teardown = () => {
      if (!upstream.destroyed) upstream.destroy();
      if (!clientSocket.destroyed) clientSocket.destroy();
    };
    upstream.once('error', teardown);
    clientSocket.once('error', teardown);
    upstream.once('close', teardown);
    clientSocket.once('close', teardown);
  });

  return server;
}

const isDirectEntry =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);

if (isDirectEntry) {
  const listenPort = Number(process.env.MOTAWERI_DOCKER_POLICY_PORT || 2375);
  const listenHost = process.env.MOTAWERI_DOCKER_POLICY_HOST || '0.0.0.0';
  const upstreamUrl = new URL(process.env.MOTAWERI_DOCKER_UPSTREAM_URL || 'http://docker-socket-proxy:2375');
  const allowedImages = (
    process.env.MOTAWERI_ALLOWED_BUILDER_IMAGES ||
    'motaweri-builder-website:latest,motaweri-builder-android:latest'
  )
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const allowedWorkerDir = path.resolve(process.env.MOTAWERI_WORKER_DIR || '/var/lib/motaweri-worker');
  const allowedDepsNetwork = sanitizeDepsNetworkMode(process.env.MOTAWERI_DOCKER_DEPS_NETWORK);

  const server = createDockerApiPolicyProxy({
    upstreamHost: upstreamUrl.hostname,
    upstreamPort: Number(upstreamUrl.port || 2375),
    allowedImages,
    allowedWorkerDir,
    allowedDepsNetwork,
    onDecision: (d) => {
      const verdict = d.allowed ? 'ALLOW' : 'DENY';
      console.log(`[docker-policy] ${new Date().toISOString()} ${verdict} ${d.method} ${d.path} reason=${d.reason}`);
    },
  });
  server.listen(listenPort, listenHost, () => {
    console.log(
      `[docker-policy] Listening on ${listenHost}:${listenPort} upstream=${upstreamUrl.hostname}:${upstreamUrl.port || 2375} images=${allowedImages.join(',')}`
    );
  });
  const shutdown = () => {
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
