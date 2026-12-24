import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import type {
  AgentMessage,
  AgentStartContext,
  Permission,
  UserInput,
} from '../../src/ui/agents.js';
import { InputQueue } from '../../src/ui/chatEngine.js';
import { AGENT_BACKENDS } from '../../src/ui/agents/registry.js';
import {
  antigravityBackend,
  DEFAULT_ANTIGRAVITY_EFFORT,
  DEFAULT_ANTIGRAVITY_MODEL,
  parseAgyModelsOutput,
} from '../../src/ui/agents/antigravity.js';

type JsonObject = Record<string, unknown>;

function userMsg(text: string, uuid = 'u1'): UserInput {
  return {
    type: 'user',
    message: { role: 'user', content: text },
    parent_tool_use_id: null,
    session_id: '',
    uuid,
  };
}

class FakeAcpProcess extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly received: JsonObject[] = [];
  killed = false;
  private buf = '';

  constructor(private readonly onMessage: (msg: JsonObject, proc: FakeAcpProcess) => void) {
    super();
    this.stdin.on('data', (chunk: Buffer) => {
      this.buf += chunk.toString('utf8');
      let nl: number;
      while ((nl = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, nl);
        this.buf = this.buf.slice(nl + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as JsonObject;
        this.received.push(msg);
        this.onMessage(msg, this);
      }
    });
  }

  send(msg: JsonObject): void {
    this.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  }

  kill(): boolean {
    this.killed = true;
    this.emit('close', 0, null);
    return true;
  }
}

function makeCtx(overrides: Partial<AgentStartContext> = {}): {
  ctx: AgentStartContext;
  input: InputQueue;
  abort: AbortController;
} {
  const input = new InputQueue();
  const abort = new AbortController();
  const ctx: AgentStartContext = {
    paper: 'thesis',
    cwd: '/tmp/thesis',
    endpoint: { url: 'http://127.0.0.1:1/mcp', token: 'daemon-tok' },
    meta: { mode: 'default' },
    sessionId: 'ui-thesis',
    systemPrompt: 'Help with thesis.',
    input,
    abort,
    requestPermission: async () => ({ behavior: 'allow', updatedInput: {} }),
    log: () => undefined,
    env: {},
    ...overrides,
  };
  return { ctx, input, abort };
}

async function until(
  session: AsyncIterable<AgentMessage>,
  stop: (m: AgentMessage) => boolean,
): Promise<AgentMessage[]> {
  const out: AgentMessage[] = [];
  for await (const msg of session) {
    out.push(msg);
    if (stop(msg)) break;
  }
  return out;
}

