import { randomUUID } from 'node:crypto';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { getServerVersion } from '../../lib/version.js';
import {
  HEADER_APPROVALS,
  HEADER_DEFAULT_PROJECT,
  HEADER_SESSION,
} from '../../daemon/sessionHeaders.js';
import type {
  AgentBackend,
  AgentMessage,
  AgentModel,
  AgentSession,
  AgentStartContext,
  DaemonEndpoint,
  Permission,
  UserInput,
} from '../agents.js';
import { toolResultText, type ChatItem } from '../chatItems.js';

/**
 * The Mistral backend: the paper's conversation runs on Mistral's chat completions API
 * (`MISTRAL_API_KEY`), with the web-latex-mcp tools of the shared server as its only tools —
 * listed over MCP from the daemon (`/mcp`, the session headers as the UI's other connections) and
 * called back over the same connection. Unlike the Claude backend it is not a CLI on this
 * machine: it has no tools of its own, no settings or hooks, and no server-side resume — the
 * conversation is rebuilt from what the page already shows (`ctx.history`) when a session starts.
 *
 * A call the agent wants to make comes to the page as a card through `ctx.requestPermission`,
 * except the read-only tools (and everything in Auto mode, as Claude Code's own `auto`):
 * the daemon's guarded changes still carry their confirmation flags (the `approvals: flag`
 * header), which the page's cards put in front of the user.
 *
 * The session's messages are emitted in the Agent SDK's shape, so the chat engine and the page
 * treat it exactly like a Claude session: streaming text as `stream_event`s, turns bracketed by
 * `session_state_changed`, tool calls as an `assistant` message of `tool_use` blocks and their
 * answers as `user` `tool_result`s.
 */

export const MISTRAL_API_URL = 'https://api.mistral.ai/v1/chat/completions';
export const API_KEY_VAR = 'MISTRAL_API_KEY';
/** Tool names as the page knows them carry the MCP prefix; the model sees them with it. */
const TOOL_PREFIX = 'mcp__web-latex-mcp__';
/** One conversation's bound on tool rounds, as a runaway loop's. */
const MAX_TURNS = 100;

export const MISTRAL_MODELS: AgentModel[] = [
  { id: '', label: 'Default', desc: "Mistral's default model" },
  { id: 'mistral-large-latest', label: 'Large' },
  { id: 'mistral-medium-latest', label: 'Medium' },
  { id: 'mistral-small-latest', label: 'Small' },
  { id: 'ministral-8b-latest', label: 'Ministral 8B' },
  { id: 'codestral-latest', label: 'Codestral', desc: 'for code' },
];

/** Effort levels the page offers for Mistral, sent as the API's `reasoning_effort`. */
export const MISTRAL_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

/** Tools that only read (or compile, which keeps the PDF in step): no card for these. */
const READ_ONLY_TOOLS = new Set([
  'read_file',
  'list_files',
  'search_files',
  'search_references',
  'search_references_batch',
  'search_arxiv',
  'list_references',
  'extract_text',
  'locate_text',
  'pdf_geometry',
  'list_comments',
  'check_citations',
  'status',
  'diff',
  'server_info',
  'list_projects',
  'list_skills',
  'compile',
  'viewer',
]);
/** File writes, auto-allowed in accept-edits mode as Claude Code does. */
const FILE_EDIT_TOOLS = new Set(['edit_file', 'write_file', 'add_asset', 'delete_file']);

/** The daemon's tools over MCP, as the session uses them (the default connects for real). */
export interface McpTools {
  listTools(): Promise<
    Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>
  >;
  callTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ content?: unknown; isError?: boolean }>;
  close(): Promise<void>;
}

export interface MistralBackendDeps {
  env?: NodeJS.ProcessEnv;
  /** Optional dynamic key resolver (e.g. encrypted UI API key vault). */
  resolveKey?: () => string;
  /** Test seam: the HTTP call to Mistral. */
  fetchFn?: typeof fetch;
  /** Test seam: the MCP connection to the daemon. */
  connect?: (endpoint: DaemonEndpoint, headers: Record<string, string>) => Promise<McpTools>;
}

