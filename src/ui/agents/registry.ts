import type { AgentBackend } from '../agents.js';
import { claudeBackend } from './claude.js';
import { codexBackend } from './codex.js';
import { geminiBackend } from './gemini.js';
import { mistralBackend } from './mistral.js';

/**
 * Every agent the UI can chat through, in the page's menu order. Offering another one is a new
 * file in this folder plus one entry here: the chat engine, the store and the page speak to
 * `AgentBackend` (`../agents.ts`), never to a provider.
 */
export const AGENT_BACKENDS: AgentBackend[] = [
  claudeBackend(),
  mistralBackend(),
  codexBackend(),
  geminiBackend(),
];
