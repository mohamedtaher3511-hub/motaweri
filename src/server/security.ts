import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

const FORBIDDEN_ROOT_ENTRIES = new Set([
  '.git',
  '.github',
  '.env',
  '.env.local',
  '.env.production',
  '.env.example',
  '.motaweri-data',
  'node_modules',
  'server.ts',
  'server.js',
  'dockerfile',
  '.dockerignore',
  'firestore.rules',
  'firebase.json',
]);

const FORBIDDEN_EXTENSIONS = new Set([
  '.sh',
  '.bash',
  '.zsh',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.bat',
  '.cmd',
  '.ps1',
  '.jks',
  '.keystore',
  '.p12',
  '.pfx',
  '.pem',
  '.key',
]);

const SECRET_PATTERNS: { label: string; regex: RegExp }[] = [
  { label: 'Google API key pattern', regex: /\bAIza[0-9A-Za-z\-_]{20,}\b/ },
  { label: 'GitHub token pattern', regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { label: 'OpenAI/generic sk key pattern', regex: /\bsk-[A-Za-z0-9]{20,}\b/ },
  { label: 'Private key block', regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/ },
  { label: 'Hardcoded GEMINI_API_KEY value', regex: /GEMINI_API_KEY\s*[:=]\s*["'](?!MY_GEMINI_API_KEY|\s*["'])[^"']{10,}["']/ },
  { label: 'Hardcoded OWNER_ACCESS_CODE value', regex: /OWNER_ACCESS_CODE\s*[:=]\s*["'][^"']{6,}["']/ },
];

export interface PathValidationResult {
  valid: boolean;
  normalizedPath?: string;
  reason?: string;
}

/**
 * Validates that a generated project file path is strictly a safe relative path
 * inside the isolated project workspace and cannot target server or system files.
 */
export function validateSafeProjectPath(rawPath: string): PathValidationResult {
  if (typeof rawPath !== 'string') {
    return { valid: false, reason: 'Path must be a string' };
  }

  const trimmed = rawPath.trim();
  if (!trimmed) {
    return { valid: false, reason: 'Path is empty' };
  }

  if (trimmed.includes('\0')) {
    return { valid: false, reason: 'Path contains null byte' };
  }

  if (trimmed.includes('\\')) {
    return { valid: false, reason: 'Backslash path separators are not allowed' };
  }

  if (trimmed.startsWith('/') || trimmed.startsWith('~') || /^[a-zA-Z]:/.test(trimmed)) {
    return { valid: false, reason: 'Absolute paths are forbidden' };
  }

  if (trimmed.endsWith('/')) {
    return { valid: false, reason: 'Directory path is not a file' };
  }

  if (trimmed.length > 240) {
    return { valid: false, reason: 'Path exceeds maximum allowed length (240)' };
  }

  const rawSegments = trimmed.split('/');
  for (const seg of rawSegments) {
    if (!seg || seg === '.' || seg === '..') {
      return { valid: false, reason: `Unsafe path segment "${seg}" is forbidden` };
    }
    if (/[<>:"|?*]/.test(seg)) {
      return { valid: false, reason: `Illegal character in path segment "${seg}"` };
    }
  }

  const normalized = path.posix.normalize(trimmed);
  if (
    !normalized ||
    normalized === '.' ||
    normalized.startsWith('/') ||
    normalized.startsWith('..') ||
    normalized.includes('/../')
  ) {
    return { valid: false, reason: 'Normalized path escapes workspace root' };
  }

  const parts = normalized.split('/');
  const firstSegmentLower = parts[0].toLowerCase();
  const baseNameLower = parts[parts.length - 1].toLowerCase();

  if (FORBIDDEN_ROOT_ENTRIES.has(firstSegmentLower)) {
    return { valid: false, reason: `Reserved system/server path "${parts[0]}" is forbidden` };
  }

  if (baseNameLower === '.env' || baseNameLower.startsWith('.env.')) {
    return { valid: false, reason: 'Environment secret files (.env*) are forbidden' };
  }

  if (parts.some((p) => p.toLowerCase() === 'node_modules' || p.toLowerCase() === '.git')) {
    return { valid: false, reason: 'Vendor or repository metadata directories are forbidden' };
  }

  const ext = path.posix.extname(baseNameLower);
  if (FORBIDDEN_EXTENSIONS.has(ext)) {
    return { valid: false, reason: `Disallowed file extension "${ext}"` };
  }

  return { valid: true, normalizedPath: normalized };
}

/**
 * Resolves a validated relative path strictly inside baseDir, throwing on escape.
 */
export function resolveInsideBaseDir(baseDir: string, relativePath: string): string {
  const validation = validateSafeProjectPath(relativePath);
  if (!validation.valid || !validation.normalizedPath) {
    throw new Error(`Unsafe project path rejected: ${validation.reason || relativePath}`);
  }
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, validation.normalizedPath);
  if (!resolvedTarget.startsWith(resolvedBase + path.sep)) {
    throw new Error(`Path traversal blocked for: ${relativePath}`);
  }
  return resolvedTarget;
}

/**
 * Validates that a dynamic identifier (projectId, jobId) cannot contain traversal tokens.
 */
export function sanitizeIdentifier(id: string): string {
  if (!/^[a-zA-Z0-9_-]{3,80}$/.test(id)) {
    throw new Error(`Invalid identifier format: ${id}`);
  }
  return id;
}

/**
 * Scans generated file contents for accidental hardcoded API keys or credentials.
 */
export function scanContentForSecrets(filePath: string, content: string): string[] {
  const findings: string[] = [];
  for (const rule of SECRET_PATTERNS) {
    if (rule.regex.test(content)) {
      findings.push(`${filePath}: ${rule.label}`);
    }
  }
  return findings;
}

export function sha256Hex(input: string | Buffer): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function computeFileSha256(filePath: string): { sha256: string; sizeBytes: number } {
  const stat = fs.statSync(filePath);
  const buf = fs.readFileSync(filePath);
  return {
    sha256: sha256Hex(buf),
    sizeBytes: stat.size,
  };
}

export function sanitizeAndroidPackageName(raw: string): string {
  const cleaned = (raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9.]/g, '')
    .split('.')
    .filter((part) => part.length > 0 && /^[a-z]/.test(part));

  if (cleaned.length >= 2) {
    return cleaned.slice(0, 4).join('.');
  }
  if (cleaned.length === 1) {
    return `com.motaweri.${cleaned[0].slice(0, 18)}`;
  }
  return 'com.motaweri.generatedapp';
}

export function extractSdkVersion(value: string | number | undefined, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.max(21, Math.min(36, Math.round(value)));
  }
  if (typeof value === 'string') {
    const match = value.match(/API\s*(\d{2})/i) || value.match(/\b(2[1-9]|3[0-6])\b/);
    if (match) {
      const parsed = Number(match[1]);
      if (Number.isFinite(parsed) && parsed >= 21 && parsed <= 36) {
        return parsed;
      }
    }
  }
  return fallback;
}

export function sanitizeXmlText(text: string): string {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function sanitizeKotlinString(text: string): string {
  return String(text)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r?\n/g, ' ')
    .replace(/\$/g, '\\$');
}

export function detectLanguageFromPath(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.kt') || lower.endsWith('.kts')) return 'kotlin';
  if (lower.endsWith('.tsx') || lower.endsWith('.ts')) return 'typescript';
  if (lower.endsWith('.jsx') || lower.endsWith('.js') || lower.endsWith('.mjs')) return 'javascript';
  if (lower.endsWith('.xml')) return 'xml';
  if (lower.endsWith('.json')) return 'json';
  if (lower.endsWith('.html')) return 'html';
  if (lower.endsWith('.css')) return 'css';
  if (lower.endsWith('.properties') || lower.endsWith('.pro') || lower.endsWith('.toml')) return 'ini';
  if (lower.endsWith('.md')) return 'markdown';
  return 'text';
}

const WEAK_SECRET_SUBSTRINGS = [
  'changeme',
  'change_me',
  'change-me',
  'placeholder',
  'example',
  'your_secret',
  'my_secret',
  'default_secret',
  'motaweri-secret',
  'test-secret',
  'dev-secret',
  '12345678',
  'abcdefgh',
  'password',
  'secretsecret',
];

export interface SecretValidationResult {
  valid: boolean;
  reason?: string;
}

function shannonEntropyBitsPerChar(value: string): number {
  const counts = new Map<string, number>();
  for (const ch of value) {
    counts.set(ch, (counts.get(ch) || 0) + 1);
  }
  let entropy = 0;
  const len = value.length;
  for (const count of counts.values()) {
    const p = count / len;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

/**
 * Validates that a signing secret meets production strength requirements:
 * - non-empty and at least 32 characters long
 * - not a common placeholder or weak literal
 * - at least 10 distinct characters and Shannon entropy >= 3.0 bits/char
 */
export function validateSecretStrength(name: string, value: string | undefined): SecretValidationResult {
  const trimmed = (value || '').trim();
  if (!trimmed) {
    return { valid: false, reason: `${name} is required in production and cannot be empty.` };
  }
  if (trimmed.length < 32) {
    return { valid: false, reason: `${name} must be at least 32 characters long in production.` };
  }
  const lower = trimmed.toLowerCase();
  if (WEAK_SECRET_SUBSTRINGS.some((s) => lower.includes(s))) {
    return { valid: false, reason: `${name} contains a weak or placeholder pattern.` };
  }
  const uniqueChars = new Set(trimmed).size;
  if (uniqueChars < 10) {
    return { valid: false, reason: `${name} has insufficient entropy (fewer than 10 distinct characters).` };
  }
  if (shannonEntropyBitsPerChar(trimmed) < 3.0) {
    return { valid: false, reason: `${name} has insufficient entropy (entropy below 3.0 bits/char).` };
  }
  return { valid: true };
}

/**
 * Enforces that SESSION_SECRET and SOURCE_TOKEN_SECRET are both explicitly set,
 * strong, and distinct when NODE_ENV === 'production'.
 * Throws an Error without leaking secret values.
 */
export function assertProductionSecrets(env: NodeJS.ProcessEnv = process.env): void {
  if (env.NODE_ENV !== 'production') {
    return;
  }
  const sessionCheck = validateSecretStrength('SESSION_SECRET', env.SESSION_SECRET);
  if (!sessionCheck.valid) {
    throw new Error(`[MOTAWERI SECURITY] Startup aborted: ${sessionCheck.reason}`);
  }
  const sourceCheck = validateSecretStrength('SOURCE_TOKEN_SECRET', env.SOURCE_TOKEN_SECRET);
  if (!sourceCheck.valid) {
    throw new Error(`[MOTAWERI SECURITY] Startup aborted: ${sourceCheck.reason}`);
  }
  const a = crypto.createHash('sha256').update(env.SESSION_SECRET!.trim()).digest();
  const b = crypto.createHash('sha256').update(env.SOURCE_TOKEN_SECRET!.trim()).digest();
  if (crypto.timingSafeEqual(a, b)) {
    throw new Error(
      '[MOTAWERI SECURITY] Startup aborted: SESSION_SECRET and SOURCE_TOKEN_SECRET must be distinct values in production.'
    );
  }
}

/**
 * Resolves a domain-separated HMAC signing key.
 * - In production: fails closed if the dedicated env var is missing/weak.
 * - Outside production: uses configured value when >=16 chars, otherwise generates an ephemeral in-memory random key.
 */
export function resolveRequiredSigningKey(
  envName: 'SESSION_SECRET' | 'SOURCE_TOKEN_SECRET',
  domainLabel: string,
  env: NodeJS.ProcessEnv = process.env
): Buffer {
  const configured = env[envName]?.trim();
  if (env.NODE_ENV === 'production') {
    assertProductionSecrets(env);
    return crypto.createHash('sha256').update(`${domainLabel}:${configured!}`).digest();
  }
  if (configured && configured.length >= 16) {
    return crypto.createHash('sha256').update(`${domainLabel}:${configured}`).digest();
  }
  return crypto.randomBytes(32);
}

