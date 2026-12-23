import type { AgentBackend } from '../agents.js';
import { antigravityBackend } from './antigravity.js';
import { claudeBackend } from './claude.js';
import { codexBackend } from './codex.js';
import { mistralBackend } from './mistral.js';

/**
 * Every coding agent the web UI can chat through, in the page's menu order. All four drive real
 * local coding agent CLIs/SDKs (Antigravity, Claude Code, Mistral Vibe, and Codex) directly on
 * the user's account — no direct chat REST API keys are used by the UI's chat agents.
 */
export function createAgentBackends(): AgentBackend[] {
  return [antigravityBackend(), claudeBackend(), mistralBackend(), codexBackend()];
}

export const AGENT_BACKENDS: AgentBackend[] = createAgentBackends();
