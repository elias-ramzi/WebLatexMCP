import { describe, expect, it } from 'vitest';
import {
  API_KEY_VAR,
  MISTRAL_API_URL,
  MISTRAL_EFFORTS,
  mistralBackend,
  type McpTools,
} from '../../src/ui/agents/mistral.js';
import { InputQueue } from '../../src/ui/chatEngine.js';
import type {
  AgentMessage,
  AgentStartContext,
  Permission,
  UserInput,
} from '../../src/ui/agents.js';
import type { ChatItem } from '../../src/ui/chatItems.js';

/** One `data:` line of an SSE body, as Mistral sends them. */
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

const textChunk = (text: string): string => sse({ choices: [{ delta: { content: text } }] });
const toolCallChunks = (id: string, name: string, args: string, index = 0): string[] => [
  sse({
    choices: [
      {
        delta: {
          tool_calls: [{ index, id, type: 'function', function: { name, arguments: '' } }],
        },
      },
    ],
  }),
  sse({
    choices: [{ delta: { tool_calls: [{ index, function: { arguments: args } }] } }],
  }),
  sse({ choices: [{ delta: {} }], usage: { prompt_tokens: 11, completion_tokens: 7 } }),
  'data: [DONE]\n\n',
];
const done = (): string => 'data: [DONE]\n\n';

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

