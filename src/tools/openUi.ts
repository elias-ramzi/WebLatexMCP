import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';
import type { AppContext } from '../context.js';
import { errorResult } from '../lib/errors.js';
import { openBrowser } from '../lib/openBrowser.js';
import { quoteId } from '../lib/projectId.js';
import { readUiInfo, type UiInfo } from '../ui/uiFiles.js';

const inputSchema = {
  project: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Optional registered project id to jump directly to (`#paper/<id>`). Defaults to the ' +
        'active default project when one is set.',
    ),
  open: z
    .boolean()
    .optional()
    .describe('Open the Web UI URL in the default browser (default true).'),
};

const outputSchema = {
  url: z
    .string()
    .describe('The local Web UI URL (including its session token and optional paper).'),
  started: z
    .boolean()
    .describe('True if this call started a new Web UI process; false if one was already running.'),
  opened: z.boolean().describe('Whether opening the URL in the default browser succeeded.'),
  project: z.string().optional().describe('The project id the URL opens, when one was resolved.'),
};

export interface OpenUiDeps {
  readInfo?: (workspaceRoot: string) => Promise<UiInfo | undefined>;
  spawnUi?: (workspaceRoot: string) => void;
  openUrl?: (url: string) => Promise<boolean>;
  pollIntervalMs?: number;
  startTimeoutMs?: number;
}

function defaultSpawnUi(workspaceRoot: string): void {
  const entry =
    process.argv[1] && /\bindex\.(?:[cm]?js|ts)$/.test(process.argv[1])
      ? process.argv[1]
      : fileURLToPath(new URL('../index.js', import.meta.url));
  const child = spawn(
    process.execPath,
    [...process.execArgv, entry, 'ui', '--no-open', '--to', workspaceRoot],
    {
      detached: true,
      stdio: 'ignore',
      cwd: workspaceRoot,
      windowsHide: true,
    },
  );
  child.unref();
}

async function waitForUi(
  workspaceRoot: string,
  readInfo: (ws: string) => Promise<UiInfo | undefined>,
  timeoutMs: number,
  intervalMs: number,
): Promise<UiInfo> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const info = await readInfo(workspaceRoot);
    if (info) return info;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(
    'The Web UI did not start in time. Run `npx web-latex-mcp ui` in a terminal to see its output.',
  );
}

/**
 * Bridge desktop apps (Claude Desktop, Antigravity, Mistral Vibe) into the full Web UI: reuses a
 * running `web-latex-mcp ui` on the same workspace or starts one in the background, then opens the
 * page (optionally deep-linked to `#paper/<id>`).
 */
export function registerOpenUi(server: McpServer, ctx: AppContext, deps: OpenUiDeps = {}): void {
  const readInfo = deps.readInfo ?? readUiInfo;
  const spawnUi = deps.spawnUi ?? defaultSpawnUi;
  const openUrl = deps.openUrl ?? openBrowser;
  const pollMs = deps.pollIntervalMs ?? 100;
  const timeoutMs = deps.startTimeoutMs ?? 10_000;

  server.registerTool(
    'open_ui',
    {
      title: 'Open the WebLatexMCP Web UI',
      description:
        'Open the full WebLatexMCP Web UI (papers sidebar, multi-agent chat, CodeMirror LaTeX ' +
        'editor, and live PDF viewer) on this workspace. Reuses a running UI if one is already up, ' +
        'or starts one in the background. Pass `project` to jump straight to that paper.',
      inputSchema,
      outputSchema,
    },
    async ({ project, open }) => {
      try {
        let resolvedProject: string | undefined;
        if (project !== undefined) {
          resolvedProject = ctx.projectManager.getProjectConfig(project).id;
        } else {
          const def = ctx.config.defaultProject;
          if (def && ctx.projectManager.knownIds().includes(def)) {
            resolvedProject = def;
          }
        }

        const ws = ctx.config.workspaceRoot;
        let info = await readInfo(ws);
        let started = false;
        if (!info) {
          spawnUi(ws);
          info = await waitForUi(ws, readInfo, timeoutMs, pollMs);
          started = true;
        }

        const hash = resolvedProject ? `#paper/${encodeURIComponent(resolvedProject)}` : '';
        const url = `http://127.0.0.1:${info.port}/?token=${info.token}${hash}`;
        const shouldOpen = open !== false;
        const opened = shouldOpen ? await openUrl(url) : false;

        const targetNote = resolvedProject ? ` for ${quoteId(resolvedProject)}` : '';
        const text =
          `${started ? 'Started' : 'Found running'} WebLatexMCP Web UI${targetNote}:\n` +
          `${url}\n` +
          (shouldOpen
            ? opened
              ? 'Opened in your default browser.'
              : 'Could not launch the browser automatically — open the URL above manually.'
            : 'Browser launch skipped (`open: false`).');

        const result = {
          url,
          started,
          opened,
          ...(resolvedProject !== undefined ? { project: resolvedProject } : {}),
        };
        return {
          content: [{ type: 'text', text }],
          structuredContent: { ...result },
        };
      } catch (err) {
        return errorResult(err, ctx.credentials.allSecrets());
      }
    },
  );
}
