import { describe, expect, it, afterEach } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdtemp, readdir, readFile, rm, mkdir, writeFile } from 'node:fs/promises';
import { ProjectRegistry } from '../../src/services/projectRegistry.js';
import {
  PaperMetaStore,
  UiInputError,
  orderedIds,
  parsePapersFile,
} from '../../src/ui/paperMeta.js';
import {
  clipInput,
  contextTokens,
  contextWindow,
  displayToolName,
  itemsFromMessage,
  summarizeToolInput,
  userItem,
  MAX_INPUT_VALUE_CHARS,
} from '../../src/ui/chatItems.js';
import { ChatStore } from '../../src/ui/chatStore.js';
import {
  ChatError,
  ChatManager,
  expandSkillInvocation,
  suggestionRules,
  uiSystemPrompt,
} from '../../src/ui/chatEngine.js';
import type { Skill } from '../../src/lib/skills.js';
import type {
  AgentBackend,
  AgentMessage,
  AgentSession,
  AgentStartContext,
  UserInput,
} from '../../src/ui/agents.js';
import {
  claudeBackend,
  TOKEN_VAR,
  type QueryLike,
  type StartArgs,
} from '../../src/ui/agents/claude.js';
import {
  UiServer,
  defaultPaperName,
  pageCsp,
  parseCloneCommand,
  tokenMatches,
  type UiServerOptions,
} from '../../src/ui/uiServer.js';
import { DEV_CHAT } from '../../src/ui/devMode.js';
import { liveChildArgs, parseUiArgs } from '../../src/ui/uiCommand.js';
import { readUiInfo, removeUiInfo, writeUiInfo } from '../../src/ui/uiFiles.js';
import type { ToolAnswer } from '../../src/ui/daemonClient.js';
import {
  LocalChangesOverwriteError,
  UntrackedOverwriteError,
  uncommittedModificationsMessage,
} from '../../src/services/gitService.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});
async function tmp(): Promise<string> {
  const d = await mkdtemp(path.join(os.tmpdir(), 'wlm-ui-'));
  dirs.push(d);
  return d;
}

describe('PaperMetaStore', () => {
  it('keeps titles, groups, labels and order in .ui/papers.json', async () => {
    const ws = await tmp();
    const store = new PaperMetaStore(ws);
    const g = await store.addGroup('  Thesis ');
    expect(g.name).toBe('Thesis');
    await store.setPaper('paper one', {
      title: 'My paper',
      group: g.id,
      labels: ['draft', 'draft', 'ICLR'],
    });
    await store.orderPapers(['b', 'paper one']);
    const again = await new PaperMetaStore(ws).read();
    expect(again.groups).toEqual([g]);
    expect(again.papers['paper one']).toEqual({
      title: 'My paper',
      group: g.id,
      labels: ['draft', 'ICLR'],
    });
    expect(again.order).toEqual(['b', 'paper one']);
  });

  it('keeps an id named __proto__ as a key, and a null-prototype map in memory', async () => {
    const ws = await tmp();
    const store = new PaperMetaStore(ws);
    await store.setPaper('__proto__', { labels: ['x'] });
    const text = await readFile(store.file, 'utf8');
    expect(JSON.parse(text).papers).toHaveProperty(['__proto__']);
    const state = await new PaperMetaStore(ws).read();
    expect(Object.getPrototypeOf(state.papers)).toBe(null);
    expect(state.papers['__proto__']?.labels).toEqual(['x']);
  });

  it('refuses control characters, empty names and too many labels', async () => {
    const store = new PaperMetaStore(await tmp());
    await expect(store.addGroup('a\nb')).rejects.toBeInstanceOf(UiInputError);
    await expect(store.addGroup('   ')).rejects.toThrow(/empty/);
    await expect(store.setPaper('p', { labels: ['a‮b'] })).rejects.toThrow(/control/);
    await expect(
      store.setPaper('p', { labels: Array.from({ length: 21 }, (_, i) => `l${i}`) }),
    ).rejects.toThrow(/at most 20/);
    await expect(store.setPaper('p', { group: 'g-nope' })).rejects.toThrow(/no such group/);
  });

  it('deletes a group without its papers, and reorders groups', async () => {
    const store = new PaperMetaStore(await tmp());
    const a = await store.addGroup('A');
    const b = await store.addGroup('B');
    await store.setPaper('p', { group: a.id });
    await store.orderGroups([b.id]);
    expect((await store.read()).groups.map((g) => g.name)).toEqual(['B', 'A']);
    await store.deleteGroup(a.id);
    const s = await store.read();
    expect(s.groups.map((g) => g.name)).toEqual(['B']);
    expect(s.papers.p?.group).toBeUndefined();
  });

  it('reads a damaged file for what is well formed', () => {
    const s = parsePapersFile(
      '{"groups":[{"id":"g1","name":"A"},{"id":"g1","name":"dup"},3],' +
        '"papers":{"p":{"group":"gone","labels":["x",4]}},"order":["p","p",1]}',
    );
    expect(s.groups).toEqual([{ id: 'g1', name: 'A' }]);
    expect(s.papers.p).toEqual({ labels: ['x'] });
    expect(s.order).toEqual(['p']);
    expect(parsePapersFile('not json').groups).toEqual([]);
  });

  it('orders ids: stored ones first, the rest by name', () => {
    expect(orderedIds(['c', 'a', 'b', 'z'], ['z', 'b'])).toEqual(['z', 'b', 'a', 'c']);
  });
});

describe('chat items', () => {
  const now = new Date('2026-11-14T10:00:00Z');

  it('turns an assistant message into text, thinking and tool items', () => {
    const items = itemsFromMessage(
      {
        type: 'assistant',
        parent_tool_use_id: null,
        message: {
          content: [
            { type: 'thinking', thinking: 'hmm' },
            { type: 'text', text: 'Compiling.' },
            {
              type: 'tool_use',
              id: 't1',
              name: 'mcp__web-latex-mcp__edit_file',
              input: {
                path: 'main.tex',
                edits: [{ oldString: 'a', newString: 'b' }],
                compile: true,
              },
            },
          ],
        },
      },
      now,
    );
    expect(items.map((i) => i.k)).toEqual(['thinking', 'text', 'tool']);
    expect(items[2]).toMatchObject({
      k: 'tool',
      id: 't1',
      name: 'edit_file',
      summary: 'main.tex · 1 edit · then compile',
    });
    expect((items[2] as unknown as { input: { edits: unknown[] } }).input.edits).toEqual([
      { oldString: 'a', newString: 'b' },
    ]);
  });

  it('turns tool results into result items, and leaves out a subagent’s own messages', () => {
    expect(
      itemsFromMessage({
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'ok' }] },
            { type: 'tool_result', tool_use_id: 't2', content: 'boom', is_error: true },
          ],
        },
      }),
    ).toEqual([
      { k: 'result', id: 't1', text: 'ok', error: false },
      { k: 'result', id: 't2', text: 'boom', error: true },
    ]);
    expect(
      itemsFromMessage(
        {
          type: 'assistant',
          parent_tool_use_id: 'agent-1',
          message: { content: [{ type: 'text', text: 'inner' }] },
        },
        now,
      ),
    ).toEqual([{ k: 'text', text: 'inner', t: now.toISOString(), parentToolUseId: 'agent-1' }]);
  });

  it('notes a failed turn, says nothing of a successful one', () => {
    expect(itemsFromMessage({ type: 'result', subtype: 'success', is_error: false })).toEqual([]);
    expect(
      itemsFromMessage({ type: 'result', subtype: 'error_during_execution', errors: ['x'] }, now),
    ).toEqual([{ k: 'note', text: 'x', t: now.toISOString() }]);
  });

  it('names the agent that hit the turn limit', () => {
    expect(itemsFromMessage({ type: 'result', subtype: 'error_max_turns' }, now)).toEqual([
      { k: 'note', text: 'Claude stopped: it reached the limit of turns.', t: now.toISOString() },
    ]);
    expect(
      itemsFromMessage({ type: 'result', subtype: 'error_max_turns' }, now, 'Mistral'),
    ).toEqual([
      { k: 'note', text: 'Mistral stopped: it reached the limit of turns.', t: now.toISOString() },
    ]);
  });

  it('cuts long inputs, names tools and commands', () => {
    const big = clipInput({ content: 'x'.repeat(MAX_INPUT_VALUE_CHARS + 10), n: 2 });
    expect(String(big.content)).toMatch(/10 more characters not shown/);
    expect(big.n).toBe(2);
    expect(displayToolName('mcp__plugin_web-latex-mcp_web-latex-mcp__compile')).toBe('compile');
    expect(displayToolName('Bash')).toBe('Bash');
    expect(summarizeToolInput({ query: 'deep metric learning', maxResults: 5 })).toBe(
      'deep metric learning',
    );
    expect(userItem('/review-paper main.tex', now)).toMatchObject({ k: 'cmd' });
    expect(userItem('/ not a command', now)).toMatchObject({ k: 'user' });
    expect(userItem('/ not a command', now)).not.toHaveProperty('viaVoice');
    expect(userItem('from voice', now, true)).toMatchObject({ k: 'user', viaVoice: true });
    expect(userItem('/compile', now, true)).not.toHaveProperty('viaVoice');
  });

  it('reads the context from usage and the window from a result', () => {
    expect(
      contextTokens({
        type: 'assistant',
        message: { usage: { input_tokens: 10, cache_read_input_tokens: 100, output_tokens: 5 } },
      }),
    ).toBe(115);
    expect(contextWindow({ modelUsage: { a: { contextWindow: 200000 } } })).toBe(200000);
    expect(contextWindow({})).toBeUndefined();
  });
});

