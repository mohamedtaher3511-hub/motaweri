import dns from 'dns';
import http from 'http';
import net from 'net';
import path from 'path';
import { validateAllowedDepsHosts } from './config.ts';

export type DnsLookupResult = Array<{ address: string; family: number }>;
export type DnsLookupFn = (hostname: string) => Promise<DnsLookupResult>;

export interface EgressProxyOptions {
  allowedHosts: string[];
  dnsLookup?: DnsLookupFn;
  upstreamPort?: number;
  connectTimeoutMs?: number;
  idleTimeoutMs?: number;
  maxConcurrentTunnels?: number;
  /** Optional hook for structured audit logging (never logs secrets). */
  onDecision?: (decision: { allowed: boolean; target: string; reason: string; pinnedIp?: string }) => void;
}

function parseIpv4Octets(ip: string): number[] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    // Reject leading zeros (octal ambiguity)
    if (p.length > 1 && p.startsWith('0')) return null;
    const n = Number(p);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums;
}

function isDisallowedIpv4(o: number[]): boolean {
  const [a, b, c] = o;
  if (a === 0) return true; // 0.0.0.0/8 ("this host")
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0.0/24, TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return false;
}

function expandIpv6(rawIp: string): number[] | null {
  const ip = rawIp.split('%')[0].toLowerCase();
  if (!ip.includes(':')) return null;

  // Handle trailing dotted IPv4 segment (e.g. ::ffff:169.254.169.254)
  let normalized = ip;
  const lastColon = ip.lastIndexOf(':');
  const tail = ip.slice(lastColon + 1);
  if (tail.includes('.')) {
    const octets = parseIpv4Octets(tail);
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    normalized = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const doubleParts = normalized.split('::');
  if (doubleParts.length > 2) return null;
  const left = doubleParts[0] ? doubleParts[0].split(':').filter(Boolean) : [];
  const right = doubleParts.length === 2 && doubleParts[1] ? doubleParts[1].split(':').filter(Boolean) : [];

  if (doubleParts.length === 1 && left.length !== 8) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 0) return null;

  const groups = doubleParts.length === 2
    ? [...left, ...Array<string>(missing).fill('0'), ...right]
    : left;
  if (groups.length !== 8) return null;

  const vals: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    vals.push(parseInt(g, 16));
  }
  return vals;
}

/**
 * Returns true if the given IPv4/IPv6 address is loopback, private, link-local,
 * cloud metadata, CGNAT, multicast, reserved, or unparseable (fail-closed).
 */
export function isDisallowedIpAddress(rawIp: string): boolean {
  const cleaned = String(rawIp || '').trim().replace(/^\[|\]$/g, '');
  if (!cleaned) return true;

  const v4 = parseIpv4Octets(cleaned);
  if (v4) return isDisallowedIpv4(v4);

  const v6 = expandIpv6(cleaned);
  if (!v6) return true; // Fail closed on unparseable addresses

  const [g0, g1, g2, g3, g4, g5, g6, g7] = v6;
  const isAllZeroPrefix = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;

  // Unspecified (::) and loopback (::1)
  if (isAllZeroPrefix && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) return true;

  // IPv4-mapped (::ffff:0:0/96) and IPv4-compatible (::/96) -> inspect embedded IPv4
  if (isAllZeroPrefix && (g5 === 0xffff || g5 === 0)) {
    const octets = [(g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff];
    return isDisallowedIpv4(octets);
  }

  // NAT64 well-known prefix (64:ff9b::/96) -> inspect embedded IPv4
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    const octets = [(g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff];
    return isDisallowedIpv4(octets);
  }

  // Discard-only prefix (100::/64)
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;
  // Documentation prefix (2001:db8::/32)
  if (g0 === 0x2001 && g1 === 0x0db8) return true;
  // Unique local addresses (fc00::/7)
  if ((g0 & 0xfe00) === 0xfc00) return true;
  // Link-local (fe80::/10)
  if ((g0 & 0xffc0) === 0xfe80) return true;
  // Multicast (ff00::/8)
  if ((g0 & 0xff00) === 0xff00) return true;

  return false;
}

/**
 * Checks whether a hostname strictly matches the allowlist (exact match, no wildcards,
 * no raw IP literals, no trailing dot tricks, no internal/localhost names).
 */
export function isHostStrictlyAllowed(rawHost: string, allowedHosts: Set<string>): boolean {
  const host = String(rawHost || '').trim().toLowerCase();
  if (!host || host.length > 253) return false;
  if (host.endsWith('.') || host.includes('*') || host.includes('@') || host.includes('/') || host.includes('\\')) {
    return false;
  }
  if (net.isIP(host) !== 0 || host.startsWith('[')) return false;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return false;
  }
  return allowedHosts.has(host);
}

const defaultDnsLookup: DnsLookupFn = async (hostname: string) => {
  const results = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  return results.map((r) => ({ address: r.address, family: r.family }));
};

