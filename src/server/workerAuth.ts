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

export interface ServerSignatureVerificationResult {
  toolAvailable: boolean;
  tool: 'apksigner' | 'jarsigner' | null;
  verified: boolean | null;
  details: string;
}

const SERVER_SECRET_PATTERNS: RegExp[] = [
  /AIza[0-9A-Za-z_-]{20,}/g,
  /mwk_[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{12,}/g,
  /ghp_[A-Za-z0-9]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /sk-[A-Za-z0-9_-]{20,}/g,
  /Bearer\s+[A-Za-z0-9._~+/=-]{16,}/gi,
  /((?:GEMINI_API_KEY|MOTAWERI_(?:BUILD_)?WORKER_TOKEN|SOURCE_TOKEN_SECRET|SESSION_SECRET|OWNER_ACCESS_CODE|KEYSTORE_PASSWORD|KEY_PASSWORD|ANDROID_KEYSTORE_PASS)\s*[:=]\s*)([^\s"']+)/gi,
];

export function redactSecrets(input: string): string {
  let out = input;
  for (const pat of SERVER_SECRET_PATTERNS) {
    out = out.replace(pat, (...args) => {
      if (args.length >= 3 && typeof args[1] === 'string' && args[1].includes('=') || (typeof args[1] === 'string' && args[1].includes(':'))) {
        return `${args[1]}[REDACTED]`;
      }
      return '[REDACTED]';
    });
  }
  return out;
}

function commandExists(cmd: string): boolean {
  const res = spawnSync('which', [cmd], { encoding: 'utf8', timeout: 5000 });
  return res.status === 0 && Boolean(res.stdout?.trim());
}

/**
 * Verifies APK/AAB ZIP integrity (CRC via testzip), entry path safety,
 * uncompressed size limit, and mandatory Android package entries.
 */
export function verifyAndroidPackageZip(
  kind: 'APK' | 'AAB',
  filePath: string,
  maxUncompressedBytes: number = 250 * 1024 * 1024
): ArtifactValidationResult {
  if (!fs.existsSync(filePath)) {
    return { valid: false, error: `${kind} file does not exist on disk`, verifiedBy: 'zip_integrity' };
  }

  const pyScript = `
import json, sys, zipfile
path, kind, max_bytes = sys.argv[1], sys.argv[2], int(sys.argv[3])
try:
    with zipfile.ZipFile(path, 'r') as zf:
        infos = zf.infolist()
        if not infos:
            print(json.dumps({"valid": False, "error": f"{kind} archive is empty"}))
            sys.exit(0)
        names = set()
        total = 0
        for info in infos:
            name = info.filename
            if name.startswith('/') or '\\\\' in name or '..' in name.split('/'):
                print(json.dumps({"valid": False, "error": f"Blocked unsafe ZIP entry path: {name}"}))
                sys.exit(0)
            total += info.file_size
            if total > max_bytes:
                print(json.dumps({"valid": False, "error": f"{kind} uncompressed size exceeds limit ({max_bytes} bytes)"}))
                sys.exit(0)
            names.add(name)
        corrupt = zf.testzip()
        if corrupt is not None:
            print(json.dumps({"valid": False, "error": f"Corrupted ZIP entry CRC: {corrupt}"}))
            sys.exit(0)
        if kind == 'APK':
            if 'AndroidManifest.xml' not in names:
                print(json.dumps({"valid": False, "error": "APK is missing required AndroidManifest.xml"}))
                sys.exit(0)
        elif kind == 'AAB':
            if 'BundleConfig.pb' not in names and 'base/manifest/AndroidManifest.xml' not in names:
                print(json.dumps({"valid": False, "error": "AAB is missing required BundleConfig.pb / base/manifest/AndroidManifest.xml"}))
                sys.exit(0)
        print(json.dumps({"valid": True, "entries": len(infos)}))
except zipfile.BadZipFile as e:
    print(json.dumps({"valid": False, "error": f"Invalid or truncated ZIP archive: {e}"}))
except Exception as e:
    print(json.dumps({"valid": False, "error": str(e)}))
`;

  const res = spawnSync('python3', ['-c', pyScript, filePath, kind, String(maxUncompressedBytes)], {
    timeout: 30000,
    encoding: 'utf8',
  });

  if (res.status !== 0 || !res.stdout) {
    return {
      valid: false,
      error: res.stderr?.trim() || `${kind} ZIP integrity verification failed`,
      verifiedBy: 'zip_integrity',
    };
  }

  try {
    const parsed = JSON.parse(res.stdout.trim());
    if (!parsed.valid) {
      return {
        valid: false,
        error: parsed.error || `Invalid ${kind} structure`,
        verifiedBy: kind === 'APK' ? 'zip_integrity+apk_manifest' : 'zip_integrity+aab_structure',
      };
    }
    return {
      valid: true,
      verifiedBy: kind === 'APK' ? 'sha256+zip_integrity+apk_manifest' : 'sha256+zip_integrity+aab_structure',
    };
  } catch {
    return {
      valid: false,
      error: `Failed to parse ${kind} ZIP verification result`,
      verifiedBy: 'zip_integrity',
    };
  }
}

/**
 * Verifies Android APK/AAB signature on the server using official Android/JDK tools
 * when installed on the host. Reports honestly when tools are absent.
 */
export function verifyAndroidArtifactSignatureOnServer(
  kind: 'APK' | 'AAB',
  filePath: string
): ServerSignatureVerificationResult {
  if (kind === 'APK' && commandExists('apksigner')) {
    const res = spawnSync('apksigner', ['verify', '--verbose', filePath], {
      encoding: 'utf8',
      timeout: 30000,
    });
    const out = redactSecrets(`${res.stdout || ''}\n${res.stderr || ''}`.trim()).slice(0, 260);
    return {
      toolAvailable: true,
      tool: 'apksigner',
      verified: res.status === 0,
      details: res.status === 0 ? `apksigner verified: ${out || 'OK'}` : `apksigner failed: ${out || 'unsigned or invalid signature'}`,
    };
  }

  if (commandExists('jarsigner')) {
    const res = spawnSync('jarsigner', ['-verify', filePath], {
      encoding: 'utf8',
      timeout: 30000,
    });
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
    const isVerified = res.status === 0 && /jar verified/i.test(combined) && !/unsigned/i.test(combined);
    const out = redactSecrets(combined).slice(0, 260);
    return {
      toolAvailable: true,
      tool: 'jarsigner',
      verified: isVerified,
      details: isVerified ? `jarsigner verified: ${out}` : `jarsigner reports unsigned or invalid: ${out || 'no signature'}`,
    };
  }

  return {
    toolAvailable: false,
    tool: null,
    verified: null,
    details:
      kind === 'APK'
        ? 'Server lacks apksigner/jarsigner; signature not independently re-verified on server.'
        : 'Server lacks jarsigner; AAB signature not independently re-verified on server.',
  };
}

/**
 * Validates uploaded artifact content bytes strictly by kind (magic bytes, CRC/structure, JSON schema).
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
    const isZip =
      buffer.length >= 4 &&
      buffer[0] === 0x50 &&
      buffer[1] === 0x4b &&
      (buffer[2] === 0x03 || buffer[2] === 0x05) &&
      (buffer[3] === 0x04 || buffer[3] === 0x06);
    if (!isZip) {
      return { valid: false, error: `${kind} artifact is not a valid ZIP/Android package`, verifiedBy: 'magic_bytes' };
    }
    return verifyAndroidPackageZip(kind, filePath);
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