describe('ChatStore', () => {
  it('reads from an offset, survives a reload, and restarts after a reset', async () => {
    const ws = await tmp();
    const store = new ChatStore(ws);
    await store.append('p', [userItem('hi'), { k: 'text', text: 'hello', t: 'x' }]);
    const first = await store.read('p', 0);
    expect(first.items).toHaveLength(2);
    expect((await store.read('p', 1, first.epoch)).items).toHaveLength(1);
    await store.setMeta('p', { sessionId: 's1', model: 'opus' });
    const again = new ChatStore(ws);
    expect((await again.read('p')).items).toHaveLength(2);
    expect(await again.meta('p')).toEqual({ paper: 'p', sessionId: 's1', model: 'opus' });
    await again.reset('p');
    const after = await again.read('p', 2, first.epoch);
    expect(after).toMatchObject({ items: [], next: 0, restart: true });
    expect((await again.meta('p')).sessionId).toBeUndefined();
    expect((await again.meta('p')).model).toBe('opus');
  });

  it('never takes another paper’s session from a meta file naming another paper', async () => {
    const ws = await tmp();
    const store = new ChatStore(ws);
    await store.setMeta('a', { sessionId: 'sa' });
    const file = (await import('node:fs/promises')).readdir;
    const names = await file(path.join(ws, '.ui', 'chats'));
    const meta = names.find((n) => n.endsWith('.json')) as string;
    const text = (await readFile(path.join(ws, '.ui', 'chats', meta), 'utf8')).replace(
      '"a"',
      '"b"',
    );
    await writeFile(path.join(ws, '.ui', 'chats', meta), text);
    expect((await new ChatStore(ws).meta('a')).sessionId).toBeUndefined();
  });

  it('lists and restores archived conversations safely and reversibly', async () => {
    const ws = await tmp();
    const store = new ChatStore(ws);
    expect(await store.listArchives('p')).toEqual([]);

    await store.append('p', [
      userItem('First archived message'),
      { k: 'text', text: 'reply 1', t: 't1' },
    ]);
    await store.setMeta('p', { sessionId: 's1', model: 'opus' });
    await store.reset('p');

    await new Promise((r) => setTimeout(r, 15));
    await store.append('p', [
      userItem('Second archived message'),
      { k: 'text', text: 'reply 2', t: 't2' },
    ]);
    await store.setMeta('p', { sessionId: 's2', model: 'opus' });
    await store.reset('p');

    // Add unrelated / unsafe files that listArchives must ignore.
    const chatsDir = path.join(ws, '.ui', 'chats');
    const names = await readdir(chatsDir);
    const key = names.find((n) => n.endsWith('.json'))!.slice(0, -'.json'.length);
    await writeFile(
      path.join(chatsDir, `${key}.bad.stamp.jsonl`),
      '{"k":"user","text":"x","t":"x"}\n',
    );
    await writeFile(
      path.join(chatsDir, `${key}.not_valid.jsonl`),
      '{"k":"user","text":"x","t":"x"}\n',
    );
    await writeFile(path.join(chatsDir, `${'0'.repeat(24)}.2026-01-01T00-00-00-000Z.jsonl`), '');

    const archives = await store.listArchives('p');
    expect(archives).toHaveLength(2);
    expect(archives[0]?.preview).toBe('Second archived message');
    expect(archives[1]?.preview).toBe('First archived message');
    expect(archives[0]!.stamp > archives[1]!.stamp).toBe(true);
    expect(archives[0]!.size).toBeGreaterThan(0);

    // Invalid stamps and missing archives are rejected.
    await expect(store.restoreArchive('p', '../etc')).rejects.toThrow(/Invalid archive/);
    await expect(store.restoreArchive('p', '2026.01.01')).rejects.toThrow(/Invalid archive/);
    await expect(store.restoreArchive('p', '')).rejects.toThrow(/Invalid archive/);
    await expect(store.restoreArchive('p', '2020-01-01T00-00-00-000Z')).rejects.toThrow(
      /No such archived/,
    );

    // Add a live conversation, then restore the first archive — live log is backed up.
    await store.append('p', [userItem('Current live message')]);
    await store.setMeta('p', { sessionId: 's3', model: 'sonnet' });
    const before = await store.read('p');
    await new Promise((r) => setTimeout(r, 15));
    await store.restoreArchive('p', archives[1]!.stamp);

    const after = await store.read('p', before.next, before.epoch);
    expect(after.restart).toBe(true);
    expect(after.items).toHaveLength(2);
    expect(after.items[0]).toMatchObject({ k: 'user', text: 'First archived message' });
    expect((await store.meta('p')).sessionId).toBeUndefined();
    expect((await store.meta('p')).model).toBe('sonnet');

    const afterArchives = await store.listArchives('p');
    expect(afterArchives).toHaveLength(2);
    expect(afterArchives.map((a) => a.preview)).toEqual([
      'Current live message',
      'Second archived message',
    ]);
  });
});

/** A stand-in for the SDK's query(): the test feeds it messages and reads what it was sent. */
class FakeQuery implements QueryLike {
  sent: UserInput[] = [];
  interrupted = 0;
  modes: string[] = [];
  private queue: Array<Record<string, unknown>> = [];
  private wake: (() => void) | undefined;
  private done = false;

  constructor(readonly args: StartArgs) {
    void (async () => {
      for await (const m of args.prompt) this.sent.push(m);
    })();
  }

  emit(msg: Record<string, unknown>): void {
    this.queue.push(msg);
    this.wake?.();
  }

  end(): void {
    this.done = true;
    this.wake?.();
  }

  async interrupt(): Promise<void> {
    this.interrupted++;
  }

  async setPermissionMode(mode: string): Promise<void> {
    this.modes.push(mode);
  }

  async *[Symbol.asyncIterator](): AsyncIterator<Record<string, unknown> & { type: string }> {
    for (;;) {
      const m = this.queue.shift();
      if (m) {
        yield m as Record<string, unknown> & { type: string };
        continue;
      }
      if (this.done) return;
      await new Promise<void>((r) => (this.wake = r));
    }
  }
}

/** A stand-in agent session for the ChatManager tests: emits what the test says, takes the input. */
class FakeSession implements AgentSession {
  sent: UserInput[] = [];
  interrupted = 0;
  modes: string[] = [];
  closed = false;
  private queue: AgentMessage[] = [];
  private wake: (() => void) | undefined;
  private done = false;

  constructor(readonly ctx: AgentStartContext) {
    void (async () => {
      for await (const m of ctx.input) this.sent.push(m);
    })();
  }

  emit(msg: AgentMessage): void {
    this.queue.push(msg);
    this.wake?.();
  }

  end(): void {
    this.done = true;
    this.wake?.();
  }

  async interrupt(): Promise<void> {
    this.interrupted++;
  }

  async setPermissionMode(mode: string): Promise<void> {
    this.modes.push(mode);
  }

  close(): void {
    this.closed = true;
    this.end();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<AgentMessage> {
    for (;;) {
      const m = this.queue.shift();
      if (m) {
        yield m;
        continue;
      }
      if (this.done) return;
      await new Promise<void>((r) => (this.wake = r));
    }
  }
}

/** A test agent: `id` with an optional reason it cannot run; every `start` is a FakeSession. */
function testBackend(
  id = 'claude',
  opts: { error?: string; efforts?: string[] } = {},
): { backend: AgentBackend; sessions: FakeSession[] } {
  const sessions: FakeSession[] = [];
  const backend: AgentBackend = {
    id,
    label: id === 'claude' ? 'Claude' : id[0]!.toUpperCase() + id.slice(1),
    models: [{ id: '', label: 'Default' }],
    ...(opts.efforts ? { efforts: opts.efforts } : {}),
    unavailable: async () => opts.error,
    start: (ctx) => {
      const s = new FakeSession(ctx);
      sessions.push(s);
      return Promise.resolve(s);
    },
  };
  return { backend, sessions };
}

/** A start context as a backend gets it, with the paper's folder and the daemon's endpoint. */
function ctxLike(over: Partial<AgentStartContext> = {}): AgentStartContext {
  return {
    paper: 'p',
    cwd: '/paper',
    endpoint: { url: 'http://127.0.0.1:1/mcp', token: 'secret-token' },
    meta: {},
    sessionId: 'ui-abc',
    systemPrompt: 'be nice',
    input: (async function* () {})(),
    abort: new AbortController(),
    requestPermission: async () => ({ behavior: 'deny' as const, message: 'no' }),
    log: () => undefined,
    env: {},
    ...over,
  };
}

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 20));
/** Wait (up to 5 s) until `check` holds: the engine works off a message pump. */
async function until(check: () => Promise<boolean> | boolean): Promise<void> {
  for (let i = 0; i < 250; i++) {
    if (await check()) return;
    await settle();
  }
  throw new Error('timed out waiting');
}

async function manager(
  opts: { backends?: AgentBackend[]; dev?: { repo: string; prompt: string } } = {},
): Promise<{ mgr: ChatManager; ws: string; sessions: FakeSession[] }> {
  const ws = await tmp();
  const tb = testBackend();
  const mgr = new ChatManager({
    workspaceRoot: ws,
    store: new ChatStore(ws),
    endpoint: async () => ({ url: 'http://127.0.0.1:1/mcp', token: 'secret-token' }),
    paperDir: async () => ws,
    backends: opts.backends ?? [tb.backend],
    ...(opts.dev ? { dev: opts.dev } : {}),
    log: () => undefined,
  });
  return { mgr, ws, sessions: tb.sessions };
}

