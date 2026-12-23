import type { ChatItem, SdkMessageLike } from './chatItems.js';

/**
 * The UI chat's agent abstraction (docs/ui.md): a paper's conversation is run by an
 * {@link AgentBackend} — Claude through the Agent SDK, Mistral through its API, Codex
 * through its app-server, or Gemini through Google's Gemini API — behind one interface. The chat engine, the store and the permission
 * cards speak to the backend, never to a provider, so offering another agent is one new file in
 * `agents/` plus one entry in `agents/registry.ts`.
 *
 * A backend's `start()` returns an {@link AgentSession}: an async iterable of messages in the
 * shape the Agent SDK yields (see `chatItems.ts`), so the page renders any agent the same way, plus
 * the controls a running conversation needs. A user message the agent takes in is echoed back as a
 * `user` message carrying its `uuid`, as the SDK does, so the page can drop it from its queue.
 */

/** The daemon an agent's web-latex-mcp tools come from. */
export interface DaemonEndpoint {
  url: string;
  token: string;
}

/** Context used in the latest model request and the window size (0 when unreported). */
export interface ContextUsage {
  tokens: number;
  window: number;
}

/** A message from the agent, in the Agent SDK's shape (see `chatItems.ts`). */
export type AgentMessage = Omit<SdkMessageLike, 'message'> &
  Record<string, unknown> & { message?: Record<string, unknown>; context?: ContextUsage };

/** What `start()` returns: the conversation's message stream and its controls. */
export interface AgentSession extends AsyncIterable<AgentMessage> {
  interrupt(): Promise<void>;
  setPermissionMode?(mode: string): Promise<void>;
  supportedCommands?(): Promise<Array<{ name: string; description?: string; argumentHint?: string }>>;
  close?(): void;
}

/** A message the user sent while the agent was working. */
export interface UserInput {
  type: 'user';
  message: { role: 'user'; content: string };
  parent_tool_use_id: null;
  session_id: string;
  uuid?: string;
}

export type Permission =
  | { behavior: 'allow'; updatedInput: Record<string, unknown>; updatedPermissions?: unknown[] }
  | { behavior: 'deny'; message: string; interrupt?: boolean };

/** What a permission request is told beside the call, as far as the cards use it. */
export interface PermissionContext {
  signal: AbortSignal;
  suggestions?: unknown[];
  blockedPath?: string;
  decisionReason?: string;
}

/** Everything a backend needs to run one paper's conversation. */
export interface AgentStartContext {
  paper: string;
  /** The folder the agent works in (the paper's clone, or the dev checkout). */
  cwd: string;
  /** The daemon the web-latex-mcp tools come from. */
  endpoint: DaemonEndpoint;
  /** The paper's stored settings. */
  meta: { mode?: string; model?: string; effort?: string; sessionId?: string };
  /** The daemon session id this chat uses (its header, and the store's key to resume). */
  sessionId: string;
  /** The instructions on top of the agent's own (the dev chat's brief, or the paper's). */
  systemPrompt: string;
  /** The dev chat: run in the checkout, with no default project. */
  dev?: boolean;
  /** Messages sent while the agent works, read in as the agent can take them. */
  input: AsyncIterable<UserInput>;
  /** Aborted when the session ends (`stop`); `interrupt()` is the session's own. */
  abort: AbortController;
  /** The conversation so far, as the page shows it: to rebuild an agent that has no resume. */
  history?: ChatItem[];
  /** Ask the user before a call the agent wants to make (a card on the page). */
  requestPermission(
    toolName: string,
    input: Record<string, unknown>,
    ctx: PermissionContext,
  ): Promise<Permission>;
  log(line: string): void;
  /** The UI process's environment (credentials are read from it, never sent in a call). */
  env: NodeJS.ProcessEnv;
}

/** A model the page offers for an agent (`''` is the account's default). */
export interface AgentModel {
  id: string;
  label: string;
  desc?: string;
}

/** One kind of agent the UI can chat through. */
export interface AgentBackend {
  id: string;
  label: string;
  /** The models the page offers for this agent. */
  models: AgentModel[];
  listModels?(): Promise<AgentModel[]>;
  /** The effort levels this agent understands, if any. */
  efforts?: string[];
  /** Whether this backend handles the /compact command. */
  compaction?: boolean;
  /** Why this agent cannot run now, or undefined when it can. */
  unavailable(): Promise<string | undefined>;
  start(ctx: AgentStartContext): Promise<AgentSession>;
}

/** The agent a paper chats through when none was chosen. */
export const DEFAULT_AGENT = 'antigravity';
