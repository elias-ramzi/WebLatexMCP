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

const SERVER = 'web-latex-mcp-ui';
const TOOL_SERVER = 'web-latex-mcp';
const TOKEN_ENV = 'WEB_LATEX_MCP_UI_CODEX_TOKEN';
const exec = promisify(execFile);

type JsonObject = Record<string, unknown>;
type RpcId = string | number;
type CodexLauncher = (
  ctx: AgentStartContext,
) => ChildProcessWithoutNullStreams | Promise<ChildProcessWithoutNullStreams>;

function object(value: unknown): JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : {};
}

function codexOptions(ctx: AgentStartContext, hasStandaloneServer: boolean): string[] {
  const prefix = `mcp_servers.${SERVER}`;
  return [
    'app-server',
    '-c',
    `${prefix}.url=${JSON.stringify(ctx.endpoint.url)}`,
    '-c',
    `${prefix}.bearer_token_env_var=${JSON.stringify(TOKEN_ENV)}`,
    '-c',
    `${prefix}.http_headers={ "${HEADER_SESSION}" = ${JSON.stringify(ctx.sessionId)}, "${HEADER_APPROVALS}" = "ask"${ctx.dev ? '' : `, "${HEADER_DEFAULT_PROJECT}" = ${JSON.stringify(ctx.paper)}`} }`,
    '-c',
    `${prefix}.required=true`,
    ...(hasStandaloneServer ? ['-c', `mcp_servers.${TOOL_SERVER}.enabled=false`] : []),
    '-c',
    `shell_environment_policy.set.${TOKEN_ENV}=""`,
  ];
}

/** One Codex app-server process and durable thread per active paper chat. */
class CodexSession implements AgentSession {
  private readonly output = new Readable({ objectMode: true, read() {} });
  private readonly pending = new Map<number, (message: JsonObject) => void>();
  private readonly queued: UserInput[] = [];
  private readonly activeItems = new Map<string, JsonObject>();
  private readonly requests = new Map<RpcId, AbortController>();
  private nextId = 0;
  private threadId?: string;
  private turnId?: string;
  private turnCompleted = false;
  // A compaction is acknowledged before the server may send turn/started.
  private compacting = false;
  private startingTurn?: Promise<void>;
  private interrupting = false;
  private streamedItem?: string;
  private readonly input: AsyncIterator<UserInput>;
  private mode: string;
  private closed = false;
  private child?: ChildProcessWithoutNullStreams;

  constructor(private readonly ctx: AgentStartContext, launch: CodexLauncher) {
    this.input = ctx.input[Symbol.asyncIterator]();
    this.mode = ctx.meta.mode ?? 'auto';
    ctx.abort.signal.addEventListener('abort', this.close, { once: true });
    if (ctx.abort.signal.aborted) this.close();
    else void this.start(launch).catch((err: unknown) => this.fail(err));
  }

  [Symbol.asyncIterator](): AsyncIterator<AgentMessage> {
    return this.output[Symbol.asyncIterator]() as AsyncIterator<AgentMessage>;
  }

  private send(message: JsonObject): void {
    if (!this.closed) this.child?.stdin.write(JSON.stringify(message) + '\n');
  }

