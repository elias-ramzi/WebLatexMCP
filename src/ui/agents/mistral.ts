import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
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
 * The Mistral Vibe backend (`id: 'mistral'`): drives the real Mistral Vibe coding agent CLI
 * (`vibe-acp`) over the Agent Client Protocol (JSON-RPC 2.0 on stdio), connected directly to the
 * shared WebLatexMCP daemon over HTTP MCP (`mcpCapabilities.http: true`).
 *
 * Uses the user's signed-in Mistral Vibe account (`vibe-acp --setup` / `~/.vibe/`) — no direct
 * chat API key is read or sent by the UI server. Runs in the paper's folder (or linked experiment
 * repo), supports native Vibe tools, streaming thoughts and tool calls, model and thinking effort
 * selection (`session/set_config_option`), permission cards (`session/request_permission`), and
 * session resume (`session/load`).
 */

export const MISTRAL_MODELS: AgentModel[] = [
  { id: '', label: 'Default', desc: "Mistral Vibe's configured default" },
  { id: 'mistral-large-4-0', label: 'Mistral Large 4' },
  { id: 'devstral-2', label: 'Devstral 2' },
];

/** Effort levels exposed by `vibe-acp` via `session/set_config_option` (`configId: 'thinking'`). */
export const MISTRAL_EFFORTS = ['low', 'medium', 'high'];

type JsonObject = Record<string, unknown>;
type RpcId = string | number;

export type MistralVibeLauncher = (
  ctx: AgentStartContext,
) => ChildProcessWithoutNullStreams | Promise<ChildProcessWithoutNullStreams>;

export interface MistralBackendDeps {
  /** Test seam: spawn `vibe-acp`. */
  launch?: MistralVibeLauncher;
  /** Test seam: check whether `vibe-acp` CLI is available on PATH. */
  checkAvailable?: () => Promise<string | undefined>;
}

function object(value: unknown): JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : {};
}

/** Map WebLatexMCP UI permission modes onto Mistral Vibe ACP approval policy IDs. */
export function vibeMode(uiMode: string): string {
  if (uiMode === 'auto') return 'auto-approve';
  if (uiMode === 'acceptEdits') return 'accept-edits';
  return 'ask';
}