describe('the Claude backend', () => {
  it('runs the SDK query with the daemon MCP config, the token in its environment only', async () => {
    const queries: FakeQuery[] = [];
    const backend = claudeBackend({
      loadQuery: async () => ({
        query: (args) => {
          const q = new FakeQuery(args);
          queries.push(q);
          return q;
        },
      }),
    });
    expect(backend.id).toBe('claude');
    expect(backend.label).toBe('Claude');
    expect(backend.efforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(await backend.unavailable()).toBeUndefined();
    const session = await backend.start(
      ctxLike({ meta: { mode: 'default', sessionId: 'S1', model: 'opus', effort: 'high' } }),
    );
    expect(session).toBe(queries[0]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the SDK's options, untyped here
    const o = queries[0]!.args.options as Record<string, any>;
    expect(o.cwd).toBe('/paper');
    expect(JSON.stringify(o.mcpServers)).not.toContain('secret-token');
    expect(o.mcpServers['web-latex-mcp'].headers.authorization).toBe(`Bearer \${${TOKEN_VAR}}`);
    expect(o.env[TOKEN_VAR]).toBe('secret-token');
    expect(o.mcpServers['web-latex-mcp'].headers['x-web-latex-mcp-session']).toBe('ui-abc');
    expect(o.mcpServers['web-latex-mcp'].headers['x-web-latex-mcp-default-project']).toBe('p');
    expect(o.mcpServers['web-latex-mcp'].headers['x-web-latex-mcp-approvals']).toBe('flag');
    expect(o.allowedTools).toEqual(['mcp__web-latex-mcp__*']);
    expect(o.permissionMode).toBe('default');
    expect(o.resume).toBe('S1');
    expect(o.model).toBe('opus');
    expect(o.effort).toBe('high');
    expect(o.systemPrompt).toEqual({ type: 'preset', preset: 'claude_code', append: 'be nice' });
    // a tool the SDK would ask about is the chat's own permission card
    expect(
      await o.canUseTool('Bash', { command: 'ls' }, { signal: new AbortController().signal }),
    ).toEqual({ behavior: 'deny', message: 'no' });
  });

  it('connects the dev chat with no default project', async () => {
    const queries: FakeQuery[] = [];
    const backend = claudeBackend({
      loadQuery: async () => ({
        query: (args) => {
          const q = new FakeQuery(args);
          queries.push(q);
          return q;
        },
      }),
    });
    await backend.start(ctxLike({ dev: true }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the SDK's options, untyped here
    const o = queries[0]!.args.options as Record<string, any>;
    expect(
      o.mcpServers['web-latex-mcp'].headers['x-web-latex-mcp-default-project'],
    ).toBeUndefined();
  });

  it('says why it cannot run when the SDK is missing', async () => {
    const backend = claudeBackend({ loadQuery: async () => ({ error: 'not installed' }) });
    expect(await backend.unavailable()).toBe('not installed');
    await expect(backend.start(ctxLike())).rejects.toThrow('not installed');
  });
});

describe('ChatManager', () => {
  it('exposes agent context and compacts only a supported conversation with a session', async () => {
    const claude = testBackend();
    claude.backend.compaction = true;
    const { mgr } = await manager({ backends: [claude.backend, testBackend('mistral').backend] });
    try {
      await expect(mgr.compact('p')).rejects.toThrow('no conversation');
      await mgr.send('p', 'hello');
      const q = claude.sessions[0]!;
      q.emit({ type: 'system', subtype: 'init', session_id: 'context-session' });
      q.emit({
        type: 'system',
        subtype: 'context_usage',
        context: { tokens: 1500, window: 20000 },
      });
      q.emit({ type: 'result', subtype: 'success' });
      await until(() => mgr.status('p') === 'idle');
      expect(await mgr.snapshot('p')).toMatchObject({
        canCompact: true,
        context: { tokens: 1500, window: 20000 },
      });
      await mgr.compact('p');
      await until(() => q.sent.length === 2);
      expect(q.sent[1]?.message.content).toBe('/compact');
      q.emit({ type: 'system', subtype: 'compact_boundary' });
      q.emit({ type: 'result', subtype: 'success' });
      await until(() => mgr.status('p') === 'idle');
      expect((await mgr.snapshot('p')).context).toBeUndefined();
      expect((await mgr.store.read('p')).items).toContainEqual(
        expect.objectContaining({ k: 'note', text: 'The conversation was compacted.' }),
      );

      await mgr.setAgent('p', 'mistral');
      await mgr.store.setMeta('p', { sessionId: 'other-session' });
      expect((await mgr.snapshot('p')).canCompact).toBeUndefined();
      await expect(mgr.compact('p')).rejects.toThrow('no conversation');
    } finally {
      mgr.stopAll();
    }
  });

  it('starts a session in the paper’s folder, fed by the message queue', async () => {
    const { mgr, sessions, ws } = await manager();
    await mgr.send('p', 'hello');
    const q = sessions[0]!;
    await until(() => q.sent.length > 0);
    expect(q.ctx.cwd).toBe(ws);
    expect(q.ctx.paper).toBe('p');
    expect(q.ctx.endpoint).toEqual({ url: 'http://127.0.0.1:1/mcp', token: 'secret-token' });
    expect(q.ctx.sessionId).toMatch(/^ui-/);
    expect(q.ctx.systemPrompt).toContain('"p"');
    expect(q.sent.map((m) => m.message.content)).toEqual(['hello']);
    q.emit({ type: 'system', subtype: 'init', session_id: 'S1', model: 'opus' });
    q.emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'Hi.' }] } });
    q.emit({ type: 'result', subtype: 'success', session_id: 'S1', modelUsage: {} });
    await until(async () => (await mgr.snapshot('p')).status === 'idle');
    const snap = await mgr.snapshot('p');
    expect(snap.status).toBe('idle');
    expect(snap.agent).toBe('claude');
    expect((await mgr.store.read('p')).items.map((i) => i.k)).toEqual(['user', 'text']);
    expect((await mgr.store.meta('p')).sessionId).toBe('S1');
  });

  it('turns a permission request into a card, and "always" hands back the backend’s rule', async () => {
    const { mgr, sessions } = await manager();
    await mgr.send('p', 'go');
    const q = sessions[0]!;
    const suggestions = [
      {
        type: 'addRules',
        rules: [{ toolName: 'Bash', ruleContent: 'ls:*' }],
        behavior: 'allow',
        destination: 'session',
      },
    ];
    const decision = q.ctx.requestPermission(
      'Bash',
      { command: 'ls' },
      { signal: new AbortController().signal, suggestions },
    );
    const snap = await mgr.snapshot('p');
    expect(snap.status).toBe('waiting');
    expect(snap.asks).toEqual([
      expect.objectContaining({ kind: 'permission', tool: 'Bash', always: ['Bash(ls:*)'] }),
    ]);
    await mgr.answer('p', snap.asks[0]!.id, { decision: 'always' });
    expect(await decision).toEqual({
      behavior: 'allow',
      updatedInput: { command: 'ls' },
      updatedPermissions: suggestions,
    });
    expect((await mgr.snapshot('p')).asks).toEqual([]);
  });

  it('answers a question with the answers, denies with the user’s words, and switches mode on a plan', async () => {
    const { mgr, sessions } = await manager();
    await mgr.send('p', 'go');
    const q = sessions[0]!;
    const signal = new AbortController().signal;
    const asked = q.ctx.requestPermission(
      'AskUserQuestion',
      { questions: [{ question: 'Q?' }] },
      { signal },
    );
    const denied = q.ctx.requestPermission('Write', { file_path: '/x' }, { signal });
    const plan = q.ctx.requestPermission('ExitPlanMode', { plan: '# Plan' }, { signal });
    const asks = (await mgr.snapshot('p')).asks;
    expect(asks.map((a) => a.kind)).toEqual(['question', 'permission', 'plan']);
    await mgr.answer('p', asks[0]!.id, { decision: 'allow', answers: { 'Q?': 'yes' } });
    await mgr.answer('p', asks[1]!.id, { decision: 'deny', message: 'not there' });
    await mgr.answer('p', asks[2]!.id, { decision: 'allow', mode: 'acceptEdits' });
    expect(await asked).toEqual({
      behavior: 'allow',
      updatedInput: { questions: [{ question: 'Q?' }], answers: { 'Q?': 'yes' } },
    });
    expect(await denied).toEqual({ behavior: 'deny', message: 'not there' });
    expect(await plan).toMatchObject({ behavior: 'allow' });
    expect(q.modes).toEqual(['acceptEdits']);
    expect((await mgr.snapshot('p')).mode).toBe('acceptEdits');
    await expect(mgr.answer('p', asks[0]!.id, { decision: 'allow' })).rejects.toBeInstanceOf(
      ChatError,
    );
  });

  it('interrupts: the turn and every pending card', async () => {
    const { mgr, sessions } = await manager();
    await mgr.send('p', 'go');
    const q = sessions[0]!;
    q.emit({ type: 'system', subtype: 'init', session_id: 'S' });
    await until(async () => (await mgr.snapshot('p')).status === 'working');
    const pending = q.ctx.requestPermission(
      'Bash',
      { command: 'x' },
      { signal: new AbortController().signal },
    );
    await mgr.interrupt('p');
    expect(q.interrupted).toBe(1);
    expect(await pending).toMatchObject({ behavior: 'deny', interrupt: true });
    expect((await mgr.store.read('p')).items.at(-1)).toMatchObject({
      k: 'note',
      text: 'Interrupted',
    });
  });

  it('runs the dev chat in the checkout, with its own brief, in Auto mode and no default paper', async () => {
    const { mgr, sessions } = await manager({
      dev: { repo: '/the/checkout', prompt: 'You are the developer.' },
    });
    await mgr.send(DEV_CHAT, 'make the button blue');
    const q = sessions[0]!;
    await until(() => q.sent.length > 0);
    expect(q.ctx.cwd).toBe('/the/checkout');
    expect(q.ctx.meta.mode).toBe('auto');
    expect(q.ctx.systemPrompt).toBe('You are the developer.');
    expect(q.ctx.dev).toBe(true);
    expect(mgr.active()).toBe(true);
    q.emit({ type: 'result', subtype: 'success', session_id: 'S', modelUsage: {} });
    await until(() => !mgr.active());

    const plain = await manager();
    await expect(plain.mgr.send(DEV_CHAT, 'hi')).rejects.toThrow(/dev mode only/);
  });

  it('says why the chat is off when the agent cannot run', async () => {
    const { mgr } = await manager({
      backends: [
        testBackend('claude', { error: 'not installed', efforts: ['low', 'high'] }).backend,
      ],
    });
    expect(await mgr.agentsState()).toMatchObject({
      claude: { ok: false, error: 'not installed', label: 'Claude' },
    });
    await expect(mgr.send('p', 'hi')).rejects.toThrow('not installed');
    await expect(mgr.setMode('p', 'yolo')).rejects.toThrow(/mode must be/);
    await expect(mgr.settings('p', { effort: 'huge' })).rejects.toThrow(/effort must be/);
  });

  it('chats through the agent chosen for the paper', async () => {
    const claude = testBackend('claude', { efforts: ['low', 'high'] });
    const mistral = testBackend('mistral');
    const { mgr } = await manager({ backends: [claude.backend, mistral.backend] });
    expect(Object.keys(await mgr.agentsState())).toEqual(['claude', 'mistral']);
    expect((await mgr.agentsState()).mistral).toMatchObject({ ok: true, label: 'Mistral' });

    await mgr.setAgent('p', 'mistral');
    expect((await mgr.store.meta('p')).agent).toBe('mistral');
    expect((await mgr.snapshot('p')).agent).toBe('mistral');
    await mgr.send('p', 'hi');
    expect(mistral.sessions).toHaveLength(1);
    expect(claude.sessions).toHaveLength(0);
    // an agent without effort levels refuses them
    await expect(mgr.settings('p', { effort: 'max' })).rejects.toThrow(/no effort levels/);
    // switching drops the other agent's session id and starts a session of the new one
    await mgr.store.setMeta('p', {
      sessionId: 'S9',
      model: 'mistral-large-latest',
      effort: 'high',
    });
    await mgr.setAgent('p', 'claude');
    expect((await mgr.store.meta('p')).agent).toBe('claude');
    await mgr.store.setMeta('p', { sessionId: 'late-mistral-turn' }, 'mistral');
    const switched = await mgr.store.meta('p');
    expect(switched.sessionId).toBeUndefined();
    expect(switched.model).toBeUndefined();
    expect(switched.effort).toBeUndefined();
    await mgr.settings('p', { effort: 'high' });
    await expect(mgr.setAgent('p', 'nope')).rejects.toThrow(/Unknown agent/);

    const broken = testBackend('broken', { error: 'no key' });
    const other = await manager({ backends: [claude.backend, broken.backend] });
    await expect(other.mgr.setAgent('p', 'broken')).rejects.toThrow('no key');
  });

  it('tells the agent the PDF is already shown, so it does not open the viewer again', () => {
    const p = uiSystemPrompt('thesis');
    expect(p).toContain('"thesis"');
    expect(p).toMatch(/Do not call the `viewer` tool/);
  });

  it('steers searching and reading to the tools, auto mode included', () => {
    const p = uiSystemPrompt('thesis');
    expect(p).toContain('Search and read the paper with search_files and read_file, not a shell');
    expect(p).toContain('This holds in auto mode too');
  });

  it('words a suggestion as rules', () => {
    expect(
      suggestionRules([
        { type: 'addRules', rules: [{ toolName: 'WebFetch', ruleContent: 'domain:arxiv.org' }] },
        { type: 'setMode', mode: 'acceptEdits' },
        { type: 'addDirectories', directories: ['/tmp/x'] },
      ]),
    ).toEqual(['WebFetch(domain:arxiv.org)', 'mode: acceptEdits', 'directory /tmp/x']);
  });
});

