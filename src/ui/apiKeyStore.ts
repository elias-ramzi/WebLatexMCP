import path from 'node:path';
import { homedir } from 'node:os';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { writeFileAtomic } from './uiFiles.js';

/**
 * Encrypted, owner-only API key vault for the WebLatexMCP web UI (`Settings → API keys`).
 *
 * Security invariants:
 * - **Never written to `process.env`:** child agent processes (Antigravity, Claude Code, Mistral
 *   Vibe, Codex, Bash, latexmk) cannot inherit vault keys through their environment.
 * - **Stored outside every paper workspace and git repository:** lives in
 *   `~/.web-latex-mcp/.secrets/` (`0700` dir verified non-symlink via `lstat`), with an AES-256-GCM
 *   ciphertext file (`api-keys.enc`, `0600`) and a random 32-byte key (`vault.key`, `0600`).
 * - **Write-only over HTTP:** `list()` returns only status, source (`vault` | `env` | `none`),
 *   and a short masked tail (`••••abcd`) — raw key material never leaves the UI server.
 * - **Scoped strictly to Voice Mode:** only `VoiceService` reads keys from this vault; chat agents
 *   run directly through their local coding agent CLIs/SDKs without API keys.
 */

export type ApiKeyId = 'gemini' | 'mistral';

export interface ApiKeySpec {
  id: ApiKeyId;
  label: string;
  envVar: string;
  fallbackEnvVars: readonly string[];
  usedBy: readonly string[];
  description: string;
  helpUrl: string;
}

export const API_KEY_SPECS: readonly ApiKeySpec[] = [
  {
    id: 'gemini',
    label: 'Google Gemini API key',
    envVar: 'GEMINI_API_KEY',
    fallbackEnvVars: ['GOOGLE_API_KEY'],
    usedBy: ['Voice mode (Gemini Live)'],
    description:
      'Used strictly by the UI server for Gemini Live voice mode. Chat runs through your local ' +
      'coding agents (Antigravity, Claude, Mistral Vibe, Codex), which never receive vault keys.',
    helpUrl: 'https://aistudio.google.com/app/api-keys',
  },
  {
    id: 'mistral',
    label: 'Mistral API key',
    envVar: 'MISTRAL_API_KEY',
    fallbackEnvVars: [],
    usedBy: ['Voice mode (Mistral Voxtral)'],
    description:
      'Used strictly by the UI server for Mistral Voxtral voice mode. Chat runs through your ' +
      'local Mistral Vibe coding agent (`vibe-acp`), which never receives vault keys.',
    helpUrl: 'https://console.mistral.ai/api-keys',
  },
] as const;

const SPEC_BY_ID = new Map<string, ApiKeySpec>(API_KEY_SPECS.map((s) => [s.id, s]));

const MAX_KEY_LENGTH = 512;
const KEY_FILE = 'vault.key';
const DATA_FILE = 'api-keys.enc';

interface StoredEntry {
  value: string;
  updatedAt: string;
}

interface EncryptedPayload {
  v: 1;
  alg: 'aes-256-gcm';
  iv: string;
  tag: string;
  data: string;
}

export interface ApiKeyPublicInfo {
  id: ApiKeyId;
  label: string;
  envVar: string;
  usedBy: readonly string[];
  description: string;
  helpUrl: string;
  configured: boolean;
  source: 'vault' | 'env' | 'none';
  hasVaultKey: boolean;
  hasEnvKey: boolean;
  maskedPreview: string | null;
  updatedAt: string | null;
}

export interface ApiKeyStoreStatus {
  storage: string;
  storageDir: string;
  keys: ApiKeyPublicInfo[];
}

export class ApiKeyError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface ApiKeyStoreOptions {
  /** Override the vault directory (defaults to `~/.web-latex-mcp/.secrets`). */
  secretsDir?: string;
  /** Process environment used as fallback when no vault entry is stored. */
  env?: NodeJS.ProcessEnv;
}

export function defaultSecretsDir(): string {
  return path.join(homedir(), '.web-latex-mcp', '.secrets');
}

export function isApiKeyId(value: unknown): value is ApiKeyId {
  return typeof value === 'string' && SPEC_BY_ID.has(value);
}

/** Mask an API key for UI display, showing at most the last 4 characters when long enough. */
export function maskApiKey(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length < 12) return '••••••••';
  return `••••${trimmed.slice(-4)}`;
}

