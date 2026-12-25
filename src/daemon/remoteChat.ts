import type { SessionScope } from '../context.js';
import type { DaemonEndpoint } from '../ui/agents.js';
import { ChatManager } from '../ui/chatEngine.js';
import { ChatStore } from '../ui/chatStore.js';
import { createAgentBackends } from '../ui/agents/registry.js';
import { buildRemoteAgentEnv } from '../lib/remoteEnv.js';
import { daemonChatDir, ensureDaemonChatDir } from './daemonFiles.js';

export interface RemoteChatOptions {
  scope: SessionScope;
  workspaceRoot: string;
  /** The assigned daemon session id, not a client-supplied name. */
  sessionId: string;
  endpoint: () => DaemonEndpoint;
  /** Enable full v2 direct-MCP mode with scrubbed agent environment and app tools. */
  full?: boolean;
  log?: (line: string) => void;
}

/**
 * Attach an assistant only to a scope whose device principal was authenticated by the remote
 * listener. The store and nested agent id are namespaced by the assigned session id; nested
 * loopback agent sessions receive no device principal and therefore cannot recursively attach one.
 *
 * When `full` is omitted/false, this exposes only lazy snapshots with an empty agent environment.
 * When `full` is true, it supplies a scrubbed host environment (`buildRemoteAgentEnv`) and marks
 * the scope `remoteFull` so the full direct-MCP app tools are registered.
 */
export function attachRemoteChat(opts: RemoteChatOptions): ChatManager {
  const { scope, workspaceRoot, sessionId, full = false } = opts;
  const store = new ChatStore(workspaceRoot, {
    namespace: sessionId,
    directory: daemonChatDir(workspaceRoot),
    ensureDir: () => ensureDaemonChatDir(workspaceRoot),
  });
  const manager = new ChatManager({
    workspaceRoot,
    store,
    sessionNamespace: sessionId,
    // Availability/model caches belong to this isolated scope, not the legacy UI's shared registry.
    backends: createAgentBackends(),
    // In preview mode keep the env empty; in full mode pass only the explicit allowlist.
    env: full ? buildRemoteAgentEnv(process.env) : {},
    allowFallbackCwd: false,
    endpoint: async () => opts.endpoint(),
    paperDir: async (paper) => (await scope.ctx.projectManager.requireProjectDir(paper)).dir,
    ...(opts.log ? { log: opts.log } : {}),
  });
  scope.ctx.remoteChat = manager;
  if (full) scope.ctx.remoteFull = true;
  return manager;
}
