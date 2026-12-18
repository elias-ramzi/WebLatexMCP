import { getServerVersion } from '../../lib/version.js';
import {
  HEADER_APPROVALS,
  HEADER_DEFAULT_PROJECT,
  HEADER_SESSION,
} from '../../daemon/sessionHeaders.js';
import type {
  AgentBackend,
  AgentModel,
  AgentSession,
  AgentStartContext,
  Permission,
  PermissionContext,
  UserInput,
} from '../agents.js';
import { pluginDir } from '../uiFiles.js';

/**
 * The Claude backend: one paper's conversation is one long-lived `query()` of the Agent SDK
 * (`@anthropic-ai/claude-agent-sdk`, an **optional** dependency, loaded on first use — the MCP
 * server never imports it), in streaming-input mode, connected to the daemon's `/mcp` with the
 * daemon's bearer token and a session of its own.
 *
 * It is a whole Claude Code: its own tools (Bash, Read, Edit, web search…), the user's settings,
 * CLAUDE.md files and hooks, run in the paper's folder. The web-latex-mcp tools are allowed
 * outright (they keep to the server's sandbox); any other call Claude Code would ask about comes
 * to the page as a card (`canUseTool`, here `ctx.requestPermission`).
 */

export const SERVER_NAME = 'web-latex-mcp';
/** The variable a UI Claude reads the daemon's token from (see the MCP config's header). */
export const TOKEN_VAR = 'WEB_LATEX_MCP_UI_DAEMON_TOKEN';

/** What `query()` returns, as far as the session uses it. */
export interface QueryLike extends AsyncIterable<Record<string, unknown>> {
  interrupt(): Promise<unknown>;
  setPermissionMode?(mode: string): Promise<void>;
  supportedCommands?(): Promise<Array<{ name: string; description?: string; argumentHint?: string }>>;
  close?(): void;
}

export interface StartArgs {
  prompt: AsyncIterable<UserInput>;
  options: Record<string, unknown> & {
    canUseTool: (
      toolName: string,
      input: Record<string, unknown>,
      opts: PermissionContext,
    ) => Promise<Permission>;
  };
}

export type StartQuery = (args: StartArgs) => QueryLike;

export const CLAUDE_MODELS: AgentModel[] = [
  { id: '', label: 'Default', desc: "The account's default model" },
  { id: 'fable', label: 'Fable' },
  { id: 'opus', label: 'Opus' },
  { id: 'sonnet', label: 'Sonnet' },
  { id: 'haiku', label: 'Haiku' },
];

export const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

/** Load the Agent SDK's `query`, or say why it cannot be used. */
export async function loadSdkQuery(): Promise<{ query?: StartQuery; error?: string }> {
  // A variable specifier: TypeScript does not resolve it, so this builds without the package.
  const spec = '@anthropic-ai/claude-agent-sdk';
  try {
    const mod = (await import(spec)) as { query?: StartQuery };
    if (typeof mod.query !== 'function') return { error: `${spec} has no query() export` };
    return { query: mod.query };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return {
      error:
        code === 'ERR_MODULE_NOT_FOUND'
          ? `${spec} is not installed. Install it next to web-latex-mcp (npm install ${spec}), ` +
            'then restart the UI.'
          : `${spec} could not be loaded: ${(err as Error).message}`,
    };
  }
}

export interface ClaudeBackendDeps {
  /** Test seam: the SDK's `query`, or why there is none. */
  loadQuery?: () => Promise<{ query?: StartQuery; error?: string }>;
}

/** The Claude backend: `id: 'claude'`, the default agent. */
export function claudeBackend(deps: ClaudeBackendDeps = {}): AgentBackend {
  let sdk: Promise<{ query?: StartQuery; error?: string }> | undefined;
  const sdkState = (): Promise<{ query?: StartQuery; error?: string }> => {
    sdk ??= (deps.loadQuery ?? loadSdkQuery)();
    return sdk;
  };
  return {
    id: 'claude',
    label: 'Claude',
    models: CLAUDE_MODELS,
    efforts: CLAUDE_EFFORTS,
    compaction: true,
    unavailable: async () => (await sdkState()).error,
    async start(ctx: AgentStartContext): Promise<AgentSession> {
      const s = await sdkState();
      if (!s.query) throw new Error(s.error ?? 'The Agent SDK is not available.');
      const plugin = pluginDir();
      const options = {
        cwd: ctx.cwd,
        abortController: ctx.abort,
        mcpServers: {
          [SERVER_NAME]: {
            type: 'http',
            url: ctx.endpoint.url,
            headers: {
              // Expanded by Claude Code from its environment: the SDK passes this config on the
              // command line, which any local user can read; the environment is the owner's alone.
              authorization: `Bearer \${${TOKEN_VAR}}`,
              [HEADER_SESSION]: ctx.sessionId,
              ...(ctx.dev ? {} : { [HEADER_DEFAULT_PROJECT]: ctx.paper }),
              // A Claude run through the Agent SDK answers no elicitation form (it declines them
              // unseen), so a guarded change relies on the confirmation flag here, which the page's
              // own permission cards already put in front of the user (src/lib/approvals.ts).
              [HEADER_APPROVALS]: 'flag',
            },
            alwaysLoad: true,
          },
        },
        allowedTools: [`mcp__${SERVER_NAME}__*`],
        permissionMode: ctx.meta.mode ?? 'default',
        settingSources: ['user', 'project', 'local'],
        includePartialMessages: true,
        ...(plugin ? { plugins: [{ type: 'local', path: plugin, skipMcpDiscovery: true }] } : {}),
        ...(ctx.meta.sessionId ? { resume: ctx.meta.sessionId } : {}),
        ...(ctx.meta.model ? { model: ctx.meta.model } : {}),
        ...(ctx.meta.effort ? { effort: ctx.meta.effort } : {}),
        systemPrompt: {
          type: 'preset',
          preset: 'claude_code',
          append: ctx.systemPrompt,
        },
        env: {
          ...ctx.env,
          [TOKEN_VAR]: ctx.endpoint.token,
          CLAUDE_AGENT_SDK_CLIENT_APP: `web-latex-mcp-ui/${getServerVersion()}`,
        },
        stderr: (line: string) => ctx.log(line),
        canUseTool: (toolName: string, input: Record<string, unknown>, opts: PermissionContext) =>
          ctx.requestPermission(toolName, input, opts),
      };
      return s.query({ prompt: ctx.input, options }) as unknown as AgentSession;
    },
  };
}