async function ensureSecretsDir(dir: string): Promise<void> {
  const parent = path.dirname(dir);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  try {
    await mkdir(dir, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
  const st = await lstat(dir);
  if (!st.isDirectory()) {
    throw new ApiKeyError(
      500,
      `Refusing to use ${dir}: it is not a directory (a symlink or file is there).`,
    );
  }
  if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
    await chmod(dir, 0o700);
  }
}

async function assertRegularFile(file: string): Promise<void> {
  const st = await lstat(file);
  if (!st.isFile()) {
    throw new ApiKeyError(500, `Refusing to read ${file}: it is not a regular file.`);
  }
  if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
    await chmod(file, 0o600);
  }
}

export class ApiKeyStore {
  readonly secretsDir: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly entries = new Map<ApiKeyId, StoredEntry>();
  private loaded = false;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(opts: ApiKeyStoreOptions = {}) {
    this.secretsDir = opts.secretsDir ?? defaultSecretsDir();
    this.env = opts.env ?? process.env;
  }

  /** Load any persisted encrypted keys into memory (safe to call multiple times). */
  async load(): Promise<void> {
    if (this.loaded) return;
    const keyPath = path.join(this.secretsDir, KEY_FILE);
    const dataPath = path.join(this.secretsDir, DATA_FILE);
    let keyBuf: Buffer;
    let raw: string;
    try {
      await assertRegularFile(keyPath);
      await assertRegularFile(dataPath);
      keyBuf = Buffer.from((await readFile(keyPath, 'utf8')).trim(), 'hex');
      raw = await readFile(dataPath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        this.loaded = true;
        return;
      }
      throw err;
    }
    if (keyBuf.length !== 32) {
      throw new ApiKeyError(500, 'The API key vault encryption key is malformed.');
    }
    const payload = JSON.parse(raw) as Partial<EncryptedPayload>;
    if (
      payload.v !== 1 ||
      payload.alg !== 'aes-256-gcm' ||
      typeof payload.iv !== 'string' ||
      typeof payload.tag !== 'string' ||
      typeof payload.data !== 'string'
    ) {
      throw new ApiKeyError(500, 'The encrypted API key vault format is unrecognized.');
    }
    const decipher = createDecipheriv('aes-256-gcm', keyBuf, Buffer.from(payload.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(payload.tag, 'base64'));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(payload.data, 'base64')),
      decipher.final(),
    ]).toString('utf8');
    const parsed = JSON.parse(plain) as Record<string, unknown>;
    this.entries.clear();
    for (const spec of API_KEY_SPECS) {
      const rec = Object.hasOwn(parsed, spec.id)
        ? (parsed[spec.id] as { value?: unknown; updatedAt?: unknown } | undefined)
        : undefined;
      if (rec && typeof rec.value === 'string' && rec.value.trim()) {
        this.entries.set(spec.id, {
          value: rec.value.trim(),
          updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : '',
        });
      }
    }
    this.loaded = true;
  }

  private async loadOrCreateMasterKey(): Promise<Buffer> {
    await ensureSecretsDir(this.secretsDir);
    const keyPath = path.join(this.secretsDir, KEY_FILE);
    try {
      await assertRegularFile(keyPath);
      const existing = Buffer.from((await readFile(keyPath, 'utf8')).trim(), 'hex');
      if (existing.length === 32) return existing;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    const fresh = randomBytes(32);
    try {
      await writeFile(keyPath, `${fresh.toString('hex')}\n`, { mode: 0o600, flag: 'wx' });
      return fresh;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        await assertRegularFile(keyPath);
        const existing = Buffer.from((await readFile(keyPath, 'utf8')).trim(), 'hex');
        if (existing.length === 32) return existing;
      }
      throw err;
    }
  }

  private async persist(): Promise<void> {
    const keyBuf = await this.loadOrCreateMasterKey();
    const plainObj: Record<string, StoredEntry> = Object.create(null) as Record<
      string,
      StoredEntry
    >;
    for (const [id, entry] of this.entries) {
      plainObj[id] = entry;
    }
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', keyBuf, iv);
    const encrypted = Buffer.concat([
      cipher.update(JSON.stringify(plainObj), 'utf8'),
      cipher.final(),
    ]);
    const payload: EncryptedPayload = {
      v: 1,
      alg: 'aes-256-gcm',
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: encrypted.toString('base64'),
    };
    const dataPath = path.join(this.secretsDir, DATA_FILE);
    await writeFileAtomic(dataPath, `${JSON.stringify(payload, null, 2)}\n`, 0o600);
  }

  private envValue(spec: ApiKeySpec): string {
    const primary = this.env[spec.envVar]?.trim();
    if (primary) return primary;
    for (const fb of spec.fallbackEnvVars) {
      const v = this.env[fb]?.trim();
      if (v) return v;
    }
    return '';
  }

  /**
   * Resolve the active secret for a single provider (vault takes precedence over process env).
   * Intended only for in-process callers that own this provider — never expose over HTTP or pass
   * into child agent environments.
   */
  get(id: ApiKeyId): string {
    const fromVault = this.entries.get(id)?.value;
    if (fromVault) return fromVault;
    const spec = SPEC_BY_ID.get(id);
    return spec ? this.envValue(spec) : '';
  }

  /** Every non-empty secret currently known (vault + env), for scrubbing error messages and logs. */
  allSecrets(): string[] {
    const out: string[] = [];
    for (const spec of API_KEY_SPECS) {
      const v = this.entries.get(spec.id)?.value;
      if (v) out.push(v);
      const e = this.envValue(spec);
      if (e && e !== v) out.push(e);
    }
    return out;
  }

  /** Scrub any known API key from an error or log message before returning it to the page. */
  redact(text: string): string {
    let out = text;
    for (const secret of this.allSecrets()) {
      if (secret.length >= 6) out = out.split(secret).join('[redacted]');
    }
    return out;
  }

  /** Store or update a provider API key in the encrypted vault. Never returns the raw key. */
  async set(id: ApiKeyId, rawValue: string): Promise<ApiKeyPublicInfo> {
    if (!isApiKeyId(id)) throw new ApiKeyError(400, 'Unknown API key provider.');
    const value = rawValue.trim();
    if (!value) throw new ApiKeyError(400, 'Paste an API key before saving.');
    if (value.length > MAX_KEY_LENGTH) {
      throw new ApiKeyError(400, `API key exceeds ${MAX_KEY_LENGTH} characters.`);
    }
    // Refuse control characters / newlines that would corrupt HTTP headers.
    if (/[\r\n\0]/.test(value)) {
      throw new ApiKeyError(400, 'API key cannot contain line breaks or control characters.');
    }
    await this.load();
    const run = this.writeChain.then(async () => {
      this.entries.set(id, { value, updatedAt: new Date().toISOString() });
      await this.persist();
    });
    this.writeChain = run.catch(() => undefined);
    await run;
    return this.describe(id);
  }

  /** Remove a provider API key from the encrypted vault (env fallback still applies if set). */
  async delete(id: ApiKeyId): Promise<ApiKeyPublicInfo> {
    if (!isApiKeyId(id)) throw new ApiKeyError(400, 'Unknown API key provider.');
    await this.load();
    const run = this.writeChain.then(async () => {
      this.entries.delete(id);
      await this.persist();
    });
    this.writeChain = run.catch(() => undefined);
    await run;
    return this.describe(id);
  }

  private describe(id: ApiKeyId): ApiKeyPublicInfo {
    const spec = SPEC_BY_ID.get(id)!;
    const vaultEntry = this.entries.get(id);
    const envVal = this.envValue(spec);
    const hasVaultKey = Boolean(vaultEntry?.value);
    const hasEnvKey = Boolean(envVal);
    const source: 'vault' | 'env' | 'none' = hasVaultKey ? 'vault' : hasEnvKey ? 'env' : 'none';
    const activeVal = vaultEntry?.value || envVal;
    return {
      id: spec.id,
      label: spec.label,
      envVar: spec.envVar,
      usedBy: spec.usedBy,
      description: spec.description,
      helpUrl: spec.helpUrl,
      configured: Boolean(activeVal),
      source,
      hasVaultKey,
      hasEnvKey,
      maskedPreview: activeVal ? maskApiKey(activeVal) : null,
      updatedAt: vaultEntry?.updatedAt ?? null,
    };
  }

  /** Public status summary for Settings → API keys (never includes raw secrets). */
  status(): ApiKeyStoreStatus {
    return {
      storage: 'Encrypted local vault (AES-256-GCM, owner-only 0600, outside paper workspaces)',
      storageDir: this.secretsDir,
      keys: API_KEY_SPECS.map((s) => this.describe(s.id)),
    };
  }
}