function defaultLaunch(ctx: AgentStartContext): ChildProcessWithoutNullStreams {
  return spawn('vibe-acp', [], {
    cwd: ctx.cwd,
    env: { ...process.env, ...ctx.env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

async function findExecutableOnPath(cmd: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const pathVal = env.PATH ?? env.Path ?? '';
  if (!pathVal) return false;
  const exts =
    process.platform === 'win32'
      ? (env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
      : [''];
  for (const dir of pathVal.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, ext ? `${cmd}${ext}` : cmd);
      try {
        await access(candidate, fsConstants.X_OK);
        return true;
      } catch {
        // continue searching PATH
      }
    }
  }
  return false;
}

async function defaultCheckAvailable(): Promise<string | undefined> {
  // Checking PATH directly avoids spawning Python (`vibe-acp --version` can take ~8–10s cold)
  // on every `/api/state` readiness check while still verifying the executable is installed.
  if (await findExecutableOnPath('vibe-acp')) return undefined;
  return (
    'Mistral Vibe CLI (`vibe-acp`) is not on PATH. Install Mistral Vibe and sign in with ' +
    '`vibe-acp --setup`.'
  );
}

function formatVibeError(raw: string): string {
  return /sign in to mistral/i.test(raw)
    ? `${raw} Run \`vibe-acp --setup\` in a terminal to sign into Mistral Vibe.`
    : raw;
}

/** Parse dynamic model options returned by `vibe-acp` in `configOptions` (`id: "model"`). */
export function parseVibeConfigModels(configOptions: unknown): AgentModel[] {
  if (!Array.isArray(configOptions)) return [];
  const modelOpt = configOptions.find(
    (entry) => object(entry).id === 'model' && Array.isArray(object(entry).options),
  );
  if (!modelOpt) return [];
  const options = object(modelOpt).options as unknown[];
  const out: AgentModel[] = [];
  const seen = new Set<string>();
  for (const raw of options) {
    const item = object(raw);
    const id = typeof item.value === 'string' ? item.value.trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : id;
    const desc =
      typeof item.description === 'string' && item.description.trim() && item.description !== id
        ? item.description.trim()
        : undefined;
    out.push({ id, label, ...(desc ? { desc } : {}) });
  }
  return out;
}

function buildMcpServers(ctx: AgentStartContext): JsonObject[] {
  const headers: Array<{ name: string; value: string }> = [
    { name: 'authorization', value: `Bearer ${ctx.endpoint.token}` },
    { name: HEADER_SESSION, value: ctx.sessionId },
    { name: HEADER_APPROVALS, value: 'flag' },
  ];
  if (!ctx.dev) {
    headers.push({ name: HEADER_DEFAULT_PROJECT, value: ctx.paper });
  }
  return [
    {
      type: 'http',
      name: 'web-latex-mcp',
      url: ctx.endpoint.url,
      headers,
    },
  ];
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((item) => extractTextFromContent(item))
      .filter(Boolean)
      .join('\n');
  }
  const obj = object(content);
  if (typeof obj.text === 'string') return obj.text;
  if (obj.content !== undefined) return extractTextFromContent(obj.content);
  return '';
}

function formatToolResult(update: JsonObject): string {
  const fromContent = extractTextFromContent(update.content);
  if (fromContent) return fromContent;
  const raw = update.rawOutput;
  if (typeof raw === 'string') return raw;
  if (raw !== undefined && raw !== null) {
    try {
      return JSON.stringify(raw, null, 2);
    } catch {
      return String(raw);
    }
  }
  return '';
}

function pickPermissionOption(
  options: unknown,
  behavior: 'allow' | 'deny',
  always: boolean,
): string | undefined {
  if (!Array.isArray(options)) return undefined;
  const list = options.map((o) => object(o));
  const byKind = (kind: string): string | undefined => {
    const found = list.find((o) => o.kind === kind && typeof o.optionId === 'string');
    return found ? String(found.optionId) : undefined;
  };
  if (behavior === 'deny') {
    return (
      byKind('reject_once') ??
      byKind('reject_always') ??
      (typeof list.at(-1)?.optionId === 'string' ? String(list.at(-1)!.optionId) : undefined)
    );
  }
  if (always) {
    return byKind('allow_always') ?? byKind('allow_once');
  }
  return (
    byKind('allow_once') ??
    byKind('allow_always') ??
    (typeof list[0]?.optionId === 'string' ? String(list[0]!.optionId) : undefined)
  );
}

class MistralVibeSession implements AgentSession {
  private readonly out: AgentMessage[] = [];
  private outWake: ((r: IteratorResult<AgentMessage>) => void) | undefined;
  private outDone = false;
  private closed = false;
  private child: ChildProcessWithoutNullStreams | undefined;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (result: JsonObject) => void; reject: (err: Error) => void; timer?: NodeJS.Timeout }
  >();
  private readonly input: AsyncIterator<UserInput>;
  private readonly queued: UserInput[] = [];
  private promptInFlight = false;
  private interrupted = false;
  private replayingHistory = false;
  private sentSystemContext = false;
  private sessionId: string | undefined;
  private mode: string;
  private activeBlockStarted = false;
  private textBuf = '';
  private thoughtBuf = '';
  private readonly seenToolStarts = new Set<string>();
  private readonly reportedToolResults = new Set<string>();
  private readonly toolCallsById = new Map<string, { name: string; input: JsonObject }>();
  private stderrTail: string[] = [];

  constructor(
    private readonly ctx: AgentStartContext,
    private readonly launch: MistralVibeLauncher,
    private readonly onModelsDiscovered: (models: AgentModel[]) => void,
  ) {
    this.input = ctx.input[Symbol.asyncIterator]();
    this.mode = ctx.meta.mode ?? 'auto';
    ctx.abort.signal.addEventListener('abort', () => this.close(), { once: true });
    void this.run().catch((err: unknown) => {
      if (!this.closed) {
        const msg = formatVibeError((err as Error).message || String(err));
        this.emit({
          type: 'result',
          subtype: 'error_during_execution',
          ...(this.sessionId ? { session_id: this.sessionId } : {}),
          errors: [msg],
        });
        this.emitState('idle');
      }
      this.close();
    });
  }

  private emit(msg: AgentMessage): void {
    if (this.outDone) return;
    if (this.outWake) {
      const w = this.outWake;
      this.outWake = undefined;
      w({ value: msg, done: false });
    } else {
      this.out.push(msg);
    }
  }

  private emitState(state: 'running' | 'idle' | 'requires_action'): void {
    this.emit({
      type: 'system',
      subtype: 'session_state_changed',
      ...(this.sessionId ? { session_id: this.sessionId } : {}),
      state,
    });
  }

  private finishOut(): void {
    if (this.outDone) return;
    this.outDone = true;
    const w = this.outWake;
    this.outWake = undefined;
    w?.({ value: undefined, done: true });
  }

  private sendRaw(payload: JsonObject): void {
    if (this.closed || !this.child?.stdin.writable) return;
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private request(method: string, params: JsonObject, timeoutMs = 60_000): Promise<JsonObject> {
    if (this.closed) return Promise.reject(new Error('Mistral Vibe session is closed.'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              reject(new Error(`Mistral Vibe did not respond to ${method}.`));
            }, timeoutMs)
          : undefined;
      this.pending.set(id, { resolve, reject, timer });
      this.sendRaw({ jsonrpc: '2.0', id, method, params });
    });
  }

  private notify(method: string, params: JsonObject): void {
    this.sendRaw({ jsonrpc: '2.0', method, params });
  }

  private respond(id: RpcId, result: JsonObject): void {
    this.sendRaw({ jsonrpc: '2.0', id, result });
  }

  private respondError(id: RpcId, code: number, message: string): void {
    this.sendRaw({ jsonrpc: '2.0', id, error: { code, message } });
  }

  private async run(): Promise<void> {
    const child = await this.launch(this.ctx);
    this.child = child;
    const stdout = createInterface({ input: child.stdout as Readable });
    stdout.on('line', (line) => this.onLine(line));
    const stderr = createInterface({ input: child.stderr as Readable });
    stderr.on('line', (line) => {
      if (!line.trim()) return;
      this.stderrTail.push(line.trim());
      if (this.stderrTail.length > 6) this.stderrTail.shift();
      this.ctx.log(`vibe-acp: ${line}`);
    });
    child.stdin.on('error', (err) => {
      this.failPending(err);
      this.close();
    });
    child.on('error', (err) => {
      this.failPending(err);
      this.close();
    });
    child.on('close', (code, signal) => {
      const detail = this.stderrTail.length ? ` (${this.stderrTail.at(-1)})` : '';
      this.failPending(
        new Error(
          `Mistral Vibe exited${code !== null ? ` with code ${code}` : signal ? ` (${signal})` : ''}${detail}`,
        ),
      );
      this.finishOut();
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
      this.replayingHistory = true;
      try {
        const loaded = await this.request('session/load', {
          sessionId: saved,
          cwd: this.ctx.cwd,
          mcpServers,
        });
        sid = saved;
        this.sentSystemContext = true;
        this.updateCatalogFromConfig(loaded.configOptions);
      } catch {
        // Saved session no longer exists on this host; start a fresh one cleanly.
      } finally {
        this.replayingHistory = false;
      }
    }

    if (!sid) {
      const created = await this.request('session/new', {
        cwd: this.ctx.cwd,
        mcpServers,
      });
      if (typeof created.sessionId !== 'string' || !created.sessionId) {
        throw new Error('Mistral Vibe did not return a session ID.');
      }
      sid = created.sessionId;
      this.updateCatalogFromConfig(created.configOptions);
    }

    this.sessionId = sid;
    const model = this.ctx.meta.model?.trim() || '';
    const effort = this.ctx.meta.effort?.trim() || '';

    if (model) await this.applyConfig('model', model);
    if (effort) await this.applyConfig('thinking', effort);
    await this.applyConfig('mode', vibeMode(this.mode));

    this.emit({
      type: 'system',
      subtype: 'init',
      session_id: sid,
      ...(model ? { model } : {}),
    });

    while (!this.closed) {
      const next = await this.input.next();
      if (next.done || this.closed) break;
      this.queued.push(next.value);
      this.dispatch();
    }
    this.close();
  }

  private updateCatalogFromConfig(configOptions: unknown): void {
    const discovered = parseVibeConfigModels(configOptions);
    if (discovered.length > 0) this.onModelsDiscovered(discovered);
  }

  private async applyConfig(configId: string, value: string): Promise<void> {
    if (!this.sessionId || !value) return;
    try {
      const res = await this.request('session/set_config_option', {
        sessionId: this.sessionId,
        configId,
        value,
      });
      this.updateCatalogFromConfig(res.configOptions);
    } catch (err) {
      this.ctx.log(`Mistral Vibe config ${configId}=${value}: ${(err as Error).message}`);
    }
  }

  private dispatch(): void {
    if (this.closed || this.promptInFlight || !this.sessionId) return;
    const next = this.queued.shift();
    if (!next) return;
    this.promptInFlight = true;
    this.interrupted = false;
    this.resetTurnBuffers();
    this.emit({
      type: 'user',
      session_id: this.sessionId,
      uuid: next.uuid,
      message: { role: 'user', content: next.message.content },
    });
    this.emitState('running');

    const promptText =
      !this.sentSystemContext && this.ctx.systemPrompt
        ? `<instructions>\n${this.ctx.systemPrompt}\n</instructions>\n\n${next.message.content}`
        : next.message.content;
    this.sentSystemContext = true;

    void this.request(
      'session/prompt',
      {
        sessionId: this.sessionId,
        prompt: [{ type: 'text', text: promptText }],
      },
      0,
    )
      .then((res) => {
        this.flushAssistantBuffers();
        const stopReason = typeof res.stopReason === 'string' ? res.stopReason : '';
        if (stopReason === 'cancelled' || this.interrupted) {
          this.emitState('idle');
        } else {
          this.emit({
            type: 'result',
            subtype: 'success',
            is_error: false,
            session_id: this.sessionId,
          });
          this.emitState('idle');
        }
      })
      .catch((err: unknown) => {
        this.flushAssistantBuffers();
        if (!this.closed && !this.interrupted) {
          const msg = formatVibeError((err as Error).message || String(err));
          this.emit({
            type: 'result',
            subtype: 'error_during_execution',
            session_id: this.sessionId,
            errors: [msg],
          });
        }
        this.emitState('idle');
      })
      .finally(() => {
        this.promptInFlight = false;
        this.dispatch();
      });
  }

  private resetTurnBuffers(): void {
    this.activeBlockStarted = false;
    this.textBuf = '';
    this.thoughtBuf = '';
    this.seenToolStarts.clear();
    this.reportedToolResults.clear();
    this.toolCallsById.clear();
  }

  private flushAssistantBuffers(): void {
    const blocks: Array<Record<string, unknown>> = [];
    if (this.thoughtBuf.trim()) {
      blocks.push({ type: 'thinking', thinking: this.thoughtBuf });
    }
    if (this.textBuf) {
      if (this.activeBlockStarted) {
        this.emit({
          type: 'stream_event',
          session_id: this.sessionId,
          event: { type: 'content_block_stop', index: 0 },
        });
      }
      blocks.push({ type: 'text', text: this.textBuf });
    }
    this.activeBlockStarted = false;
    this.textBuf = '';
    this.thoughtBuf = '';
    if (blocks.length) {
      this.emit({
        type: 'assistant',
        session_id: this.sessionId,
        parent_tool_use_id: null,
        message: { role: 'assistant', content: blocks },
      });
    }
  }

  private onLine(raw: string): void {
    if (!raw.trim()) return;
    let msg: JsonObject;
    try {
      msg = JSON.parse(raw) as JsonObject;
    } catch {
      return;
    }

    if (typeof msg.method === 'string' && msg.id !== undefined && msg.id !== null) {
      void this.onServerRequest(msg.id as RpcId, msg.method, object(msg.params));
      return;
    }

    if (typeof msg.method === 'string') {
      this.onNotification(msg.method, object(msg.params));
      return;
    }

    if (typeof msg.id === 'number') {
      const waiter = this.pending.get(msg.id);
      if (!waiter) return;
      if (waiter.timer) clearTimeout(waiter.timer);
      this.pending.delete(msg.id);
      if (msg.error !== undefined) {
        const errObj = object(msg.error);
        const detail =
          typeof errObj.message === 'string' && errObj.message
            ? errObj.message
            : 'Mistral Vibe request failed.';
        waiter.reject(new Error(detail));
      } else {
        waiter.resolve(object(msg.result));
      }
    }
  }

  private onNotification(method: string, params: JsonObject): void {
    if (method !== 'session/update') return;
    if (this.replayingHistory) return;
    const update = object(params.update);
    const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : '';

    if (kind === 'config_option_update') {
      this.updateCatalogFromConfig(update.configOptions);
      return;
    }

    if (kind === 'agent_thought_chunk') {
      const text = extractTextFromContent(update.content);
      if (text) this.thoughtBuf += text;
      return;
    }

    if (kind === 'agent_message_chunk') {
      const text = extractTextFromContent(update.content);
      if (!text) return;
      if (!this.activeBlockStarted) {
        this.activeBlockStarted = true;
        this.emit({
          type: 'stream_event',
          session_id: this.sessionId,
          event: { type: 'message_start' },
        });
        this.emit({
          type: 'stream_event',
          session_id: this.sessionId,
          event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
        });
      }
      this.textBuf += text;
      this.emit({
        type: 'stream_event',
        session_id: this.sessionId,
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text },
        },
      });
      return;
    }

    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const toolId = typeof update.toolCallId === 'string' ? update.toolCallId : '';
      if (!toolId) return;
      const status = typeof update.status === 'string' ? update.status : '';
      const rawName =
        typeof update.title === 'string' && update.title.trim()
          ? update.title.trim()
          : typeof update.kind === 'string' && update.kind.trim()
            ? update.kind.trim()
            : 'tool';
      const input = object(update.rawInput);
      const prev = this.toolCallsById.get(toolId);
      const mergedName =
        rawName !== 'tool' ? rawName : (prev?.name ?? rawName);
      const mergedInput =
        Object.keys(input).length > 0 ? input : (prev?.input ?? input);
      this.toolCallsById.set(toolId, { name: mergedName, input: mergedInput });

      if (!this.seenToolStarts.has(toolId)) {
        this.flushAssistantBuffers();
        this.seenToolStarts.add(toolId);
        this.emit({
          type: 'assistant',
          session_id: this.sessionId,
          parent_tool_use_id: null,
          message: {
            role: 'assistant',
            content: [{ type: 'tool_use', id: toolId, name: mergedName, input: mergedInput }],
          },
        });
      }

      if (
        (status === 'completed' || status === 'failed') &&
        !this.reportedToolResults.has(toolId)
      ) {
        this.reportedToolResults.add(toolId);
        const text = formatToolResult(update) || (status === 'failed' ? 'Tool failed.' : 'ok');
        this.emit({
          type: 'user',
          session_id: this.sessionId,
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: toolId,
                content: [{ type: 'text', text }],
                is_error: status === 'failed',
              },
            ],
          },
        });
      }
      return;
    }

    if (kind === 'usage_update') {
      const size = typeof update.size === 'number' ? update.size : 0;
      const used = typeof update.used === 'number' ? update.used : 0;
      if (used > 0) {
        this.emit({
          type: 'system',
          subtype: 'context_usage',
          session_id: this.sessionId,
          context: { tokens: used, window: size },
        });
      }
    }
  }

  private async onServerRequest(id: RpcId, method: string, params: JsonObject): Promise<void> {
    if (method === 'session/request_permission') {
      const tc = object(params.toolCall);
      const toolCallId = typeof tc.toolCallId === 'string' ? tc.toolCallId : '';
      const remembered = toolCallId ? this.toolCallsById.get(toolCallId) : undefined;
      const toolName =
        typeof tc.title === 'string' && tc.title.trim()
          ? tc.title.trim()
          : typeof tc.kind === 'string' && tc.kind.trim()
            ? tc.kind.trim()
            : (remembered?.name ?? 'Mistral Vibe tool');
      const rawInput = object(tc.rawInput);
      const input = Object.keys(rawInput).length > 0 ? rawInput : (remembered?.input ?? {});
      const options = params.options;
      this.emitState('requires_action');
      try {
        const decision = await this.ctx.requestPermission(toolName, input, {
          signal: this.ctx.abort.signal,
        });
        if (decision.behavior === 'allow') {
          const always = Boolean(decision.updatedPermissions?.length);
          const optionId = pickPermissionOption(options, 'allow', always);
          if (optionId) {
            this.respond(id, { outcome: { outcome: 'selected', optionId } });
          } else {
            this.respond(id, { outcome: { outcome: 'cancelled' } });
          }
        } else {
          const optionId = pickPermissionOption(options, 'deny', false);
          if (optionId) {
            this.respond(id, { outcome: { outcome: 'selected', optionId } });
          } else {
            this.respond(id, { outcome: { outcome: 'cancelled' } });
          }
        }
      } catch {
        this.respond(id, { outcome: { outcome: 'cancelled' } });
      } finally {
        if (this.promptInFlight) this.emitState('running');
      }
      return;
    }

    this.respondError(id, -32601, `Unsupported client method: ${method}`);
  }

  private failPending(err: Error): void {
    for (const waiter of this.pending.values()) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.reject(err);
    }
    this.pending.clear();
  }

  async interrupt(): Promise<void> {
    this.interrupted = true;
    this.queued.length = 0;
    if (this.sessionId && this.promptInFlight) {
      this.notify('session/cancel', { sessionId: this.sessionId });
    }
  }

  async setPermissionMode(mode: string): Promise<void> {
    this.mode = mode;
    await this.applyConfig('mode', vibeMode(mode));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.failPending(new Error('Mistral Vibe session closed.'));
    if (this.child) {
      try {
        this.child.stdin.end();
      } catch {
        // already closed
      }
      if (!this.child.killed) this.child.kill('SIGTERM');
    }
    this.finishOut();
  }

  [Symbol.asyncIterator](): AsyncIterator<AgentMessage> {
    return {
      next: () => {
        const msg = this.out.shift();
        if (msg) return Promise.resolve({ value: msg, done: false });
        if (this.outDone) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => {
          this.outWake = resolve;
        });
      },
      return: () => {
        this.close();
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }
}

/** The Mistral Vibe ACP backend: `id: 'mistral'`. */
export function mistralBackend(deps: MistralBackendDeps = {}): AgentBackend {
  const checkAvailable = deps.checkAvailable ?? defaultCheckAvailable;
  const launch = deps.launch ?? defaultLaunch;
  let catalog: AgentModel[] = MISTRAL_MODELS;
  const onModelsDiscovered = (discovered: AgentModel[]): void => {
    catalog = [MISTRAL_MODELS[0]!, ...discovered];
  };

  return {
    id: 'mistral',
    label: 'Mistral Vibe',
    models: MISTRAL_MODELS,
    listModels: () => Promise.resolve(catalog),
    efforts: MISTRAL_EFFORTS,
    unavailable: () => checkAvailable(),
    async start(ctx) {
      const err = await checkAvailable();
      if (err) throw new Error(err);
      return new MistralVibeSession(ctx, launch, onModelsDiscovered);
    },
  };
}