describe('UiServer', () => {
  async function server(
    extra: Partial<UiServerOptions> = {},
  ): Promise<{ srv: UiServer; port: number; ws: string; calls: string[] }> {
    const ws = await tmp();
    const staticDir = path.join(ws, 'static');
    await mkdir(path.join(staticDir, 'js'), { recursive: true });
    await writeFile(path.join(staticDir, 'index.html'), '<script nonce="__NONCE__"></script>');
    await writeFile(path.join(staticDir, 'js', 'app.js'), 'export {};');
    const calls: string[] = [];
    const store = new ChatStore(ws);
    const srv = new UiServer({
      token: 'tok',
      staticDir,
      workspaceRoot: ws,
      papers: new PaperMetaStore(ws),
      chats: new ChatManager({
        workspaceRoot: ws,
        store,
        endpoint: async () => ({ url: 'u', token: 't' }),
        backends: [testBackend('claude', { error: 'no sdk here' }).backend],
        log: () => undefined,
      }),
      backend: {
        async call(name, args) {
          calls.push(`${name} ${JSON.stringify(args ?? {})}`);
          if (name === 'list_projects') {
            return {
              structured: { projects: [{ project: 'p', path: ws, mode: 'local', cloned: true }] },
              text: '',
              isError: false,
            };
          }
          if (name === 'viewer') {
            return {
              structured: { url: 'http://127.0.0.1:9/p/p', rootFile: 'main.tex' },
              text: '',
              isError: false,
            };
          }
          return { structured: { project: 'new' }, text: 'Registered', isError: false };
        },
      },
      ...extra,
    });
    const port = await srv.start(0);
    return { srv, port, ws, calls };
  }

  function req(
    port: number,
    opts: { path: string; method?: string; headers?: Record<string, string>; body?: unknown },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- JSON of any shape, or the page
  ): Promise<{ status: number; body: any; headers: http.IncomingHttpHeaders }> {
    return new Promise((resolve, reject) => {
      const r = http.request(
        {
          host: '127.0.0.1',
          port,
          path: opts.path,
          method: opts.method ?? 'GET',
          headers: { host: `127.0.0.1:${port}`, ...(opts.headers ?? {}) },
        },
        (res) => {
          let data = '';
          res.on('data', (c) => (data += c));
          res.on('end', () => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- as above
            let body: any = data;
            try {
              body = JSON.parse(data);
            } catch {
              // the page
            }
            resolve({ status: res.statusCode ?? 0, body, headers: res.headers });
          });
        },
      );
      r.on('error', reject);
      if (opts.body !== undefined) r.end(JSON.stringify(opts.body));
      else r.end();
    });
  }

  const auth = { 'x-wlm-token': 'tok', 'content-type': 'application/json' };

  it('guards the page, the API and the listener', async () => {
    const { srv, port } = await server();
    try {
      expect((await req(port, { path: '/' })).status).toBe(401);
      const page = await req(port, { path: '/?token=tok' });
      expect(page.status).toBe(200);
      const nonce = /nonce="([^"]+)"/.exec(page.body)?.[1];
      expect(page.headers['content-security-policy']).toContain(`'nonce-${nonce}'`);
      expect((await req(port, { path: '/static/js/app.js' })).status).toBe(200);
      expect((await req(port, { path: '/static/..%2Findex.html' })).status).toBe(404);
      expect((await req(port, { path: '/api/state' })).status).toBe(401);
      expect(
        (await req(port, { path: '/api/state', headers: { 'x-wlm-token': 'tok2' } })).status,
      ).toBe(401);
      expect(
        (
          await req(port, {
            path: '/api/state',
            headers: { ...auth, host: `evil.example:${port}` },
          })
        ).status,
      ).toBe(421);
      // Reached through a forwarded port, the browser names that one, in `Host` and `Origin` both.
      const forwarded = { ...auth, host: 'localhost:50123' };
      expect((await req(port, { path: '/api/state', headers: forwarded })).status).toBe(200);
      const add = (headers: Record<string, string>): Promise<{ status: number }> =>
        req(port, {
          path: '/api/papers',
          method: 'POST',
          headers,
          body: { op: 'group-add', name: 'x' },
        });
      expect((await add({ ...forwarded, origin: 'http://localhost:50123' })).status).toBe(200);
      expect((await add({ ...forwarded, origin: 'http://localhost:50124' })).status).toBe(403);
      expect((await add({ ...forwarded, origin: 'http://127.0.0.1:50123' })).status).toBe(403);
      expect((await add({ ...auth, origin: 'http://evil.example' })).status).toBe(403);
      const form = await req(port, {
        path: '/api/papers',
        method: 'POST',
        headers: { 'x-wlm-token': 'tok', 'content-type': 'text/plain' },
        body: { op: 'group-add', name: 'x' },
      });
      expect(form.status).toBe(415);
    } finally {
      await srv.close();
    }
  });

  it('lists papers with their metadata, edits them, and opens the viewer through the tools', async () => {
    const { srv, port, calls } = await server();
    try {
      const g = await req(port, {
        path: '/api/papers',
        method: 'POST',
        headers: auth,
        body: { op: 'group-add', name: 'Thesis' },
      });
      await req(port, {
        path: '/api/papers',
        method: 'POST',
        headers: auth,
        body: { op: 'set', paper: 'p', group: g.body.group.id, labels: ['draft'] },
      });
      const st = await req(port, { path: '/api/state', headers: auth });
      expect(st.body).toMatchObject({
        papers: [{ id: 'p', group: g.body.group.id, labels: ['draft'], status: 'off' }],
        labels: ['draft'],
        agents: { claude: { ok: false, error: 'no sdk here' } },
      });
      const unknown = await req(port, {
        path: '/api/papers',
        method: 'POST',
        headers: auth,
        body: { op: 'set', paper: 'nope', labels: [] },
      });
      expect(unknown.status).toBe(404);
      const v = await req(port, { path: '/api/viewer?paper=p', headers: auth });
      expect(v.body).toEqual({ path: '/p/p', rootFile: 'main.tex', rootSource: null });
      expect(calls).toContain('viewer {"project":"p","target":"vscode"}');
      const chat = await req(port, { path: '/api/chat?paper=p', headers: auth });
      expect(chat.body).toMatchObject({ items: [], status: 'off', asks: [] });
      const send = await req(port, {
        path: '/api/chat',
        method: 'POST',
        headers: auth,
        body: { paper: 'p', text: 'hi' },
      });
      expect(send).toMatchObject({ status: 400, body: { error: 'no sdk here' } });
      const reg = await req(port, {
        path: '/api/register',
        method: 'POST',
        headers: auth,
        body: { path: '/x', project: 'new', junk: 1 },
      });
      expect(reg.body).toMatchObject({ ok: true, project: 'new' });
      expect(calls).toContain('register_project {"project":"new","path":"/x"}');
      const unreg = await req(port, {
        path: '/api/unregister',
        method: 'POST',
        headers: auth,
        body: { paper: 'p' },
      });
      expect(unreg.body).toMatchObject({ ok: true });
      expect(calls).toContain('unregister_project {"project":"p"}');
      expect(await srv.paperDir('p')).toBeTruthy();
    } finally {
      await srv.close();
    }
  });

  it('persists the selected root file in registry.json via POST /api/root', async () => {
    const ws = await tmp();
    const reg = new ProjectRegistry(ws);
    await reg.upsert(
      { id: 'p', mode: 'local', path: ws, rootFile: 'main.tex', followSymlinks: true },
      { makeDefault: true },
    );
    await reg.upsert({ id: 'other', mode: 'git', gitUrl: 'https://example.com/o.git' });
    const staticDir = path.join(ws, 'static');
    await mkdir(path.join(staticDir, 'js'), { recursive: true });
    await writeFile(path.join(staticDir, 'index.html'), '<script nonce="__NONCE__"></script>');
    const srv = new UiServer({
      token: 'tok',
      staticDir,
      workspaceRoot: ws,
      papers: new PaperMetaStore(ws),
      chats: new ChatManager({
        workspaceRoot: ws,
        store: new ChatStore(ws),
        endpoint: async () => ({ url: 'u', token: 't' }),
        backends: [testBackend('claude', { error: 'no sdk here' }).backend],
        log: () => undefined,
      }),
      backend: {
        async call(name) {
          if (name === 'list_projects') {
            return {
              structured: { projects: [{ project: 'p', path: ws, mode: 'local', cloned: true }] },
              text: '',
              isError: false,
            };
          }
          if (name === 'viewer') {
            const root = reg.read().find((x) => x.id === 'p')?.rootFile;
            return {
              structured: {
                url: 'http://127.0.0.1:9/p/p',
                rootFile: root ?? 'main.tex',
                rootSource: root ? 'registered' : 'detected',
              },
              text: '',
              isError: false,
            };
          }
          return { structured: {}, text: '', isError: false };
        },
      },
    });
    const port = await srv.start(0);
    try {
      const set = await req(port, {
        path: '/api/root',
        method: 'POST',
        headers: auth,
        body: { paper: 'p', rootFile: 'slides.tex' },
      });
      expect(set.status).toBe(200);
      expect(set.body).toEqual({ path: '/p/p', rootFile: 'slides.tex', rootSource: 'registered' });
      // Persisted across reloads and preserves default, followSymlinks, and unrelated entries.
      const fresh = new ProjectRegistry(ws);
      expect(fresh.readDefault()).toBe('p');
      expect(fresh.read().find((x) => x.id === 'p')).toEqual({
        id: 'p',
        mode: 'local',
        path: ws,
        rootFile: 'slides.tex',
        followSymlinks: true,
      });
      expect(fresh.read().find((x) => x.id === 'other')).toEqual({
        id: 'other',
        gitUrl: 'https://example.com/o.git',
      });

      // Reset to auto-detection with null.
      const cleared = await req(port, {
        path: '/api/root',
        method: 'POST',
        headers: auth,
        body: { paper: 'p', rootFile: null },
      });
      expect(cleared.status).toBe(200);
      expect(cleared.body).toEqual({ path: '/p/p', rootFile: 'main.tex', rootSource: 'detected' });
      expect(fresh.read().find((x) => x.id === 'p')?.rootFile).toBeUndefined();
      expect(fresh.readDefault()).toBe('p');

      // Refuses unsafe or empty spellings without overwriting the registry.
      const bad = await req(port, {
        path: '/api/root',
        method: 'POST',
        headers: auth,
        body: { paper: 'p', rootFile: '../escape.tex' },
      });
      expect(bad.status).toBe(400);
      const empty = await req(port, {
        path: '/api/root',
        method: 'POST',
        headers: auth,
        body: { paper: 'p', rootFile: '   ' },
      });
      expect(empty.status).toBe(400);
      const ctrl = await req(port, {
        path: '/api/root',
        method: 'POST',
        headers: auth,
        body: { paper: 'p', rootFile: 'a\nb.tex' },
      });
      expect(ctrl.status).toBe(400);
    } finally {
      await srv.close();
    }
  });

  it('lists subdirectories and git repos via GET /api/dirs', async () => {
    const { srv, port, ws } = await server();
    try {
      await mkdir(path.join(ws, 'alpha', '.git'), { recursive: true });
      await mkdir(path.join(ws, 'beta'), { recursive: true });
      await mkdir(path.join(ws, '.hidden'), { recursive: true });
      await writeFile(path.join(ws, 'file.txt'), 'hi');

      const res = await req(port, {
        path: `/api/dirs?path=${encodeURIComponent(ws)}`,
        headers: auth,
      });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        path: path.resolve(ws),
        isGit: false,
        truncated: false,
        dirs: [
          { name: 'alpha', path: path.join(path.resolve(ws), 'alpha'), isGit: true },
          { name: 'beta', path: path.join(path.resolve(ws), 'beta'), isGit: false },
          { name: 'static', path: path.join(path.resolve(ws), 'static'), isGit: false },
        ],
      });

      const withHidden = await req(port, {
        path: `/api/dirs?path=${encodeURIComponent(ws)}&hidden=1`,
        headers: auth,
      });
      expect(withHidden.body.dirs.map((d: { name: string }) => d.name)).toContain('.hidden');

      const bad = await req(port, {
        path: `/api/dirs?path=${encodeURIComponent(path.join(ws, 'file.txt'))}`,
        headers: auth,
      });
      expect(bad.status).toBe(400);
      const missing = await req(port, {
        path: `/api/dirs?path=${encodeURIComponent(path.join(ws, 'nope'))}`,
        headers: auth,
      });
      expect(missing.status).toBe(400);
    } finally {
      await srv.close();
    }
  });

  describe('the viewer through the UI’s port', () => {
    interface Seen {
      method?: string;
      url?: string;
      headers: http.IncomingHttpHeaders;
      body: string;
    }
    async function fakeViewer(): Promise<{
      port: number;
      seen: Seen[];
      close: () => Promise<void>;
    }> {
      const seen: Seen[] = [];
      const s = http.createServer((q, a) => {
        let body = '';
        q.on('data', (c) => (body += c));
        q.on('end', () => {
          seen.push({ method: q.method, url: q.url, headers: q.headers, body });
          a.writeHead(q.url === '/p/p/version' ? 404 : 200, {
            'content-type': 'text/x-viewer',
            'content-security-policy': "default-src 'none'",
          });
          a.end(`at ${q.url}`);
        });
      });
      await new Promise<void>((ok) => s.listen(0, '127.0.0.1', ok));
      return {
        port: (s.address() as AddressInfo).port,
        seen,
        close: () =>
          new Promise<void>((ok) => {
            s.closeAllConnections();
            s.close(() => ok());
          }),
      };
    }
    function backendOn(at: { port: number; fails?: boolean }): {
      backend: UiServerOptions['backend'];
      asked: unknown[];
    } {
      const asked: unknown[] = [];
      return {
        asked,
        backend: {
          async call(name, args) {
            if (name !== 'viewer') {
              return {
                structured: { projects: [{ project: 'p', mode: 'local', cloned: true }] },
                text: '',
                isError: false,
              };
            }
            asked.push(args?.project);
            return at.fails
              ? { structured: undefined, text: 'no port', isError: true }
              : {
                  structured: { url: `http://127.0.0.1:${at.port}/p/p` },
                  text: '',
                  isError: false,
                };
          },
        },
      };
    }

    it('passes pages, assets and comments through, without the token', async () => {
      const viewer = await fakeViewer();
      const { backend, asked } = backendOn({ port: viewer.port });
      const { srv, port } = await server({ backend });
      try {
        // An asset first, the port not known yet: any paper tells it.
        const asset = await req(port, { path: '/pdfjs/build/pdf.mjs?x=1' });
        expect(asset).toMatchObject({ status: 200, body: 'at /pdfjs/build/pdf.mjs?x=1' });
        expect(asset.headers['content-security-policy']).toBe("default-src 'none'");
        expect((await req(port, { path: '/p/p/version' })).status).toBe(404);
        const host = 'localhost:50123';
        const post = await req(port, {
          path: '/p/p/comments',
          method: 'POST',
          headers: { ...auth, host, origin: `http://${host}`, cookie: 'a=b' },
          body: { note: 'é' },
        });
        expect(post.status).toBe(200);
        expect(asked).toEqual(['p']);
        const last = viewer.seen.at(-1) as Seen;
        expect(last).toMatchObject({ method: 'POST', url: '/p/p/comments', body: '{"note":"é"}' });
        // The viewer judges the browser's own Host and Origin.
        expect(last.headers).toMatchObject({ host, origin: `http://${host}` });
        expect(last.headers.cookie).toBeUndefined();
        expect(last.headers['x-wlm-token']).toBeUndefined();

        const before = viewer.seen.length;
        const foreign = await req(port, {
          path: '/p/p/comments',
          method: 'POST',
          headers: { host, origin: 'http://localhost:9' },
          body: {},
        });
        expect(foreign.status).toBe(403);
        const rebound = await req(port, { path: '/p/p', headers: { host: 'evil.example' } });
        expect(rebound.status).toBe(421);
        expect(viewer.seen.length).toBe(before);
      } finally {
        await srv.close();
        await viewer.close();
      }
    });

    it('finds the viewer again after the shared server restarted, even from a removed paper', async () => {
      const first = await fakeViewer();
      const at = { port: first.port };
      const { backend, asked } = backendOn(at);
      const { srv, port } = await server({ backend });
      const second = await fakeViewer();
      try {
        expect((await req(port, { path: '/p/p' })).status).toBe(200);
        await first.close();
        at.port = second.port;
        const body = await Promise.all([
          req(port, { path: '/p/gone/pdf' }),
          req(port, { path: '/p/p/pdf' }),
        ]);
        expect(body.map((b) => b.body)).toEqual(['at /p/gone/pdf', 'at /p/p/pdf']);
        expect(asked).toEqual(['p', 'p']);
      } finally {
        await srv.close();
        await second.close();
      }
    });

    it('drops a script’s request when there is no viewer, and asks the tool once', async () => {
      const { backend, asked } = backendOn({ port: 0, fails: true });
      const { srv, port } = await server({ backend });
      try {
        const page = await req(port, { path: '/p/p' });
        expect(page.status).toBe(502);
        expect(page.body).toContain('no port');
        // A 404 or 502 would read as "no PDF yet", and lose the reader's place.
        await expect(
          req(port, { path: '/p/p/version', headers: { 'sec-fetch-dest': 'empty' } }),
        ).rejects.toThrow();
        expect(asked).toEqual(['p']);
      } finally {
        await srv.close();
      }
    });
  });

  it('pulls a paper from its remote, and recompiles only when that brought commits', async () => {
    const calls: string[] = [];
    const answers: Record<string, ToolAnswer> = {
      project_sync: {
        structured: { action: 'pulled', behind: 0 },
        text: 'p: pulled',
        isError: false,
      },
      compile: { structured: { success: true }, text: 'ok', isError: false },
    };
    const codex = testBackend('codex');
    const { mgr } = await manager({ backends: [codex.backend] });
    await mgr.setAgent('p', 'codex');
    const { srv, port } = await server({
      chats: mgr,
      backend: {
        async call(name, args) {
          calls.push(`${name} ${JSON.stringify(args ?? {})}`);
          if (name === 'list_projects') {
            return {
              structured: { projects: [{ project: 'p', path: '/x', mode: 'git', cloned: true }] },
              text: '',
              isError: false,
            };
          }
          const key = name === 'project_sync' && args?.mode === 'rebase' ? 'rebase' : name;
          return answers[key] ?? { structured: undefined, text: 'no', isError: true };
        },
      },
    });
    const pull = () =>
      req(port, { path: '/api/sync', method: 'POST', headers: auth, body: { paper: 'p' } });
    try {
      expect((await pull()).body).toEqual({ action: 'pulled', text: 'p: pulled', compiled: true });
      expect(calls).toContain('project_sync {"project":"p"}');
      expect(calls).toContain('compile {"project":"p"}');

      answers.compile = {
        structured: { success: false },
        text: 'Undefined control sequence\nmore',
        isError: false,
      };
      expect((await pull()).body).toMatchObject({
        compiled: false,
        compileText: 'Undefined control sequence',
      });

      calls.length = 0;
      answers.project_sync = {
        structured: { action: 'up-to-date' },
        text: 'p: up-to-date',
        isError: false,
      };
      expect((await pull()).body).toMatchObject({ action: 'up-to-date', compiled: null });
      expect(calls.some((c) => c.startsWith('compile'))).toBe(false);

      answers.project_sync = {
        structured: undefined,
        text: 'Not possible to fast-forward',
        isError: true,
      };
      expect(await pull()).toMatchObject({
        status: 400,
        body: { error: 'Not possible to fast-forward' },
      });
      expect(codex.sessions).toHaveLength(0);

      // When the histories diverge, replay the local commits and compile the result.
      calls.length = 0;
      const diverged = { structured: { action: 'diverged' }, text: 'p: diverged', isError: false };
      answers.project_sync = diverged;
      answers.rebase = { structured: { action: 'rebased' }, text: 'p: rebased', isError: false };
      answers.compile = { structured: { success: true }, text: 'ok', isError: false };
      expect((await pull()).body).toMatchObject({ action: 'rebased', compiled: true });
      expect(calls.filter((c) => !c.startsWith('list_projects'))).toEqual([
        'project_sync {"project":"p"}',
        'project_sync {"project":"p","mode":"rebase"}',
        'compile {"project":"p"}',
      ]);
      expect(codex.sessions).toHaveLength(0);

      // An aborted rebase, a local change that the pull would overwrite, or a peer's
      // in-flight work is handed to the paper's actual selected agent, not compiled or pushed.
      const blocked = [
        {
          result: { structured: { action: 'conflict' }, text: 'p: conflict', isError: false },
          rebase: true,
        },
        {
          result: {
            structured: undefined,
            text: new LocalChangesOverwriteError(['main.tex']).message,
            isError: true,
          },
          rebase: false,
        },
        {
          result: {
            structured: undefined,
            text: new UntrackedOverwriteError(['main.tex'], 'pull').message,
            isError: true,
          },
          rebase: false,
        },
        {
          result: {
            structured: undefined,
            text: uncommittedModificationsMessage(['main.tex'], [], 'sync'),
            isError: true,
          },
          rebase: true,
        },
        {
          result: {
            structured: undefined,
            text: "Uncommitted changes in the shared clone are not this session's: main.tex.",
            isError: true,
          },
          rebase: true,
        },
      ];
      for (const { result, rebase } of blocked) {
        calls.length = 0;
        answers.project_sync = rebase ? diverged : result;
        if (rebase) answers.rebase = result;
        expect(await pull()).toMatchObject({
          status: 200,
          body: { action: 'asked-agent', compiled: null },
        });
        expect(calls.some((c) => c.startsWith('compile') || c.startsWith('push'))).toBe(false);
      }
      const q = codex.sessions[0]!;
      await until(() => q.sent.length === blocked.length);
      expect(q.ctx.paper).toBe('p');
      for (const input of q.sent) {
        expect(input.message.content).toContain('Please pull the latest remote changes');
        expect(input.message.content).toContain('preserving all local edits');
        expect(input.message.content).toContain('Keep the result local');
      }

      const missing = await req(port, {
        path: '/api/sync',
        method: 'POST',
        headers: auth,
        body: { paper: 'nope' },
      });
      expect(missing.status).toBe(404);
    } finally {
      mgr.stopAll();
      await srv.close();
    }
  });

  it('pushes committed paper changes safely and asks the selected agent when blocked', async () => {
    const calls: string[] = [];
    let answer: ToolAnswer = {
      structured: { status: 'pushed', summary: 'Pushed 1 commit(s) to origin/main.' },
      text: 'Pushed 1 commit(s) to origin/main. The clone has a hand-set origin.',
      isError: false,
    };
    let compile = { structured: { success: true }, text: 'ok', isError: false };
    const codex = testBackend('codex');
    const { mgr } = await manager({ backends: [codex.backend] });
    await mgr.setAgent('p', 'codex');
    const { srv, port } = await server({
      chats: mgr,
      backend: {
        async call(name, args, opts) {
          calls.push(name);
          if (name === 'list_projects') {
            return {
              structured: { projects: [{ project: 'p', path: '/x', mode: 'git', cloned: true }] },
              text: '',
              isError: false,
            };
          }
          if (name === 'push') {
            expect(args).toEqual({ project: 'p', confirm: true });
            expect(opts).toEqual({ retry: false });
            return answer;
          }
          if (name === 'compile') return compile;
          throw Error('Unexpected tool: ' + name);
        },
      },
    });
    const push = () =>
      req(port, { path: '/api/push', method: 'POST', headers: auth, body: { paper: 'p' } });
    try {
      expect(await push()).toMatchObject({
        status: 200,
        body: {
          action: 'pushed',
          text: 'Pushed 1 commit(s) to origin/main. The clone has a hand-set origin.',
          compiled: true,
        },
      });
      expect(calls.filter((name) => name !== 'list_projects')).toEqual(['push', 'compile']);
      expect(codex.sessions).toHaveLength(0);

      answer = {
        structured: { status: 'nothing-to-push', summary: 'Nothing to push.' },
        text: 'Nothing to push.',
        isError: false,
      };
      compile = { structured: { success: false }, text: 'Compile failed', isError: false };
      expect(await push()).toMatchObject({
        status: 200,
        body: { action: 'nothing-to-push', compiled: false, compileText: 'Compile failed' },
      });
      expect(codex.sessions).toHaveLength(0);

      const blocked: ToolAnswer[] = [
        {
          structured: undefined,
          text: uncommittedModificationsMessage(['main.tex'], []),
          isError: true,
        },
        {
          structured: undefined,
          text: new UntrackedOverwriteError(['main.tex'], 'push').message,
          isError: true,
        },
        {
          structured: undefined,
          text: "Uncommitted changes in the shared clone are not this session's: main.tex.",
          isError: true,
        },
        { structured: { status: 'conflict' }, text: 'Rebase conflict', isError: false },
        { structured: { status: 'remote-moved' }, text: 'Remote moved', isError: false },
      ];
      for (const result of blocked) {
        answer = result;
        calls.length = 0;
        expect(await push()).toMatchObject({
          status: 200,
          body: {
            action: 'asked-agent',
            text: 'Asked the agent to complete the push.',
            compiled: null,
          },
        });
        expect(calls.filter((name) => name !== 'list_projects')).toEqual(['push']);
      }
      const q = codex.sessions[0]!;
      await until(() => q.sent.length === blocked.length);
      expect(q.ctx.paper).toBe('p');
      for (const input of q.sent) {
        expect(input.message.content).toContain("Please push this paper's intended local changes");
        expect(input.message.content).toContain('commit only the intended paper edits');
        expect(input.message.content).toContain('confirm=true and no commit message');
        expect(input.message.content).toContain('Preserve all local work');
      }

      answer = { structured: undefined, text: 'Authentication failed', isError: true };
      expect(await push()).toMatchObject({ status: 400, body: { error: 'Authentication failed' } });
      expect(q.sent).toHaveLength(blocked.length);
      expect(
        (await req(port, { path: '/api/push', method: 'POST', body: { paper: 'p' } })).status,
      ).toBe(401);
      expect(
        (
          await req(port, {
            path: '/api/push',
            method: 'POST',
            headers: auth,
            body: { paper: 'nope' },
          })
        ).status,
      ).toBe(404);
    } finally {
      mgr.stopAll();
      await srv.close();
    }
  });

  it('serves the dev chat and the build id in dev mode only', async () => {
    const plain = await server();
    const st = await req(plain.port, { path: '/api/state', headers: auth });
    expect(st.body.dev).toBeNull();
    expect(st.body.rev).toBeUndefined();
    expect((await req(plain.port, { path: '/api/rev', headers: auth })).body).toEqual({
      dev: false,
    });
    const off = await req(plain.port, { path: `/api/chat?paper=${DEV_CHAT}`, headers: auth });
    expect(off.status).toBe(404);
    expect(off.body.error).toMatch(/dev mode only/);
    await plain.srv.close();

    let pending = false;
    const page = { page: 'p1', style: 's1' };
    const dev = await server({
      rev: 'build-1',
      dev: { repo: '/r', pending: () => pending, page: () => page, build: () => undefined },
    });
    pending = true;
    const rev = await req(dev.port, { path: '/api/rev', headers: auth });
    expect(rev.body).toEqual({ dev: true, rev: 'build-1', page: 'p1', style: 's1' });
    expect(dev.calls).toEqual([]);
    expect((await req(dev.port, { path: '/api/rev' })).status).toBe(401);
    const st2 = await req(dev.port, { path: '/api/state', headers: auth });
    expect(st2.body.rev).toBe('build-1');
    expect(st2.body.dev).toEqual({ chat: true, repo: '/r', pending: true, status: 'off' });
    const chat = await req(dev.port, { path: `/api/chat?paper=${DEV_CHAT}`, headers: auth });
    expect(chat.status).toBe(200);
    expect(chat.body.items).toEqual([]);
    expect(chat.body.mode).toBe('auto');
    const viewer = await req(dev.port, { path: `/api/viewer?paper=${DEV_CHAT}`, headers: auth });
    expect(viewer.status).toBe(404);
    expect(dev.calls.some((c) => c.startsWith('viewer'))).toBe(false);
    await dev.srv.close();

    const noRepo = await server({ dev: { problem: 'No checkout here.', pending: () => false } });
    const st3 = await req(noRepo.port, { path: '/api/state', headers: auth });
    expect(st3.body.dev).toMatchObject({ chat: false, problem: 'No checkout here.' });
    const refused = await req(noRepo.port, { path: `/api/chat?paper=${DEV_CHAT}`, headers: auth });
    expect(refused.body.error).toBe('No checkout here.');
    await noRepo.srv.close();

    const live = { dir: '/r/wt', branch: 'ui-live', ahead: 2, changed: 1 };
    const build = { errors: 1, first: 'src/a.ts(1,1): error TS1005: x' };
    const liveUi = await server({
      dev: { repo: '/r/wt', pending: () => false, live: async () => live, build: () => build },
    });
    const st4 = await req(liveUi.port, { path: '/api/state', headers: auth });
    expect(st4.body.dev).toMatchObject({ chat: true, repo: '/r/wt', live, build });
    await liveUi.srv.close();
  });

  it('exposes doctor checks, keychain credentials, and PWA manifest', async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const { srv, port } = await server({
      staticDir: path.resolve('ui'),
      backend: {
        call: async (name, args = {}) => {
          calls.push({ name, args });
          if (name === 'doctor') {
            return {
              isError: false,
              text: 'toolchain: nothing missing',
              structured: {
                ok: true,
                checks: [{ name: 'git', status: 'ok', detail: '2.45.0' }],
                engines: ['pdflatex'],
                hints: [],
              },
            };
          }
          if (name === 'set_credential') {
            return {
              isError: false,
              text: 'Stored the credential for git@git.overleaf.com in keychain.',
              structured: { host: 'git.overleaf.com', username: 'git', persisted: true },
            };
          }
          return { isError: false, text: '', structured: { projects: [] } };
        },
      },
    });
    try {
      const manifest = await req(port, { path: '/static/manifest.webmanifest' });
      expect(manifest.status).toBe(200);
      expect(manifest.headers['content-type']).toContain('application/manifest+json');
      expect(manifest.body.name).toBe('WebLatexMCP');

      const doc = await req(port, { path: '/api/doctor', headers: auth });
      expect(doc.status).toBe(200);
      expect(doc.body.ok).toBe(true);
      expect(doc.body.checks).toEqual([{ name: 'git', status: 'ok', detail: '2.45.0' }]);
      expect(doc.body.agents).toBeDefined();

      const bad = await req(port, {
        path: '/api/credentials',
        method: 'POST',
        headers: auth,
        body: { host: 'git.overleaf.com', token: '  ' },
      });
      expect(bad.status).toBe(400);

      const saved = await req(port, {
        path: '/api/credentials',
        method: 'POST',
        headers: auth,
        body: { host: 'git.overleaf.com', token: 'olp_secret' },
      });
      expect(saved.status).toBe(200);
      expect(saved.body).toMatchObject({
        ok: true,
        host: 'git.overleaf.com',
        username: 'git',
        persisted: true,
      });
      expect(calls).toContainEqual({
        name: 'set_credential',
        args: { host: 'git.overleaf.com', token: 'olp_secret', confirm: true },
      });
    } finally {
      await srv.close();
    }
  });

  it('compares tokens exactly, and lets frames only on loopback', () => {
    expect(tokenMatches('abc', 'abc')).toBe(true);
    expect(tokenMatches('abd', 'abc')).toBe(false);
    expect(tokenMatches(undefined, 'abc')).toBe(false);
    expect(pageCsp('n')).toContain('frame-src http://127.0.0.1:* http://localhost:*');
  });
});

