import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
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
  UserInput,
} from '../agents.js';

/**
 * The Antigravity backend (`id: 'antigravity'`): drives the signed-in `agy` CLI over the Agent
 * Client Protocol (`agy acp --stdio`), so the paper's conversation runs on the user's Google
 * Antigravity subscription (Google AI Ultra / Pro / Workspace / Team — no Gemini API key needed),
 * connected directly to the shared WebLatexMCP daemon over HTTP MCP.
 *
 * Mirrors `codex.ts`: one `agy acp --stdio` subprocess per active paper chat, JSON-RPC 2.0 over
 * newline-delimited stdin/stdout, streaming `session/update` notifications translated into the
 * page's Agent SDK message shape, and `session/request_permission` mapped to the page's cards.
 */

const exec = promisify(execFile);

export const DEFAULT_ANTIGRAVITY_MODEL = 'gemini-4-neon';
export const DEFAULT_ANTIGRAVITY_EFFORT = 'medium';

export const ANTIGRAVITY_MODELS: AgentModel[] = [
  { id: '', label: 'Default', desc: 'Gemini Neon · Medium effort' },
  { id: 'gemini-4-neon', label: 'Gemini Neon' },
  { id: 'gemini-4-carbon', label: 'Gemini Carbon' },
  { id: 'gemini-4-hydrogen', label: 'Gemini Hydrogen' },
  { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
  { id: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)' },
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
];

export const ANTIGRAVITY_EFFORTS = ['low', 'medium', 'high', 'xhigh'];

const EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh)$/i;

type JsonObject = Record<string, unknown>;
type RpcId = string | number;

export type AntigravityLauncher = (
  ctx: AgentStartContext,
) => ChildProcessWithoutNullStreams | Promise<ChildProcessWithoutNullStreams>;

export interface AntigravityBackendDeps {
  /** Test seam: spawn `agy acp --stdio`. */
  launch?: AntigravityLauncher;
  /** Test seam: check whether `agy` CLI is available on PATH. */
  checkAvailable?: () => Promise<string | undefined>;
  /** Test seam: discover models from `agy models`. */
  fetchModels?: () => Promise<AgentModel[]>;
}

function object(value: unknown): JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : {};
}

function acpMode(uiMode: string): string {
  if (uiMode === 'acceptEdits' || uiMode === 'auto') return 'accept-edits';
  if (uiMode === 'plan') return 'plan';
  return 'default';
}

/** Parse `agy models` stdout (`<modelId>\t<Display Name>`) into base models for the UI menu. */
export function parseAgyModelsOutput(stdout: string): AgentModel[] {
  const seen = new Set<string>();
  const out: AgentModel[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.includes('\t')) continue;
    const [rawId, rawLabel] = line.split('\t');
    const id = (rawId ?? '').trim().replace(EFFORT_SUFFIX_RE, '');
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = (rawLabel ?? id)
      .trim()
      .replace(/\s*\((Low|Medium|High|XHigh|Extra)\)\s*$/i, '')
      .trim();
    out.push({ id, label: label || id });
  }
  return out;
}

async function discoverAgyModels(): Promise<AgentModel[]> {
  const { stdout } = await exec('agy', ['models'], { timeout: 15_000 });
  const parsed = parseAgyModelsOutput(stdout);
  return parsed.length ? [ANTIGRAVITY_MODELS[0]!, ...parsed] : ANTIGRAVITY_MODELS;
}

function defaultLaunch(ctx: AgentStartContext): ChildProcessWithoutNullStreams {
  return spawn('agy', ['acp', '--stdio'], {
    cwd: ctx.cwd,
    env: ctx.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function buildMcpServers(ctx: AgentStartContext): JsonObject[] {
  return [
    {
      type: 'http',
      name: 'web-latex-mcp',
      url: ctx.endpoint.url,
      headers: [
        { name: 'Authorization', value: `Bearer ${ctx.endpoint.token}` },
        { name: HEADER_SESSION, value: ctx.sessionId },
        ...(ctx.dev ? [] : [{ name: HEADER_DEFAULT_PROJECT, value: ctx.paper }]),
        { name: HEADER_APPROVALS, value: 'flag' },
      ],
    },
  ];
}

function extractTextContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        const p = object(part);
        if (typeof p.text === 'string') return p.text;
        const inner = object(p.content);
        return typeof inner.text === 'string' ? inner.text : '';
      })
      .filter(Boolean)
      .join('\n');
  }
  const c = object(content);
  if (typeof c.text === 'string') return c.text;
  if (c.content !== undefined) return extractTextContent(c.content);
  return '';
}