/** The real MCP connection: a client on the daemon's `/mcp`, with the chat's session headers. */
async function defaultConnect(
  endpoint: DaemonEndpoint,
  headers: Record<string, string>,
): Promise<McpTools> {
  const transport = new StreamableHTTPClientTransport(new URL(endpoint.url), {
    requestInit: { headers: { authorization: `Bearer ${endpoint.token}`, ...headers } },
  });
  const version = getServerVersion();
  const client = new Client({ name: `web-latex-mcp-ui-mistral/${version}`, version });
  await client.connect(transport);
  return {
    async listTools() {
      const { tools } = await client.listTools();
      return tools as Array<{
        name: string;
        description?: string;
        inputSchema?: Record<string, unknown>;
      }>;
    },
    async callTool(name, args) {
      const res = (await client.callTool({ name, arguments: args })) as {
        content?: unknown;
        isError?: boolean;
      };
      return { content: res.content, isError: res.isError === true };
    },
    async close() {
      await transport.terminateSession().catch(() => undefined);
      await client.close().catch(() => undefined);
    },
  };
}

/** A Mistral chat-completions message, loosely typed: the API's own shapes. */
type MistralMessage = Record<string, unknown>;

interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

class MistralSession implements AgentSession {
  private readonly sessionId: string;
  private readonly model: string;
  private readonly effort: string;
  private mode: string;
  private mcp: McpTools | undefined;
  private toolDefs: unknown[] = [];
  private history: MistralMessage[] = [];
  /** The tool calls of the turn's last assistant message not answered yet. */
  private unanswered: ToolCall[] = [];
  /** User messages sent while a turn runs, taken in at its next round. */
  private pending: UserInput[] = [];
  private inputDone = false;
  private inputWake: (() => void) | undefined;
  private turnAbort: AbortController | undefined;
  private stopped = false;
  /** The message stream the chat engine reads. */
  private out: AgentMessage[] = [];
  private outWake: ((r: IteratorResult<AgentMessage>) => void) | undefined;
  private outDone = false;

  constructor(
    private readonly ctx: AgentStartContext,
    private readonly deps: Required<Pick<MistralBackendDeps, 'fetchFn' | 'connect'>> & {
      apiKey: string;
    },
  ) {
    this.sessionId = ctx.meta.sessionId ?? randomUUID();
    this.model = ctx.meta.model?.trim() || 'mistral-large-latest';
    this.effort = ctx.meta.effort?.trim() ?? '';
    this.mode = ctx.meta.mode ?? 'default';
    this.history = [{ role: 'system', content: ctx.systemPrompt }, ...rebuildHistory(ctx.history)];
    void this.pump();
  }

  // ---- the message stream
  [Symbol.asyncIterator](): AsyncIterator<AgentMessage> {
    return {
      next: () => {
        const m = this.out.shift();
        if (m) return Promise.resolve({ value: m, done: false });
        if (this.outDone) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => {
          this.outWake = resolve;
        });
      },
      return: () => {
        this.stop();
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }

  private emit(m: AgentMessage): void {
    const w = this.outWake;
    if (w) {
      this.outWake = undefined;
      w({ value: m, done: false });
    } else this.out.push(m);
  }

  private endStream(): void {
    this.outDone = true;
    const w = this.outWake;
    this.outWake = undefined;
    w?.({ value: undefined, done: true });
  }

  // ---- controls
  async interrupt(): Promise<void> {
    this.turnAbort?.abort();
  }

  async setPermissionMode(mode: string): Promise<void> {
    this.mode = mode;
  }

  async supportedCommands(): Promise<Array<{ name: string }>> {
    return [];
  }

  close(): void {
    this.stop();
  }

  private stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.turnAbort?.abort();
    this.inputDone = true;
    this.inputWake?.();
    void this.mcp?.close().catch(() => undefined);
    this.endStream();
  }

  // ---- the input queue
  private async consumeInput(): Promise<void> {
    try {
      for await (const u of this.ctx.input) {
        if (this.stopped) break;
        this.pending.push(u);
        this.inputWake?.();
      }
    } catch {
      // the queue was closed
    }
    this.inputDone = true;
    this.inputWake?.();
  }

  private async nextInput(): Promise<UserInput | undefined> {
    for (;;) {
      const u = this.pending.shift();
      if (u) return u;
      if (this.inputDone || this.stopped) return undefined;
      await new Promise<void>((r) => (this.inputWake = r));
      this.inputWake = undefined;
    }
  }

