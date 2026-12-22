import type { McpServer } from '@modelcontextprotocol/server';

/** The deliberately small, read-only surface of the first direct-MCP iOS preview. */
export const DIRECT_MCP_PREVIEW_TOOLS = ['server_info', 'list_projects', 'chat_snapshot'] as const;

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