describe('the page', () => {
  const root = path.resolve('ui');
  async function sources(): Promise<{ html: string; css: string; js: Map<string, string> }> {
    const js = new Map<string, string>();
    for (const f of await readdir(path.join(root, 'js'))) {
      js.set(f, await readFile(path.join(root, 'js', f), 'utf8'));
    }
    return {
      html: await readFile(path.join(root, 'index.html'), 'utf8'),
      css: await readFile(path.join(root, 'app.css'), 'utf8'),
      js,
    };
  }

  it('has every element its scripts look up by id', async () => {
    const { html, js } = await sources();
    const ids = new Set([...html.matchAll(/\bid="([\w-]+)"/g)].map((m) => m[1]));
    const missing: string[] = [];
    for (const [file, text] of js) {
      for (const m of text.matchAll(/\$\(['"]#([\w-]+)/g)) {
        if (!ids.has(m[1])) missing.push(`${file}: #${m[1]}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('ships every file its page names', async () => {
    const { html } = await sources();
    const names = [...html.matchAll(/(?:href|src)="\/static\/([^"]+)"/g)].map(
      (m) => (m[1] as string).split('?')[0] as string,
    );
    expect(names).toContain('icon.svg');
    for (const n of names)
      expect((await readFile(path.join(root, n))).length, n).toBeGreaterThan(0);
  });

  it('imports only symbols exported by sibling modules', async () => {
    const { js } = await sources();
    const exportsByFile = new Map<string, Set<string>>();
    for (const [file, text] of js) {
      const ex = new Set<string>();
      for (const m of text.matchAll(
        /export\s+(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z0-9_$]+)/g,
      )) {
        if (m[1]) ex.add(m[1]);
      }
      for (const m of text.matchAll(/export\s*\{([^}]+)\}/g)) {
        for (const part of (m[1] ?? '').split(',')) {
          const p = part.trim();
          if (!p) continue;
          const asMatch = p.match(/\bas\s+([A-Za-z0-9_$]+)$/);
          ex.add(asMatch?.[1] ?? p);
        }
      }
      exportsByFile.set(file, ex);
    }
    const missing: string[] = [];
    for (const [file, text] of js) {
      for (const m of text.matchAll(/import\s*\{([^}]+)\}\s*from\s*["']\.\/([^"']+)["']/g)) {
        const target = m[2] ?? '';
        const ex = exportsByFile.get(target);
        if (!ex) {
          missing.push(`${file} -> missing file ${target}`);
          continue;
        }
        for (const part of (m[1] ?? '').split(',')) {
          const p = part.trim();
          if (!p) continue;
          const orig = (p.split(/\s+as\s+/)[0] ?? '').trim();
          if (!ex.has(orig)) missing.push(`${file}: ${orig} from ./${target}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it('words the agent message from stored comments', async () => {
    const file = path.join(root, 'js', 'comments.js');
    const { pickComments, commentsMessage } = (await import(pathToFileURL(file).href)) as {
      pickComments: (list: unknown, ids: unknown) => Array<{ id: string }>;
      commentsMessage: (comments: unknown[], doc: string | null) => string;
    };
    const a = {
      id: 'c1',
      number: 1,
      file: 'main.tex',
      line: 4,
      quote: 'very\n good',
      note: 'How? ',
    };
    const b = { id: 'c2', number: 2, page: 3, note: 'Cut this.' };
    // Only open comments named by id: nothing else the viewer says reaches Claude.
    expect(pickComments([a, b], ['c2', 'gone', { note: 'x' }])).toEqual([b]);
    expect(pickComments([a, b], 'c1')).toEqual([]);
    expect(pickComments({ error: 'x' }, ['c1'])).toEqual([]);
    expect(commentsMessage([a], null)).toBe(
      'Address my comment on the PDF:\n\n#1 main.tex:4\n> very good\nHow?\n\n' +
        'Then compile with resolveComments ["c1"].',
    );
    const two = commentsMessage([a, b], 'notes.md');
    expect(two).toContain('Address my comments on notes.md:');
    expect(two).toContain('#2 page 3 (no source line found: locate it by its quote)\nCut this.');
    expect(two).toContain('resolve_comments with ids ["c1","c2"]');
    expect(commentsMessage([{ ...a, quote: 'q'.repeat(5000) }], null).length).toBeLessThan(600);
  });

  it('includes all open comments in a direct send and requests a tool lookup for oversized batches', async () => {
    const file = path.join(root, 'js', 'comments.js');
    const { openComments, allCommentsMessage } = (await import(pathToFileURL(file).href)) as {
      openComments: (list: unknown) => Array<{ id: string; note: string }>;
      allCommentsMessage: (comments: unknown[], doc: string | null) => string;
    };
    const notes = Array.from({ length: 51 }, (_, n) => ({
      id: 'c' + n,
      number: n + 1,
      page: 1,
      note: 'Review point ' + n,
    }));
    expect(openComments([...notes, { id: 'invalid' }])).toEqual(notes);
    const message = allCommentsMessage(notes, null);
    expect(message).toContain('Review point 0');
    expect(message).toContain('Review point 50');
    expect(message).toContain('"c50"]');
    expect(allCommentsMessage([{ ...notes[0], note: 'x'.repeat(100_000) }], 'review.md')).toContain(
      'list_comments (document: "review.md")',
    );
  });

  it('words a question about a selection of the Source tab', async () => {
    const file = path.join(root, 'js', 'comments.js');
    const { selectionMessage } = (await import(pathToFileURL(file).href)) as {
      selectionMessage: (at: object, note: string) => string;
    };
    const at = { path: 'sec/a.tex', from: 3, to: 4, text: 'One.\nTwo.\n' };
    expect(selectionMessage(at, ' Merge them. ')).toBe(
      'In sec/a.tex:3-4\n> One.\n> Two.\n\nMerge them.',
    );
    expect(selectionMessage({ ...at, to: 3, text: 'x'.repeat(9999) }, 'n').length).toBeLessThan(
      700,
    );
  });

  it('ships the editor its build script makes from the versions installed', async () => {
    const pkg = JSON.parse(await readFile('package.json', 'utf8')) as {
      devDependencies: Record<string, string>;
    };
    const head = (await readFile(path.join(root, 'vendor', 'codemirror.js'), 'utf8')).split(
      '\n',
    )[0];
    const named = Object.entries(pkg.devDependencies).filter(([n]) =>
      /^@(codemirror|lezer)\//.test(n),
    );
    expect(named.length).toBeGreaterThan(5);
    // `npm run build:editor` after changing one of them.
    for (const [n, v] of named) expect(head).toContain(`${n}@${v}`);
  });

  it('answers the viewer only from its own frame and origin', async () => {
    const js = (await sources()).js.get('viewer.js');
    expect(js).toMatch(
      /e\.source === frame\.contentWindow && view\.url && e\.origin === new URL\(view\.url\)\.origin &&\s*e\.data && e\.data\.type === "wlm-send"/,
    );
  });

  it('asks with its own dialogs, never the browser’s', async () => {
    const { js } = await sources();
    for (const [file, text] of js) {
      expect(text.match(/(?<![\w.])(?:confirm|prompt|alert)\(/g) ?? [], file).toEqual([]);
    }
  });

  it('frames the viewer under the other loopback name, so it cannot read the page’s token', async () => {
    const js = (await sources()).js.get('viewer.js');
    expect(js).toContain('location.hostname === "localhost" ? "127.0.0.1" : "localhost"');
    expect(js).toContain('viewerOrigin() + r.path');
  });

  it('declares every colour token and animation its style sheet uses', async () => {
    const { css } = await sources();
    const declared = new Set([...css.matchAll(/(?<![\w-])(--[\w-]+)\s*:/g)].map((m) => m[1]));
    // set by a script, or with a fallback beside its use
    const given = new Set([...css.matchAll(/var\((--[\w-]+)\s*,/g)].map((m) => m[1]));
    const used = [...css.matchAll(/var\((--[\w-]+)/g)].map((m) => m[1]);
    expect(used.filter((v) => !declared.has(v!) && !given.has(v))).toEqual([]);
    const frames = new Set([...css.matchAll(/@keyframes ([\w-]+)/g)].map((m) => m[1]));
    const animated = [...css.matchAll(/\bccs-[\w-]+/g)].map((m) => m[0]);
    expect(animated.filter((a) => !frames.has(a))).toEqual([]);
  });
});

describe('web-latex-mcp ui', () => {
  it('parses its arguments', () => {
    const plain = { app: false, detach: false };
    expect(parseUiArgs([])).toEqual({ port: 0, open: true, dev: false, ...plain });
    expect(parseUiArgs(['--no-open', '--port', '7778', '--to', 'ws'])).toEqual({
      port: 7778,
      open: false,
      to: 'ws',
      dev: false,
      ...plain,
    });
    expect(parseUiArgs(['--dev', '--repo', '../wlm'])).toEqual({
      port: 0,
      open: true,
      dev: true,
      repo: '../wlm',
      ...plain,
    });
    expect(parseUiArgs(['--detach', '--app'])).toMatchObject({ detach: true, app: true });
    expect(liveChildArgs(['--dev', '--live', '--detach', '--app'], '/r', '/w')).toEqual([
      '--dev',
      '--repo',
      '/r',
      '--live',
      '/w',
    ]);
    expect(parseUiArgs(['--repo', 'x'])).toMatch(/goes with --dev/);
    expect(parseUiArgs(['--dev', '--live'])).toMatchObject({ dev: true, live: '' });
    expect(parseUiArgs(['--dev', '--live', '--no-open'])).toMatchObject({ live: '', open: false });
    expect(parseUiArgs(['--dev', '--live', 'wt'])).toMatchObject({ live: 'wt' });
    expect(parseUiArgs(['--live'])).toMatch(/--live goes with --dev/);
    expect(
      liveChildArgs(
        ['--dev', '--live', '--repo', 'r', '--port', '9', '--open'],
        '/repo',
        '/repo/wt',
      ),
    ).toEqual(['--dev', '--port', '9', '--repo', '/repo', '--live', '/repo/wt']);
    expect(liveChildArgs(['--live', 'x', '--dev'], '/r', '/w')).toEqual([
      '--dev',
      '--repo',
      '/r',
      '--live',
      '/w',
    ]);
    expect(parseUiArgs(['--port', 'x'])).toMatch(/not a port/);
    expect(parseUiArgs(['--what'])).toMatch(/Unknown argument/);
  });

  it('keeps ui.json 0600, and only while its process lives', async () => {
    const ws = await tmp();
    await writeUiInfo(ws, { pid: process.pid, port: 1, token: 't', startedAt: '' });
    expect(await readUiInfo(ws)).toMatchObject({ port: 1, token: 't' });
    if (process.platform !== 'win32') {
      const { stat } = await import('node:fs/promises');
      expect((await stat(path.join(ws, '.ui', 'ui.json'))).mode & 0o777).toBe(0o600);
    }
    await removeUiInfo(ws, process.pid + 1);
    expect(await readUiInfo(ws)).toBeDefined();
    await removeUiInfo(ws);
    expect(await readUiInfo(ws)).toBeUndefined();
    await writeUiInfo(ws, { pid: 2 ** 22 + 12345, port: 1, token: 't', startedAt: '' });
    expect(await readUiInfo(ws)).toBeUndefined();
  });
});

describe('Add paper: what the dialog sends', () => {
  it('takes the URL out of a pasted git clone line, with its branch', () => {
    expect(parseCloneCommand('git clone https://git.overleaf.com/abc')).toEqual({
      url: 'https://git.overleaf.com/abc',
    });
    expect(parseCloneCommand('git clone -b dev --depth 1 https://h/x.git mydir')).toEqual({
      url: 'https://h/x.git',
      branch: 'dev',
    });
    expect(parseCloneCommand('git clone --branch=main https://h/x')).toEqual({
      url: 'https://h/x',
      branch: 'main',
    });
    expect(parseCloneCommand(' https://h/x ')).toEqual({ url: 'https://h/x' });
  });

  it('names a paper from its URL or folder when Name is left empty', () => {
    expect(defaultPaperName('https://git@git.overleaf.com/6ac8dba0')).toBe('6ac8dba0');
    expect(defaultPaperName('git@github.com:me/thesis.git')).toBe('thesis');
    expect(defaultPaperName('https://github.com/me/thesis.git?x=1')).toBe('thesis');
    expect(defaultPaperName(undefined, '/home/me/papers/vador/')).toBe('vador');
    expect(defaultPaperName(undefined, '~/papers/vador/main.tex')).toBe('vador');
    expect(defaultPaperName('https://')).toBe('');
  });
});

describe('UI skills: commands and expansion', () => {
  const sampleSkills: Skill[] = [
    {
      name: 'session-feedback',
      description: 'Report back on the server itself.',
      body: 'Review the session.',
      project: 'none',
    },
    {
      name: 'verify-citations',
      description: 'Audit references against DBLP, Crossref, or OpenAlex.',
      body: 'Audit every citation.',
      project: 'optional',
    },
  ];

  it('expands bundled skill slash commands with paper scope and extra instructions', () => {
    const basic = expandSkillInvocation('/verify-citations', sampleSkills, 'thesis');
    expect(basic).toContain('Follow the "verify-citations" procedure');
    expect(basic).toContain('Apply it to the project `thesis`.');
    expect(basic).toContain('Audit every citation.');

    const withExtra = expandSkillInvocation(
      '/verify-citations focus on section 2',
      sampleSkills,
      'thesis',
    );
    expect(withExtra).toContain('Apply it to the project `thesis`.');
    expect(withExtra).toContain('Additional user request:\nfocus on section 2');

    const noProject = expandSkillInvocation('/session-feedback', sampleSkills, 'thesis');
    expect(noProject).toContain('Follow the "session-feedback" procedure');
    expect(noProject).not.toContain('thesis');

    expect(expandSkillInvocation('/compact', sampleSkills, 'thesis')).toBe('/compact');
    expect(expandSkillInvocation('/review-paper', sampleSkills, 'thesis')).toBe('/review-paper');
    expect(expandSkillInvocation('/web-latex-mcp:review-paper', sampleSkills, 'thesis')).toBe(
      '/web-latex-mcp:review-paper',
    );
    expect(expandSkillInvocation('please /verify-citations', sampleSkills, 'thesis')).toBe(
      'please /verify-citations',
    );
  });

  it('lists bundled skills immediately and deduplicates live agent commands', async () => {
    const ws = await tmp();
    const sent: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const fakeBackend: AgentBackend = {
      id: 'claude',
      label: 'Claude',
      models: [{ id: '', label: 'Default' }],
      unavailable: async () => undefined,
      async start(ctx: AgentStartContext): Promise<AgentSession> {
        void (async () => {
          for await (const u of ctx.input) sent.push(u.message.content);
        })();
        return {
          async interrupt() {},
          async supportedCommands() {
            return [
              { name: 'verify-citations', description: 'dup bare' },
              { name: 'web-latex-mcp:verify-citations', description: 'dup namespaced' },
              { name: 'web-latex-mcp:review-paper', description: 'Multi-model panel' },
              { name: 'compact', description: 'Compact conversation' },
            ];
          },
          close() {
            release();
          },
          [Symbol.asyncIterator]() {
            return {
              async next() {
                await gate;
                return { value: undefined, done: true as const };
              },
            };
          },
        };
      },
    };

    const mgr = new ChatManager({
      workspaceRoot: ws,
      store: new ChatStore(ws),
      endpoint: async () => ({ url: 'http://127.0.0.1:1/mcp', token: 't' }),
      backends: [fakeBackend],
      skills: sampleSkills,
    });

    const before = await mgr.commands();
    expect(before).toEqual([
      {
        name: 'session-feedback',
        description: 'Report back on the server itself.',
        kind: 'skill',
      },
      {
        name: 'verify-citations',
        description: 'Audit references against DBLP, Crossref, or OpenAlex.',
        kind: 'skill',
      },
    ]);

    await mgr.send('thesis', '/verify-citations check table 1');
    await new Promise((r) => setTimeout(r, 20));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('Follow the "verify-citations" procedure');
    expect(sent[0]).toContain('Apply it to the project `thesis`.');
    expect(sent[0]).toContain('Additional user request:\ncheck table 1');

    const stored = await mgr.store.read('thesis');
    expect(stored.items).toHaveLength(1);
    expect(stored.items[0]).toMatchObject({ k: 'cmd', text: '/verify-citations check table 1' });

    const after = await mgr.commands();
    expect(after.map((c) => c.name)).toEqual([
      'session-feedback',
      'verify-citations',
      'web-latex-mcp:review-paper',
      'compact',
    ]);
    expect(after.map((c) => c.kind)).toEqual(['skill', 'skill', 'command', 'command']);

    mgr.stopAll();
  });
});

describe('linked code repository per paper', () => {
  it('persists, normalizes and clears codeDir in PaperMetaStore', async () => {
    const ws = await tmp();
    const repo = await tmp();
    const store = new PaperMetaStore(ws);
    await expect(store.setPaper('p', { codeDir: 'relative/path' })).rejects.toBeInstanceOf(
      UiInputError,
    );
    await expect(store.setPaper('p', { codeDir: '/tmp/bad\npath' })).rejects.toThrow(/control/);
    const set = await store.setPaper('p', { codeDir: repo });
    expect(set.codeDir).toBe(path.resolve(repo));
    const again = await new PaperMetaStore(ws).read();
    expect(again.papers.p?.codeDir).toBe(path.resolve(repo));
    const cleared = await store.setPaper('p', { codeDir: null });
    expect(cleared.codeDir).toBeUndefined();
    expect((await new PaperMetaStore(ws).read()).papers.p?.codeDir).toBeUndefined();
  });

  it('augments uiSystemPrompt only when codeDir is provided', () => {
    const base = uiSystemPrompt('thesis');
    expect(base).not.toContain('linked to the code and experiments repository');
    const linked = uiSystemPrompt('thesis', '/home/user/code/exp');
    expect(linked).toContain(base);
    expect(linked).toContain('"/home/user/code/exp"');
    expect(linked).toContain('current working directory');
  });

  it('starts the agent in codeDir, resets session on change, and falls back if missing', async () => {
    const ws = await tmp();
    const paperDir = await tmp();
    const repoA = await tmp();
    const repoB = await tmp();
    let activeCodeDir: string | undefined = repoA;
    const starts: Array<{ cwd: string; prompt: string }> = [];
    const fakeBackend: AgentBackend = {
      id: 'fake',
      label: 'Fake',
      models: [],
      unavailable: async () => undefined,
      async start(ctx: AgentStartContext): Promise<AgentSession> {
        starts.push({ cwd: ctx.cwd, prompt: ctx.systemPrompt });
        const sid = `sid-${starts.length}`;
        const it = ctx.input[Symbol.asyncIterator]();
        let sentInit = false;
        let closed = false;
        return {
          interrupt: async () => undefined,
          close() {
            closed = true;
          },
          [Symbol.asyncIterator]() {
            return {
              async next() {
                if (closed) return { value: undefined, done: true as const };
                if (!sentInit) {
                  sentInit = true;
                  return {
                    value: { type: 'system', subtype: 'init', session_id: sid },
                    done: false as const,
                  };
                }
                const next = await it.next();
                if (next.done || closed) return { value: undefined, done: true as const };
                return {
                  value: { type: 'system', subtype: 'session_state_changed', state: 'idle' },
                  done: false as const,
                };
              },
            };
          },
        };
      },
    };
    const mgr = new ChatManager({
      workspaceRoot: ws,
      store: new ChatStore(ws),
      endpoint: async () => ({ url: 'http://127.0.0.1:1/mcp', token: 't' }),
      paperDir: async () => paperDir,
      paperCodeDir: async () => activeCodeDir,
      backends: [fakeBackend],
    });
    await mgr.store.setMeta('thesis', { agent: 'fake' });
    await mgr.send('thesis', 'hello');
    await new Promise((r) => setTimeout(r, 20));
    expect(starts[0]?.cwd).toBe(repoA);
    expect(starts[0]?.prompt).toContain(repoA);

    // Switching linked repo restarts session and records a note.
    activeCodeDir = repoB;
    mgr.codeDirChanged('thesis');
    await mgr.send('thesis', 'second');
    await new Promise((r) => setTimeout(r, 20));
    expect(starts[1]?.cwd).toBe(repoB);
    expect(starts[1]?.prompt).toContain(repoB);
    const items = (await mgr.store.read('thesis')).items;
    expect(items.some((i) => i.k === 'note' && String(i.text).includes(repoB))).toBe(true);

    // Missing repo falls back to paperDir with a clear note.
    activeCodeDir = path.join(ws, 'does-not-exist');
    mgr.codeDirChanged('thesis');
    await mgr.send('thesis', 'third');
    await new Promise((r) => setTimeout(r, 20));
    expect(starts[2]?.cwd).toBe(paperDir);
    expect(starts[2]?.prompt).not.toContain('does-not-exist');
    mgr.stopAll();
  });

  it('validates codeDir in POST /api/papers and exposes it in GET /api/state', async () => {
    const ws = await tmp();
    const repo = await tmp();
    const filePath = path.join(ws, 'not-a-dir.txt');
    await writeFile(filePath, 'hi');
    const paperMeta = new PaperMetaStore(ws);
    const chats = new ChatManager({
      workspaceRoot: ws,
      store: new ChatStore(ws),
      endpoint: async () => ({ url: 'http://127.0.0.1:1/mcp', token: 't' }),
      paperCodeDir: async (p) => (await paperMeta.read()).papers[p]?.codeDir,
    });
    const server = new UiServer({
      token: 'secret',
      staticDir: path.resolve('ui'),
      workspaceRoot: ws,
      papers: paperMeta,
      chats,
      backend: {
        call: async (name) =>
          name === 'list_projects'
            ? {
                isError: false,
                text: '',
                structured: {
                  projects: [{ project: 'thesis', mode: 'git', cloned: true, path: ws }],
                },
              }
            : { isError: false, text: '', structured: {} },
      },
    } satisfies UiServerOptions);
    const port = await server.start(0);
    const base = `http://127.0.0.1:${port}`;
    const headers = { 'x-wlm-token': 'secret', 'content-type': 'application/json' };
    try {
      const missing = await fetch(`${base}/api/papers`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ op: 'set', paper: 'thesis', codeDir: path.join(ws, 'missing') }),
      });
      expect(missing.status).toBe(400);

      const notDir = await fetch(`${base}/api/papers`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ op: 'set', paper: 'thesis', codeDir: filePath }),
      });
      expect(notDir.status).toBe(400);

      const ok = await fetch(`${base}/api/papers`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ op: 'set', paper: 'thesis', codeDir: repo }),
      });
      expect(ok.status).toBe(200);
      const okData = (await ok.json()) as { paper: { codeDir?: string } };
      expect(okData.paper.codeDir).toBe(path.resolve(repo));

      const st = await fetch(`${base}/api/state`, { headers: { 'x-wlm-token': 'secret' } });
      const data = (await st.json()) as { papers: Array<{ id: string; codeDir?: string }> };
      expect(data.papers.find((p) => p.id === 'thesis')?.codeDir).toBe(path.resolve(repo));
      expect(await server.paperCodeDir('thesis')).toBe(path.resolve(repo));

      const clr = await fetch(`${base}/api/papers`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ op: 'set', paper: 'thesis', codeDir: null }),
      });
      expect(clr.status).toBe(200);
      expect(await server.paperCodeDir('thesis')).toBeUndefined();
    } finally {
      chats.stopAll();
      await server.close();
    }
  });
});
