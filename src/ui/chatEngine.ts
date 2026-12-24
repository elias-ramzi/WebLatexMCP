import { mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  clipInput,
  contextTokens,
  contextWindow,
  displayToolName,
  itemsFromMessage,
  userItem,
  type ChatItem,
} from './chatItems.js';
import { chatKey, type ChatStore } from './chatStore.js';
import { uiDir } from './uiFiles.js';
import { DEV_CHAT } from './devMode.js';
import {
  DEFAULT_AGENT,
  type AgentBackend,
  type AgentMessage,
  type AgentModel,
  type AgentSession,
  type ContextUsage,
  type DaemonEndpoint,
  type Permission,
  type PermissionContext,
  type UserInput,
} from './agents.js';
import { AGENT_BACKENDS } from './agents/registry.js';
import { DEFAULT_ANTIGRAVITY_EFFORT, DEFAULT_ANTIGRAVITY_MODEL } from './agents/antigravity.js';
import { loadSkills, type Skill } from '../lib/skills.js';
import { buildSkillMessage } from '../prompts/skills.js';

/**
 * The UI's conversations: one agent session per paper, run by an {@link AgentBackend} (see
 * `agents.ts` and `agents/registry.ts`) — Claude through the Agent SDK, Mistral through its API —
 * with the web-latex-mcp tools of the shared server. Each backend connects to the daemon's `/mcp`
 * with the daemon's bearer token and a session of its own (`ui-<hash>`), the paper as its default
 * project.
 *
 * Each paper's session is one long-lived stream in streaming-input mode: a message sent while the
 * agent works goes in at once, and the agent reads it at its next step, as in claude.ai; Esc
 * interrupts. Any call the agent would have to ask about comes to the page as a card
 * (`requestPermission`): allow, always allow (the backend's own suggested rule), or deny with a
 * word for the agent. `AskUserQuestion` and `ExitPlanMode` cards are the Claude backend's. The
 * permission mode (Manual, Accept edits, Plan, Auto) is chosen per paper and applied live.
 *
 * The session id is kept (`ChatStore`), and a new process resumes it where the backend can (the
 * Claude backend resumes the SDK session; Mistral rebuilds the conversation from the page's
 * items): after a restart of the UI, of the daemon (a new token), or a change of agent, model or
 * effort.
 */

/** The daemon an agent talks to. */
export type { DaemonEndpoint } from './agents.js';

export type ChatStatus = 'off' | 'starting' | 'idle' | 'working' | 'waiting';

/** A card the page shows until the user answers it. */
export interface PendingAsk {
  id: string;
  /** `question`: AskUserQuestion; `plan`: ExitPlanMode; `permission`: any other tool call. */
  kind: 'question' | 'plan' | 'permission';
  tool: string;
  input: Record<string, unknown>;
  /** What "always allow" would add: the backend's own suggestion, shown as rules. */
  always?: string[];
  blockedPath?: string;
  reason?: string;
}

/** The user's answer to a card. */
export interface AskAnswer {
  decision: 'allow' | 'always' | 'deny';
  /** deny: what the agent is told (why, or what to do instead). */
  message?: string;
  /** question: question text → answer. */
  answers?: Record<string, string>;
  /** plan: the permission mode to work in once the plan is approved. */
  mode?: string;
}

/** What `/api/chat` reports beside the items. */
export interface ChatSnapshot {
  status: ChatStatus;
  /** The text the agent is writing now, before its message is complete. */
  live: string;
  asks: PendingAsk[];
  busySince?: number;
  mode: string;
  model?: string;
  effort?: string;
  context?: ContextUsage;
  canCompact?: boolean;
  costUsd?: number;
  /** Messages sent during the current turn, that the agent has not taken in yet. */
  queued: Array<{ uuid: string; text: string }>;
  /** Name of the currently executing top-level tool, when known. */
  activeTool?: string;
  error?: string;
  /** The agent this paper chats through (`claude` unless chosen otherwise). */
  agent: string;
}

/** Incremental events emitted by {@link ChatManager.subscribe} for SSE streaming. */
export type ChatStreamEvent =
  | { type: 'live-delta'; delta: string }
  | { type: 'live-reset' }
  | { type: 'thinking-delta'; delta: string }
  | { type: 'items'; next: number }
  | { type: 'state'; snapshot: Omit<ChatSnapshot, 'live'> };

export type ChatStreamListener = (event: ChatStreamEvent) => void;

export const PERMISSION_MODES = ['default', 'acceptEdits', 'plan', 'auto'];

/** One entry in the UI's slash-command / skills picker. */
export interface ChatCommand {
  name: string;
  description?: string;
  argumentHint?: string;
  kind?: 'skill' | 'command';
}

/**
 * Expand a leading `/<skill-name> [extra]` message into the bundled skill's full procedure so any
 * UI agent (Claude, Gemini, Mistral, Codex) can run bundled skills without needing a local plugin
 * checkout. Returns `text` unchanged when it does not name a bundled skill.
 */
export function expandSkillInvocation(
  text: string,
  skills: readonly Skill[],
  paper?: string,
): string {
  const m = text.trim().match(/^\/([\w-]+)(?:\s+([\s\S]*))?$/);
  if (!m) return text;
  const slug = m[1];
  const skill = skills.find((s) => s.name === slug);
  if (!skill) return text;
  const base = buildSkillMessage(skill, skill.project === 'none' ? undefined : paper, 'known');
  const extra = m[2]?.trim();
  return extra ? `${base}\n\nAdditional user request:\n${extra}` : base;
}

/** A queue the agent's session reads its input from, one message at a time, as they are sent. */
export class InputQueue implements AsyncIterable<UserInput> {
  private items: UserInput[] = [];
  private waiting: ((r: IteratorResult<UserInput>) => void) | undefined;
  private closed = false;

  push(item: UserInput): void {
    if (this.closed) return;
    const w = this.waiting;
    if (w) {
      this.waiting = undefined;
      w({ value: item, done: false });
    } else this.items.push(item);
  }

