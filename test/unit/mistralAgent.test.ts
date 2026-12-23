import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  MISTRAL_EFFORTS,
  MISTRAL_MODELS,
  mistralBackend,
  parseVibeConfigModels,
  vibeMode,
} from '../../src/ui/agents/mistral.js';
import { AGENT_BACKENDS } from '../../src/ui/agents/registry.js';
import { InputQueue } from '../../src/ui/chatEngine.js';
import type { AgentMessage, AgentStartContext, UserInput } from '../../src/ui/agents.js';

interface RpcMsg {
  jsonrpc: '2.0';
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

class FakeVibeAcpProcess extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  killed = false;
  readonly received: RpcMsg[] = [];
  private buf = '';
  private readonly handlers = new Map<string, (msg: RpcMsg) => void>();

  constructor() {
    super();
    this.stdin.on('data', (chunk: Buffer) => {
      this.buf += chunk.toString('utf8');
      for (;;) {
        const nl = this.buf.indexOf('\n');
        if (nl < 0) break;
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as RpcMsg;
        this.received.push(msg);
        if (msg.method) {
          this.handlers.get(msg.method)?.(msg);
        } else if (msg.id !== undefined) {
          this.handlers.get(`response:${String(msg.id)}`)?.(msg);
        }
      }
    });
  }

  onMethod(method: string, fn: (msg: RpcMsg) => void): void {
    this.handlers.set(method, fn);
  }

  onResponse(id: number | string, fn: (msg: RpcMsg) => void): void {
    this.handlers.set(`response:${String(id)}`, fn);
  }

  send(msg: RpcMsg): void {
    this.stdout.write(`${JSON.stringify(msg)}\n`);
  }

  kill(): boolean {
    if (this.killed) return true;
    this.killed = true;
    this.stdout.end();
    this.stderr.end();
    this.emit('close', 0, null);
    return true;
  }
}

function makeCtx(over: Partial<AgentStartContext> = {}): {
  ctx: AgentStartContext;
  input: InputQueue;
  perms: Array<{ tool: string; input: Record<string, unknown> }>;
} {
  const input = new InputQueue();
  const perms: Array<{ tool: string; input: Record<string, unknown> }> = [];
  const ctx: AgentStartContext = {
    paper: 'thesis',
    cwd: '/paper',
    endpoint: { url: 'http://127.0.0.1:4321/mcp', token: 'daemon-secret' },
    meta: {},
    sessionId: 'ui-vibe-1',
    systemPrompt: 'Follow the writing guide.',
    input,
    abort: new AbortController(),
    requestPermission: async (tool, inp) => {
      perms.push({ tool, input: inp });
      return { behavior: 'allow', updatedInput: inp };
    },
    log: () => undefined,
    env: {},
    ...over,
  };
  return { ctx, input, perms };
}

function userMsg(text: string): UserInput {
  return {
    type: 'user',
    message: { role: 'user', content: text },
    parent_tool_use_id: null,
    session_id: '',
    uuid: 'u1',
  };
}

async function until(
  session: AsyncIterable<AgentMessage>,
  pred: (m: AgentMessage) => boolean,
): Promise<AgentMessage[]> {
  const out: AgentMessage[] = [];
  const iter = session[Symbol.asyncIterator]();
  const timer = setTimeout(() => {
    throw new Error(`Timed out waiting; got ${JSON.stringify(out.map((m) => m.type))}`);
  }, 5000);
  try {
    for (;;) {
      const { value, done } = await iter.next();
      if (done) break;
      out.push(value);
      if (pred(value)) break;
    }
  } finally {
    clearTimeout(timer);
  }
  return out;
}

const idle = (m: AgentMessage): boolean =>
  m.type === 'system' && m.subtype === 'session_state_changed' && m.state === 'idle';