/** One `agy acp --stdio` subprocess and durable ACP session per active paper chat. */
class AntigravitySession implements AgentSession {
  private readonly output = new Readable({ objectMode: true, read() {} });
  private readonly pending = new Map<number, (message: JsonObject) => void>();
  private readonly queued: UserInput[] = [];
  private readonly requests = new Map<RpcId, AbortController>();
  private readonly reportedTools = new Set<string>();
  private readonly completedTools = new Set<string>();
  private nextId = 0;
  private sessionId?: string;
  private promptInFlight = false;
  private turnText = '';
  private turnThoughts = '';
  private commands: Array<{ name: string; description?: string; argumentHint?: string }> = [];
  private readonly input: AsyncIterator<UserInput>;
  private mode: string;
  private closed = false;
  private child?: ChildProcessWithoutNullStreams;

  constructor(
    private readonly ctx: AgentStartContext,
    launch: AntigravityLauncher,
  ) {
    this.input = ctx.input[Symbol.asyncIterator]();
    this.mode = ctx.meta.mode ?? 'default';
    ctx.abort.signal.addEventListener('abort', this.close, { once: true });
    if (ctx.abort.signal.aborted) this.close();
    else void this.start(launch).catch((err: unknown) => this.fail(err));
  }

  [Symbol.asyncIterator](): AsyncIterator<AgentMessage> {
    return this.output[Symbol.asyncIterator]() as AsyncIterator<AgentMessage>;
  }

  private emit(message: AgentMessage): void {
    if (!this.closed) this.output.push(message);
  }

  private send(message: JsonObject): void {
    if (!this.closed) {
      this.child?.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
    }
  }

