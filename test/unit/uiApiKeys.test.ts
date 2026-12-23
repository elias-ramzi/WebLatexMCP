import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { ApiKeyError, ApiKeyStore, maskApiKey } from '../../src/ui/apiKeyStore.js';
import { createAgentBackends } from '../../src/ui/agents/registry.js';
import { VoiceService } from '../../src/ui/voice.js';
import { UiServer, type UiBackend } from '../../src/ui/uiServer.js';
import { ChatManager } from '../../src/ui/chatEngine.js';
import { ChatStore } from '../../src/ui/chatStore.js';
import { PaperMetaStore } from '../../src/ui/paperMeta.js';
import { packageRoot } from '../../src/ui/uiFiles.js';

const TOKEN = 'test-keys-token-456';

describe('ApiKeyStore security and persistence', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function tempSecretsDir(): string {
    const base = mkdtempSync(path.join(tmpdir(), 'wlm-keys-'));
    dirs.push(base);
    return path.join(base, '.secrets');
  }

  it('encrypts keys at rest with owner-only 0700/0600 permissions and reloads across restarts', async () => {
    const secretsDir = tempSecretsDir();
    const secret = 'AIzaSy-super-secret-gemini-key-9876';
    const beforeEnv = process.env.GEMINI_API_KEY;

    const store1 = new ApiKeyStore({ secretsDir, env: {} });
    const info = await store1.set('gemini', secret);

    // Never mutates process.env so child agents (Claude/Codex/Bash) cannot inherit it.
    expect(process.env.GEMINI_API_KEY).toBe(beforeEnv);
    expect(info.configured).toBe(true);
    expect(info.source).toBe('vault');
    expect(info.maskedPreview).toBe('••••9876');
    expect(JSON.stringify(info)).not.toContain(secret);

    // On-disk file is AES-256-GCM ciphertext, never plaintext.
    const encRaw = readFileSync(path.join(secretsDir, 'api-keys.enc'), 'utf8');
    expect(encRaw).not.toContain(secret);
    expect(encRaw).toContain('"alg": "aes-256-gcm"');

    if (process.platform !== 'win32') {
      expect(statSync(secretsDir).mode & 0o777).toBe(0o700);
      expect(statSync(path.join(secretsDir, 'vault.key')).mode & 0o777).toBe(0o600);
      expect(statSync(path.join(secretsDir, 'api-keys.enc')).mode & 0o777).toBe(0o600);
    }

    // A fresh instance reloads the persisted key cleanly.
    const store2 = new ApiKeyStore({ secretsDir, env: {} });
    await store2.load();
    expect(store2.get('gemini')).toBe(secret);
    expect(store2.status().keys.find((k) => k.id === 'gemini')?.maskedPreview).toBe('••••9876');

    // Deleting removes it from memory and disk.
    await store2.delete('gemini');
    const store3 = new ApiKeyStore({ secretsDir, env: {} });
    await store3.load();
    expect(store3.get('gemini')).toBe('');
  });

  it('refuses invalid keys, control characters, and symlinked vault directories', async () => {
    const secretsDir = tempSecretsDir();
    const store = new ApiKeyStore({ secretsDir, env: {} });

    await expect(store.set('gemini', '   ')).rejects.toBeInstanceOf(ApiKeyError);
    await expect(store.set('gemini', 'bad\nkey')).rejects.toMatchObject({ status: 400 });
    expect(maskApiKey('short')).toBe('••••••••');
    expect(maskApiKey('1234567890abcd')).toBe('••••abcd');

    // Symlinked secrets directory is refused.
    const base = mkdtempSync(path.join(tmpdir(), 'wlm-sym-'));
    dirs.push(base);
    const target = path.join(base, 'real');
    const link = path.join(base, 'link');
    symlinkSync(target, link);
    const symStore = new ApiKeyStore({ secretsDir: link, env: {} });
    await expect(symStore.set('gemini', 'valid-key-123456')).rejects.toThrow(/not a directory/i);
  });

  it('activates Gemini and Mistral backends dynamically without restart while keeping secrets redacted', async () => {
    const secretsDir = tempSecretsDir();
    const apiKeys = new ApiKeyStore({ secretsDir, env: {} });
    const backends = createAgentBackends({ apiKeys });
    const gemini = backends.find((b) => b.id === 'gemini')!;
    const mistral = backends.find((b) => b.id === 'mistral')!;

    expect(await gemini.unavailable()).toContain('Settings → API keys');
    expect(await mistral.unavailable()).toContain('Settings → API keys');

    await apiKeys.set('gemini', 'AIzaSy-live-gemini-key-1234');
    await apiKeys.set('mistral', 'msk-live-mistral-key-5678');

    expect(await gemini.unavailable()).toBeUndefined();
    expect(await mistral.unavailable()).toBeUndefined();
    expect(apiKeys.redact('Upstream rejected AIzaSy-live-gemini-key-1234!')).toBe(
      'Upstream rejected [redacted]!',
    );
  });
});