describe('antigravityBackend (agy acp)', () => {
  it('is registered first in AGENT_BACKENDS with Gemini Neon medium defaults', () => {
    expect(AGENT_BACKENDS[0]?.id).toBe('antigravity');
    expect(DEFAULT_ANTIGRAVITY_MODEL).toBe('gemini-4-neon');
    expect(DEFAULT_ANTIGRAVITY_EFFORT).toBe('medium');
  });

  it('parses `agy models` output into deduplicated base models', () => {
    const models = parseAgyModelsOutput(
      [
        'Fetching available models...',
        'gemini-4-neon-high\tGemini Neon (High)',
        'gemini-4-neon-medium\tGemini Neon (Medium)',
        'gemini-4-carbon-low\tGemini Carbon (Low)',
        'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
      ].join('\n'),
    );
    expect(models).toEqual([
      { id: 'gemini-4-neon', label: 'Gemini Neon' },
      { id: 'gemini-4-carbon', label: 'Gemini Carbon' },
      { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
    ]);
  });

  it('initializes ACP session with HTTP MCP headers, Neon medium config, streams chunks, tools, and permissions', async () => {
    const permAsked: Array<{ tool: string; input: Record<string, unknown> }> = [];
    let proc!: FakeAcpProcess;
    const backend = antigravityBackend({
      checkAvailable: async () => undefined,
      launch: () => {
        proc = new FakeAcpProcess((msg, p) => {
          const id = msg.id as number | undefined;
          const method = String(msg.method ?? '');
          if (method === 'initialize') {
            p.send({ id, result: { protocolVersion: 1 } });
          } else if (method === 'session/new') {
            p.send({ id, result: { sessionId: 'acp-sess-1' } });
            p.send({
              method: 'session/update',
              params: {
                sessionId: 'acp-sess-1',
                update: {
                  sessionUpdate: 'available_commands_update',
                  availableCommands: [{ name: 'compact', description: 'Compact history' }],
                },
              },
            });
          } else if (method === 'session/set_config_option') {
            p.send({ id, result: {} });
          } else if (method === 'session/prompt') {
            p.send({
              method: 'session/update',
              params: {
                sessionId: 'acp-sess-1',
                update: {
                  sessionUpdate: 'agent_thought_chunk',
                  content: { type: 'text', text: 'Checking main.tex.' },
                },
              },
            });
            p.send({
              method: 'session/update',
              params: {
                sessionId: 'acp-sess-1',
                update: {
                  sessionUpdate: 'tool_call',
                  toolCallId: 'tc-1',
                  title: 'edit_file',
                  status: 'pending',
                  rawInput: { path: 'main.tex' },
                },
              },
            });
            p.send({
              id: 'perm-1',
              method: 'session/request_permission',
              params: {
                toolCall: { title: 'edit_file', rawInput: { path: 'main.tex' } },
                options: [
                  { optionId: 'opt-allow', kind: 'allow_once', name: 'Allow' },
                  { optionId: 'opt-deny', kind: 'reject_once', name: 'Deny' },
                ],
              },
            });
          } else if (msg.id === 'perm-1') {
            p.send({
              method: 'session/update',
              params: {
                sessionId: 'acp-sess-1',
                update: {
                  sessionUpdate: 'tool_call_update',
                  toolCallId: 'tc-1',
                  status: 'completed',
                  content: [{ type: 'text', text: 'Edited main.tex.' }],
                },
              },
            });
            p.send({
              method: 'session/update',
              params: {
                sessionId: 'acp-sess-1',
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'Done! ' },
                },
              },
            });
            p.send({
              method: 'session/update',
              params: {
                sessionId: 'acp-sess-1',
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'Updated main.tex.' },
                },
              },
            });
            p.send({
              id: proc.received.find((m) => m.method === 'session/prompt')!.id,
              result: { stopReason: 'end_turn', usage: { totalTokens: 4200 } },
            });
          }
        });
        return proc as unknown as ChildProcessWithoutNullStreams;
      },
    });

    const { ctx, input } = makeCtx({
      requestPermission: async (tool, inp): Promise<Permission> => {
        permAsked.push({ tool, input: inp });
        return { behavior: 'allow', updatedInput: inp };
      },
    });

    const session = await backend.start(ctx);
    input.push(userMsg('Fix the typo in main.tex'));
    const msgs = await until(
      session,
      (m) => m.type === 'system' && m.subtype === 'session_state_changed' && m.state === 'idle',
    );

    // Verify MCP server headers and system prompt were passed to session/new.
    const newReq = proc.received.find((m) => m.method === 'session/new')!;
    const newParams = newReq.params as JsonObject;
    expect(newParams.mcpServers).toEqual([
      {
        type: 'http',
        name: 'web-latex-mcp',
        url: 'http://127.0.0.1:1/mcp',
        headers: [
          { name: 'Authorization', value: 'Bearer daemon-tok' },
          { name: 'x-web-latex-mcp-session', value: 'ui-thesis' },
          { name: 'x-web-latex-mcp-default-project', value: 'thesis' },
          { name: 'x-web-latex-mcp-approvals', value: 'flag' },
        ],
      },
    ]);
    expect(newParams._meta).toEqual({
      antigravity: { systemPrompt: { append: 'Help with thesis.' } },
    });

    // Verify Gemini Neon + medium effort were applied via session/set_config_option.
    const configs = proc.received
      .filter((m) => m.method === 'session/set_config_option')
      .map((m) => m.params);
    expect(configs).toContainEqual({
      sessionId: 'acp-sess-1',
      configId: 'model',
      value: 'gemini-4-neon',
    });
    expect(configs).toContainEqual({
      sessionId: 'acp-sess-1',
      configId: 'thought_level',
      value: 'medium',
    });

    // Verify permission card was requested and responded with selected allow option.
    expect(permAsked).toEqual([{ tool: 'edit_file', input: { path: 'main.tex' } }]);
    const permReply = proc.received.find((m) => m.id === 'perm-1');
    expect(permReply?.result).toEqual({
      outcome: { outcome: 'selected', optionId: 'opt-allow' },
    });

    // Verify streamed text, tool use/result, thinking block, and context usage were emitted.
    expect(msgs[0]).toMatchObject({
      type: 'system',
      subtype: 'init',
      session_id: 'acp-sess-1',
      model: 'gemini-4-neon',
    });
    expect(msgs.some((m) => m.type === 'stream_event')).toBe(true);
    expect(
      msgs.some(
        (m) =>
          m.type === 'assistant' &&
          JSON.stringify(m.message).includes('Updated main.tex.') &&
          JSON.stringify(m.message).includes('Checking main.tex.'),
      ),
    ).toBe(true);
    expect(msgs.some((m) => m.type === 'system' && m.subtype === 'context_usage')).toBe(true);
    expect(await session.supportedCommands?.()).toEqual([
      { name: 'compact', description: 'Compact history' },
    ]);

    await session.interrupt();
    expect(proc.received.some((m) => m.method === 'session/cancel')).toBe(true);
    session.close?.();
    expect(proc.killed).toBe(true);
  });
});
