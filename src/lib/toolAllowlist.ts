import type { McpServer } from '@modelcontextprotocol/server';

/** The deliberately small, read-only surface of the first direct-MCP iOS preview. */
export const DIRECT_MCP_PREVIEW_TOOLS = ['server_info', 'list_projects', 'chat_snapshot'] as const;

/**
 * The full direct-MCP iOS app surface (parity with the v1 remote phone UI, excluding project
 * registration, credential management, raw file edits, push/discard/revert, doctor, and viewer
 * launch — the agent subprocess accesses LaTeX tools through its own loopback session behind
 * permission cards).
 */
export const DIRECT_MCP_V2_TOOLS = [
  ...DIRECT_MCP_PREVIEW_TOOLS,
  'app_state',
  'chat_agents',
  'chat_read',
  'chat_ask_full',
  'chat_send',
  'chat_interrupt',
  'chat_reset',
  'chat_compact',
  'chat_queue_op',
  'chat_configure',
  'chat_answer',
  'paper_sync',
  'extract_text',
  'list_comments',
  'resolve_comments',
  'comment_list',
  'comment_add',
  'comment_update',
  'comment_delete',
  'comment_undo',
  'comments_send',
] as const;

type AnyRegisterTool = (
  name: string,
  config: unknown,
  cb: (...cbArgs: unknown[]) => unknown,
) => unknown;

/**
 * Keep tools outside `allowed` out of both the advertised list and the callable registry.
 * Install this as the outermost registration wrapper, after the other wrappers, so a skipped tool
 * does not acquire their handlers or side effects either.
 */
export function installToolAllowlist(server: McpServer, allowed: readonly string[]): void {
  const target = server as unknown as { registerTool: AnyRegisterTool };
  const original = target.registerTool.bind(server);
  const names = new Set(allowed);
  target.registerTool = (name, config, cb) => {
    if (!names.has(name)) return undefined;
    return original(name, config, cb);
  };
}