  private request(method: string, params: JsonObject, timeoutMs = 60_000): Promise<JsonObject> {
    if (this.closed) return Promise.reject(new Error('The Antigravity session ended.'));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              reject(new Error(`Antigravity did not respond to ${method}.`));
            }, timeoutMs)
          : undefined;
      this.pending.set(id, (message) => {
        if (timer) clearTimeout(timer);
        this.pending.delete(id);
        if (message.error) {
          const detail = String(object(message.error).message ?? 'request failed');
          reject(new Error(`Antigravity ${method}: ${detail}`));
        } else {
          resolve(object(message.result));
        }
      });
      this.send({ id, method, params });
    });
  }

  private async start(launch: AntigravityLauncher): Promise<void> {
    const child = await launch(this.ctx);
    this.child = child;
    createInterface({ input: child.stdout }).on('line', (line) => this.receive(line));
    createInterface({ input: child.stderr }).on('line', (line) => {
      if (line.trim()) this.ctx.log(`[agy] ${line}`);
    });
    child.stdin.on('error', (err) => this.fail(err));
    child.once('error', (err) => this.fail(err));
    child.once('close', (code, signal) => {
      if (!this.closed) {
        this.fail(new Error(`Antigravity ACP server exited (${signal ?? code}).`));
      }
    });
    if (this.closed) {
      child.stdin.end();
      child.kill();
      return;
    }

    await this.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'web-latex-mcp-ui', version: getServerVersion() },
    });

    const mcpServers = buildMcpServers(this.ctx);
    const saved = this.ctx.meta.sessionId;
    let sid: string | undefined;

    if (saved) {
      try {
        await this.request('session/load', {
          sessionId: saved,
          cwd: this.ctx.cwd,
          mcpServers,
        });
        sid = saved;
      } catch {
        // Saved session no longer exists on this host; start a fresh one cleanly.
      }
    }

    if (!sid) {
      const created = await this.request('session/new', {
        cwd: this.ctx.cwd,
        mcpServers,
        _meta: {
          antigravity: {
            systemPrompt: { append: this.ctx.systemPrompt },
          },
        },
      });
      if (typeof created.sessionId !== 'string' || !created.sessionId) {
        throw new Error('Antigravity did not return a session ID.');
      }
      sid = created.sessionId;
    }

    this.sessionId = sid;
    const model = this.ctx.meta.model?.trim() || DEFAULT_ANTIGRAVITY_MODEL;
    const effort = this.ctx.meta.effort?.trim() || DEFAULT_ANTIGRAVITY_EFFORT;

    await this.applyConfig('model', model);
    await this.applyConfig('thought_level', effort);
    await this.applyConfig('mode', acpMode(this.mode));

    this.emit({ type: 'system', subtype: 'init', session_id: sid, model });

    while (!this.closed) {
      const next = await this.input.next();
      if (next.done || this.closed) break;
      this.queued.push(next.value);
      this.dispatch();
    }
    this.close();
  }

  private async applyConfig(configId: string, value: string): Promise<void> {
    if (!this.sessionId || !value) return;
    try {
      await this.request('session/set_config_option', {
        sessionId: this.sessionId,
        configId,
        value,
      });
    } catch (err) {
      this.ctx.log(`Antigravity config ${configId}=${value}: ${(err as Error).message}`);
    }
  }

  private dispatch(): void {
    if (this.closed || this.promptInFlight || !this.sessionId) return;
    const next = this.queued.shift();
    if (!next) return;
    this.promptInFlight = true;
    this.turnText = '';
    this.turnThoughts = '';
    this.reportedTools.clear();
    this.completedTools.clear();
    this.emit({ type: 'system', subtype: 'session_state_changed', state: 'running' });
    this.emit({ ...next, session_id: this.sessionId });

    const text = next.message.content;
    // Long-running agentic prompts can take several minutes; disable the RPC request timeout.
    void this.request(
      'session/prompt',
      {
        sessionId: this.sessionId,
        prompt: [{ type: 'text', text }],
      },
      0,
    )
      .then((res) => {
        this.finishTurn(res);
      })
      .catch((err: unknown) => {
        if (this.closed) return;
        this.emit({
          type: 'result',
          is_error: true,
          errors: [(err as Error).message],
        });
        this.promptInFlight = false;
        this.emit({ type: 'system', subtype: 'session_state_changed', state: 'idle' });
        this.dispatch();
      });
  }

  private finishTurn(res: JsonObject): void {
    if (this.closed) return;
    const blocks: Array<Record<string, unknown>> = [];
    if (this.turnThoughts.trim()) {
      blocks.push({ type: 'thinking', thinking: this.turnThoughts.trim() });
    }
    if (this.turnText.trim()) {
      blocks.push({ type: 'text', text: this.turnText });
    }
    if (blocks.length) {
      this.emit({
        type: 'assistant',
        session_id: this.sessionId,
        message: { role: 'assistant', content: blocks },
      });
    }
    const usage = object(res.usage);
    const totalTokens = typeof usage.totalTokens === 'number' ? usage.totalTokens : 0;
    if (totalTokens > 0) {
      this.emit({
        type: 'system',
        subtype: 'context_usage',
        context: { tokens: totalTokens, window: 1_048_576 },
      });
    }
    this.emit({ type: 'result', subtype: 'success', session_id: this.sessionId });
    this.promptInFlight = false;
    this.emit({ type: 'system', subtype: 'session_state_changed', state: 'idle' });
    this.dispatch();
  }

  private receive(line: string): void {
    if (!line.trim() || this.closed) return;
    let msg: JsonObject;
    try {
      msg = object(JSON.parse(line));
    } catch {
      return;
    }

    // Response to one of our outgoing requests.
    if (msg.id !== undefined && msg.method === undefined) {
      const handler = this.pending.get(Number(msg.id));
      handler?.(msg);
      return;
    }

    // Server -> client request (needs a JSON-RPC reply).
    if (msg.id !== undefined && typeof msg.method === 'string') {
      void this.handleServerRequest(msg.id as RpcId, msg.method, object(msg.params));
      return;
    }

    // Server -> client notification.
    if (msg.method === 'session/update') {
      this.handleUpdate(object(object(msg.params).update));
    }
  }

  private handleUpdate(update: JsonObject): void {
    const kind = String(update.sessionUpdate ?? '');
    if (kind === 'available_commands_update' && Array.isArray(update.availableCommands)) {
      this.commands = update.availableCommands
        .map((c) => {
          const item = object(c);
          const name = typeof item.name === 'string' ? item.name : '';
          const description = typeof item.description === 'string' ? item.description : undefined;
          return name ? { name, ...(description ? { description } : {}) } : null;
        })
        .filter((x): x is { name: string; description?: string } => x !== null);
      return;
    }

    if (kind === 'usage_update') {
      const used = typeof update.used === 'number' ? update.used : 0;
      const size = typeof update.size === 'number' ? update.size : 0;
      if (used > 0 || size > 0) {
        this.emit({
          type: 'system',
          subtype: 'context_usage',
          context: { tokens: used, window: size },
        });
      }
      return;
    }

    if (kind === 'agent_message_chunk') {
      const text = extractTextContent(update.content);
      if (!text) return;
      this.turnText += text;
      this.emit({
        type: 'stream_event',
        parent_tool_use_id: null,
        event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
      });
      return;
    }

    if (kind === 'agent_thought_chunk') {
      const text = extractTextContent(update.content);
      if (text) this.turnThoughts += text;
      return;
    }

    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const toolId = String(update.toolCallId ?? update.id ?? '');
      if (!toolId) return;
      const title = String(update.title ?? update.name ?? update.kind ?? 'tool');
      const status = String(update.status ?? '');
      const rawInput = object(update.rawInput);

      if (!this.reportedTools.has(toolId)) {
        this.reportedTools.add(toolId);
        // Flush any accumulated prose before tool calls so the UI shows steps in order.
        if (this.turnText.trim()) {
          this.emit({
            type: 'assistant',
            session_id: this.sessionId,
            message: { role: 'assistant', content: [{ type: 'text', text: this.turnText }] },
          });
          this.turnText = '';
        }
        this.emit({
          type: 'assistant',
          session_id: this.sessionId,
          message: {
            role: 'assistant',
            content: [{ type: 'tool_use', id: toolId, name: title, input: rawInput }],
          },
        });
      }

      if ((status === 'completed' || status === 'failed') && !this.completedTools.has(toolId)) {
        this.completedTools.add(toolId);
        const rawOut = extractTextContent(update.content) || extractTextContent(update.rawOutput);
        this.emit({
          type: 'user',
          session_id: this.sessionId,
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: toolId,
                content: rawOut || (status === 'failed' ? 'Tool failed.' : 'Done.'),
                is_error: status === 'failed',
              },
            ],
          },
        });
      }
    }
  }

  private async handleServerRequest(id: RpcId, method: string, params: JsonObject): Promise<void> {
    if (method !== 'session/request_permission') {
      this.send({ id, error: { code: -32601, message: `Unsupported request: ${method}` } });
      return;
    }

    const options = Array.isArray(params.options)
      ? params.options.map((o) => object(o))
      : [];
    const pickOption = (kinds: string[]): string | undefined => {
      for (const k of kinds) {
        const found = options.find((o) => String(o.kind ?? '') === k);
        if (found && typeof found.optionId === 'string') return found.optionId;
      }
      return undefined;
    };

    const toolCall = object(params.toolCall);
    const toolName = String(toolCall.title ?? toolCall.kind ?? 'tool');
    const input = object(toolCall.rawInput);

    // In Auto mode, auto-approve without showing a card.
    if (this.mode === 'auto') {
      const optId = pickOption(['allow_once', 'allow_always']);
      this.send({
        id,
        result: {
          outcome: optId ? { outcome: 'selected', optionId: optId } : { outcome: 'cancelled' },
        },
      });
      return;
    }

    const ac = new AbortController();
    this.requests.set(id, ac);
    try {
      this.emit({ type: 'system', subtype: 'session_state_changed', state: 'requires_action' });
      const decision = await this.ctx.requestPermission(toolName, input, {
        signal: ac.signal,
        ...(typeof toolCall.title === 'string' ? { decisionReason: toolCall.title } : {}),
      });
      this.emit({ type: 'system', subtype: 'session_state_changed', state: 'running' });

      if (decision.behavior === 'allow') {
        const isAlways = Array.isArray(decision.updatedPermissions) && decision.updatedPermissions.length > 0;
        const optId = isAlways
          ? pickOption(['allow_always', 'allow_once'])
          : pickOption(['allow_once', 'allow_always']);
        this.send({
          id,
          result: {
            outcome: optId ? { outcome: 'selected', optionId: optId } : { outcome: 'cancelled' },
          },
        });
      } else {
        const optId = pickOption(['reject_once', 'reject_always']);
        this.send({
          id,
          result: {
            outcome: optId ? { outcome: 'selected', optionId: optId } : { outcome: 'cancelled' },
          },
        });
      }
    } catch {
      this.send({ id, result: { outcome: { outcome: 'cancelled' } } });
    } finally {
      this.requests.delete(id);
    }
  }

  async interrupt(): Promise<void> {
    for (const ac of this.requests.values()) ac.abort();
    this.requests.clear();
    if (this.sessionId && !this.closed) {
      this.send({ method: 'session/cancel', params: { sessionId: this.sessionId } });
    }
  }

  async setPermissionMode(mode: string): Promise<void> {
    this.mode = mode;
    await this.applyConfig('mode', acpMode(mode));
  }

  async supportedCommands(): Promise<
    Array<{ name: string; description?: string; argumentHint?: string }>
  > {
    return this.commands;
  }

  private fail(err: unknown): void {
    if (this.closed) return;
    this.emit({
      type: 'result',
      is_error: true,
      errors: [(err as Error).message || String(err)],
    });
    this.close();
  }

  close = (): void => {
    if (this.closed) return;
    this.closed = true;
    for (const ac of this.requests.values()) ac.abort();
    this.requests.clear();
    for (const resolve of this.pending.values()) {
      resolve({ error: { message: 'The Antigravity session closed.' } });
    }
    this.pending.clear();
    const child = this.child;
    this.child = undefined;
    if (child) {
      try {
        child.stdin.end();
        child.kill();
      } catch {
        // already exited
      }
    }
    this.output.push(null);
  };
}

