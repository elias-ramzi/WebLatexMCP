import { afterEach, describe, expect, it, vi } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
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
    const backend: AgentBackend = {
      id: 'claude',
      label: 'Fake',
      models: [],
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
      env: {},
      allowFallbackCwd: false,
    });
    await expect(manager.snapshot('demo')).resolves.toMatchObject({
      status: 'off',
      agent: 'claude',
      mode: 'default',
    });
    expect(endpoint).not.toHaveBeenCalled();
    expect(paperDir).not.toHaveBeenCalled();
    expect(backend.unavailable).not.toHaveBeenCalled();
    expect(backend.start).not.toHaveBeenCalled();
    await manager.close();
    await manager.close();
  });

  it('names nested agent sessions by both outer scope and paper', () => {
    expect(uiSessionId('demo')).toBe(uiSessionId('demo'));
    expect(uiSessionId('demo', 'scope-a')).not.toBe(uiSessionId('demo', 'scope-b'));
    expect(uiSessionId('demo', 'scope-a')).not.toBe(uiSessionId('other', 'scope-a'));
  });
});