/**
 * Resolves a hostname once, validates EVERY resolved address against private/metadata ranges,
 * and returns a pinned public IP to connect to (prevents DNS rebinding / TOCTOU).
 */
export async function resolveAndPinAllowedHost(
  rawHost: string,
  allowedHosts: Set<string>,
  dnsLookup: DnsLookupFn = defaultDnsLookup
): Promise<{ ok: true; pinnedIp: string; family: number } | { ok: false; reason: string }> {
  if (!isHostStrictlyAllowed(rawHost, allowedHosts)) {
    return { ok: false, reason: `Host not in allowlist: ${rawHost}` };
  }
  const host = rawHost.trim().toLowerCase();
  let resolved: DnsLookupResult;
  try {
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(() => reject(Object.assign(new Error('DNS timeout'), { code: 'ETIMEOUT' })), 5000);
      timeoutHandle.unref?.();
    });
    try {
      resolved = await Promise.race([dnsLookup(host), timeoutPromise]);
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }
  } catch (err: any) {
    return { ok: false, reason: `DNS resolution failed for ${host}: ${err?.code || 'ERROR'}` };
  }
  if (!Array.isArray(resolved) || resolved.length === 0) {
    return { ok: false, reason: `DNS returned no records for ${host}` };
  }
  // Reject if ANY record points to a private/loopback/metadata/reserved IP (blocks dual-record rebinding)
  for (const entry of resolved) {
    if (isDisallowedIpAddress(entry.address)) {
      return { ok: false, reason: `Blocked disallowed resolved IP (${entry.address}) for ${host}` };
    }
  }
  const chosen = resolved[0];
  return { ok: true, pinnedIp: chosen.address, family: chosen.family || (chosen.address.includes(':') ? 6 : 4) };
}

/**
 * Validates an HTTP redirect target URL against HTTPS-only, allowlist, and DNS pinning rules.
 */
export async function validateRedirectTarget(
  rawUrl: string,
  allowedHosts: Set<string>,
  dnsLookup: DnsLookupFn = defaultDnsLookup
): Promise<{ ok: true; url: string; pinnedIp: string } | { ok: false; reason: string }> {
  let parsed: URL;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    return { ok: false, reason: 'Invalid redirect URL' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, reason: `Blocked non-HTTPS redirect protocol: ${parsed.protocol}` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'Blocked redirect URL containing embedded credentials' };
  }
  if (parsed.port && parsed.port !== '443') {
    return { ok: false, reason: `Blocked redirect to non-443 port: ${parsed.port}` };
  }
  const pin = await resolveAndPinAllowedHost(parsed.hostname, allowedHosts, dnsLookup);
  if (!pin.ok) {
    return { ok: false, reason: pin.reason };
  }
  return { ok: true, url: parsed.toString(), pinnedIp: pin.pinnedIp };
}

