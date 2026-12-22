import type { AgentBackend } from '../agents.js';
import { claudeBackend } from './claude.js';
import { codexBackend } from './codex.js';
import { geminiBackend } from './gemini.js';
import { mistralBackend } from './mistral.js';

/**
 * Every agent the UI can chat through, in the page's menu order. Offering another one is a new
 * file in this folder plus one entry here: the chat engine, the store and the page speak to
 * `AgentBackend` (`../agents.ts`), never to a provider.
 *
 * Backends keep availability/model caches in closures. A manager that can be owned by an isolated
 * daemon scope therefore asks for a fresh set rather than sharing the compatibility constant.
 */
export function createAgentBackends(): AgentBackend[] {
  return [claudeBackend(), mistralBackend(), codexBackend(), geminiBackend()];
}

/** The UI's default registry, retained for callers that explicitly want the shared list. */
export const AGENT_BACKENDS: AgentBackend[] = createAgentBackends();