  remove(uuid: string): boolean {
    const idx = this.items.findIndex((item) => item.uuid === uuid);
    if (idx < 0) return false;
    this.items.splice(idx, 1);
    return true;
  }

  edit(uuid: string, content: string): boolean {
    const item = this.items.find((x) => x.uuid === uuid);
    if (!item) return false;
    item.message.content = content;
    return true;
  }

  close(): void {
    this.closed = true;
    const w = this.waiting;
    this.waiting = undefined;
    w?.({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<UserInput> {
    return {
      next: () => {
        const item = this.items.shift();
        if (item) return Promise.resolve({ value: item, done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => {
          this.waiting = resolve;
        });
      },
      return: () => {
        this.close();
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }
}

/** The rules a permission suggestion would add, as `Tool(rule)` lines. */
export function suggestionRules(suggestions: unknown[] | undefined): string[] {
  const out: string[] = [];
  for (const s of suggestions ?? []) {
    const sug = s as {
      type?: string;
      rules?: Array<{ toolName?: string; ruleContent?: string }>;
      mode?: string;
      directories?: string[];
    };
    if (sug.type === 'addRules' || sug.type === 'replaceRules') {
      for (const r of sug.rules ?? []) {
        if (r.toolName) out.push(r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName);
      }
    } else if (sug.type === 'setMode' && sug.mode) out.push(`mode: ${sug.mode}`);
    else if (sug.type === 'addDirectories') {
      out.push(...(sug.directories ?? []).map((d) => `directory ${d}`));
    }
  }
  return out;
}

export function uiSessionId(paper: string, scope?: string): string {
  return `ui-${chatKey(scope === undefined ? paper : JSON.stringify([scope, paper])).slice(0, 16)}`;
}

/** The instructions a UI agent gets on top of its own. */
export function uiSystemPrompt(paper: string, codeDir?: string): string {
  const base =
    `You are helping the user with the LaTeX paper ${JSON.stringify(paper)}, in the WebLatexMCP ` +
    'web UI. It is the default project of your web-latex-mcp tools: leave `project` out unless ' +
    'the user names another paper. The user sees the compiled PDF beside this chat (the live ' +
    'viewer): after changing the source, compile, and the view refreshes. Do not call the ' +
    '`viewer` tool to show it: it is already open here. Call it only for a markdown `document`, ' +
    'or when the user asks for a separate browser tab. Prefer the ' +
    'web-latex-mcp tools for the paper (read_file, edit_file, compile, commit…): they keep ' +
    "parallel sessions' work apart and the viewer in step. Search and read the paper with " +
    'search_files and read_file, not a shell (grep, cat, sed): search_files takes a regex, ' +
    'case folding, a set of `paths` and `excludeComments`, which skips text the authors left in ' +
    '`%` comments. This holds in auto mode too, even where a reminder suggests the shell for ' +
    'reading and searching. The user can edit the sources in this ' +
    'UI too (the Source tab): those edits count as this session’s, so your commit carries them ' +
    'with yours. When a tool says a file changed on disk since you read it, that is usually the ' +
    'user typing: read it again, and keep what they wrote. Never commit or push unless the user ' +
    'asks.';
  if (!codeDir) return base;
  return (
    base +
    `\n\nThis paper is linked to the code and experiments repository ${JSON.stringify(codeDir)}, ` +
    'which is your current working directory. Use your local file and shell tools there to read ' +
    'code, scripts, configs, and experiment results, and keep all paper reads, searches, edits, ' +
    'compiles, and commits on the web-latex-mcp tools (leaving `project` out). Do not modify the ' +
    'linked repository unless the user asks.'
  );
}

export interface ChatManagerOptions {
  workspaceRoot: string;
  store: ChatStore;
  /** Isolated daemon scope used for nested agent session ids; absent preserves UI ids. */
  sessionNamespace?: string;
  /** Explicit environment for a future agent start; remote slices pass a restricted object. */
  env?: NodeJS.ProcessEnv;
  /** Remote scopes refuse the UI's `.ui/agent` fallback rather than running in the wrong folder. */
  allowFallbackCwd?: boolean;
  /** The daemon to connect to now (it may have been restarted, with a new token). */
  endpoint: () => Promise<DaemonEndpoint>;
  /** The paper's folder (its clone, or a local project's directory), where the agent works. */
  paperDir?: (paper: string) => Promise<string | undefined>;
  /** Optional linked code/experiments repository for this paper (overrides agent `cwd`). */
  paperCodeDir?: (paper: string) => Promise<string | undefined>;
  /**
   * Dev mode (`ui --dev`): the dev chat (`DEV_CHAT`) runs in this WebLatexMCP checkout, with these
   * instructions, in Auto mode unless the user picks another.
   */
  dev?: { repo: string; prompt: string };
  /** Test seam: the agents to offer, instead of the registry's. */
  backends?: AgentBackend[];
  /** Test seam: the bundled skills to expose in the UI picker and expand on send. */
  skills?: Skill[] | (() => Promise<Skill[]>);
  log?: (line: string) => void;
}

interface Ask extends PendingAsk {
  resolve: (p: Permission) => void;
  /** The call's input as the agent gave it (`input` is cut for the page). */
  full: Record<string, unknown>;
  suggestions?: unknown[];
}

/** One paper's agent session. */
class PaperChat {
  status: ChatStatus = 'off';
  live = '';
  liveBlock = -1;
  thinkingBlock = -1;
  activeTool: string | undefined;
  private activeToolId: string | undefined;
  private toolStarted = new Map<string, number>();
  asks: Ask[] = [];
  busySince: number | undefined;
  context: ContextUsage | undefined;
  window = 0;
  costUsd = 0;
  error: string | undefined;
  queued: Array<{ uuid: string; text: string }> = [];
  private q: AgentSession | undefined;
  private input: InputQueue | undefined;
  private abort: AbortController | undefined;
  private endpoint: DaemonEndpoint | undefined;
  private starting: Promise<void> | undefined;
  private sawStateEvents = false;
  /** Close the session once the turn ends (a new agent, model or effort, a new daemon). */
  private restartWhenIdle = false;

  constructor(
    readonly paper: string,
    private readonly mgr: ChatManager,
  ) {}

  snapshot(meta: { model?: string; effort?: string; mode?: string; agent?: string }): ChatSnapshot {
    const knownAgent = !meta.agent || this.mgr.hasAgent(meta.agent);
    const agent = knownAgent ? (meta.agent ?? this.mgr.defaultAgent()) : this.mgr.defaultAgent();
    const model =
      (knownAgent ? meta.model : undefined) ||
      (agent === 'antigravity' ? DEFAULT_ANTIGRAVITY_MODEL : undefined);
    const effort =
      (knownAgent ? meta.effort : undefined) ||
      (agent === 'antigravity' ? DEFAULT_ANTIGRAVITY_EFFORT : undefined);
    return {
      status: this.status,
      live: this.live,
      asks: this.asks.map(({ resolve: _r, full: _f, suggestions: _s, ...a }) => a),
      mode: meta.mode ?? 'auto',
      ...(this.busySince ? { busySince: this.busySince } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(this.context ? { context: this.context } : {}),
      ...(this.costUsd ? { costUsd: this.costUsd } : {}),
      queued: this.queued.map((q) => ({ uuid: q.uuid, text: q.text })),
      ...(this.activeTool ? { activeTool: this.activeTool } : {}),
      ...(this.error ? { error: this.error } : {}),
      agent,
    };
  }

  private get working(): boolean {
    return this.status === 'working' || this.status === 'waiting' || this.status === 'starting';
  }

  async send(text: string, compact = false, viaVoice = false): Promise<void> {
    const meta = await this.mgr.store.meta(this.paper);
    const backend = await this.mgr.backendFor(this.paper, meta.agent, true);
    if (compact && (!meta.sessionId || !backend.compaction)) {
      throw new ChatError('There is no conversation this agent can compact.');
    }
    const endpoint = await this.mgr.endpointNow();
    if (this.q && this.endpoint && sameEndpoint(this.endpoint, endpoint) === false) {
      // The shared server was restarted: this session's MCP connection holds a dead token.
      if (this.working) this.restartWhenIdle = true;
      else this.stop();
    }
    await this.mgr.appendItems(this.paper, [userItem(text, new Date(), viaVoice)]);
    this.error = undefined;
    const uuid = randomUUID();
    if (!this.q) {
      if (!this.starting) {
        this.starting = this.start(backend, endpoint).finally(() => {
          this.starting = undefined;
        });
      }
      await this.starting;
    }
    const agentText = compact
      ? text
      : expandSkillInvocation(
          text,
          await this.mgr.bundledSkills(),
          this.paper === DEV_CHAT ? undefined : this.paper,
        );
    if (this.working && this.status !== 'starting') this.queued.push({ uuid, text });
    this.input?.push({
      type: 'user',
      message: { role: 'user', content: agentText },
      parent_tool_use_id: null,
      session_id: '',
      uuid,
    });
    if (!this.working) {
      this.status = 'working';
      this.busySince = Date.now();
    }
    this.mgr.notifyState(this.paper);
  }

  private async start(backend: AgentBackend, endpoint: DaemonEndpoint): Promise<void> {
    let meta = await this.mgr.store.meta(this.paper);
    if (meta.agent && !this.mgr.hasAgent(meta.agent)) {
      meta = await this.mgr.store.setMeta(this.paper, {
        agent: backend.id,
        sessionId: undefined,
        model: undefined,
        effort: undefined,
      });
    }
    const dev = this.paper === DEV_CHAT ? this.mgr.dev : undefined;
    if (this.paper === DEV_CHAT && !dev) throw new ChatError('The dev chat runs in dev mode only.');
    const linkedCodeDir = dev ? undefined : await this.mgr.paperCodeDir(this.paper);
    let activeCodeDir: string | undefined;
    if (linkedCodeDir) {
      try {
        if ((await stat(linkedCodeDir)).isDirectory()) activeCodeDir = linkedCodeDir;
        else {
          await this.mgr.appendItems(this.paper, [
            {
              k: 'note',
              text: `The linked code repository (${linkedCodeDir}) is not a directory: starting in the paper folder instead.`,
              t: new Date().toISOString(),
            },
          ]);
        }
      } catch {
        await this.mgr.appendItems(this.paper, [
          {
            k: 'note',
            text: `The linked code repository (${linkedCodeDir}) could not be accessed: starting in the paper folder instead.`,
            t: new Date().toISOString(),
          },
        ]);
      }
    }
    let cwd = dev ? dev.repo : (activeCodeDir ?? (await this.mgr.paperDir(this.paper)));
    if (dev && !meta.mode) meta = await this.mgr.store.setMeta(this.paper, { mode: 'auto' });
    if (!cwd) {
      if (this.mgr.opts.allowFallbackCwd === false) {
        throw new ChatError(`No local folder is available for ${JSON.stringify(this.paper)}.`);
      }
      cwd = path.join(uiDir(this.mgr.workspaceRoot), 'agent');
      await mkdir(cwd, { recursive: true, mode: 0o700 });
    }
    // A backend keeps a conversation by folder when it can: one begun elsewhere cannot resume here.
    if (meta.sessionId && meta.cwd && meta.cwd !== cwd) {
      await this.mgr.appendItems(this.paper, [
        {
          k: 'note',
          text: dev
            ? 'The dev chat works in another folder now: a new conversation starts (this one stays above).'
            : activeCodeDir
              ? `Now working in the linked code repository (${activeCodeDir}): a new conversation starts (this one stays above).`
              : "The paper's folder changed: a new conversation starts (this one stays above).",
          t: new Date().toISOString(),
        },
      ]);
      meta = await this.mgr.store.setMeta(this.paper, { sessionId: undefined });
    }
    if (meta.cwd !== cwd) meta = await this.mgr.store.setMeta(this.paper, { cwd });
    if (this.mgr.isClosed()) throw new ChatError('This chat manager is closed.');
    this.input = new InputQueue();
    this.abort = new AbortController();
    this.endpoint = endpoint;
    this.status = 'starting';
    this.busySince = Date.now();
    this.sawStateEvents = false;
    this.mgr.notifyState(this.paper);
    const history =
      backend.compaction && meta.sessionId ? [] : (await this.mgr.store.read(this.paper)).items;
    const session = await backend.start({
      paper: this.paper,
      cwd,
      endpoint,
      meta,
      sessionId: uiSessionId(this.paper, this.mgr.opts.sessionNamespace),
      systemPrompt: dev ? dev.prompt : uiSystemPrompt(this.paper, activeCodeDir),
      ...(dev ? { dev: true } : {}),
      input: this.input,
      abort: this.abort,
      history,
      requestPermission: (toolName, input, opts) => this.permission(toolName, input, opts),
      log: (line) => this.mgr.log(`[${this.paper}] ${line.trimEnd()}`),
      env: this.mgr.opts.env ?? process.env,
    });
    this.q = session;
    void this.pump(session, backend.id);
  }

  private permission(
    toolName: string,
    input: Record<string, unknown>,
    ctx: PermissionContext,
  ): Promise<Permission> {
    return new Promise<Permission>((resolve) => {
      const id = randomUUID();
      const kind =
        toolName === 'AskUserQuestion'
          ? 'question'
          : toolName === 'ExitPlanMode'
            ? 'plan'
            : 'permission';
      const always = suggestionRules(ctx.suggestions);
      const onAbort = (): void => {
        ask.resolve({ behavior: 'deny', message: 'The request was cancelled.' });
      };
      const ask: Ask = {
        id,
        kind,
        tool: displayToolName(toolName),
        input: kind === 'permission' ? clipInput(input) : input,
        full: input,
        ...(always.length ? { always } : {}),
        ...(ctx.blockedPath ? { blockedPath: ctx.blockedPath } : {}),
        ...(ctx.decisionReason ? { reason: ctx.decisionReason } : {}),
        ...(ctx.suggestions ? { suggestions: ctx.suggestions } : {}),
        resolve: (p) => {
          if (!this.asks.includes(ask)) return;
          ctx.signal.removeEventListener('abort', onAbort);
          this.asks = this.asks.filter((a) => a !== ask);
          if (this.status === 'waiting' && this.asks.length === 0) this.status = 'working';
          this.mgr.notifyState(this.paper);
          resolve(p);
        },
      };
      this.asks.push(ask);
      this.status = 'waiting';
      this.mgr.notifyState(this.paper);
      if (ctx.signal.aborted) onAbort();
      else ctx.signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  getAskFull(id: string): Record<string, unknown> | undefined {
    return this.asks.find((x) => x.id === id)?.full;
  }

  removeQueued(uuid: string): boolean {
    const before = this.queued.length;
    this.queued = this.queued.filter((q) => q.uuid !== uuid);
    if (this.queued.length === before) return false;
    this.input?.remove(uuid);
    this.mgr.notifyState(this.paper);
    return true;
  }

  editQueued(uuid: string, text: string): boolean {
    if (!text.trim()) return false;
    const entry = this.queued.find((q) => q.uuid === uuid);
    if (!entry) return false;
    entry.text = text;
    this.input?.edit(uuid, text);
    this.mgr.notifyState(this.paper);
    return true;
  }

  /** The user's answer to a card. */
  async answer(id: string, a: AskAnswer): Promise<void> {
    const ask = this.asks.find((x) => x.id === id);
    if (!ask) throw new ChatError('That request is no longer pending.');
    if (a.decision === 'deny') {
      ask.resolve({
        behavior: 'deny',
        message:
          a.message?.trim() ||
          (ask.kind === 'question'
            ? 'The user chose not to answer these questions.'
            : ask.kind === 'plan'
              ? 'The user wants to keep planning.'
              : 'The user denied this.'),
      });
      return;
    }
    if (ask.kind === 'question') {
      ask.resolve({ behavior: 'allow', updatedInput: { ...ask.full, answers: a.answers ?? {} } });
      return;
    }
    let nextMode: string | undefined;
    if (ask.kind === 'plan') {
      nextMode = a.mode && a.mode !== 'plan' ? a.mode : 'default';
      if (!PERMISSION_MODES.includes(nextMode)) {
        throw new ChatError(`mode must be one of ${PERMISSION_MODES.join(', ')}.`);
      }
    }
    ask.resolve({
      behavior: 'allow',
      updatedInput: ask.full,
      ...(a.decision === 'always' && ask.suggestions
        ? { updatedPermissions: ask.suggestions }
        : {}),
    });
    if (ask.kind === 'plan' && nextMode) await this.setMode(nextMode);
  }

  /** Change the permission mode: kept for the paper, applied to a running session at once. */
  async setMode(mode: string): Promise<void> {
    await this.mgr.store.setMeta(this.paper, { mode });
    this.mgr.notifyState(this.paper);
    try {
      await this.q?.setPermissionMode?.(mode);
    } catch (err) {
      this.mgr.log(`[${this.paper}] could not switch to ${mode}: ${(err as Error).message}`);
    }
  }

  private denyAll(message: string, interrupt = false): void {
    for (const a of [...this.asks]) {
      a.resolve({ behavior: 'deny', message, ...(interrupt ? { interrupt } : {}) });
    }
  }

  private async pump(q: AgentSession, agent: string): Promise<void> {
    try {
      for await (const msg of q) {
        if (q !== this.q) break;
        await this.onMessage(msg, agent);
      }
    } catch (err) {
      if (q === this.q && !this.abort?.signal.aborted) {
        this.error = (err as Error).message;
        this.mgr.notifyState(this.paper);
        await this.mgr.appendItems(this.paper, [
          { k: 'note', text: `The agent stopped: ${(err as Error).message}`, t: new Date().toISOString() },
        ]);
      }
    } finally {
      if (q === this.q) {
        this.q = undefined;
        this.input = undefined;
        this.status = 'off';
        this.resetLive();
        this.thinkingBlock = -1;
        this.activeTool = undefined;
        this.activeToolId = undefined;
        this.toolStarted.clear();
        this.busySince = undefined;
        this.queued = [];
        this.denyAll('The session ended.');
        this.mgr.notifyState(this.paper);
      }
    }
  }

  private async onMessage(msg: AgentMessage, agent: string): Promise<void> {
    let stateChanged = false;
    const sid = typeof msg.session_id === 'string' ? msg.session_id : undefined;
    if (msg.type === 'system' && msg.subtype === 'init') {
      if (this.status === 'starting') {
        this.status = 'working';
        stateChanged = true;
      }
      const meta = await this.mgr.store.meta(this.paper);
      if ((meta.agent ?? this.mgr.defaultAgent()) === agent && typeof msg.model === 'string') {
        this.mgr.models.set(this.paper, msg.model);
        stateChanged = true;
      }
      if (Array.isArray(msg.slash_commands)) this.mgr.noteCommands(msg.slash_commands as string[]);
    }
    if (sid && msg.type !== 'stream_event') {
      const meta = await this.mgr.store.meta(this.paper);
      if (meta.sessionId !== sid) {
        await this.mgr.store.setMeta(this.paper, { sessionId: sid }, agent, this.mgr.defaultAgent());
        stateChanged = true;
      }
    }
    if (msg.type === 'system' && msg.subtype === 'session_state_changed') {
      this.sawStateEvents = true;
      if (msg.state === 'idle') this.turnOver();
      else if (msg.state === 'requires_action') {
        this.status = 'waiting';
        this.mgr.notifyState(this.paper);
      } else if (msg.state === 'running') {
        if (this.status !== 'waiting') this.status = 'working';
        this.busySince ??= Date.now();
        this.mgr.notifyState(this.paper);
      }
      return;
    }
    if (msg.type === 'stream_event') {
      this.onStream(msg.event as Record<string, unknown> | undefined, msg.parent_tool_use_id);
      return;
    }
    if (msg.type === 'system' && msg.subtype === 'context_usage' && msg.context) {
      this.context = msg.context;
      this.mgr.notifyState(this.paper);
      return;
    }
    if (agent === 'claude' && msg.type === 'system' && msg.subtype === 'compact_boundary') {
      // Claude reports the pre-compaction count. Wait for usage from the next model reply.
      this.context = undefined;
      stateChanged = true;
    }
    if (msg.type === 'assistant' && !msg.parent_tool_use_id) {
      this.resetLive();
      this.liveBlock = -1;
      this.thinkingBlock = -1;
      if (this.status === 'starting') {
        this.status = 'working';
        stateChanged = true;
      }
      const tokens = contextTokens(msg);
      if (tokens) {
        this.context = { tokens, window: this.window || (agent === 'claude' ? 200_000 : 0) };
        stateChanged = true;
      }
    }
    if (msg.type === 'user' && !msg.parent_tool_use_id && this.takeQueued(msg)) {
      stateChanged = true;
    }
    if (msg.type === 'result') {
      const w = contextWindow(msg);
      if (w) {
        this.window = w;
        if (this.context) this.context = { ...this.context, window: w };
      }
      if (typeof msg.total_cost_usd === 'number') this.costUsd += msg.total_cost_usd;
      const consumed = msg.user_message_uuids;
      if (Array.isArray(consumed)) {
        this.queued = this.queued.filter((q) => !consumed.includes(q.uuid));
      }
      if (!this.sawStateEvents) this.turnOver();
      this.activeTool = undefined;
      this.activeToolId = undefined;
      stateChanged = true;
    }
    const now = new Date();
    const nowMs = now.getTime();
    const msgModel =
      msg.type === 'assistant' &&
      typeof (msg.message as { model?: unknown } | undefined)?.model === 'string' &&
      (msg.message as { model: string }).model
        ? (msg.message as { model: string }).model
        : undefined;
    let itemModel = msgModel ?? this.mgr.models.get(this.paper);
    if (!itemModel && msg.type === 'assistant') {
      const meta = await this.mgr.store.meta(this.paper);
      const knownAgent = !meta.agent || this.mgr.hasAgent(meta.agent);
      itemModel =
        (knownAgent && (meta.agent ?? this.mgr.defaultAgent()) === agent ? meta.model : undefined) ||
        (agent === 'antigravity' ? DEFAULT_ANTIGRAVITY_MODEL : undefined);
    }
    const items: ChatItem[] = itemsFromMessage(msg, now, this.mgr.agentLabel(agent), {
      agent,
      ...(itemModel ? { model: itemModel } : {}),
    });
    const stamped: ChatItem[] = items.map((item) => {
      if (item.k === 'tool') {
        this.toolStarted.set(item.id, nowMs);
        if (!item.parentToolUseId) {
          this.activeTool = item.name;
          this.activeToolId = item.id;
          stateChanged = true;
        }
        return item;
      }
      if (item.k === 'result') {
        const started = this.toolStarted.get(item.id);
        if (!item.parentToolUseId && (item.id === this.activeToolId || !this.activeToolId)) {
          if (this.activeTool !== undefined) {
            this.activeTool = undefined;
            this.activeToolId = undefined;
            stateChanged = true;
          }
        }
        if (started !== undefined) {
          this.toolStarted.delete(item.id);
          return { ...item, durationMs: Math.max(0, nowMs - started) };
        }
      }
      return item;
    });
    if (stateChanged) this.mgr.notifyState(this.paper);
    await this.mgr.appendItems(this.paper, stamped);
  }

  /** A message of ours echoed back: the agent has taken it in. */
  private takeQueued(msg: Record<string, unknown>): boolean {
    const uuid = msg.uuid;
    if (typeof uuid !== 'string') return false;
    const before = this.queued.length;
    this.queued = this.queued.filter((q) => q.uuid !== uuid);
    return this.queued.length !== before;
  }

  private resetLive(): void {
    if (!this.live) return;
    this.live = '';
    this.mgr.emit(this.paper, { type: 'live-reset' });
  }

  private appendLive(delta: string): void {
    if (!delta) return;
    this.live += delta;
    this.mgr.emit(this.paper, { type: 'live-delta', delta });
  }

  private onStream(event: Record<string, unknown> | undefined, parent: unknown): void {
    if (!event || parent) return;
    if (event.type === 'message_start') {
      this.resetLive();
      this.liveBlock = -1;
      this.thinkingBlock = -1;
    } else if (event.type === 'content_block_start') {
      const block = event.content_block as { type?: string; id?: string; name?: string } | undefined;
      const idx = typeof event.index === 'number' ? event.index : -1;
      if (block?.type === 'text') {
        this.liveBlock = idx;
        this.resetLive();
      } else if (block?.type === 'thinking') {
        this.thinkingBlock = idx;
      } else if (block?.type === 'tool_use' && typeof block.name === 'string' && block.name) {
        this.activeTool = displayToolName(block.name);
        this.activeToolId = typeof block.id === 'string' ? block.id : undefined;
        this.mgr.notifyState(this.paper);
      }
    } else if (event.type === 'content_block_delta') {
      const d = event.delta as { type?: string; text?: string; thinking?: string } | undefined;
      if (d?.type === 'text_delta' && typeof d.text === 'string' && event.index === this.liveBlock) {
        this.appendLive(d.text);
      } else if (
        d?.type === 'thinking_delta' &&
        typeof d.thinking === 'string' &&
        d.thinking &&
        event.index === this.thinkingBlock
      ) {
        this.mgr.emit(this.paper, { type: 'thinking-delta', delta: d.thinking });
      }
    }
  }

  private turnOver(): void {
    this.status = this.q ? 'idle' : 'off';
    this.resetLive();
    this.thinkingBlock = -1;
    this.activeTool = undefined;
    this.activeToolId = undefined;
    this.toolStarted.clear();
    this.busySince = undefined;
    this.queued = [];
    this.mgr.notifyState(this.paper);
    if (this.restartWhenIdle) {
      this.restartWhenIdle = false;
      this.stop();
    }
  }

  async interrupt(): Promise<void> {
    this.denyAll('Interrupted by the user.', true);
    if (!this.q || !this.working) return;
    await this.mgr.appendItems(this.paper, [
      { k: 'note', text: 'Interrupted', t: new Date().toISOString() },
    ]);
    try {
      await this.q.interrupt();
    } catch (err) {
      this.mgr.log(`[${this.paper}] interrupt failed: ${(err as Error).message}`);
      this.stop();
    }
  }

  /** Apply a new model or effort: now when idle, else after the turn (the next query resumes). */
  settingsChanged(): void {
    this.context = undefined;
    this.window = 0;
    this.mgr.notifyState(this.paper);
    if (!this.q) return;
    if (this.working) this.restartWhenIdle = true;
    else this.stop();
  }

  /** End this session; the conversation stays and resumes on the next message. */
  stop(): void {
    const q = this.q;
    this.q = undefined;
    this.input?.close();
    this.input = undefined;
    this.abort?.abort();
    this.abort = undefined;
    try {
      q?.close?.();
    } catch {
      // already gone
    }
    this.status = 'off';
    this.resetLive();
    this.thinkingBlock = -1;
    this.activeTool = undefined;
    this.activeToolId = undefined;
    this.toolStarted.clear();
    this.context = undefined;
    this.window = 0;
    this.busySince = undefined;
    this.queued = [];
    this.denyAll('The session ended.');
    this.mgr.notifyState(this.paper);
  }

  async commands(): Promise<Array<{ name: string; description?: string; argumentHint?: string }>> {
    if (!this.q?.supportedCommands) return [];
    return this.q.supportedCommands();
  }
}

/** A chat request the manager cannot do as asked (400). */
export class ChatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChatError';
  }
}

function sameEndpoint(a: DaemonEndpoint, b: DaemonEndpoint): boolean {
  return a.url === b.url && a.token === b.token;
}

/** The effort levels an agent understands, as far as `settings` validates them. */
export function agentEfforts(backend: AgentBackend | undefined): string[] {
  return backend?.efforts ?? [];
}

export interface AgentState {
  ok: boolean;
  label: string;
  models: AgentModel[];
  efforts?: string[];
  error?: string;
}

export class ChatManager {
  readonly workspaceRoot: string;
  readonly store: ChatStore;
  readonly models = new Map<string, string>();
  private readonly chats = new Map<string, PaperChat>();
  private readonly subscribers = new Map<string, Set<ChatStreamListener>>();
  private readonly stateScheduled = new Set<string>();
  private readonly stateInflight = new Set<string>();
  private readonly stateDirty = new Set<string>();
  private readonly backends: Map<string, AgentBackend>;
  readonly opts: ChatManagerOptions;
  private knownCommands: string[] = [];
  private skillsPromise: Promise<Skill[]> | undefined;
  private closed = false;
  private agentsCache: { at: number; value: Record<string, AgentState> } | undefined;
  private agentsInflight: Promise<Record<string, AgentState>> | undefined;
  private agentsGen = 0;
  private agentsCacheGen = 0;

  constructor(opts: ChatManagerOptions) {
    this.opts = opts;
    this.workspaceRoot = opts.workspaceRoot;
    this.store = opts.store;
    this.backends = new Map((opts.backends ?? AGENT_BACKENDS).map((b) => [b.id, b]));
  }

  hasAgent(id: string): boolean {
    return this.backends.has(id);
  }

  log(line: string): void {
    (this.opts.log ?? ((l: string) => console.error(`[web-latex-mcp ui] ${l}`)))(line);
  }

  /** The display label of an agent id, for notes the page shows. */
  agentLabel(id: string): string {
    return this.backends.get(id)?.label ?? id;
  }

  /** The default agent for papers without an explicit choice (`DEFAULT_AGENT` when registered). */
  defaultAgent(): string {
    if (this.backends.has(DEFAULT_AGENT)) return DEFAULT_AGENT;
    return this.backends.keys().next().value ?? DEFAULT_AGENT;
  }

  /** The backend a paper chats through, checked it can run now. */
  async backendFor(paper: string, agent?: string, fallbackUnknown = false): Promise<AgentBackend> {
    const rawId = agent ?? this.defaultAgent();
    const id = fallbackUnknown && !this.backends.has(rawId) ? this.defaultAgent() : rawId;
    const b = this.backends.get(id);
    if (!b) {
      throw new ChatError(
        `Unknown agent ${JSON.stringify(id)}; known: ${[...this.backends.keys()].join(', ')}.`,
      );
    }
    if (paper === DEV_CHAT && !this.opts.dev) {
      throw new ChatError('The dev chat runs in dev mode only.');
    }
    const error = await b.unavailable().catch((err: unknown) => (err as Error).message);
    if (error) throw new ChatError(error);
    return b;
  }

  /** Every agent the page can offer, with why one cannot run when it cannot. */
  async agentsState(fresh = false): Promise<Record<string, AgentState>> {
    const AGENTS_STATE_TTL_MS = 30_000;
    if (!fresh && this.agentsCache && Date.now() - this.agentsCache.at < AGENTS_STATE_TTL_MS) {
      return this.agentsCache.value;
    }
    if (!fresh && this.agentsInflight) return this.agentsInflight;
    const gen = ++this.agentsGen;
    const run = (async () => {
      let degraded = false;
      const entries = await Promise.all(
        [...this.backends.values()].map(async (b) => {
          const error = await b.unavailable().catch((err: unknown) => (err as Error).message);
          if (error) degraded = true;
          const models =
            !error && b.listModels
              ? await b.listModels().catch(() => {
                  degraded = true;
                  return b.models;
                })
              : b.models;
          return [
            b.id,
            {
              ok: !error,
              label: b.label,
              models,
              ...(b.efforts ? { efforts: b.efforts } : {}),
              ...(error ? { error } : {}),
            },
          ] as const;
        }),
      );
      const value = Object.fromEntries(entries);
      if (gen >= this.agentsCacheGen && !degraded) {
        this.agentsCacheGen = gen;
        this.agentsCache = { at: Date.now(), value };
      }
      return value;
    })().finally(() => {
      if (this.agentsInflight === run) this.agentsInflight = undefined;
    });
    this.agentsInflight = run;
    return run;
  }

  endpointNow(): Promise<DaemonEndpoint> {
    return this.opts.endpoint();
  }

  async paperDir(paper: string): Promise<string | undefined> {
    try {
      return (await this.opts.paperDir?.(paper)) ?? undefined;
    } catch {
      return undefined;
    }
  }

  async paperCodeDir(paper: string): Promise<string | undefined> {
    try {
      return (await this.opts.paperCodeDir?.(paper)) ?? undefined;
    } catch {
      return undefined;
    }
  }

  /** Restart a paper's agent session when its linked code repo changes (once idle if working). */
  codeDirChanged(paper: string): void {
    this.chats.get(paper)?.settingsChanged();
  }

  private chat(paper: string): PaperChat {
    let c = this.chats.get(paper);
    if (!c) {
      c = new PaperChat(paper, this);
      this.chats.set(paper, c);
    }
    return c;
  }

  /** Subscribe to incremental events for a paper's chat stream. Returns an unsubscribe function. */
  subscribe(paper: string, listener: ChatStreamListener): () => void {
    let set = this.subscribers.get(paper);
    if (!set) {
      set = new Set();
      this.subscribers.set(paper, set);
    }
    set.add(listener);
    return () => {
      const cur = this.subscribers.get(paper);
      if (!cur) return;
      cur.delete(listener);
      if (cur.size === 0) this.subscribers.delete(paper);
    };
  }

  /** The paper's current streaming live text buffer (read synchronously). */
  live(paper: string): string {
    return this.chats.get(paper)?.live ?? '';
  }

  emit(paper: string, event: ChatStreamEvent): void {
    const subs = this.subscribers.get(paper);
    if (!subs || subs.size === 0) return;
    for (const listener of [...subs]) {
      try {
        listener(event);
      } catch (err) {
        this.log(`[${paper}] stream listener error: ${(err as Error).message}`);
      }
    }
  }

  notifyState(paper: string): void {
    const subs = this.subscribers.get(paper);
    if (!subs || subs.size === 0) return;
    if (this.stateInflight.has(paper)) {
      this.stateDirty.add(paper);
      return;
    }
    if (this.stateScheduled.has(paper)) return;
    this.stateScheduled.add(paper);
    queueMicrotask(() => {
      this.stateScheduled.delete(paper);
      void this.flushState(paper);
    });
  }

  private async flushState(paper: string): Promise<void> {
    if (this.stateInflight.has(paper)) {
      this.stateDirty.add(paper);
      return;
    }
    this.stateInflight.add(paper);
    try {
      do {
        this.stateDirty.delete(paper);
        const subs = this.subscribers.get(paper);
        if (!subs || subs.size === 0) return;
        const { live: _live, ...snapshot } = await this.snapshot(paper);
        this.emit(paper, { type: 'state', snapshot });
      } while (this.stateDirty.has(paper));
    } catch (err) {
      this.log(`[${paper}] state broadcast error: ${(err as Error).message}`);
    } finally {
      this.stateInflight.delete(paper);
      this.stateDirty.delete(paper);
    }
  }

  async appendItems(paper: string, items: readonly ChatItem[]): Promise<void> {
    if (items.length === 0) return;
    await this.store.append(paper, items);
    const subs = this.subscribers.get(paper);
    if (!subs || subs.size === 0) return;
    const next = await this.store.count(paper);
    this.emit(paper, { type: 'items', next });
  }

  status(paper: string): ChatStatus {
    return this.chats.get(paper)?.status ?? 'off';
  }

  get dev(): { repo: string; prompt: string } | undefined {
    return this.opts.dev;
  }

  /** Whether any session is in a turn (starting, working, or waiting on the user). */
  active(): boolean {
    for (const c of this.chats.values()) {
      if (c.status === 'starting' || c.status === 'working' || c.status === 'waiting') return true;
    }
    return false;
  }

  async snapshot(paper: string): Promise<ChatSnapshot> {
    const meta = await this.store.meta(paper);
    const model = meta.model ?? this.models.get(paper);
    const snapshot = this.chat(paper).snapshot({
      ...(model ? { model } : {}),
      ...(meta.effort ? { effort: meta.effort } : {}),
      ...(meta.mode ? { mode: meta.mode } : { mode: 'auto' }),
      ...(meta.agent ? { agent: meta.agent } : {}),
    });
    if (meta.sessionId && this.backends.get(snapshot.agent)?.compaction) snapshot.canCompact = true;
    return snapshot;
  }

  isClosed(): boolean {
    return this.closed;
  }

  async send(paper: string, text: string, viaVoice = false): Promise<void> {
    if (this.closed) throw new ChatError('This chat manager is closed.');
    if (!text.trim()) throw new ChatError('The message is empty.');
    if (text.length > 100_000) throw new ChatError('The message is longer than 100000 characters.');
    if (paper === DEV_CHAT && !this.opts.dev) {
      throw new ChatError('The dev chat runs in dev mode only.');
    }
    await this.chat(paper).send(text, false, viaVoice);
  }

  async compact(paper: string): Promise<void> {
    if (this.closed) throw new ChatError('This chat manager is closed.');
    await this.chat(paper).send('/compact', true);
  }

  async interrupt(paper: string): Promise<void> {
    await this.chats.get(paper)?.interrupt();
  }

  getAskFull(paper: string, id: string): Record<string, unknown> | undefined {
    return this.chats.get(paper)?.getAskFull(id);
  }

  removeQueued(paper: string, uuid: string): boolean {
    return this.chats.get(paper)?.removeQueued(uuid) ?? false;
  }

  editQueued(paper: string, uuid: string, text: string): boolean {
    return this.chats.get(paper)?.editQueued(uuid, text) ?? false;
  }

  async answer(paper: string, id: string, a: AskAnswer): Promise<void> {
    const c = this.chats.get(paper);
    if (!c) throw new ChatError('That request is no longer pending.');
    await c.answer(id, a);
  }

  async setMode(paper: string, mode: string): Promise<void> {
    if (!PERMISSION_MODES.includes(mode)) {
      throw new ChatError(`mode must be one of ${PERMISSION_MODES.join(', ')}.`);
    }
    await this.chat(paper).setMode(mode);
  }

  /** Choose the agent a paper chats through: kept for the paper, applied at once (the next
   *  message starts a session of the new one; another agent's session id is not resumable). */
  async setAgent(paper: string, agent: string): Promise<void> {
    const b = await this.backendFor(paper, agent);
    const meta = await this.store.meta(paper);
    if ((meta.agent ?? this.defaultAgent()) === b.id) return;
    await this.store.setMeta(paper, {
      agent: b.id,
      sessionId: undefined,
      model: undefined,
      effort: undefined,
    });
    this.models.delete(paper);
    this.chats.get(paper)?.settingsChanged();
    this.notifyState(paper);
  }

  async settings(paper: string, patch: { model?: string; effort?: string }): Promise<void> {
    const meta = await this.store.meta(paper);
    const activeAgent =
      meta.agent && this.backends.has(meta.agent) ? meta.agent : this.defaultAgent();
    const efforts = agentEfforts(this.backends.get(activeAgent));
    if (patch.effort !== undefined && patch.effort !== '' && !efforts.includes(patch.effort)) {
      throw new ChatError(
        efforts.length ? `effort must be one of ${efforts.join(', ')}.` : 'This agent has no effort levels.',
      );
    }
    if (patch.model !== undefined && !/^[\w.[\]:-]{0,100}$/.test(patch.model)) {
      throw new ChatError('That is not a model name.');
    }
    await this.store.setMeta(paper, patch);
    if (patch.model !== undefined) this.models.delete(paper);
    this.chats.get(paper)?.settingsChanged();
    this.notifyState(paper);
  }

  /** A new conversation: the current one is set aside, its session stopped. */
  async reset(paper: string): Promise<void> {
    this.chats.get(paper)?.stop();
    await this.store.reset(paper);
    this.emit(paper, { type: 'items', next: 0 });
    this.notifyState(paper);
  }

  noteCommands(names: string[]): void {
    this.knownCommands = names.filter((n) => typeof n === 'string');
  }

  /** Bundled skills loaded once and cached for the UI's picker and slash expansion. */
  bundledSkills(): Promise<Skill[]> {
    if (!this.skillsPromise) {
      const src = this.opts.skills;
      this.skillsPromise = Array.isArray(src)
        ? Promise.resolve(src)
        : (src ? src() : loadSkills()).catch(() => []);
    }
    return this.skillsPromise;
  }

  /**
   * The slash commands for the UI picker: always starts with the bundled skills (so every agent
   * and fresh chat has them immediately), followed by any live agent commands not already listed.
   */
  async commands(): Promise<ChatCommand[]> {
    const skills = await this.bundledSkills();
    const out: ChatCommand[] = skills.map((s) => ({
      name: s.name,
      description: s.description,
      kind: 'skill',
    }));
    const skillNames = new Set(skills.map((s) => s.name));
    const seen = new Set(skillNames);

    let live: Array<{ name: string; description?: string; argumentHint?: string }> = [];
    for (const c of this.chats.values()) {
      try {
        const list = await c.commands();
        if (list.length) {
          live = list;
          break;
        }
      } catch {
        // that session ended meanwhile
      }
    }
    if (!live.length) live = this.knownCommands.map((name) => ({ name }));

    for (const c of live) {
      const bare = c.name.startsWith('web-latex-mcp:')
        ? c.name.slice('web-latex-mcp:'.length)
        : c.name;
      if (skillNames.has(c.name) || skillNames.has(bare) || seen.has(c.name)) continue;
      seen.add(c.name);
      out.push({ ...c, kind: 'command' });
    }
    return out;
  }

  /** Close an owned scope. Snapshot-only managers have no pumps to await yet. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.stopAll();
  }

  stopAll(): void {
    for (const c of this.chats.values()) c.stop();
  }
}
