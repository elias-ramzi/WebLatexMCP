import { afterEach, describe, expect, it, vi } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { ChatManager } from '../../src/ui/chatEngine.js';
import { ChatStore } from '../../src/ui/chatStore.js';
import { userItem } from '../../src/ui/chatItems.js';
import { uiSessionId } from '../../src/ui/chatEngine.js';
import type { AgentBackend } from '../../src/ui/agents.js';

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function workspace(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wlm-chat-scope-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

describe('isolated chat scopes', () => {
  it('keeps equal paper ids in separate namespaces and leaves the legacy store unchanged', async () => {
    const ws = await workspace();
    const legacy = new ChatStore(ws);
    const a = new ChatStore(ws, { namespace: 'scope-a' });
    const b = new ChatStore(ws, { namespace: 'scope-b' });
    await legacy.append('demo', [userItem('legacy')]);
    await a.append('demo', [userItem('from A')]);
    await b.append('demo', [userItem('from B')]);
    await a.setMeta('demo', { model: 'a-model', sessionId: 'a-session' });
    await b.setMeta('demo', { model: 'b-model', sessionId: 'b-session' });

    expect((await legacy.read('demo')).items.map((item) => item.k)).toEqual(['user']);
    expect((await a.read('demo')).items[0]).toMatchObject({ text: 'from A' });
    expect((await b.read('demo')).items[0]).toMatchObject({ text: 'from B' });
    expect((await a.meta('demo')).model).toBe('a-model');
    expect((await b.meta('demo')).model).toBe('b-model');
    await a.reset('demo');
    expect((await a.read('demo')).items).toEqual([]);
    expect((await b.read('demo')).items).toHaveLength(1);
    expect((await legacy.read('demo')).items).toHaveLength(1);
  });

  it('takes a lazy snapshot without endpoint, cwd, availability, or agent start work', async () => {
    const ws = await workspace();
    const endpoint = vi.fn(async () => {
      throw new Error('endpoint must not be read');
    });
    const paperDir = vi.fn(async () => {
      throw new Error('cwd must not be read');
    });
    const paperCodeDir = vi.fn(async () => {
      throw new Error('linked cwd must not be read');
    });
    const backend: AgentBackend = {
      id: 'claude',
      label: 'Fake',
      models: [],
      listModels: vi.fn(async () => {
        throw new Error('models must not be probed');
      }),
      unavailable: vi.fn(async () => {
        throw new Error('availability must not be probed');
      }),
      start: vi.fn(async () => {
        throw new Error('agent must not start');
      }),
    };
    const manager = new ChatManager({
      workspaceRoot: ws,
      store: new ChatStore(ws, { namespace: 'scope-a' }),
      sessionNamespace: 'scope-a',
      backends: [backend],
      endpoint,
      paperDir,
      paperCodeDir,
      env: {},
      allowFallbackCwd: false,
    });
    await expect(manager.snapshot('demo')).resolves.toMatchObject({
      status: 'off',
      agent: 'claude',
      mode: 'auto',
    });
    expect(endpoint).not.toHaveBeenCalled();
    expect(paperDir).not.toHaveBeenCalled();
    expect(paperCodeDir).not.toHaveBeenCalled();
    expect(backend.listModels).not.toHaveBeenCalled();
    expect(backend.unavailable).not.toHaveBeenCalled();
    expect(backend.start).not.toHaveBeenCalled();
    await manager.close();
    await manager.close();
  });

  it('keeps archived conversations in their own namespace', async () => {
    const ws = await workspace();
    const a = new ChatStore(ws, { namespace: 'scope-a' });
    const b = new ChatStore(ws, { namespace: 'scope-b' });
    await a.append('demo', [userItem('A archived')]);
    await a.reset('demo');
    await new Promise((resolve) => setTimeout(resolve, 15));
    await b.append('demo', [userItem('B archived')]);
    await b.reset('demo');
    await a.append('demo', [userItem('A live')]);
    await b.append('demo', [userItem('B live')]);

    const aArchives = await a.listArchives('demo');
    const bArchives = await b.listArchives('demo');
    expect(aArchives.map((archive) => archive.preview)).toEqual(['A archived']);
    expect(bArchives.map((archive) => archive.preview)).toEqual(['B archived']);

    await a.restoreArchive('demo', aArchives[0]!.stamp);
    expect((await a.read('demo')).items).toHaveLength(1);
    expect((await a.read('demo')).items[0]).toMatchObject({ text: 'A archived' });
    expect((await b.read('demo')).items).toHaveLength(1);
    expect((await b.read('demo')).items[0]).toMatchObject({ text: 'B live' });
    expect((await a.listArchives('demo')).map((archive) => archive.preview)).toEqual(['A live']);
    expect((await b.listArchives('demo')).map((archive) => archive.preview)).toEqual([
      'B archived',
    ]);
  });

  it('recreates a custom chat directory for append and metadata retries', async () => {
    const ws = await workspace();
    const directory = path.join(ws, 'private-chats');
    const ensureDir = async (): Promise<string> => {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      return directory;
    };
    const store = new ChatStore(ws, { namespace: 'scope-a', directory, ensureDir });
    await store.append('demo', [userItem('first')]);
    await store.setMeta('demo', { sessionId: 'session' });

    await rm(directory, { recursive: true, force: true });
    await store.append('demo', [userItem('second')]);
    await rm(directory, { recursive: true, force: true });
    await store.setMeta('demo', { model: 'model' });

    expect((await store.read('demo')).items).toHaveLength(2);
    expect((await store.meta('demo')).model).toBe('model');
  });

  it('names nested agent sessions by both outer scope and paper', () => {
    expect(uiSessionId('demo')).toBe(uiSessionId('demo'));
    expect(uiSessionId('demo', 'scope-a')).not.toBe(uiSessionId('demo', 'scope-b'));
    expect(uiSessionId('demo', 'scope-a')).not.toBe(uiSessionId('other', 'scope-a'));
  });
});