describe('UiServer /api/keys security', () => {
  const dirs: string[] = [];
  let server: UiServer | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  async function boot(): Promise<{ base: string; server: UiServer; apiKeys: ApiKeyStore }> {
    const dir = mkdtempSync(path.join(tmpdir(), 'wlm-ui-keys-'));
    dirs.push(dir);
    const secretsDir = path.join(dir, 'outside-secrets');
    const apiKeys = new ApiKeyStore({ secretsDir, env: {} });
    await apiKeys.load();
    const voice = new VoiceService({ env: {}, apiKeys });
    const backend: UiBackend = {
      async call(name) {
        if (name === 'list_projects') {
          return {
            text: '',
            structured: { projects: [{ project: 'paper-a', mode: 'local', cloned: true }] },
            isError: false,
          };
        }
        return { text: 'ok', structured: {}, isError: false };
      },
    };
    const chats = new ChatManager({
      workspaceRoot: dir,
      store: new ChatStore(dir),
      endpoint: async () => ({ url: 'http://127.0.0.1:1/mcp', token: 't' }),
      apiKeys,
      skills: [],
    });
    server = new UiServer({
      token: TOKEN,
      staticDir: path.join(packageRoot(), 'ui'),
      backend,
      papers: new PaperMetaStore(dir),
      chats,
      workspaceRoot: dir,
      apiKeys,
      voice,
    });
    const port = await server.start(0);
    return { base: `http://127.0.0.1:${port}`, server, apiKeys };
  }

  it('serves write-only /api/keys, updates voice state live, and blocks remote phone access', async () => {
    const { base, server: uiServer } = await boot();
    const headers = {
      'content-type': 'application/json',
      'x-wlm-token': TOKEN,
      origin: base,
    };

    // Unauthenticated call is refused.
    expect((await fetch(`${base}/api/keys`)).status).toBe(401);

    // Page includes the Settings → API keys dialog.
    const html = await (await fetch(`${base}/?token=${TOKEN}`)).text();
    expect(html).toContain('id="keys-dlg"');
    expect(html).toContain('id="set-keys"');

    // Save a Gemini key via POST /api/keys and verify it is never echoed back.
    const secret = 'AIzaSy-never-echo-this-key-4321';
    const saveRes = await fetch(`${base}/api/keys`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ op: 'set', id: 'gemini', value: secret }),
    });
    expect(saveRes.status).toBe(200);
    const saveText = await saveRes.text();
    expect(saveText).not.toContain(secret);
    const saved = JSON.parse(saveText) as {
      ok: boolean;
      key: { maskedPreview: string; source: string };
      voice: { providers: { gemini: { ok: boolean } } };
    };
    expect(saved.ok).toBe(true);
    expect(saved.key.source).toBe('vault');
    expect(saved.key.maskedPreview).toBe('••••4321');
    expect(saved.voice.providers.gemini.ok).toBe(true);

    // GET /api/keys never leaks the raw secret.
    const getRes = await fetch(`${base}/api/keys`, { headers });
    const getText = await getRes.text();
    expect(getRes.status).toBe(200);
    expect(getText).not.toContain(secret);
    expect(getText).toContain('••••4321');

    // Paired phones (handleRemote) are completely blocked from /api/keys.
    const remoteServer = http.createServer((req, res) => {
      void uiServer.handleRemote(req, res);
    });
    await new Promise<void>((resolve) => remoteServer.listen(0, '127.0.0.1', () => resolve()));
    const rPort = (remoteServer.address() as { port: number }).port;
    try {
      const rGet = await fetch(`http://127.0.0.1:${rPort}/api/keys`);
      expect(rGet.status).toBe(404);
      const rPost = await fetch(`http://127.0.0.1:${rPort}/api/keys`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'set', id: 'gemini', value: 'hijack' }),
      });
      expect(rPost.status).toBe(404);
    } finally {
      await new Promise<void>((resolve) => remoteServer.close(() => resolve()));
    }
  });
});