  /** A message taken in: echoed to the page (its `uuid` leaves the queue), kept for the model. */
  private takeIn(u: UserInput): void {
    this.emit({
      type: 'user',
      session_id: this.sessionId,
      ...(u.uuid ? { uuid: u.uuid } : {}),
      message: { role: 'user', content: u.message.content },
    });
    this.history.push({ role: 'user', content: u.message.content });
  }

  // ---- the conversation
  private async pump(): Promise<void> {
    try {
      const headers: Record<string, string> = {
        [HEADER_SESSION]: this.ctx.sessionId,
        ...(this.ctx.dev ? {} : { [HEADER_DEFAULT_PROJECT]: this.ctx.paper }),
        [HEADER_APPROVALS]: 'flag',
      };
      this.mcp = await this.deps.connect(this.ctx.endpoint, headers);
      const tools = await this.mcp.listTools();
      this.toolDefs = tools.map((t) => ({
        type: 'function',
        function: {
          name: TOOL_PREFIX + t.name,
          description: t.description ?? '',
          parameters: t.inputSchema ?? { type: 'object', properties: {} },
        },
      }));
      this.emit({
        type: 'system',
        subtype: 'init',
        session_id: this.sessionId,
        model: this.model,
        slash_commands: [],
      });
      void this.consumeInput();
      for (;;) {
        const first = await this.nextInput();
        if (!first) break;
        this.takeIn(first);
        await this.runTurn();
        if (this.stopped) break;
      }
    } catch (err) {
      if (!this.stopped) {
        this.emit({
          type: 'result',
          subtype: 'error_during_execution',
          session_id: this.sessionId,
          errors: [(err as Error).message],
        });
      }
    } finally {
      await this.mcp?.close().catch(() => undefined);
      this.endStream();
    }
  }

  private async runTurn(): Promise<void> {
    this.turnAbort = new AbortController();
    const signal = this.turnAbort.signal;
    const state = (s: string): void =>
      this.emit({ type: 'system', subtype: 'session_state_changed', state: s, session_id: this.sessionId });
    try {
      state('running');
      for (let round = 0; round < MAX_TURNS; round++) {
        // messages sent while the turn ran go in before the next call
        let extra: UserInput | undefined;
        while ((extra = this.pending.shift())) this.takeIn(extra);
        const res = await this.chatCompletion(signal);
        const blocks: Record<string, unknown>[] = [];
        if (res.text.trim()) blocks.push({ type: 'text', text: res.text });
        for (const c of res.calls) {
          blocks.push({ type: 'tool_use', id: c.id, name: c.name, input: c.input });
        }
        this.emit({
          type: 'assistant',
          session_id: this.sessionId,
          message: { role: 'assistant', content: blocks, usage: res.usage },
        });
        this.history.push({
          role: 'assistant',
          content: res.text,
          ...(res.calls.length
            ? {
                tool_calls: res.calls.map((c) => ({
                  id: c.id,
                  type: 'function',
                  function: { name: c.name, arguments: JSON.stringify(c.input) },
                })),
              }
            : {}),
        });
        if (!res.calls.length) {
          state('idle');
          return;
        }
        this.unanswered = [...res.calls];
        for (const call of res.calls) {
          const raw = call.name.startsWith(TOOL_PREFIX) ? call.name.slice(TOOL_PREFIX.length) : call.name;
          const outcome = await this.runCall(raw, call, signal);
          if (outcome === 'interrupted') {
            state('idle');
            return;
          }
        }
      }
      this.emit({
        type: 'result',
        subtype: 'error_max_turns',
        session_id: this.sessionId,
      });
      state('idle');
    } catch (err) {
      if (signal.aborted || this.stopped) {
        state('idle');
        return;
      }
      this.emit({
        type: 'result',
        subtype: 'error_during_execution',
        session_id: this.sessionId,
        errors: [(err as Error).message],
      });
      state('idle');
    } finally {
      this.answerUnanswered();
      this.turnAbort = undefined;
    }
  }

