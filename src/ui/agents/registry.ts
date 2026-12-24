import type { AgentBackend } from '../agents.js';
import { antigravityBackend } from './antigravity.js';
import { claudeBackend } from './claude.js';
import { codexBackend } from './codex.js';
import { mistralBackend } from './mistral.js';

/**
 * Every coding agent the web UI can chat through, in the page's menu order. All four drive real
 * local coding agent CLIs/SDKs (Antigravity, Claude Code, Mistral Vibe, and Codex) directly on
 * the user's account — no direct chat REST API keys are used by the UI's chat agents.
 *
 * Backends keep availability/model caches in closures. A manager that can be owned by an isolated
 * daemon scope therefore asks for a fresh set rather than sharing the compatibility constant.
 */
export function createAgentBackends(): AgentBackend[] {
  return [antigravityBackend(), claudeBackend(), mistralBackend(), codexBackend()];
}

/** The UI's default registry, retained for callers that explicitly want the shared list. */
export const AGENT_BACKENDS: AgentBackend[] = createAgentBackends();
