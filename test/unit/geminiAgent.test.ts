import { describe, expect, it } from 'vitest';
import {
  API_KEY_VAR,
  DEFAULT_GEMINI_EFFORT,
  DEFAULT_GEMINI_MODEL,
  FALLBACK_API_KEY_VAR,
  GEMINI_API_BASE,
  GEMINI_EFFORTS,
  GEMINI_MODELS,
  discoverGeminiModels,
  geminiBackend,
  type McpTools,
} from '../../src/ui/agents/gemini.js';
import { AGENT_BACKENDS } from '../../src/ui/agents/registry.js';
import { InputQueue } from '../../src/ui/chatEngine.js';
import type {
  AgentMessage,
  AgentStartContext,
  Permission,
  UserInput,
} from '../../src/ui/agents.js';
import type { ChatItem } from '../../src/ui/chatItems.js';

/** One `data:` line of an SSE body, as Gemini's `alt=sse` sends them. */
function sse(obj: unknown): string {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

/** A fetch answer: an SSE body of the given chunks, as a real Response. */
function sseResponse(chunks: string[]): Response {
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const ch of chunks) c.enqueue(enc.encode(ch));
      c.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const textChunk = (text: string, usage?: Record<string, unknown>): string =>
  sse({
    candidates: [{ content: { role: 'model', parts: [{ text }] } }],
    ...(usage ? { usageMetadata: usage } : {}),
  });

const thoughtChunk = (text: string): string =>
  sse({
    candidates: [{ content: { role: 'model', parts: [{ text, thought: true }] } }],
  });

const toolCallChunk = (
  calls: Array<{
    id?: string;
    name: string;
    args: Record<string, unknown>;
    thoughtSignature?: string;
  }>,
  usage?: Record<string, unknown>,
): string =>
  sse({
    candidates: [
      {
        content: {
          role: 'model',
          parts: calls.map((c) => ({
            functionCall: { ...(c.id ? { id: c.id } : {}), name: c.name, args: c.args },
            ...(c.thoughtSignature ? { thoughtSignature: c.thoughtSignature } : {}),
          })),
        },
      },
    ],
    ...(usage ? { usageMetadata: usage } : {}),
  });

interface FakeMcp {
  tools: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>;
  calls: Array<{ name: string; args: Record<string, unknown> }>;
  closed: boolean;
  headers?: Record<string, string>;
  endpoint?: { url: string; token: string };
}

function fakeMcp(tools: FakeMcp['tools']): {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the endpoint, typed at the call
  connect: (e: any, h: Record<string, string>) => Promise<McpTools>;
  mcp: FakeMcp;
} {
  const mcp: FakeMcp = { tools, calls: [], closed: false };
  const connect = (
    endpoint: { url: string; token: string },
    headers: Record<string, string>,
  ): Promise<McpTools> => {
    mcp.headers = headers;
    mcp.endpoint = endpoint;
    return Promise.resolve({
      listTools: async () => mcp.tools,
      callTool: async (name, args) => {
        mcp.calls.push({ name, args });
        return { content: [{ type: 'text', text: `did ${name}` }] };
      },
      close: async () => {
        mcp.closed = true;
      },
    });
  };
  return { connect, mcp };
}

interface Ctx {
  ctx: AgentStartContext;
  input: InputQueue;
  perms: Array<{ tool: string; input: Record<string, unknown> }>;
  /** Set to a deny Permission to deny every call. */
  deny?: Permission;
}

function makeCtx(over: Partial<AgentStartContext> = {}): Ctx {
  const input = new InputQueue();
  const out: Ctx = {
    input,
    perms: [],
    ctx: {
      paper: 'thesis',
      cwd: '/paper',
      endpoint: { url: 'http://127.0.0.1:1/mcp', token: 'daemon-token' },
      meta: {},
      sessionId: 'ui-test',
      systemPrompt: 'you help with the paper',
      input,
      abort: new AbortController(),
      requestPermission: async (tool, inp) => {
        out.perms.push({ tool, input: inp });
        return out.deny ?? { behavior: 'allow', updatedInput: inp };
      },
      log: () => undefined,
      env: { [API_KEY_VAR]: 'key-123' },
      ...over,
    },
  };
  return out;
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

/** Read the session's messages until `pred` holds (or 5 s pass). */
async function until(
  session: AsyncIterable<AgentMessage>,
  pred: (m: AgentMessage) => boolean,
): Promise<AgentMessage[]> {
  const out: AgentMessage[] = [];
  const iter = session[Symbol.asyncIterator]();
  const timer = setTimeout(() => {
    throw new Error(`timed out waiting; got ${JSON.stringify(out.map((m) => m.type))}`);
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

describe('the Gemini backend', () => {
  it('is registered in AGENT_BACKENDS', () => {
    expect(AGENT_BACKENDS.map((b) => b.id)).toContain('gemini');
  });

  it('is off without an API key, and runs with GEMINI_API_KEY or GOOGLE_API_KEY', async () => {
    const off = geminiBackend({ env: {} });
    expect(off.id).toBe('gemini');
    expect(off.label).toBe('Gemini');
    expect(off.efforts).toEqual(GEMINI_EFFORTS);
    expect(await off.unavailable()).toContain(API_KEY_VAR);
    await expect(off.start(makeCtx({ env: {} }).ctx)).rejects.toThrow(API_KEY_VAR);

    const on = geminiBackend({ env: { [API_KEY_VAR]: 'k' } });
    expect(await on.unavailable()).toBeUndefined();
    expect(on.models[0]).toMatchObject({ id: '', label: 'Default' });

    const fallback = geminiBackend({ env: { [FALLBACK_API_KEY_VAR]: 'g-key' } });
    expect(await fallback.unavailable()).toBeUndefined();
  });

  it('answers with streamed text: init, the echo, the turn, the text, idle', async () => {
    const bodies: string[] = [];
    const fetchFn: typeof fetch = (async (url: unknown, init?: RequestInit) => {
      bodies.push(String(init?.body));
      expect(String(url)).toBe(
        `${GEMINI_API_BASE}/models/${DEFAULT_GEMINI_MODEL}:streamGenerateContent?alt=sse`,
      );
      expect(String(url)).not.toContain('key-123');
      expect((init?.headers as Record<string, string>)['x-goog-api-key']).toBe('key-123');
      return sseResponse([
        textChunk('Hi '),
        textChunk('there.', {
          promptTokenCount: 15,
          cachedContentTokenCount: 5,
          candidatesTokenCount: 3,
          thoughtsTokenCount: 4,
        }),
      ]);
    }) as typeof fetch;
    const { connect, mcp } = fakeMcp([
      { name: 'compile', description: 'build', inputSchema: { type: 'object' } },
    ]);
    const backend = geminiBackend({ env: { [API_KEY_VAR]: 'key-123' }, fetchFn, connect });
    const { ctx, input } = makeCtx();
    const session = await backend.start(ctx);
    input.push(userMsg('hello'));
    const msgs = await until(session, idle);
    expect(msgs.map((m) => m.type)).toEqual([
      'system',
      'user',
      'system',
      'stream_event',
      'stream_event',
      'stream_event',
      'stream_event',
      'assistant',
      'system',
    ]);
    expect(msgs[0]).toMatchObject({ subtype: 'init', model: DEFAULT_GEMINI_MODEL });
    expect(msgs[1]).toMatchObject({ type: 'user', uuid: 'u1' });
    expect(msgs.at(-2)).toMatchObject({
      type: 'assistant',
      message: {
        content: [{ type: 'text', text: 'Hi there.' }],
        usage: {
          input_tokens: 10,
          output_tokens: 7,
          cache_read_input_tokens: 5,
          cache_creation_input_tokens: 0,
        },
      },
    });
    expect(mcp.endpoint).toEqual({ url: 'http://127.0.0.1:1/mcp', token: 'daemon-token' });
    expect(mcp.headers).toEqual({
      'x-web-latex-mcp-session': 'ui-test',
      'x-web-latex-mcp-default-project': 'thesis',
      'x-web-latex-mcp-approvals': 'flag',
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the API's JSON, untyped here
    const body = JSON.parse(bodies[0]!) as any;
    expect(body.systemInstruction).toEqual({ parts: [{ text: 'you help with the paper' }] });
    expect(DEFAULT_GEMINI_MODEL).toBe('gemini-4-hydrogen');
    expect(DEFAULT_GEMINI_EFFORT).toBe('medium');
    expect(body.generationConfig).toEqual({
      thinkingConfig: { thinkingLevel: 'MEDIUM', includeThoughts: true },
    });
    expect(body.contents).toEqual([{ role: 'user', parts: [{ text: 'hello' }] }]);
    expect(body.tools).toEqual([
      {
        functionDeclarations: [
          {
            name: 'mcp__web-latex-mcp__compile',
            description: 'build',
            parametersJsonSchema: { type: 'object' },
          },
        ],
      },
    ]);
    session.close?.();
    expect(mcp.closed).toBe(true);
  });

  it('sends the chosen effort as thinkingConfig and separates thought parts from visible text', async () => {
    const bodies: string[] = [];
    const fetchFn: typeof fetch = (async (_u: unknown, init?: RequestInit) => {
      bodies.push(String(init?.body));
      return sseResponse([thoughtChunk('Let me think.'), textChunk('Answer.')]);
    }) as typeof fetch;
    const { connect } = fakeMcp([]);
    const backend = geminiBackend({ env: { [API_KEY_VAR]: 'k' }, fetchFn, connect });
    const { ctx, input } = makeCtx();
    ctx.meta.effort = 'high';
    const session = await backend.start(ctx);
    input.push(userMsg('hello'));
    const msgs = await until(session, idle);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the API's JSON, untyped here
    const body = JSON.parse(bodies[0]!) as any;
    expect(body.generationConfig).toEqual({
      thinkingConfig: { thinkingLevel: 'HIGH', includeThoughts: true },
    });
    const streamTexts = msgs
      .filter((m) => m.type === 'stream_event')
      .map((m) => (m.event as { delta?: { text?: string } })?.delta?.text)
      .filter(Boolean);
    expect(streamTexts).toEqual(['Answer.']);
    const assistant = msgs.find((m) => m.type === 'assistant');
    expect(assistant?.message?.content).toEqual([
      { type: 'thinking', thinking: 'Let me think.' },
      { type: 'text', text: 'Answer.' },
    ]);
    session.close?.();
  });

  it('runs a tool call as a card, preserves thoughtSignature, and feeds functionResponse back', async () => {
    const bodies: string[] = [];
    const responses: Response[] = [
      sseResponse([
        toolCallChunk([
          {
            id: 'call_1',
            name: 'mcp__web-latex-mcp__edit_file',
            args: { path: 'main.tex' },
            thoughtSignature: 'sig-abc-123',
          },
        ]),
      ]),
      sseResponse([textChunk('Edited.')]),
    ];
    const fetchFn: typeof fetch = (async (_u: unknown, init?: RequestInit) => {
      bodies.push(String(init?.body));
      return responses.shift() ?? sseResponse([]);
    }) as typeof fetch;
    const { connect, mcp } = fakeMcp([{ name: 'edit_file', inputSchema: { type: 'object' } }]);
    const backend = geminiBackend({ env: { [API_KEY_VAR]: 'k' }, fetchFn, connect });
    const { ctx, input, perms } = makeCtx();
    const session = await backend.start(ctx);
    input.push(userMsg('fix it'));
    const msgs = await until(
      session,
      (m) =>
        m.type === 'assistant' &&
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- content blocks
        (m.message?.content as any[])?.some((b) => b.type === 'text'),
    );
    expect(perms).toEqual([{ tool: 'mcp__web-latex-mcp__edit_file', input: { path: 'main.tex' } }]);
    expect(mcp.calls).toEqual([{ name: 'edit_file', args: { path: 'main.tex' } }]);
    const toolResult = msgs.find((m) => m.type === 'user' && Array.isArray(m.message?.content));
    expect(toolResult).toMatchObject({
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'call_1',
            content: [{ type: 'text', text: 'did edit_file' }],
            is_error: false,
          },
        ],
      },
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the API's JSON, untyped here
    const second = JSON.parse(bodies[1]!) as any;
    expect(second.contents.at(-2)).toEqual({
      role: 'model',
      parts: [
        {
          functionCall: {
            id: 'call_1',
            name: 'mcp__web-latex-mcp__edit_file',
            args: { path: 'main.tex' },
          },
          thoughtSignature: 'sig-abc-123',
        },
      ],
    });
    expect(second.contents.at(-1)).toEqual({
      role: 'user',
      parts: [
        {
          functionResponse: {
            id: 'call_1',
            name: 'mcp__web-latex-mcp__edit_file',
            response: { result: 'did edit_file' },
          },
        },
      ],
    });
    session.close?.();
  });

  it('denying a call answers the tool with the reason, and makes no MCP call', async () => {
    const responses: Response[] = [
      sseResponse([toolCallChunk([{ id: 'c1', name: 'mcp__web-latex-mcp__commit', args: {} }])]),
      sseResponse([textChunk('ok')]),
    ];
    const fetchFn: typeof fetch = (async () =>
      responses.shift() ?? sseResponse([])) as typeof fetch;
    const { connect, mcp } = fakeMcp([{ name: 'commit' }]);
    const backend = geminiBackend({ env: { [API_KEY_VAR]: 'k' }, fetchFn, connect });
    const c = makeCtx();
    c.deny = { behavior: 'deny', message: 'not without asking me' };
    const session = await backend.start(c.ctx);
    c.input.push(userMsg('commit'));
    const msgs = await until(session, idle);
    expect(mcp.calls).toEqual([]);
    const toolResult = msgs.find((m) => m.type === 'user' && Array.isArray(m.message?.content));
    expect(toolResult?.message?.content).toEqual([
      {
        type: 'tool_result',
        tool_use_id: 'c1',
        content: [{ type: 'text', text: 'not without asking me' }],
        is_error: true,
      },
    ]);
    session.close?.();
  });

  it('asks for nothing about read-only tools, file edits in acceptEdits, nor anything in Auto mode', async () => {
    const responses: Response[] = [
      sseResponse([
        toolCallChunk([
          { id: 'c1', name: 'mcp__web-latex-mcp__compile', args: {} },
          { id: 'c2', name: 'mcp__web-latex-mcp__push', args: {} },
        ]),
      ]),
      sseResponse([textChunk('done')]),
      sseResponse([toolCallChunk([{ id: 'c3', name: 'mcp__web-latex-mcp__edit_file', args: {} }])]),
      sseResponse([textChunk('edited')]),
      sseResponse([toolCallChunk([{ id: 'c4', name: 'mcp__web-latex-mcp__push', args: {} }])]),
      sseResponse([textChunk('pushed')]),
    ];
    const fetchFn: typeof fetch = (async () =>
      responses.shift() ?? sseResponse([])) as typeof fetch;
    const { connect, mcp } = fakeMcp([
      { name: 'compile' },
      { name: 'edit_file' },
      { name: 'push' },
    ]);
    const backend = geminiBackend({ env: { [API_KEY_VAR]: 'k' }, fetchFn, connect });

    const c = makeCtx({ meta: {} });
    const session = await backend.start(c.ctx);
    c.input.push(userMsg('go'));
    await until(session, idle);
    expect(c.perms).toEqual([{ tool: 'mcp__web-latex-mcp__push', input: {} }]);
    expect(mcp.calls.map((x) => x.name)).toEqual(['compile', 'push']);
    session.close?.();

    const edits = makeCtx({ meta: { mode: 'acceptEdits' } });
    const session2 = await backend.start(edits.ctx);
    edits.input.push(userMsg('edit'));
    await until(session2, idle);
    expect(edits.perms).toEqual([]);
    session2.close?.();

    const auto = makeCtx({ meta: { mode: 'auto' } });
    const session3 = await backend.start(auto.ctx);
    auto.input.push(userMsg('push'));
    await until(session3, idle);
    expect(auto.perms).toEqual([]);
    session3.close?.();
  });

  it('rebuilds the conversation from the page items, tools included, with thoughtSignature sentinel', async () => {
    let body = '';
    const fetchFn: typeof fetch = (async (_u: unknown, init?: RequestInit) => {
      body = String(init?.body);
      return sseResponse([textChunk('ok')]);
    }) as typeof fetch;
    const { connect } = fakeMcp([{ name: 'compile' }]);
    const backend = geminiBackend({ env: { [API_KEY_VAR]: 'k' }, fetchFn, connect });
    const history: ChatItem[] = [
      { k: 'user', text: 'q1', t: 't' },
      { k: 'text', text: 'a1', t: 't' },
      {
        k: 'tool',
        id: 't1',
        name: 'edit_file',
        summary: 'main.tex',
        input: { path: 'main.tex' },
        t: 't',
      },
      { k: 'result', id: 't1', text: 'edited', error: false },
      { k: 'note', text: 'a note', t: 't' },
    ];
    const { ctx, input } = makeCtx({ history });
    const session = await backend.start(ctx);
    input.push(userMsg('again'));
    await until(session, idle);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the API's JSON, untyped here
    const contents = (JSON.parse(body) as any).contents;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the API's JSON, untyped here
    expect(contents.map((m: any) => m.role)).toEqual(['user', 'model', 'user']);
    expect(contents[0]).toEqual({ role: 'user', parts: [{ text: 'q1' }] });
    expect(contents[1]).toEqual({
      role: 'model',
      parts: [
        { text: 'a1' },
        {
          functionCall: { name: 'mcp__web-latex-mcp__edit_file', args: { path: 'main.tex' } },
          thoughtSignature: 'skip_thought_signature_validator',
        },
      ],
    });
    expect(contents[2]).toEqual({
      role: 'user',
      parts: [
        {
          functionResponse: {
            name: 'mcp__web-latex-mcp__edit_file',
            response: { result: 'edited' },
          },
        },
        { text: 'again' },
      ],
    });
    session.close?.();
  });

  it('interrupt ends the turn without an error, and the session takes the next message', async () => {
    let calls = 0;
    const fetchFn: typeof fetch = ((_u: unknown, init?: RequestInit) => {
      calls++;
      if (calls === 1) {
        return new Promise<Response>((_res, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('The operation was aborted.', 'AbortError')),
          );
        });
      }
      return Promise.resolve(sseResponse([textChunk('after interrupt')]));
    }) as typeof fetch;
    const { connect } = fakeMcp([{ name: 'compile' }]);
    const backend = geminiBackend({ env: { [API_KEY_VAR]: 'k' }, fetchFn, connect });
    const { ctx, input } = makeCtx();
    const session = await backend.start(ctx);
    input.push(userMsg('first'));
    for (let i = 0; i < 200 && calls === 0; i++) await new Promise((r) => setTimeout(r, 10));
    expect(calls).toBe(1);
    await session.interrupt();
    const msgs = await until(session, idle);
    expect(msgs.some((m) => m.type === 'result')).toBe(false);
    input.push(userMsg('second'));
    const msgs2 = await until(session, (m) => m.type === 'assistant');
    expect(msgs2.at(-1)).toMatchObject({
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'after interrupt' }] },
    });
    session.close?.();
  });

  it('answers every tool call of an interrupted turn so the next request stays valid', async () => {
    const bodies: Array<Array<{ role: string; parts: Array<Record<string, unknown>> }>> = [];
    const fetchFn: typeof fetch = ((_u: unknown, init?: RequestInit) => {
      bodies.push(
        (
          JSON.parse(String(init?.body)) as {
            contents: Array<{ role: string; parts: Array<Record<string, unknown>> }>;
          }
        ).contents,
      );
      return Promise.resolve(
        bodies.length === 1
          ? sseResponse([
              toolCallChunk([
                { id: 'c1', name: 'mcp__web-latex-mcp__commit', args: {} },
                { id: 'c2', name: 'mcp__web-latex-mcp__push', args: {} },
              ]),
            ])
          : sseResponse([textChunk('fine')]),
      );
    }) as typeof fetch;
    const { connect, mcp } = fakeMcp([{ name: 'commit' }, { name: 'push' }]);
    const backend = geminiBackend({ env: { [API_KEY_VAR]: 'k' }, fetchFn, connect });
    const c = makeCtx();
    c.deny = { behavior: 'deny', message: 'stop', interrupt: true };
    const session = await backend.start(c.ctx);
    c.input.push(userMsg('commit and push'));
    await until(session, idle);
    expect(mcp.calls).toEqual([]);
    c.input.push(userMsg('what now?'));
    await until(session, (m) => m.type === 'assistant');
    const sent = bodies[1] ?? [];
    expect(sent.map((m) => m.role)).toEqual(['user', 'model', 'user']);
    const responses = sent[2]!.parts
      .filter((p) => 'functionResponse' in p)
      .map((p) => (p.functionResponse as { id: string }).id);
    expect(responses).toEqual(['c1', 'c2']);
    expect(sent[2]!.parts.at(-1)).toEqual({ text: 'what now?' });
    session.close?.();
  });

  it('reports a Gemini API error as a result note and redacts the API key', async () => {
    const fetchFn: typeof fetch = (async () =>
      new Response('bad key secret-key-999', {
        status: 401,
        statusText: 'Unauthorized',
      })) as typeof fetch;
    const { connect } = fakeMcp([]);
    const backend = geminiBackend({ env: { [API_KEY_VAR]: 'secret-key-999' }, fetchFn, connect });
    const { ctx, input } = makeCtx({ env: { [API_KEY_VAR]: 'secret-key-999' } });
    const session = await backend.start(ctx);
    input.push(userMsg('hi'));
    const msgs = await until(session, (m) => m.type === 'result');
    const errText = String(msgs.at(-1)?.errors?.[0] ?? '');
    expect(errText).toContain('401');
    expect(errText).not.toContain('secret-key-999');
    expect(errText).toContain('[redacted]');
    session.close?.();
  });

  it('retries transient 503 UNAVAILABLE spikes before succeeding', async () => {
    let attempts = 0;
    const fetchFn: typeof fetch = (async () => {
      attempts++;
      if (attempts < 3) {
        return new Response(
          JSON.stringify({ error: { code: 503, message: 'high demand', status: 'UNAVAILABLE' } }),
          { status: 503, statusText: 'Service Unavailable' },
        );
      }
      return sseResponse([textChunk('Recovered after spike.')]);
    }) as typeof fetch;
    const { connect } = fakeMcp([]);
    const backend = geminiBackend({
      env: { [API_KEY_VAR]: 'k' },
      fetchFn,
      connect,
      retryDelayMs: 0,
    });
    const { ctx, input } = makeCtx();
    const session = await backend.start(ctx);
    input.push(userMsg('hi'));
    const msgs = await until(session, idle);
    expect(attempts).toBe(3);
    expect(msgs.some((m) => m.type === 'assistant')).toBe(true);
    session.close?.();
  });

  it('lists chat-capable Gemini models and falls back to the static catalog on error', async () => {
    const fetchFn: typeof fetch = (async (url: unknown, init?: RequestInit) => {
      expect(String(url)).toContain(`${GEMINI_API_BASE}/models`);
      expect((init?.headers as Record<string, string>)['x-goog-api-key']).toBe('k');
      return new Response(
        JSON.stringify({
          models: [
            {
              name: 'models/gemini-4-carbon',
              displayName: 'Gemini 4 Carbon',
              description: 'Frontier model',
              supportedGenerationMethods: ['generateContent'],
            },
            {
              name: 'models/gemini-embedding-2',
              displayName: 'Gemini Embedding 2',
              supportedGenerationMethods: ['embedContent'],
            },
            {
              name: 'models/gemini-3.8-live',
              displayName: 'Gemini 3.8 Live',
              supportedGenerationMethods: ['generateContent'],
            },
            {
              name: 'models/aqa',
              displayName: 'AQA',
              supportedGenerationMethods: ['generateContent'],
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;
    const discovered = await discoverGeminiModels('k', fetchFn);
    expect(discovered).toEqual([
      { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', desc: 'Frontier model' },
    ]);

    const backend = geminiBackend({ env: { [API_KEY_VAR]: 'k' }, fetchFn });
    const listed = await backend.listModels?.();
    expect(listed).toEqual([
      GEMINI_MODELS[0],
      { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', desc: 'Frontier model' },
    ]);

    const broken = geminiBackend({
      env: { [API_KEY_VAR]: 'k' },
      fetchModels: () => Promise.reject(new Error('offline')),
    });
    expect(await broken.listModels?.()).toEqual(GEMINI_MODELS);
  });
});