function parseConnectAuthority(rawAuthority: string): { host: string; port: number } | null {
  const authority = String(rawAuthority || '').trim();
  if (!authority || authority.includes('@') || authority.includes('/') || authority.includes('\\') || authority.includes(' ')) {
    return null;
  }
  // Bracketed IPv6 authorities are never allowed since raw IPs are denied
  if (authority.startsWith('[')) return null;
  const parts = authority.split(':');
  if (parts.length !== 2) return null;
  const host = parts[0].toLowerCase();
  const portStr = parts[1];
  if (!/^\d{1,5}$/.test(portStr)) return null;
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

function denyClientSocket(clientSocket: net.Socket, statusCode: number, reasonText: string) {
  if (clientSocket.destroyed || !clientSocket.writable) return;
  const safeReason = reasonText.replace(/[\r\n]+/g, ' ').slice(0, 120);
  const body = `MOTAWERI egress policy denied: ${safeReason}\n`;
  clientSocket.write(
    `HTTP/1.1 ${statusCode} Forbidden\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`
  );
  clientSocket.end();
}

/**
 * Creates a strict Stage 1 HTTPS CONNECT egress-filtering proxy.
 * - Rejects plain HTTP methods (GET/POST/etc.) — HTTPS CONNECT on port 443 only.
 * - Enforces exact hostname allowlisting.
 * - Pins the DNS-resolved public IP before connecting (mitigates DNS rebinding & metadata SSRF).
 * - Because Stage 1 runs on an internal-only Docker network, any TLS redirect to a disallowed
 *   host forces a new CONNECT request that this proxy immediately rejects with 403.
 */
export function createEgressProxyServer(options: EgressProxyOptions): http.Server {
  const allowedHosts = new Set(validateAllowedDepsHosts(options.allowedHosts.join(',')));
  const dnsLookup = options.dnsLookup || defaultDnsLookup;
  const connectTimeoutMs = options.connectTimeoutMs ?? 10_000;
  const idleTimeoutMs = options.idleTimeoutMs ?? 60_000;
  const maxConcurrentTunnels = options.maxConcurrentTunnels ?? 64;
  let activeTunnels = 0;

  const logDecision = (allowed: boolean, target: string, reason: string, pinnedIp?: string) => {
    options.onDecision?.({ allowed, target, reason, pinnedIp });
  };

  const server = http.createServer((req, res) => {
    const target = String(req.url || '');
    logDecision(false, target, `Rejected non-CONNECT HTTP method: ${req.method}`);
    const body = `MOTAWERI egress policy denied: only HTTPS CONNECT on port 443 is permitted.\n`;
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' });
    res.end(body);
  });

  server.on('connect', (req, clientSocket: net.Socket, head: Buffer) => {
    const rawTarget = String(req.url || '');
    clientSocket.on('error', () => {
      clientSocket.destroy();
    });

    if (activeTunnels >= maxConcurrentTunnels) {
      logDecision(false, rawTarget, 'Concurrent tunnel limit reached');
      denyClientSocket(clientSocket, 429, 'Too many concurrent tunnels');
      return;
    }

    const parsed = parseConnectAuthority(rawTarget);
    if (!parsed) {
      logDecision(false, rawTarget, 'Malformed CONNECT authority');
      denyClientSocket(clientSocket, 400, 'Invalid CONNECT authority');
      return;
    }

    if (parsed.port !== 443) {
      logDecision(false, rawTarget, `Disallowed destination port: ${parsed.port}`);
      denyClientSocket(clientSocket, 403, `Port ${parsed.port} not allowed`);
      return;
    }

    void (async () => {
      const pin = await resolveAndPinAllowedHost(parsed.host, allowedHosts, dnsLookup);
      if (!pin.ok) {
        logDecision(false, rawTarget, pin.reason);
        denyClientSocket(clientSocket, 403, pin.reason);
        return;
      }

      if (clientSocket.destroyed) return;

      activeTunnels++;
      let released = false;
      const release = () => {
        if (!released) {
          released = true;
          activeTunnels = Math.max(0, activeTunnels - 1);
        }
      };

      const upstreamSocket = net.connect({
        host: pin.pinnedIp,
        port: options.upstreamPort ?? 443,
        family: pin.family,
      });

      const connectTimer = setTimeout(() => {
        upstreamSocket.destroy(new Error('Upstream connect timeout'));
      }, connectTimeoutMs);
      connectTimer.unref?.();

      upstreamSocket.setTimeout(idleTimeoutMs, () => {
        upstreamSocket.destroy();
      });
      clientSocket.setTimeout(idleTimeoutMs, () => {
        clientSocket.destroy();
      });

      let connected = false;
      upstreamSocket.once('connect', () => {
        connected = true;
        clearTimeout(connectTimer);
        if (clientSocket.destroyed) {
          upstreamSocket.destroy();
          release();
          return;
        }
        logDecision(true, rawTarget, 'Allowed and IP-pinned', pin.pinnedIp);
        clientSocket.write('HTTP/1.1 200 Connection Established\r\nProxy-Agent: motaweri-egress-proxy\r\n\r\n');
        if (head && head.length > 0) upstreamSocket.write(head);
        upstreamSocket.pipe(clientSocket);
        clientSocket.pipe(upstreamSocket);
      });

      const teardown = () => {
        clearTimeout(connectTimer);
        release();
        if (!upstreamSocket.destroyed) upstreamSocket.destroy();
        if (!clientSocket.destroyed) clientSocket.destroy();
      };

      upstreamSocket.once('error', (err) => {
        clearTimeout(connectTimer);
        if (!connected) {
          logDecision(false, rawTarget, `Upstream connect error: ${err.message}`, pin.pinnedIp);
          denyClientSocket(clientSocket, 502, 'Upstream connection failed');
        }
        teardown();
      });
      upstreamSocket.once('close', teardown);
      clientSocket.once('close', teardown);
      clientSocket.once('error', teardown);
    })();
  });

  return server;
}

const isDirectEntry =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);

if (isDirectEntry) {
  const port = Number(process.env.MOTAWERI_EGRESS_PROXY_PORT || 3128);
  const host = process.env.MOTAWERI_EGRESS_PROXY_HOST || '0.0.0.0';
  const allowedHosts = validateAllowedDepsHosts(process.env.MOTAWERI_DEPS_ALLOWED_HOSTS);
  const server = createEgressProxyServer({
    allowedHosts,
    onDecision: (d) => {
      const level = d.allowed ? 'ALLOW' : 'DENY';
      console.log(`[egress-proxy] ${level} target=${d.target}${d.pinnedIp ? ` ip=${d.pinnedIp}` : ''} reason=${d.reason}`);
    },
  });
  server.listen(port, host, () => {
    console.log(`[egress-proxy] Listening on ${host}:${port} allowlist=${allowedHosts.join(',')}`);
  });
  const shutdown = () => {
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