describe('the Mistral backend', () => {
  it('is off without an API key, and runs with one', async () => {
    const off = mistralBackend({ env: {} });
    expect(off.id).toBe('mistral');
    expect(off.label).toBe('Mistral');
    expect(off.efforts).toEqual(MISTRAL_EFFORTS);
    expect(await off.unavailable()).toContain(API_KEY_VAR);
    await expect(off.start(makeCtx({ env: {} }).ctx)).rejects.toThrow(API_KEY_VAR);
    const on = mistralBackend({ env: { [API_KEY_VAR]: 'k' } });
    expect(await on.unavailable()).toBeUndefined();
    expect(on.models.map((m) => m.label)).toContain('Large');
  });

  it('answers with streamed text: init, the echo, the turn, the text, idle', async () => {
    const bodies: string[] = [];
    const fetchFn: typeof fetch = (async (url: unknown, init?: RequestInit) => {
      bodies.push(String(init?.body));
      expect(String(url)).toBe(MISTRAL_API_URL);
      expect((init?.headers as Record<string, string>).authorization).toBe('Bearer key-123');
      return sseResponse([
        textChunk('Hi '),
        textChunk('there.'),
        sse({ usage: { prompt_tokens: 9, completion_tokens: 2 } }),
        done(),
      ]);
    }) as typeof fetch;
    const { connect, mcp } = fakeMcp([
      { name: 'compile', description: 'build', inputSchema: { type: 'object' } },
    ]);
    const backend = mistralBackend({ env: { [API_KEY_VAR]: 'key-123' }, fetchFn, connect });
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
    expect(msgs[0]).toMatchObject({ subtype: 'init', model: 'mistral-large-latest' });
    expect(msgs[1]).toMatchObject({ type: 'user', uuid: 'u1' });
    expect(msgs.at(-2)).toMatchObject({
      type: 'assistant',
      message: {
        content: [{ type: 'text', text: 'Hi there.' }],
        usage: { input_tokens: 9, output_tokens: 2 },
      },
    });
    // the daemon connection carries the chat's session headers, not the token
    expect(mcp.endpoint).toEqual({ url: 'http://127.0.0.1:1/mcp', token: 'daemon-token' });
    expect(mcp.headers).toEqual({
      'x-web-latex-mcp-session': 'ui-test',
      'x-web-latex-mcp-default-project': 'thesis',
      'x-web-latex-mcp-approvals': 'flag',
    });
    // the request: the model, the system prompt, the tools as MCP gives them, streamed
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the API's JSON, untyped here
    const body = JSON.parse(bodies[0]!) as any;
    expect(body.model).toBe('mistral-large-latest');
    expect(body.stream).toBe(true);
    expect(body.reasoning_effort).toBeUndefined();
    expect(body.messages[0]).toEqual({ role: 'system', content: 'you help with the paper' });
    expect(body.messages.at(-1)).toEqual({ role: 'user', content: 'hello' });
    expect(body.tools).toEqual([
      {
        type: 'function',
        function: {
          name: 'mcp__web-latex-mcp__compile',
          description: 'build',
          parameters: { type: 'object' },
        },
      },
    ]);
    session.close?.();
    expect(mcp.closed).toBe(true);
  });

  it('sends the chosen effort as reasoning_effort', async () => {
    const bodies: string[] = [];
    const fetchFn: typeof fetch = (async (_u: unknown, init?: RequestInit) => {
      bodies.push(String(init?.body));
      return sseResponse([textChunk('ok'), done()]);
    }) as typeof fetch;
    const { connect } = fakeMcp([]);
    const backend = mistralBackend({ env: { [API_KEY_VAR]: 'k' }, fetchFn, connect });
    const { ctx, input } = makeCtx();
    ctx.meta.effort = 'high';
    const session = await backend.start(ctx);
    input.push(userMsg('hello'));
    await until(session, idle);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the API's JSON, untyped here
    const body = JSON.parse(bodies[0]!) as any;
    expect(body.reasoning_effort).toBe('high');
    session.close?.();
  });

  it('runs a tool call as a card, then the MCP call, and feeds the result back', async () => {
    const bodies: string[] = [];
    const responses: Response[] = [
      sseResponse(
        [
          ...toolCallChunks('call_1', 'mcp__web-latex-mcp__edit_file', '{"path":"main.tex"}'),
          done(),
        ].slice(0, -1),
      ),
      sseResponse([textChunk('Edited.'), done()]),
    ];
    const fetchFn: typeof fetch = (async (_u: unknown, init?: RequestInit) => {
      bodies.push(String(init?.body));
      return responses.shift() ?? sseResponse([done()]);
    }) as typeof fetch;
    const { connect, mcp } = fakeMcp([{ name: 'edit_file', inputSchema: { type: 'object' } }]);
    const backend = mistralBackend({ env: { [API_KEY_VAR]: 'k' }, fetchFn, connect });
    const { ctx, input, perms } = makeCtx();
    const session = await backend.start(ctx);
    input.push(userMsg('fix it'));
    const msgs = await until(
      session,
      (m) =>
        m.type === 'assistant' &&
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the content blocks, untyped here
        (m.message?.content as any[])?.some((b) => b.type === 'text'),
    );
    // the card was asked for the call, with its full name; the MCP call used the raw one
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
    expect(second.messages.at(-2)).toMatchObject({
      role: 'assistant',
      tool_calls: [{ id: 'call_1', function: { name: 'mcp__web-latex-mcp__edit_file' } }],
    });
    expect(second.messages.at(-1)).toMatchObject({
      role: 'tool',
      tool_call_id: 'call_1',
      content: 'did edit_file',
    });
    session.close?.();
  });

  it('denying a call answers the tool with the reason, and makes no MCP call', async () => {
    const fetchFn: typeof fetch = (async () =>
      sseResponse([
        ...toolCallChunks('c1', 'mcp__web-latex-mcp__commit', '{}'),
        textChunk('ok'),
        done(),
      ])) as typeof fetch;
    const { connect, mcp } = fakeMcp([{ name: 'commit' }]);
    const backend = mistralBackend({ env: { [API_KEY_VAR]: 'k' }, fetchFn, connect });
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

  it('asks for nothing about read-only tools, nor anything in Auto mode', async () => {
    const responses: Response[] = [
      sseResponse([
        ...toolCallChunks('c1', 'mcp__web-latex-mcp__compile', '{}', 0),
        ...toolCallChunks('c2', 'mcp__web-latex-mcp__push', '{}', 1).slice(0, -1),
        done(),
      ]),
      sseResponse([textChunk('done'), done()]),
      sseResponse([textChunk('done'), done()]),
    ];
    const fetchFn: typeof fetch = (async () =>
      responses.shift() ?? sseResponse([done()])) as typeof fetch;
    const { connect, mcp } = fakeMcp([{ name: 'compile' }, { name: 'push' }]);
    const backend = mistralBackend({ env: { [API_KEY_VAR]: 'k' }, fetchFn, connect });
    const c = makeCtx({ meta: {} });
    const session = await backend.start(c.ctx);
    c.input.push(userMsg('go'));
    await until(session, idle);
    expect(c.perms).toEqual([{ tool: 'mcp__web-latex-mcp__push', input: {} }]); // compile: no card
    expect(mcp.calls.map((x) => x.name)).toEqual(['compile', 'push']);
    session.close?.();

    const auto = makeCtx({ meta: { mode: 'auto' } });
    const session2 = await backend.start(auto.ctx);
    auto.input.push(userMsg('go again'));
    await until(session2, idle);
    expect(auto.perms).toEqual([]);
    session2.close?.();
  });

  it('rebuilds the conversation from the page’s items, tools included', async () => {
    let body = '';
    const fetchFn: typeof fetch = (async (_u: unknown, init?: RequestInit) => {
      body = String(init?.body);
      return sseResponse([textChunk('ok'), done()]);
    }) as typeof fetch;
    const { connect } = fakeMcp([{ name: 'compile' }]);
    const backend = mistralBackend({ env: { [API_KEY_VAR]: 'k' }, fetchFn, connect });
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
    const messages = (JSON.parse(body) as any).messages;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the API's JSON, untyped here
    expect(messages.map((m: any) => m.role)).toEqual([
      'system',
      'user',
      'assistant',
      'assistant',
      'tool',
      'user',
    ]);
    expect(messages[1]).toEqual({ role: 'user', content: 'q1' });
    expect(messages[2]).toEqual({ role: 'assistant', content: 'a1' });
    expect(messages[3].tool_calls[0].function.name).toBe('mcp__web-latex-mcp__edit_file');
    expect(messages[4]).toMatchObject({ role: 'tool', tool_call_id: 't1', content: 'edited' });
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
      return Promise.resolve(sseResponse([textChunk('after interrupt'), done()]));
    }) as typeof fetch;
    const { connect } = fakeMcp([{ name: 'compile' }]);
    const backend = mistralBackend({ env: { [API_KEY_VAR]: 'k' }, fetchFn, connect });
    const { ctx, input } = makeCtx();
    const session = await backend.start(ctx);
    input.push(userMsg('first'));
    // wait until the first request is in flight
    for (let i = 0; i < 200 && calls === 0; i++) await new Promise((r) => setTimeout(r, 10));
    expect(calls).toBe(1);
    await session.interrupt();
    const msgs = await until(session, idle);
    expect(msgs.some((m) => m.type === 'result')).toBe(false); // no error note
    input.push(userMsg('second'));
    const msgs2 = await until(session, (m) => m.type === 'assistant');
    expect(msgs2.at(-1)).toMatchObject({
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'after interrupt' }] },
    });
    session.close?.();
  });

  it('answers every tool call of an interrupted turn, so the next request is one Mistral takes', async () => {
    // Mistral refuses a conversation where an assistant's tool call has no `tool` answer.
    const bodies: Array<Array<Record<string, unknown>>> = [];
    const fetchFn: typeof fetch = ((_u: unknown, init?: RequestInit) => {
      bodies.push(
        (JSON.parse(String(init?.body)) as { messages: Array<Record<string, unknown>> }).messages,
      );
      return Promise.resolve(
        bodies.length === 1
          ? sseResponse([
              ...toolCallChunks('c1', 'mcp__web-latex-mcp__commit', '{}', 0).slice(0, -1),
              ...toolCallChunks('c2', 'mcp__web-latex-mcp__push', '{}', 1),
            ])
          : sseResponse([textChunk('fine'), done()]),
      );
    }) as typeof fetch;
    const { connect, mcp } = fakeMcp([{ name: 'commit' }, { name: 'push' }]);
    const backend = mistralBackend({ env: { [API_KEY_VAR]: 'k' }, fetchFn, connect });
    const c = makeCtx();
    // "Deny, and stop": the turn ends at the first card.
    c.deny = { behavior: 'deny', message: 'stop', interrupt: true };
    const session = await backend.start(c.ctx);
    c.input.push(userMsg('commit and push'));
    await until(session, idle);
    expect(mcp.calls).toEqual([]);
    c.input.push(userMsg('what now?'));
    await until(session, (m) => m.type === 'assistant');
    const sent = bodies[1] ?? [];
    const asked = sent.flatMap((m) =>
      Array.isArray(m.tool_calls) ? (m.tool_calls as Array<{ id: string }>).map((t) => t.id) : [],
    );
    const answered = sent.filter((m) => m.role === 'tool').map((m) => m.tool_call_id);
    expect(asked).toEqual(['c1', 'c2']);
    expect(answered).toEqual(['c1', 'c2']);
    // Each answer comes right after its call, before the next user message.
    const at = (role: string, i = 0): number => sent.findIndex((m, j) => j >= i && m.role === role);
    const calls = sent.findIndex((m) => Array.isArray(m.tool_calls));
    expect(at('tool', calls)).toBe(calls + 1);
    expect(at('user', calls)).toBeGreaterThan(calls + 2);
    session.close?.();
  });

  it('reports a Mistral error as a result note, not a crash', async () => {
    const fetchFn: typeof fetch = (async () =>
      new Response('nope', { status: 401, statusText: 'Unauthorized' })) as typeof fetch;
    const { connect } = fakeMcp([]);
    const backend = mistralBackend({ env: { [API_KEY_VAR]: 'k' }, fetchFn, connect });
    const { ctx, input } = makeCtx();
    const session = await backend.start(ctx);
    input.push(userMsg('hi'));
    const msgs = await until(session, (m) => m.type === 'result');
    expect(msgs.at(-1)).toMatchObject({
      type: 'result',
      subtype: 'error_during_execution',
      errors: [expect.stringContaining('401')],
    });
    session.close?.();
  });
});