  /** One tool call: a card unless the mode or the tool says otherwise, then the MCP call. */
  private async runCall(
    raw: string,
    call: ToolCall,
    signal: AbortSignal,
  ): Promise<'done' | 'interrupted'> {
    let perm: Permission | undefined;
    if (!this.maySkipCard(raw)) {
      perm = await this.ctx.requestPermission(call.name, call.input, { signal });
      if (perm.behavior === 'deny') {
        if (perm.interrupt) return 'interrupted';
        this.answerCall(call, [{ type: 'text', text: perm.message }], true);
        return 'done';
      }
    }
    const input = perm?.behavior === 'allow' ? perm.updatedInput : call.input;
    const res = await this.mcp!.callTool(raw, input);
    this.answerCall(call, res.content, res.isError === true);
    return 'done';
  }

  /** The card is skipped for read-only tools, everything in Auto, file edits in accept-edits. */
  private maySkipCard(raw: string): boolean {
    if (this.mode === 'auto') return true;
    if (READ_ONLY_TOOLS.has(raw)) return true;
    if (this.mode === 'acceptEdits' && FILE_EDIT_TOOLS.has(raw)) return true;
    return false;
  }

  /** The call's answer: to the page as a `tool_result`, to the model as a `tool` message. */
  /**
   * The calls of the last assistant message an interrupt, a "deny and stop" or an error left without
   * an answer. Mistral refuses a conversation in which a tool call has none, so every later message
   * of the session would fail.
   */
  private answerUnanswered(): void {
    const left = this.unanswered;
    this.unanswered = [];
    for (const call of left) {
      this.answerCall(call, [{ type: 'text', text: 'Not run: the turn was interrupted.' }], true);
    }
  }

  private answerCall(call: ToolCall, content: unknown, isError: boolean): void {
    this.unanswered = this.unanswered.filter((c) => c !== call);
    this.emit({
      type: 'user',
      session_id: this.sessionId,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: call.id, content, is_error: isError }],
      },
    });
    const text = toolResultText(content);
    this.history.push({
      role: 'tool',
      tool_call_id: call.id,
      name: call.name,
      content: text || (isError ? 'Error' : '(no output)'),
    });
  }

  /** One streamed chat-completions call; the text streams to the page as it arrives. */
  private async chatCompletion(signal: AbortSignal): Promise<{
    text: string;
    calls: ToolCall[];
    usage: Record<string, unknown> | undefined;
  }> {
    const res = await this.deps.fetchFn(MISTRAL_API_URL, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.deps.apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: this.model,
        messages: this.history,
        tools: this.toolDefs,
        stream: true,
        ...(this.effort ? { reasoning_effort: this.effort } : {}),
      }),
      signal,
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`Mistral answered ${res.status}: ${detail.slice(0, 300)}`);
    }
    let text = '';
    const calls = new Map<number, { id?: string; name?: string; args: string }>();
    let usage: Record<string, unknown> | undefined;
    this.emit({
      type: 'stream_event',
      session_id: this.sessionId,
      event: { type: 'message_start' },
    });
    for await (const line of sseLines(res.body)) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      let chunk: Record<string, unknown>;
      try {
        chunk = JSON.parse(data) as Record<string, unknown>;
      } catch {
        continue;
      }
      const choice = (chunk.choices as Array<Record<string, unknown>> | undefined)?.[0];
      const delta = (choice?.delta ?? {}) as Record<string, unknown>;
      if (typeof delta.content === 'string' && delta.content) {
        if (!text) {
          this.emit({
            type: 'stream_event',
            session_id: this.sessionId,
            event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
          });
        }
        text += delta.content;
        this.emit({
          type: 'stream_event',
          session_id: this.sessionId,
          event: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: delta.content },
          },
        });
      }
      for (const tc of (delta.tool_calls ?? []) as Array<Record<string, unknown>>) {
        const i = typeof tc.index === 'number' ? tc.index : 0;
        const acc = calls.get(i) ?? { args: '' };
        const fn = (tc.function ?? {}) as Record<string, unknown>;
        if (typeof tc.id === 'string') acc.id = tc.id;
        if (typeof fn.name === 'string') acc.name = fn.name;
        if (typeof fn.arguments === 'string') acc.args += fn.arguments;
        calls.set(i, acc);
      }
      if (chunk.usage && typeof chunk.usage === 'object') usage = chunk.usage as Record<string, unknown>;
    }
    const parsed: ToolCall[] = [];
    for (const acc of calls.values()) {
      let input: Record<string, unknown> = {};
      try {
        const v: unknown = JSON.parse(acc.args || '{}');
        if (typeof v === 'object' && v !== null && !Array.isArray(v)) input = v as Record<string, unknown>;
      } catch {
        input = { arguments: acc.args };
      }
      parsed.push({ id: acc.id ?? randomUUID(), name: acc.name ?? '', input });
    }
    return { text, calls: parsed, usage: mapUsage(usage) };
  }
}

