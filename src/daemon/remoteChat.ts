import type { SessionScope } from '../context.js';
import type { DaemonEndpoint } from '../ui/agents.js';
import { ChatManager } from '../ui/chatEngine.js';
import { ChatStore } from '../ui/chatStore.js';
import { createAgentBackends } from '../ui/agents/registry.js';
import { daemonChatDir, ensureDaemonChatDir } from './daemonFiles.js';

export interface RemoteChatOptions {
  scope: SessionScope;
  workspaceRoot: string;
  /** The assigned daemon session id, not a client-supplied name. */
  sessionId: string;
  endpoint: () => DaemonEndpoint;
  log?: (line: string) => void;
}

/**
 * Attach an assistant only to a scope whose device principal was authenticated by the remote
 * listener. The store and nested agent id are namespaced by the assigned session id; nested
 * loopback agent sessions receive no device principal and therefore cannot recursively attach one.
 *
 * This slice exposes only lazy snapshots. Agent environment and cwd fallback are explicitly closed
 * off until provider credential provisioning and send/answer lifecycle work are designed.
 */
export function attachRemoteChat(opts: RemoteChatOptions): ChatManager {
  const { scope, workspaceRoot, sessionId } = opts;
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
    // Do not silently give a future remote agent the daemon's whole environment.
    env: {},
    allowFallbackCwd: false,
    endpoint: async () => opts.endpoint(),
    paperDir: async (paper) => (await scope.ctx.projectManager.requireProjectDir(paper)).dir,
    ...(opts.log ? { log: opts.log } : {}),
  });
  scope.ctx.remoteChat = manager;
  return manager;
}