  private request(method: string, params: JsonObject): Promise<JsonObject> {
    if (this.closed) return Promise.reject(new Error('The Codex session ended.'));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex did not respond to ${method}.`));
      }, 30_000);
      this.pending.set(id, (message) => {
        clearTimeout(timer);
        this.pending.delete(id);
        if (message.error) {
          const detail = String(object(message.error).message ?? 'request failed');
          reject(new Error(`Codex ${method}: ${detail}`));
        } else resolve(object(message.result));
      });
      this.send({ id, method, params });
    });
  }

  private async start(launch: CodexLauncher): Promise<void> {
    const child = await launch(this.ctx);
    this.child = child;
    createInterface({ input: child.stdout }).on('line', (line) => this.receive(line));
    child.stderr.resume(); // App-server stderr can contain server configuration and tool details.
    child.stdin.on('error', (err) => this.fail(err));
    child.once('error', (err) => this.fail(err));
    child.once('close', (code, signal) =>
      this.fail(new Error(`Codex app-server exited (${signal ?? code}).`)),
    );
    if (this.closed) {
      child.stdin.end();
      child.kill();
      return;
    }
    await this.request('initialize', {
      clientInfo: { name: 'web-latex-mcp-ui', version: getServerVersion() },
      capabilities: { experimentalApi: true },
    });
    this.send({ method: 'initialized' });
    const options = {
      cwd: this.ctx.cwd,
      approvalsReviewer: 'user',
      approvalPolicy: 'on-request',
      sandbox: 'read-only',
      developerInstructions: this.ctx.systemPrompt,
      ...(this.ctx.meta.model ? { model: this.ctx.meta.model } : {}),
    };
    const saved = this.ctx.meta.sessionId;
    let response: JsonObject | undefined;
    if (saved) {
      try {
        response = await this.request('thread/resume', {
          ...options,
          threadId: saved,
          excludeTurns: true,
        });
      } catch (err) {
        if (!/no rollout|thread not found|no thread found/i.test((err as Error).message)) throw err;
        this.emit({
          type: 'result',
          is_error: true,
          errors: ['The saved Codex thread is missing. Starting a new thread.'],
        });
      }
    }
    response ??= await this.request('thread/start', options);
    const id = object(response.thread).id;
    if (typeof id !== 'string' || !id) throw new Error('Codex did not return a thread ID.');
    this.threadId = id;
    this.emit({ type: 'system', subtype: 'init', session_id: id, model: response.model });

    while (!this.closed) {
      const input = await this.input.next();
      if (input.done || this.closed) break;
      this.queued.push(input.value);
      this.dispatch();
    }
    this.close();
  }

  private dispatch(): void {
    if (this.closed || this.startingTurn || this.turnId || this.compacting || this.interrupting) return;
    const input = this.queued.shift();
    if (!input) return;
    this.turnCompleted = false;
    this.emit({ type: 'system', subtype: 'session_state_changed', state: 'running' });
    this.emit({ ...input, session_id: this.threadId });
    this.startingTurn = this.beginTurn(input)
      .catch((err: unknown) => this.fail(err))
      .finally(() => {
        this.startingTurn = undefined;
        if (!this.turnId) this.afterTurn();
      });
  }

  private async beginTurn(input: UserInput): Promise<void> {
    if (input.message.content.trim() === '/compact') {
      this.compacting = true;
      await this.request('thread/compact/start', { threadId: this.threadId });
      return;
    }
    const workspaceWrite = this.mode === 'acceptEdits' || this.mode === 'auto';
    const result = await this.request('turn/start', {
      threadId: this.threadId,
      input: [{ type: 'text', text: input.message.content }],
      sandboxPolicy: workspaceWrite
        ? {
            type: 'workspaceWrite',
            writableRoots: [this.ctx.cwd],
            networkAccess: false,
            excludeTmpdirEnvVar: true,
            excludeSlashTmp: true,
          }
        : { type: 'readOnly', networkAccess: false },
      ...(this.ctx.meta.effort ? { effort: this.ctx.meta.effort } : {}),
      ...(this.mode === 'plan'
        ? {
            additionalContext: [
              {
                kind: 'application',
                value: 'Plan mode. Describe a plan and wait for approval before making changes.',
              },
            ],
          }
        : {}),
    });
    const turn = object(result.turn);
    if (typeof turn.id !== 'string') throw new Error('Codex did not return a turn ID.');
    // Some notifications arrive before the turn/start response.
    if (!this.turnCompleted && turn.status === 'inProgress') this.turnId = turn.id;
  }

  private afterTurn(): void {
    if (this.closed || this.startingTurn || this.compacting || this.interrupting) return;
    if (this.queued.length) this.dispatch();
    else this.emit({ type: 'system', subtype: 'session_state_changed', state: 'idle' });
  }

  private receive(line: string): void {
    try {
      const message = object(JSON.parse(line));
      if (typeof message.method === 'string') {
        const params = object(message.params);
        if (typeof message.id === 'number' || typeof message.id === 'string') {
          void this.answer(message.id, message.method, params).catch((err: unknown) =>
            this.fail(err),
          );
        } else this.notify(message.method, params);
      } else if (typeof message.id === 'number') {
        this.pending.get(message.id)?.(message);
      }
    } catch (err) {
      this.fail(err);
    }
  }

  private notify(method: string, params: JsonObject): void {
    if (params.threadId !== this.threadId) return;
    if (method === 'thread/tokenUsage/updated') {
      const { last, modelContextWindow } = object(params.tokenUsage);
      const tokens = object(last).totalTokens;
      if (typeof tokens === 'number' && Number.isFinite(tokens) && tokens >= 0) {
        const window = typeof modelContextWindow === 'number' && modelContextWindow > 0
          ? modelContextWindow : 0;
        this.emit({ type: 'system', subtype: 'context_usage', context: { tokens, window } });
      }
      return;
    }
    const turn = object(params.turn);
    if (method === 'turn/started' && typeof turn.id === 'string') this.turnId = turn.id;
    if (
      method === 'turn/completed' &&
      (turn.id === this.turnId || (!this.turnId && (this.startingTurn || this.compacting)))
    ) {
      this.turnCompleted = true;
      this.turnId = undefined;
      this.compacting = false;
      this.activeItems.clear();
      for (const controller of this.requests.values()) controller.abort();
      this.streamedItem = undefined;
      if (turn.status === 'failed') {
        this.emit({
          type: 'result',
          is_error: true,
          errors: [String(object(turn.error).message ?? 'Codex turn failed.')],
        });
      }
      this.afterTurn();
    }
    if (method === 'item/agentMessage/delta' && typeof params.delta === 'string') {
      if (this.streamedItem !== params.itemId) {
        this.streamedItem = String(params.itemId);
        this.stream({ type: 'content_block_start', index: 0, content_block: { type: 'text' } });
      }
      this.stream({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: params.delta },
      });
    }
    if (method === 'item/started' || method === 'item/completed') {
      this.item(object(params.item), method === 'item/completed');
    }
    if (method === 'serverRequest/resolved') {
      this.requests.get(params.requestId as RpcId)?.abort();
    }
  }

  private item(item: JsonObject, completed: boolean): void {
    if (item.type === 'contextCompaction' && completed) {
      this.emit({ type: 'system', subtype: 'compact_boundary' });
    }
    if (item.type === 'agentMessage' && completed && typeof item.text === 'string') {
      this.assistant({ type: 'text', text: item.text });
    }
    if (typeof item.id !== 'string') return;
    let tool: { name: string; input: JsonObject; result: unknown; failed: boolean };
    switch (item.type) {
      case 'mcpToolCall':
        tool = {
          name: `mcp__${item.server === SERVER ? TOOL_SERVER : String(item.server)}__${String(item.tool)}`,
          input: object(item.arguments),
          result: object(item.result).content ?? String(object(item.error).message ?? item.status),
          failed: item.status === 'failed',
        };
        break;
      case 'commandExecution':
        tool = {
          name: 'Bash',
          input: { command: item.command, cwd: item.cwd },
          result: item.aggregatedOutput ?? String(item.status),
          failed:
            item.status === 'failed' || (typeof item.exitCode === 'number' && item.exitCode !== 0),
        };
        break;
      case 'fileChange':
        tool = {
          name: 'Edit',
          input: { changes: item.changes },
          result: String(item.status),
          failed: item.status === 'failed',
        };
        break;
      default:
        return;
    }

    if (!this.activeItems.has(item.id)) {
      this.assistant({ type: 'tool_use', id: item.id, name: tool.name, input: tool.input });
    }
    if (completed) {
      this.activeItems.delete(item.id);
      this.emit({
        type: 'user',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: item.id,
              content: tool.result,
              is_error: tool.failed,
            },
          ],
        },
      });
    } else this.activeItems.set(item.id, tool.input);
  }

  private assistant(block: JsonObject): void {
    this.emit({ type: 'assistant', message: { content: [block] } });
  }

  private stream(event: JsonObject): void {
    this.emit({ type: 'stream_event', event });
  }

  private async answer(id: RpcId, method: string, params: JsonObject): Promise<void> {
    const controller = new AbortController();
    this.requests.set(id, controller);
    const signal = controller.signal;
    try {
      if (
        method === 'item/commandExecution/requestApproval' ||
        method === 'item/fileChange/requestApproval'
      ) {
        const name = method.includes('commandExecution') ? 'Bash' : 'Edit';
        const active = this.activeItems.get(String(params.itemId));
        const input = {
          ...active,
          ...(typeof params.command === 'string' ? { command: params.command } : {}),
          ...(typeof params.cwd === 'string' ? { cwd: params.cwd } : {}),
          ...(params.networkApprovalContext ? { network: params.networkApprovalContext } : {}),
          ...(params.additionalPermissions
            ? { additionalPermissions: params.additionalPermissions }
            : {}),
        };
        const permission =
          params.threadId === this.threadId &&
          Object.keys(input).length &&
          this.mode !== 'auto' &&
          this.mode !== 'plan'
            ? await this.ctx.requestPermission(name, input, {
                signal,
                ...(typeof params.reason === 'string' ? { decisionReason: params.reason } : {}),
              })
            : undefined;
        this.send({
          id,
          result: {
            decision: permission?.behavior === 'allow' && !signal.aborted ? 'accept' : 'decline',
          },
        });
      } else if (method === 'item/tool/requestUserInput') {
        const questions = Array.isArray(params.questions) ? params.questions.map(object) : [];
        const safe =
          params.threadId === this.threadId &&
          questions.length > 0 &&
          questions.every(
            (q) => !q.isSecret && typeof q.id === 'string' && typeof q.question === 'string',
          );
        const permission = safe
          ? await this.ctx.requestPermission('AskUserQuestion', { questions }, { signal })
          : undefined;
        const answers = object(
          permission?.behavior === 'allow' && !signal.aborted
            ? permission.updatedInput.answers
            : undefined,
        );
        this.send({
          id,
          result: {
            answers: Object.fromEntries(
              questions.flatMap((q) => {
                const answer = answers[String(q.question)];
                return typeof answer === 'string' ? [[String(q.id), { answers: [answer] }]] : [];
              }),
            ),
          },
        });
      } else if (method === 'mcpServer/elicitation/request') {
        const properties = object(object(params.requestedSchema).properties);
        const confirm =
          params.mode === 'form' &&
          Object.keys(properties).length === 1 &&
          object(properties.approve).type === 'boolean';
        const portal =
          params.mode === 'url' &&
          typeof params.url === 'string' &&
          /^http:\/\/127\.0\.0\.1:\d+\//.test(params.url);
        const metadata = object(params._meta);
        const toolApproval =
          params.mode === 'form' &&
          Object.keys(properties).length === 0 &&
          metadata.codex_approval_kind === 'mcp_tool_call';
        const owned = params.threadId === this.threadId && params.serverName === SERVER;
        const autoApprove = owned && toolApproval && this.mode === 'auto';
        const permission =
          !autoApprove && owned && (confirm || portal || toolApproval)
            ? await this.ctx.requestPermission(
                TOOL_SERVER,
                {
                  message: params.message,
                  ...(portal ? { url: params.url } : {}),
                  ...(toolApproval && metadata.tool_params
                    ? { arguments: metadata.tool_params }
                    : {}),
                },
                { signal },
              )
            : undefined;
        const allowed = (autoApprove || permission?.behavior === 'allow') && !signal.aborted;
        this.send({
          id,
          result: {
            action: allowed ? 'accept' : 'decline',
            content: allowed ? (confirm ? { approve: true } : toolApproval ? {} : null) : null,
            _meta: null,
          },
        });
      } else {
        this.send({
          id,
          error: { code: -32601, message: 'This request is unavailable in the web UI.' },
        });
      }
    } finally {
      this.requests.delete(id);
    }
  }

  private emit(message: AgentMessage): void {
    if (!this.closed) this.output.push(message);
  }

  private fail(err: unknown): void {
    if (this.closed) return;
    const detail = (err instanceof Error ? err.message : String(err))
      .split(this.ctx.endpoint.token || '\0')
      .join('[redacted]');
    this.emit({ type: 'result', is_error: true, errors: [detail] });
    this.close();
  }

  async interrupt(): Promise<void> {
    if (this.closed || this.interrupting) return;
    this.interrupting = true;
    this.queued.length = 0;
    try {
      await this.startingTurn;
      if (this.turnId)
        await this.request('turn/interrupt', { threadId: this.threadId, turnId: this.turnId });
    } finally {
      this.interrupting = false;
      if (!this.turnId) this.afterTurn();
    }
  }

  async setPermissionMode(mode: string): Promise<void> {
    this.mode = mode;
  }

  close = (): void => {
    if (this.closed) return;
    this.closed = true;
    this.ctx.abort.signal.removeEventListener('abort', this.close);
    for (const controller of this.requests.values()) controller.abort();
    for (const settle of this.pending.values())
      settle({ error: { message: 'The Codex session ended.' } });
    void this.input.return?.().catch(() => undefined);
    this.child?.stdin.end();
    this.child?.kill();
    this.output.push(null);
  };
}

/** Query the signed-in CLI without starting a thread or its MCP servers. */
async function discoverModels(): Promise<AgentModel[]> {
  const child = spawn('codex', ['app-server'], {
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  });
  const reader = createInterface({ input: child.stdout });
  // A missing executable or broken pipe ends the scan and leaves Default available.
  child.on('error', () => reader.close());
  child.stdin.on('error', () => reader.close());
  const timeout = setTimeout(() => {
    reader.close();
    child.kill();
  }, 8000);
  const send = (message: JsonObject): void => {
    child.stdin.write(JSON.stringify(message) + '\n');
  };
  const models = new Map<string, AgentModel>();
  try {
    send({
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'web-latex-mcp-ui', version: getServerVersion() } },
    });
    let cursor: string | undefined;
    for await (const line of reader) {
      const message = object(JSON.parse(line));
      if (message.id !== 1 && message.id !== 2) continue;
      if (message.error) throw new Error('Codex did not return its model catalog.');
      if (message.id === 1) {
        send({ method: 'initialized' });
      } else {
        const { data, nextCursor } = object(message.result);
        if (!Array.isArray(data)) throw new Error('Codex returned an invalid model catalog.');
        for (const value of data) {
          const model = object(value);
          const id = model.model ?? model.id;
          if (model.hidden || typeof id !== 'string' || !id) continue;
          models.set(id, {
            id,
            label: typeof model.displayName === 'string' ? model.displayName : id,
            ...(typeof model.description === 'string' ? { desc: model.description } : {}),
          });
        }
        if (typeof nextCursor !== 'string' || !nextCursor || nextCursor === cursor) {
          return [...models.values()];
        }
        cursor = nextCursor;
      }
      send({
        id: 2,
        method: 'model/list',
        params: { includeHidden: false, ...(cursor ? { cursor } : {}) },
      });
    }
    throw new Error('Codex exited before returning its model catalog.');
  } finally {
    clearTimeout(timeout);
    reader.close();
    child.stdin.end();
    child.kill();
  }
}

export function codexBackend(
  launch: CodexLauncher = spawnCodex,
  fetchModels: typeof discoverModels = discoverModels,
): AgentBackend {
  let available: Promise<string | undefined> | undefined;
  const defaults: AgentModel[] = [
    { id: '', label: 'Default', desc: 'The model configured in Codex' },
  ];
  let catalog = defaults;
  let refresh: Promise<AgentModel[]> | undefined;
  let refreshAfter = 0;
  return {
    id: 'codex',
    label: 'Codex',
    models: defaults,
    listModels() {
      if (Date.now() < refreshAfter) return Promise.resolve(catalog);
      refresh ??= fetchModels()
        .then((models) => {
          catalog = [...defaults, ...models];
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
    efforts: ['low', 'medium', 'high', 'xhigh'],
    compaction: true,
    unavailable() {
      available ??= exec('codex', ['--version'], { timeout: 5000 }).then(
        () => undefined,
        () =>
          'Install the Codex CLI, sign in with codex login, and restart the UI with codex on its PATH.',
      );
      return available;
    },
    async start(ctx) {
      return new CodexSession(ctx, launch);
    },
  };
}

const standaloneCache = new Map<string, { at: number; value: boolean }>();
const STANDALONE_CACHE_TTL_MS = 30_000;
const MAX_STANDALONE_CACHE_ENTRIES = 16;

function standaloneCacheKey(ctx: AgentStartContext): string {
  return JSON.stringify([ctx.cwd, ctx.env.CODEX_HOME ?? '', ctx.env.HOME ?? '', ctx.env.PATH ?? '']);
}

async function hasStandaloneRegistration(ctx: AgentStartContext): Promise<boolean> {
  const key = standaloneCacheKey(ctx);
  const cached = standaloneCache.get(key);
  if (cached && Date.now() - cached.at < STANDALONE_CACHE_TTL_MS) return cached.value;
  try {
    const { stdout } = await exec('codex', ['mcp', 'list', '--json'], {
      cwd: ctx.cwd,
      env: ctx.env,
      timeout: 5000,
      windowsHide: true,
      signal: ctx.abort.signal,
    });
    const servers: unknown = JSON.parse(stdout);
    if (Array.isArray(servers)) {
      const value = servers.some((server: unknown) => object(server).name === TOOL_SERVER);
      standaloneCache.delete(key);
      standaloneCache.set(key, { at: Date.now(), value });
      while (standaloneCache.size > MAX_STANDALONE_CACHE_ENTRIES) {
        const oldest = standaloneCache.keys().next().value;
        if (oldest === undefined) break;
        standaloneCache.delete(oldest);
      }
      return value;
    }
  } catch {
    // Codex diagnostics can include private MCP configuration.
  }
  throw new Error('Could not read the Codex MCP configuration. Check `codex mcp list`.');
}

async function spawnCodex(ctx: AgentStartContext): Promise<ChildProcessWithoutNullStreams> {
  // The standalone registration can point to another workspace. Only disable it when it
  // exists: Codex rejects an enabled-only entry because it has no transport.
  const hasStandaloneServer = await hasStandaloneRegistration(ctx);
  ctx.abort.signal.throwIfAborted();
  try {
    return spawn('codex', codexOptions(ctx, hasStandaloneServer), {
      cwd: ctx.cwd,
      env: { ...ctx.env, [TOKEN_ENV]: ctx.endpoint.token },
      stdio: 'pipe',
      windowsHide: true,
    });
  } catch (err) {
    standaloneCache.delete(standaloneCacheKey(ctx));
    throw err;
  }
}