/** The Antigravity backend (`id: 'antigravity'`), backed by the signed-in `agy` CLI subscription. */
export function antigravityBackend(deps: AntigravityBackendDeps = {}): AgentBackend {
  let available: Promise<string | undefined> | undefined;
  let catalog: AgentModel[] = ANTIGRAVITY_MODELS;
  let refresh: Promise<AgentModel[]> | undefined;
  let refreshAfter = 0;

  const check = (): Promise<string | undefined> => {
    if (deps.checkAvailable) return deps.checkAvailable();
    available ??= exec('agy', ['--version'], { timeout: 5_000 }).then(
      () => undefined,
      () =>
        'Install the Antigravity CLI (agy), sign in with `agy login`, and restart the UI with `agy` on its PATH.',
    );
    return available;
  };

  return {
    id: 'antigravity',
    label: 'Antigravity',
    models: ANTIGRAVITY_MODELS,
    listModels() {
      if (Date.now() < refreshAfter) return Promise.resolve(catalog);
      const load = deps.fetchModels ?? discoverAgyModels;
      refresh ??= load()
        .then((models) => {
          catalog = models.length ? models : ANTIGRAVITY_MODELS;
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
    efforts: ANTIGRAVITY_EFFORTS,
    compaction: true,
    unavailable: check,
    async start(ctx: AgentStartContext): Promise<AgentSession> {
      const err = await check();
      if (err) throw new Error(err);
      return new AntigravitySession(ctx, deps.launch ?? defaultLaunch);
    },
  };
}
