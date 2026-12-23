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
 * The Gemini backend: the paper's conversation runs on Google's Gemini API (`GEMINI_API_KEY`, or
 * `GOOGLE_API_KEY` as fallback), with the web-latex-mcp tools of the shared server as its only
 * tools — listed over MCP from the daemon (`/mcp`, the session headers as the UI's other
 * connections) and called back over the same connection. Unlike the Claude and Codex backends it
 * needs no extra CLI or SDK package: it speaks directly to Gemini's streaming `generateContent`
 * REST endpoint, and rebuilds the conversation from what the page already shows (`ctx.history`)
 * when a session starts.
 *
 * A call the agent wants to make comes to the page as a card through `ctx.requestPermission`,
 * except the read-only tools (and everything in Auto mode, and file edits in Accept edits): the
 * daemon's guarded changes still carry their confirmation flags (the `approvals: flag` header),
 * which the page's cards put in front of the user.
 *
 * The session's messages are emitted in the Agent SDK's shape, so the chat engine and the page
 * treat it exactly like a Claude session: streaming text as `stream_event`s, turns bracketed by
 * `session_state_changed`, tool calls as an `assistant` message of `tool_use` blocks and their
 * answers as `user` `tool_result`s.
 */

export const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
export const API_KEY_VAR = 'GEMINI_API_KEY';
export const FALLBACK_API_KEY_VAR = 'GOOGLE_API_KEY';
export const DEFAULT_GEMINI_MODEL = 'gemini-4-hydrogen';
export const DEFAULT_GEMINI_EFFORT = 'medium';
/** Tool names as the page knows them carry the MCP prefix; the model sees them with it. */
const TOOL_PREFIX = 'mcp__web-latex-mcp__';
/** One conversation's bound on tool rounds, as a runaway loop's. */
const MAX_TURNS = 100;
/** Google's documented sentinel for replaying historical tool calls without a stored signature. */
const SKIP_THOUGHT_SIGNATURE = 'skip_thought_signature_validator';
/** Matches `ChatManager.settings` validation so every advertised model ID is selectable. */
const MODEL_ID_RE = /^[\w.[\]:-]{1,100}$/;
/** Exclude non-chat Gemini endpoints (embeddings, audio/live, image/video/music, rubric scorers). */
const NON_CHAT_MODEL_RE =
  /(?:^|-)(?:embedding|tts|live|audio|image|imagen|veo|lyria|aqa|decision)(?:-|$)/i;

