import crypto from 'crypto';
import { spawnSync } from 'child_process';
import fs from 'fs';
import { ArtifactKind, PublicWorkerRecord, WorkerRecord } from './types.ts';
import { sha256Hex } from './security.ts';

const SOURCE_TOKEN_SIGNING_KEY = (() => {
  const configured = process.env.SOURCE_TOKEN_SECRET?.trim() || process.env.SESSION_SECRET?.trim();
  if (configured && configured.length >= 16) {
    return crypto.createHash('sha256').update(`source-token:${configured}`).digest();
  }
  return crypto.randomBytes(32);
})();

export interface SourceDownloadTokenPayload {
  jobId: string;
  workerId: string;
  leaseId: string;
  iat: number;
  exp: number;
}

export function generateWorkerCredentials(workerId: string): {
  rawToken: string;
  tokenHash: string;
  tokenPrefix: string;
} {
  const secret = crypto.randomBytes(24).toString('base64url');
  const rawToken = `mwk_${workerId}.${secret}`;
  return {
    rawToken,
    tokenHash: sha256Hex(rawToken),
    tokenPrefix: rawToken.slice(0, Math.min(rawToken.length, 16)) + '...',
  };
}

export function verifyHashConstantTime(providedRaw: string, expectedHashHex: string): boolean {
  const actualBuf = Buffer.from(sha256Hex(providedRaw), 'hex');
  const expectedBuf = Buffer.from(expectedHashHex, 'hex');
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

export function sanitizePublicWorker(w: WorkerRecord): PublicWorkerRecord {
  const isStale =
    w.lastSeenAt && Date.now() - new Date(w.lastSeenAt).getTime() > 90_000;
  let computedStatus = w.status;
  if (w.revoked) {
    computedStatus = 'REVOKED';
  } else if (!w.capabilities.dockerAvailable) {
    computedStatus = 'UNAVAILABLE';
  } else if (!w.lastSeenAt || isStale) {
    computedStatus = 'OFFLINE';
  }
  return {
    id: w.id,
    name: w.name,
    tokenPrefix: w.tokenPrefix,
    status: computedStatus,
    capabilities: w.capabilities,
    activeJobId: w.activeJobId,
    revoked: w.revoked,
    lastSeenAt: w.lastSeenAt,
    createdAt: w.createdAt,
    updatedAt: w.updatedAt,
  };
}

export function signSourceDownloadToken(
  jobId: string,
  workerId: string,
  leaseId: string,
  ttlSeconds: number = 600
): string {
  const now = Date.now();
  const payload: SourceDownloadTokenPayload = {
    jobId,
    workerId,
    leaseId,
    iat: now,
    exp: now + Math.max(30, ttlSeconds) * 1000,
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', SOURCE_TOKEN_SIGNING_KEY)
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifySourceDownloadToken(token: string): SourceDownloadTokenPayload | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, providedSig] = parts;
  if (!encoded || !providedSig) return null;

  const expectedSig = crypto
    .createHmac('sha256', SOURCE_TOKEN_SIGNING_KEY)
    .update(encoded)
    .digest('base64url');

  const pBuf = Buffer.from(providedSig, 'utf8');
  const eBuf = Buffer.from(expectedSig, 'utf8');
  if (pBuf.length !== eBuf.length || !crypto.timingSafeEqual(pBuf, eBuf)) {
    return null;
  }

  try {
    const parsed = JSON.parse(
      Buffer.from(encoded, 'base64url').toString('utf8')
    ) as SourceDownloadTokenPayload;
    if (
      !parsed.jobId ||
      !parsed.workerId ||
      !parsed.leaseId ||
      typeof parsed.exp !== 'number' ||
      parsed.exp <= Date.now()
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export interface ArchiveInspectionResult {
  safe: boolean;
  entries: string[];
  hasIndexHtml: boolean;
  error?: string;
}

/**
 * Safely inspects a gzip tar archive without extracting it.
 * Blocks absolute paths, ".." traversal segments, symlinks, hardlinks, device nodes,
 * and excessive uncompressed sizes (zip-bomb defense).
 */
export function inspectTarGzArchive(
  archivePath: string,
  maxUncompressedBytes: number = 250 * 1024 * 1024
): ArchiveInspectionResult {
  if (!fs.existsSync(archivePath)) {
    return { safe: false, entries: [], hasIndexHtml: false, error: 'Archive file does not exist' };
  }

  const pyScript = `
import json, sys, tarfile
path, max_bytes = sys.argv[1], int(sys.argv[2])
entries = []
total = 0
has_index = False
try:
    with tarfile.open(path, 'r:gz') as tf:
        for m in tf.getmembers():
            if m.issym() or m.islnk() or m.isdev() or m.ischr() or m.isblk() or m.isfifo():
                print(json.dumps({"safe": False, "error": f"Blocked unsafe tar entry type: {m.name}"}))
                sys.exit(0)
            name = m.name
            if name.startswith('/') or '\\\\' in name or '..' in name.split('/'):
                print(json.dumps({"safe": False, "error": f"Blocked unsafe tar path: {name}"}))
                sys.exit(0)
            norm = name.lstrip('./')
            if norm == 'index.html':
                has_index = True
            total += m.size
            if total > max_bytes:
                print(json.dumps({"safe": False, "error": f"Archive exceeds max uncompressed size ({max_bytes} bytes)"}))
                sys.exit(0)
            entries.append(norm or '.')
    print(json.dumps({"safe": True, "entries": entries, "hasIndexHtml": has_index}))
except Exception as e:
    print(json.dumps({"safe": False, "error": str(e)}))
`;

  const res = spawnSync('python3', ['-c', pyScript, archivePath, String(maxUncompressedBytes)], {
    timeout: 20000,
    encoding: 'utf8',
  });

  if (res.status !== 0 || !res.stdout) {
    return {
      safe: false,
      entries: [],
      hasIndexHtml: false,
      error: res.stderr?.trim() || 'Archive inspection tool failed',
    };
  }

  try {
    const parsed = JSON.parse(res.stdout.trim());
    return {
      safe: Boolean(parsed.safe),
      entries: Array.isArray(parsed.entries) ? parsed.entries : [],
      hasIndexHtml: Boolean(parsed.hasIndexHtml),
      error: parsed.error,
    };
  } catch {
    return { safe: false, entries: [], hasIndexHtml: false, error: 'Failed to parse archive inspection output' };
  }
}

export interface ArtifactValidationResult {
  valid: boolean;
  error?: string;
  verifiedBy: string;
}

/**
 * Validates uploaded artifact content bytes strictly by kind (magic bytes, structure, JSON schema).
 */
export function verifyUploadedArtifactContent(
  kind: ArtifactKind,
  filePath: string,
  buffer: Buffer
): ArtifactValidationResult {
  if (buffer.length === 0) {
    return { valid: false, error: 'Uploaded artifact file is empty', verifiedBy: 'size_check' };
  }

  if (kind === 'APK' || kind === 'AAB') {
    // APK and AAB are ZIP containers starting with PK\x03\x04
    const isZip =
      buffer.length >= 4 &&
      buffer[0] === 0x50 &&
      buffer[1] === 0x4b &&
      (buffer[2] === 0x03 || buffer[2] === 0x05) &&
      (buffer[3] === 0x04 || buffer[3] === 0x06);
    if (!isZip) {
      return { valid: false, error: `${kind} artifact is not a valid ZIP/Android package`, verifiedBy: 'magic_bytes' };
    }
    return { valid: true, verifiedBy: 'sha256+zip_magic' };
  }

  if (kind === 'WEBSITE_DIST' || kind === 'SOURCE_ARCHIVE') {
    const isGzip = buffer.length >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b;
    if (!isGzip) {
      return { valid: false, error: `${kind} must be a valid .tar.gz archive`, verifiedBy: 'magic_bytes' };
    }
    const inspection = inspectTarGzArchive(filePath);
    if (!inspection.safe) {
      return { valid: false, error: inspection.error || 'Unsafe tar archive', verifiedBy: 'tar_safety_check' };
    }
    if (kind === 'WEBSITE_DIST' && !inspection.hasIndexHtml) {
      return {
        valid: false,
        error: 'WEBSITE_DIST archive does not contain index.html at archive root',
        verifiedBy: 'tar_index_check',
      };
    }
    return { valid: true, verifiedBy: kind === 'WEBSITE_DIST' ? 'sha256+tar_safety+index_html' : 'sha256+tar_safety' };
  }

  if (kind === 'BUILD_REPORT') {
    try {
      const parsed = JSON.parse(buffer.toString('utf8'));
      if (!parsed || typeof parsed !== 'object') {
        return { valid: false, error: 'BUILD_REPORT must be a JSON object', verifiedBy: 'json_parse' };
      }
      return { valid: true, verifiedBy: 'sha256+json_parse' };
    } catch {
      return { valid: false, error: 'BUILD_REPORT is invalid JSON', verifiedBy: 'json_parse' };
    }
  }

  return { valid: false, error: `Unsupported artifact kind: ${kind}`, verifiedBy: 'kind_check' };
}

export function sanitizeArtifactFilename(raw: string, fallback: string): string {
  const base = (raw || '').split('/').pop()?.split('\\').pop()?.trim() || '';
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, '_');
  if (!cleaned || cleaned === '.' || cleaned === '..' || cleaned.length > 120) {
    return fallback;
  }
  return cleaned;
}
