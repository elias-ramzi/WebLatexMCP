import type { AgentBackend } from '../agents.js';
import type { ApiKeyStore } from '../apiKeyStore.js';
import { antigravityBackend } from './antigravity.js';
import { claudeBackend } from './claude.js';
import { codexBackend } from './codex.js';
import { geminiBackend } from './gemini.js';
import { mistralBackend } from './mistral.js';

/**
 * Build the UI's agent backends in menu order. When `apiKeys` is supplied, only the in-process
 * API-backed agents (Mistral and Gemini) receive a private getter for their own key — Antigravity,
 * Claude, and Codex subprocesses never receive vault secrets.
 */
export function createAgentBackends(opts: { apiKeys?: ApiKeyStore } = {}): AgentBackend[] {
  const keys = opts.apiKeys;
  return [
    antigravityBackend(),
    claudeBackend(),
    geminiBackend(keys ? { resolveKey: () => keys.get('gemini') } : {}),
    mistralBackend(keys ? { resolveKey: () => keys.get('mistral') } : {}),
    codexBackend(),
  ];
}

/**
 * Every agent the UI can chat through, in the page's menu order. Offering another one is a new
 * file in this folder plus one entry here: the chat engine, the store and the page speak to
 * `AgentBackend` (`../agents.ts`), never to a provider.
 */
export const AGENT_BACKENDS: AgentBackend[] = createAgentBackends();