export const GEMINI_MODELS: AgentModel[] = [
  { id: '', label: 'Default', desc: 'Gemini 4 Hydrogen · Medium effort (Free tier eligible)' },
  { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen' },
  { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash' },
  { id: 'gemini-4-neon', label: 'Gemini 4 Neon', desc: 'Paid API tier' },
  { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', desc: 'Paid API tier' },
  { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash-Lite' },
];

/** Effort levels the page offers for Gemini, sent as `thinkingConfig.thinkingLevel`. */
export const GEMINI_EFFORTS = ['low', 'medium', 'high'];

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

/** Transient upstream errors worth a brief retry before surfacing an error to the user. */
const RETRYABLE_HTTP_STATUS = new Set([500, 502, 503, 504]);
const MAX_HTTP_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAY_MS = 1000;

export interface GeminiBackendDeps {
  env?: NodeJS.ProcessEnv;
  /** Optional dynamic key resolver (e.g. encrypted UI API key vault). */
  resolveKey?: () => string;
  /** Test seam: the HTTP call to Gemini. */
  fetchFn?: typeof fetch;
  /** Test seam: the MCP connection to the daemon. */
  connect?: (endpoint: DaemonEndpoint, headers: Record<string, string>) => Promise<McpTools>;
  /** Test seam: discover models available to the API key. */
  fetchModels?: (apiKey: string) => Promise<AgentModel[]>;
  /** Test seam: base backoff delay in ms for transient 5xx retries (default 1000). */
  retryDelayMs?: number;
}

function resolveApiKey(primary: NodeJS.ProcessEnv, fallback?: NodeJS.ProcessEnv): string {
  for (const env of [primary, fallback]) {
    if (!env) continue;
    const key = env[API_KEY_VAR]?.trim() || env[FALLBACK_API_KEY_VAR]?.trim();
    if (key) return key;
  }
  return '';
}

function redactKey(text: string, apiKey: string): string {
  return apiKey ? text.split(apiKey).join('[redacted]') : text;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Abort-aware delay used between transient HTTP 5xx retries. */
function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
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
  const client = new Client({ name: `web-latex-mcp-ui-gemini/${version}`, version });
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

/** Query Gemini's `/models` endpoint so the picker reflects the models available to this key. */
export async function discoverGeminiModels(
  apiKey: string,
  fetchFn: typeof fetch = fetch,
): Promise<AgentModel[]> {
  const models = new Map<string, AgentModel>();
  let pageToken = '';
  for (let page = 0; page < 5; page++) {
    const url = new URL(`${GEMINI_API_BASE}/models`);
    url.searchParams.set('pageSize', '100');
    if (pageToken) url.searchParams.set('pageToken', pageToken);
    const res = await fetchFn(url.toString(), {
      method: 'GET',
      headers: { 'x-goog-api-key': apiKey },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`Gemini models answered ${res.status}`);
    const body = (await res.json()) as {
      models?: Array<Record<string, unknown>>;
      nextPageToken?: unknown;
    };
    if (!Array.isArray(body.models)) throw new Error('Gemini returned an invalid model catalog.');
    for (const entry of body.models) {
      const methods = entry.supportedGenerationMethods;
      if (!Array.isArray(methods) || !methods.includes('generateContent')) continue;
      const rawName = typeof entry.name === 'string' ? entry.name : '';
      if (!rawName.startsWith('models/gemini-')) continue;
      const id = rawName.slice('models/'.length);
      if (!MODEL_ID_RE.test(id) || NON_CHAT_MODEL_RE.test(id)) continue;
      const label =
        typeof entry.displayName === 'string' && entry.displayName.trim()
          ? entry.displayName.trim()
          : id;
      const desc =
        typeof entry.description === 'string' && entry.description.trim()
          ? entry.description.trim()
          : undefined;
      models.set(id, { id, label, ...(desc ? { desc } : {}) });
    }
    const next = typeof body.nextPageToken === 'string' ? body.nextPageToken : '';
    if (!next || next === pageToken) break;
    pageToken = next;
  }
  return [...models.values()];
}

type GeminiPart = Record<string, unknown>;
interface GeminiContent {
  role: 'user' | 'model';
  parts: GeminiPart[];
}

interface ToolCall {
  id: string;
  /** The call id Gemini returned, if any (echoed back in `functionResponse.id`). */
  modelId?: string;
  name: string;
  input: Record<string, unknown>;
}

class GeminiSession implements AgentSession {
  private readonly sessionId: string;
  private readonly model: string;
  private readonly effort: string;
  private mode: string;
  private mcp: McpTools | undefined;
  private toolDefs: Record<string, unknown>[] = [];
  private history: GeminiContent[] = [];
  /** Tool calls of the turn's last model message not answered yet. */
  private unanswered: ToolCall[] = [];
  /** Tool responses collected for the current round, flushed as one `user` turn. */
  private roundResponses: GeminiPart[] = [];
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
    private readonly deps: Required<Pick<GeminiBackendDeps, 'fetchFn' | 'connect'>> & {
      apiKey: string;
      retryDelayMs: number;
    },
  ) {
    this.sessionId = ctx.meta.sessionId ?? randomUUID();
    this.model = ctx.meta.model?.trim() || DEFAULT_GEMINI_MODEL;
    this.effort = ctx.meta.effort?.trim() || DEFAULT_GEMINI_EFFORT;
    this.mode = ctx.meta.mode ?? 'default';
    this.history = rebuildHistory(ctx.history);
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

  /** Append parts to the conversation as a `user` turn, merging if the last turn is also `user`. */
  private pushUserParts(parts: GeminiPart[]): void {
    if (!parts.length) return;
    const last = this.history[this.history.length - 1];
    if (last?.role === 'user') last.parts.push(...parts);
    else this.history.push({ role: 'user', parts: [...parts] });
  }

  /** A message taken in: echoed to the page (its `uuid` leaves the queue), kept for the model. */
  private takeIn(u: UserInput): void {
    this.emit({
      type: 'user',
      session_id: this.sessionId,
      ...(u.uuid ? { uuid: u.uuid } : {}),
      message: { role: 'user', content: u.message.content },
    });
    this.pushUserParts([{ text: u.message.content }]);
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
        name: TOOL_PREFIX + t.name,
        description: t.description ?? '',
        parametersJsonSchema: t.inputSchema ?? { type: 'object', properties: {} },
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
          errors: [redactKey((err as Error).message, this.deps.apiKey)],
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
      this.emit({
        type: 'system',
        subtype: 'session_state_changed',
        state: s,
        session_id: this.sessionId,
      });
    try {
      state('running');
      for (let round = 0; round < MAX_TURNS; round++) {
        // messages sent while the turn ran go in before the next call
        let extra: UserInput | undefined;
        while ((extra = this.pending.shift())) this.takeIn(extra);
        const res = await this.generateContent(signal);
        const blocks: Record<string, unknown>[] = [];
        if (res.thinking.trim()) blocks.push({ type: 'thinking', thinking: res.thinking });
        if (res.text.trim()) blocks.push({ type: 'text', text: res.text });
        for (const c of res.calls) {
          blocks.push({ type: 'tool_use', id: c.id, name: c.name, input: c.input });
        }
        this.emit({
          type: 'assistant',
          session_id: this.sessionId,
          message: { role: 'assistant', content: blocks, usage: res.usage },
        });
        if (res.modelParts.length) {
          this.history.push({ role: 'model', parts: res.modelParts });
        }
        if (!res.calls.length) {
          state('idle');
          return;
        }
        this.unanswered = [...res.calls];
        this.roundResponses = [];
        for (const call of res.calls) {
          const raw = call.name.startsWith(TOOL_PREFIX)
            ? call.name.slice(TOOL_PREFIX.length)
            : call.name;
          const outcome = await this.runCall(raw, call, signal);
          if (outcome === 'interrupted') {
            state('idle');
            return;
          }
        }
        this.flushRoundResponses();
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
        errors: [redactKey((err as Error).message, this.deps.apiKey)],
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

  /**
   * The calls of the last model message an interrupt, a "deny and stop" or an error left without
   * an answer. Gemini requires every `functionCall` turn to be followed by matching
   * `functionResponse` parts before another user turn, or every later message would fail.
   */
  private answerUnanswered(): void {
    const left = this.unanswered;
    this.unanswered = [];
    for (const call of left) {
      this.answerCall(call, [{ type: 'text', text: 'Not run: the turn was interrupted.' }], true);
    }
    this.flushRoundResponses();
  }

  private flushRoundResponses(): void {
    if (!this.roundResponses.length) return;
    this.pushUserParts(this.roundResponses);
    this.roundResponses = [];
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
    const text = toolResultText(content) || (isError ? 'Error' : '(no output)');
    this.roundResponses.push({
      functionResponse: {
        ...(call.modelId ? { id: call.modelId } : {}),
        name: call.name,
        response: isError ? { error: text } : { result: text },
      },
    });
  }

  /** One streamed `streamGenerateContent?alt=sse` call; text streams to the page as it arrives. */
  private async generateContent(signal: AbortSignal): Promise<{
    text: string;
    thinking: string;
    calls: ToolCall[];
    modelParts: GeminiPart[];
    usage: Record<string, unknown> | undefined;
  }> {
    const url = `${GEMINI_API_BASE}/models/${encodeURIComponent(this.model)}:streamGenerateContent?alt=sse`;
    const body: Record<string, unknown> = {
      systemInstruction: { parts: [{ text: this.ctx.systemPrompt }] },
      contents: this.history,
      ...(this.toolDefs.length ? { tools: [{ functionDeclarations: this.toolDefs }] } : {}),
      ...(this.effort
        ? {
            generationConfig: {
              thinkingConfig: {
                thinkingLevel: this.effort.toUpperCase(),
                includeThoughts: true,
              },
            },
          }
        : {}),
    };
    const serializedBody = JSON.stringify(body);
    let res!: Response;
    for (let attempt = 1; attempt <= MAX_HTTP_ATTEMPTS; attempt++) {
      res = await this.deps.fetchFn(url, {
        method: 'POST',
        headers: {
          'x-goog-api-key': this.deps.apiKey,
          'content-type': 'application/json',
        },
        body: serializedBody,
        signal,
      });
      if (res.ok || !RETRYABLE_HTTP_STATUS.has(res.status) || attempt === MAX_HTTP_ATTEMPTS) {
        break;
      }
      await res.text().catch(() => '');
      await sleepAbortable(this.deps.retryDelayMs * attempt, signal);
      if (signal.aborted) break;
    }
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(
        `Gemini answered ${res.status}: ${redactKey(detail.slice(0, 300), this.deps.apiKey)}`,
      );
    }
    let text = '';
    let thinking = '';
    const calls: ToolCall[] = [];
    const modelParts: GeminiPart[] = [];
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
      if (isPlainObject(chunk.usageMetadata)) usage = chunk.usageMetadata;
      const candidates = chunk.candidates as Array<Record<string, unknown>> | undefined;
      const content = candidates?.[0]?.content as Record<string, unknown> | undefined;
      const parts = content?.parts;
      if (!Array.isArray(parts)) continue;
      for (const rawPart of parts) {
        if (!isPlainObject(rawPart)) continue;
        if (rawPart.thought === true) {
          if (typeof rawPart.text === 'string' && rawPart.text) thinking += rawPart.text;
          appendModelPart(modelParts, rawPart);
          continue;
        }
        if (typeof rawPart.text === 'string') {
          if (rawPart.text) {
            if (!text) {
              this.emit({
                type: 'stream_event',
                session_id: this.sessionId,
                event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
              });
            }
            text += rawPart.text;
            this.emit({
              type: 'stream_event',
              session_id: this.sessionId,
              event: {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'text_delta', text: rawPart.text },
              },
            });
          }
          appendModelPart(modelParts, rawPart);
          continue;
        }
        if (isPlainObject(rawPart.functionCall)) {
          const fc = rawPart.functionCall;
          const modelId = typeof fc.id === 'string' && fc.id ? fc.id : undefined;
          calls.push({
            id: modelId ?? randomUUID(),
            ...(modelId ? { modelId } : {}),
            name: typeof fc.name === 'string' ? fc.name : '',
            input: isPlainObject(fc.args) ? fc.args : {},
          });
          modelParts.push(rawPart);
        }
      }
    }
    return { text, thinking, calls, modelParts, usage: mapUsage(usage) };
  }
}

/**
 * Append a text/thought part to `modelParts`, coalescing adjacent plain chunks that carry no
 * `thoughtSignature`, while preserving every `thoughtSignature` part verbatim.
 */
function appendModelPart(parts: GeminiPart[], part: GeminiPart): void {
  const prev = parts[parts.length - 1];
  const hasSig = typeof part.thoughtSignature === 'string' && part.thoughtSignature.length > 0;
  const prevHasSig =
    prev && typeof prev.thoughtSignature === 'string' && prev.thoughtSignature.length > 0;
  if (
    prev &&
    !hasSig &&
    !prevHasSig &&
    typeof part.text === 'string' &&
    typeof prev.text === 'string' &&
    Boolean(part.thought) === Boolean(prev.thought) &&
    !('functionCall' in prev)
  ) {
    prev.text += part.text;
    return;
  }
  parts.push({ ...part });
}

/** Gemini's usageMetadata, in the shape the page reads (`contextTokens`). */
function mapUsage(usage: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!usage) return undefined;
  const n = (k: string): number => (typeof usage[k] === 'number' ? (usage[k] as number) : 0);
  const cached = n('cachedContentTokenCount');
  const prompt = n('promptTokenCount');
  return {
    input_tokens: Math.max(0, prompt - cached),
    output_tokens: n('candidatesTokenCount') + n('thoughtsTokenCount'),
    cache_read_input_tokens: cached,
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
 * The conversation so far, as Gemini `contents`: your messages, the agent's texts, and its tool
 * steps (`functionCall` / `functionResponse` pairs). Adjacent turns of the same role are merged
 * to keep Gemini's alternating user/model structure, and rebuilt tool calls carry Google's
 * `skip_thought_signature_validator` sentinel so thinking models accept history restored from
 * disk or another agent.
 */
function rebuildHistory(items: ChatItem[] | undefined): GeminiContent[] {
  const out: GeminiContent[] = [];
  const push = (role: 'user' | 'model', parts: GeminiPart[]): void => {
    if (!parts.length) return;
    if (out.length === 0 && role === 'model') return;
    const last = out[out.length - 1];
    if (last?.role === role) last.parts.push(...parts);
    else out.push({ role, parts: [...parts] });
  };
  let run:
    | {
        calls: Array<{ id: string; name: string; input: Record<string, unknown> }>;
        results: Map<string, { text: string; error: boolean }>;
      }
    | undefined;
  const flush = (): void => {
    if (!run || !run.calls.length) {
      run = undefined;
      return;
    }
    push(
      'model',
      run.calls.map((c, i) => ({
        functionCall: { name: TOOL_PREFIX + c.name, args: c.input },
        ...(i === 0 ? { thoughtSignature: SKIP_THOUGHT_SIGNATURE } : {}),
      })),
    );
    push(
      'user',
      run.calls.map((c) => {
        const r = run!.results.get(c.id);
        const text = r?.text || '(no result recorded)';
        return {
          functionResponse: {
            name: TOOL_PREFIX + c.name,
            response: r?.error ? { error: text } : { result: text },
          },
        };
      }),
    );
    run = undefined;
  };
  for (const it of items ?? []) {
    if (it.k === 'user' || it.k === 'cmd') {
      flush();
      push('user', [{ text: it.text }]);
    } else if (it.k === 'text') {
      flush();
      push('model', [{ text: it.text }]);
    } else if (it.k === 'tool') {
      run ??= { calls: [], results: new Map() };
      run.calls.push({ id: it.id, name: it.name, input: it.input });
    } else if (it.k === 'result' && run) {
      run.results.set(it.id, { text: it.text, error: it.error });
    }
  }
  flush();
  return out;
}

/** The Gemini backend: `id: 'gemini'`. */
export function geminiBackend(deps: GeminiBackendDeps = {}): AgentBackend {
  const env = deps.env ?? process.env;
  const keyNow = (ctxEnv?: NodeJS.ProcessEnv): string =>
    deps.resolveKey?.().trim() || resolveApiKey(ctxEnv ?? env, env);
  const fetchFn = deps.fetchFn ?? fetch;
  const fetchModels = deps.fetchModels ?? ((key: string) => discoverGeminiModels(key, fetchFn));
  let catalog: AgentModel[] = GEMINI_MODELS;
  let refresh: Promise<AgentModel[]> | undefined;
  let refreshAfter = 0;
  return {
    id: 'gemini',
    label: 'Gemini',
    models: GEMINI_MODELS,
    listModels() {
      const apiKey = keyNow();
      if (!apiKey) return Promise.resolve(GEMINI_MODELS);
      if (Date.now() < refreshAfter) return Promise.resolve(catalog);
      refresh ??= fetchModels(apiKey)
        .then((models) => {
          catalog = models.length ? [GEMINI_MODELS[0]!, ...models] : GEMINI_MODELS;
          refreshAfter = Date.now() + 5 * 60_000;
          return catalog;
        })
        .catch(() => {
          refreshAfter = Date.now() + 30_000;
          return catalog;
        })
        .finally(() => {
          refresh = undefined;
        });
      return refresh;
    },
    efforts: GEMINI_EFFORTS,
    unavailable: () =>
      Promise.resolve(
        keyNow()
          ? undefined
          : `${API_KEY_VAR} is not set: add it in Settings → API keys (or set ${API_KEY_VAR} / ${FALLBACK_API_KEY_VAR} in the UI environment).`,
      ),
    start(ctx) {
      const apiKey = keyNow(ctx.env);
      if (!apiKey) {
        return Promise.reject(new Error(`${API_KEY_VAR} is not set.`));
      }
      return Promise.resolve(
        new GeminiSession(ctx, {
          fetchFn,
          connect: deps.connect ?? defaultConnect,
          apiKey,
          retryDelayMs: deps.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS,
        }),
      );
    },
  };
}
