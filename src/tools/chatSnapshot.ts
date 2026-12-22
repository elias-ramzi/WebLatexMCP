import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';
import type { AppContext } from '../context.js';
import { errorResult } from '../lib/errors.js';
import { quoteId } from '../lib/projectId.js';

const outputSchema = {
  project: z.string().nullable(),
  status: z.enum(['unconfigured', 'off', 'starting', 'idle', 'working', 'waiting']),
  agent: z.string().nullable(),
  mode: z.string().nullable(),
  model: z.string().optional(),
  effort: z.string().optional(),
  context: z.object({ tokens: z.number(), window: z.number() }).optional(),
};

/**
 * The first daemon-owned assistant call: a small, lazy snapshot, not a transcript or an agent
 * start. It is registered only for an authenticated remote-device scope (`ctx.remoteChat`).
 * Provider availability, credentials, cwd, live text, asks, queues, and provider session ids are
 * deliberately outside this slice's payload.
 */
export function registerChatSnapshot(server: McpServer, ctx: AppContext): void {
  server.registerTool(
    'chat_snapshot',
    {
      title: 'Read the remote chat state',
      description:
        'Read the small live state of the assistant owned by this paired remote session. This does not start an agent or return its transcript.',
      inputSchema: {
        project: z
          .string()
          .optional()
          .describe(
            'Project id; absent uses this session’s configured default project. With no default and no explicit project, the result has status unconfigured and null project, agent, and mode.',
          ),
      },
      outputSchema,
    },
    async (input: { project?: string }) => {
      try {
        const chats = ctx.remoteChat;
        if (!chats) throw new Error('Chat state is available only to a paired remote session.');
        // Resolve and validate before touching the store: unknown ids and the UI-only dev chat
        // must not create a transcript or probe an agent. A workspace with projects but no default
        // is a valid state, so report it instead of turning every preview refresh into an error.
        const requested = input.project ?? ctx.projectManager.defaultProjectId();
        if (requested === undefined) {
          return {
            content: [
              {
                type: 'text' as const,
                text: 'No default project is configured. Pass a project to chat_snapshot or set a default on the computer.',
              },
            ],
            structuredContent: {
              project: null,
              status: 'unconfigured' as const,
              agent: null,
              mode: null,
            },
          };
        }
        const project = ctx.projectManager.getProjectConfig(requested).id;
        if (project === '.dev') throw new Error('The dev chat is not available over remote MCP.');
        const snapshot = await chats.snapshot(project);
        const result = {
          project,
          status: snapshot.status,
          agent: snapshot.agent,
          mode: snapshot.mode,
          ...(snapshot.model !== undefined ? { model: snapshot.model } : {}),
          ...(snapshot.effort !== undefined ? { effort: snapshot.effort } : {}),
          ...(snapshot.context !== undefined
            ? {
                context: {
                  tokens: snapshot.context.tokens,
                  window: snapshot.context.window,
                },
              }
            : {}),
        };
        return {
          content: [
            {
              type: 'text' as const,
              text: `Chat ${quoteId(project)}: ${snapshot.status}, agent ${JSON.stringify(snapshot.agent)}, mode ${JSON.stringify(snapshot.mode)}.`,
            },
          ],
          structuredContent: { ...result },
        };
      } catch (err) {
        return errorResult(err, ctx.credentials.allSecrets());
      }
    },
  );
}