describe('Mistral Vibe ACP backend', () => {
  it('is registered in AGENT_BACKENDS as Mistral Vibe with no direct chat API backend', () => {
    const ids = AGENT_BACKENDS.map((b) => b.id);
    expect(ids).toEqual(['antigravity', 'claude', 'mistral', 'codex']);
    expect(AGENT_BACKENDS.find((b) => b.id === 'mistral')?.label).toBe('Mistral Vibe');
    expect(MISTRAL_EFFORTS).toEqual(['low', 'medium', 'high']);
    expect(vibeMode('default')).toBe('ask');
    expect(vibeMode('acceptEdits')).toBe('accept-edits');
    expect(vibeMode('auto')).toBe('auto-approve');
  });

  it('parses dynamic model options from vibe-acp configOptions', () => {
    const models = parseVibeConfigModels([
      { id: 'mode', options: [{ value: 'ask', name: 'Ask' }] },
      {
        id: 'model',
        options: [
          { value: 'mistral-large-4-0', name: 'Mistral Large 4', description: 'Flagship' },
          { value: 'devstral-2', name: 'Devstral 2', description: 'devstral-2' },
          { value: 'devstral-2', name: 'Duplicate' },
        ],
      },
    ]);
    expect(models).toEqual([
      { id: 'mistral-large-4-0', label: 'Mistral Large 4', desc: 'Flagship' },
      { id: 'devstral-2', label: 'Devstral 2' },
    ]);
  });

  it('drives vibe-acp over stdio with HTTP MCP, model/thinking config, streaming, tools, and permissions', async () => {
    const proc = new FakeVibeAcpProcess();
    let permReply: RpcMsg | undefined;
    const configCalls: Array<Record<string, unknown>> = [];

    proc.onMethod('initialize', (m) => {
      proc.send({
        jsonrpc: '2.0',
        id: m.id!,
        result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
      });
    });

    proc.onMethod('session/new', (m) => {
      proc.send({
        jsonrpc: '2.0',
        id: m.id!,
        result: {
          sessionId: 'vibe-sess-1',
          configOptions: [
            {
              id: 'model',
              options: [{ value: 'devstral-2', name: 'Devstral 2', description: 'Coding model' }],
            },
          ],
        },
      });
    });

    proc.onMethod('session/set_config_option', (m) => {
      configCalls.push(m.params ?? {});
      proc.send({ jsonrpc: '2.0', id: m.id!, result: { configOptions: [] } });
    });

    proc.onResponse('perm-1', (m) => {
      permReply = m;
    });

    proc.onMethod('session/prompt', (m) => {
      proc.send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'vibe-sess-1',
          update: {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: 'Inspecting main.tex...' },
          },
        },
      });
      proc.send({
        jsonrpc: '2.0',
        id: 'perm-1',
        method: 'session/request_permission',
        params: {
          sessionId: 'vibe-sess-1',
          toolCall: { toolCallId: 'tc-1', title: 'bash', rawInput: { command: 'ls' } },
          options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
          ],
        },
      });
      setTimeout(() => {
        proc.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'vibe-sess-1',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'tc-1',
              title: 'read_file',
              status: 'in_progress',
              rawInput: { path: 'main.tex' },
            },
          },
        });
        proc.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'vibe-sess-1',
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'tc-1',
              title: 'read_file',
              status: 'completed',
              content: [{ type: 'content', content: { type: 'text', text: '\\section{Intro}' } }],
            },
          },
        });
        proc.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'vibe-sess-1',
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Checked ' },
            },
          },
        });
        proc.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'vibe-sess-1',
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'main.tex.' },
            },
          },
        });
        proc.send({
          jsonrpc: '2.0',
          id: m.id!,
          result: { stopReason: 'end_turn' },
        });
      }, 20);
    });

    const backend = mistralBackend({
      checkAvailable: async () => undefined,
      launch: () => proc as unknown as ChildProcessWithoutNullStreams,
    });

    const { ctx, input, perms } = makeCtx({
      meta: { model: 'devstral-2', effort: 'high', mode: 'acceptEdits' },
    });
    const session = await backend.start(ctx);
    input.push(userMsg('Read the intro'));
    const msgs = await until(session, idle);

    const newReq = proc.received.find((r) => r.method === 'session/new');
    expect(newReq?.params?.cwd).toBe('/paper');
    const mcp = (newReq?.params?.mcpServers as Array<Record<string, unknown>>)?.[0];
    expect(mcp).toMatchObject({
      type: 'http',
      name: 'web-latex-mcp',
      url: 'http://127.0.0.1:4321/mcp',
    });
    expect(mcp?.headers).toEqual([
      { name: 'authorization', value: 'Bearer daemon-secret' },
      { name: 'x-web-latex-mcp-session', value: 'ui-vibe-1' },
      { name: 'x-web-latex-mcp-approvals', value: 'flag' },
      { name: 'x-web-latex-mcp-default-project', value: 'thesis' },
    ]);

    expect(configCalls).toEqual([
      { sessionId: 'vibe-sess-1', configId: 'model', value: 'devstral-2' },
      { sessionId: 'vibe-sess-1', configId: 'thinking', value: 'high' },
      { sessionId: 'vibe-sess-1', configId: 'mode', value: 'accept-edits' },
    ]);

    const promptReq = proc.received.find((r) => r.method === 'session/prompt');
    const promptText = String(
      (promptReq?.params?.prompt as Array<{ text?: string }>)?.[0]?.text ?? '',
    );
    expect(promptText).toContain('Follow the writing guide.');
    expect(promptText).toContain('Read the intro');

    expect(perms).toEqual([{ tool: 'bash', input: { command: 'ls' } }]);
    expect(permReply?.result).toEqual({
      outcome: { outcome: 'selected', optionId: 'allow_once' },
    });

    expect(msgs.some((m) => m.type === 'system' && m.subtype === 'init')).toBe(true);
    expect(
      msgs.some(
        (m) =>
          m.type === 'assistant' &&
          Array.isArray(m.message?.content) &&
          m.message.content.some(
            (b) => (b as { type?: string; text?: string }).text === 'Checked main.tex.',
          ),
      ),
    ).toBe(true);
    expect(await backend.listModels?.()).toEqual([
      MISTRAL_MODELS[0],
      { id: 'devstral-2', label: 'Devstral 2', desc: 'Coding model' },
    ]);

    session.close?.();
  });

  it('ignores replayed session/update notifications during session/load resume', async () => {
    const proc = new FakeVibeAcpProcess();
    proc.onMethod('initialize', (m) => {
      proc.send({ jsonrpc: '2.0', id: m.id!, result: { protocolVersion: 1 } });
    });
    proc.onMethod('session/load', (m) => {
      // Simulate vibe-acp replaying prior history before responding to session/load.
      proc.send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'vibe-old',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'OLD HISTORY THAT MUST NOT DUPLICATE' },
          },
        },
      });
      proc.send({ jsonrpc: '2.0', id: m.id!, result: { configOptions: [] } });
    });
    proc.onMethod('session/set_config_option', (m) => {
      proc.send({ jsonrpc: '2.0', id: m.id!, result: { configOptions: [] } });
    });
    proc.onMethod('session/prompt', (m) => {
      proc.send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'vibe-old',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Fresh answer.' },
          },
        },
      });
      proc.send({ jsonrpc: '2.0', id: m.id!, result: { stopReason: 'end_turn' } });
    });

    const backend = mistralBackend({
      checkAvailable: async () => undefined,
      launch: () => proc as unknown as ChildProcessWithoutNullStreams,
    });
    const { ctx, input } = makeCtx({ meta: { sessionId: 'vibe-old' } });
    const session = await backend.start(ctx);
    input.push(userMsg('Continue'));
    const msgs = await until(session, idle);

    const serialized = JSON.stringify(msgs);
    expect(serialized).not.toContain('OLD HISTORY THAT MUST NOT DUPLICATE');
    expect(serialized).toContain('Fresh answer.');
    // Resumed sessions do not re-inject the system prompt block.
    const promptReq = proc.received.find((r) => r.method === 'session/prompt');
    expect((promptReq?.params?.prompt as Array<{ text?: string }>)?.[0]?.text).toBe('Continue');

    session.close?.();
  });

  it('resolves tool name and input from prior tool_call when request_permission only sends toolCallId', async () => {
    const proc = new FakeVibeAcpProcess();
    proc.onMethod('initialize', (m) => {
      proc.send({ jsonrpc: '2.0', id: m.id!, result: { protocolVersion: 1 } });
    });
    proc.onMethod('session/new', (m) => {
      proc.send({ jsonrpc: '2.0', id: m.id!, result: { sessionId: 'vibe-p' } });
    });
    proc.onMethod('session/set_config_option', (m) => {
      proc.send({ jsonrpc: '2.0', id: m.id!, result: { configOptions: [] } });
    });
    proc.onMethod('session/prompt', (m) => {
      proc.send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'vibe-p',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call-42',
            title: 'bash',
            status: 'pending',
            rawInput: { command: 'pdflatex main.tex' },
          },
        },
      });
      proc.send({
        jsonrpc: '2.0',
        id: 'perm-42',
        method: 'session/request_permission',
        params: {
          sessionId: 'vibe-p',
          toolCall: { toolCallId: 'call-42' },
          options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }],
        },
      });
      setTimeout(() => {
        proc.send({ jsonrpc: '2.0', id: m.id!, result: { stopReason: 'end_turn' } });
      }, 15);
    });

    const backend = mistralBackend({
      checkAvailable: async () => undefined,
      launch: () => proc as unknown as ChildProcessWithoutNullStreams,
    });
    const { ctx, input, perms } = makeCtx();
    const session = await backend.start(ctx);
    input.push(userMsg('Compile'));
    await until(session, idle);
    expect(perms).toEqual([{ tool: 'bash', input: { command: 'pdflatex main.tex' } }]);
    session.close?.();
  });

  it('reports unavailable when vibe-acp CLI is missing', async () => {
    const backend = mistralBackend({
      checkAvailable: async () => 'Mistral Vibe CLI (`vibe-acp`) is not on PATH.',
    });
    expect(await backend.unavailable()).toContain('vibe-acp');
    await expect(backend.start(makeCtx().ctx)).rejects.toThrow(/vibe-acp/);
  });
});