/** Mistral's usage, in the shape the page reads (`contextTokens`): its prompt/completion tokens. */
function mapUsage(usage: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!usage) return undefined;
  const n = (k: string): number => (typeof usage[k] === 'number' ? (usage[k] as number) : 0);
  return {
    input_tokens: n('prompt_tokens'),
    output_tokens: n('completion_tokens'),
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  };
}

/** The `data:` lines of an SSE body. */
async function* sseLines(body: ReadableStream<Uint8Array> | null): AsyncGenerator<string> {
  if (!body) return;
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, '');
        buf = buf.slice(i + 1);
        if (line) yield line;
      }
    }
    const last = buf.replace(/\r$/, '');
    if (last) yield last;
  } finally {
    reader.releaseLock();
  }
}

/**
 * The conversation so far, as Mistral messages: your messages and the agent's texts. Its tool
 * steps come back too, as the `tool_calls`/`tool` pair the API wants, so the model sees what it
 * did; notes and thinking stay out.
 */
function rebuildHistory(items: ChatItem[] | undefined): MistralMessage[] {
  const out: MistralMessage[] = [];
  let run: { calls: Array<{ id: string; name: string; input: Record<string, unknown> }>; results: Map<string, string> } | undefined;
  const flush = (): void => {
    if (!run || !run.calls.length) {
      run = undefined;
      return;
    }
    out.push({
      role: 'assistant',
      content: '',
      tool_calls: run.calls.map((c) => ({
        id: c.id,
        type: 'function',
        function: { name: TOOL_PREFIX + c.name, arguments: JSON.stringify(c.input) },
      })),
    });
    for (const c of run.calls) {
      out.push({
        role: 'tool',
        tool_call_id: c.id,
        name: TOOL_PREFIX + c.name,
        content: run.results.get(c.id) ?? '(no result recorded)',
      });
    }
    run = undefined;
  };
  for (const it of items ?? []) {
    if (it.k === 'user' || it.k === 'cmd') {
      flush();
      out.push({ role: 'user', content: it.text });
    } else if (it.k === 'text') {
      flush();
      out.push({ role: 'assistant', content: it.text });
    } else if (it.k === 'tool') {
      run ??= { calls: [], results: new Map() };
      run.calls.push({ id: it.id, name: it.name, input: it.input });
    } else if (it.k === 'result' && run) {
      run.results.set(it.id, it.text);
    }
  }
  flush();
  return out;
}

/** The Mistral backend: `id: 'mistral'`. */
export function mistralBackend(deps: MistralBackendDeps = {}): AgentBackend {
  const env = deps.env ?? process.env;
  const keyNow = (ctxEnv?: NodeJS.ProcessEnv): string =>
    deps.resolveKey?.().trim() || (ctxEnv?.[API_KEY_VAR] ?? env[API_KEY_VAR] ?? '').trim();
  return {
    id: 'mistral',
    label: 'Mistral',
    models: MISTRAL_MODELS,
    efforts: MISTRAL_EFFORTS,
    unavailable: () =>
      Promise.resolve(
        keyNow()
          ? undefined
          : `${API_KEY_VAR} is not set: add it in Settings → API keys (or set ${API_KEY_VAR} in the UI environment).`,
      ),
    start(ctx) {
      const apiKey = keyNow(ctx.env);
      if (!apiKey) {
        return Promise.reject(new Error(`${API_KEY_VAR} is not set.`));
      }
      return Promise.resolve(
        new MistralSession(ctx, {
          fetchFn: deps.fetchFn ?? fetch,
          connect: deps.connect ?? defaultConnect,
          apiKey,
        }),
      );
    },
  };
}
