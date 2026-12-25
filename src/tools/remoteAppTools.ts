import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import type { AppContext } from '../context.js';
import { errorResult } from '../lib/errors.js';
import { redact } from '../lib/redact.js';
import { getServerVersion } from '../lib/version.js';
import { quoteId } from '../lib/projectId.js';
import { resolveRootFile } from '../lib/rootFile.js';
import { locateViewerPdf } from '../lib/pdfLocate.js';
import { locateQuoteInProject } from '../lib/quoteLocate.js';
import { describePullCollision } from '../lib/pullCollision.js';
import { enrichPullRefusal, guardPeerWork } from '../lib/peerRefusal.js';
import { originNote } from '../lib/originRepoint.js';
import { conflictPayload } from '../lib/conflictPayload.js';
import type { SyncResult } from '../services/gitService.js';
import type { NewComment } from '../services/commentStore.js';
import {
  PERMISSION_MODES,
  type AgentState,
  type ChatManager,
  type ChatSnapshot,
} from '../ui/chatEngine.js';
import { packageRoot } from '../ui/uiFiles.js';
import { runCompile } from './compile.js';

const MAX_CHAT_SEND_CHARS = 100_000;
const MAX_COMMENT_NOTE_CHARS = 8000;
const MAX_COMMENT_QUOTE_CHARS = 2000;

const LOCAL_WORK_REFUSAL_PREFIXES = [
  'The pull was refused; nothing changed',
  'The rebase a push needs was aborted. Nothing was pushed',
  'Uncommitted changes to tracked file(s):',
  "Uncommitted changes in the shared clone are not this session's:",
];

const RECONCILE_PULL_PROMPT =
  'Please pull the latest remote changes into this paper and recompile the PDF. ' +
  'The automatic pull was blocked because local work needs to be reconciled. ' +
  'Inspect status and use project_sync with mode "rebase", preserving all local edits ' +
  "and respecting other sessions' ownership. Keep the result local. " +
  'Ask me if a conflict cannot be resolved safely with the available tools.';

interface CommentsHelper {
  pickComments(list: unknown, ids: unknown): Array<{ id: string }>;
  commentsMessage(comments: Array<{ id: string }>, doc: string | null): string;
}

interface RemotePaperRow {
  id: string;
  labels: string[];
  mode: 'git' | 'local';
  gitUrl?: string;
  branch?: string;
  tokenEnv?: string;
  username?: string;
  envConfigured?: boolean;
  cloned: boolean;
  status: string;
}

function requireRemoteChat(ctx: AppContext): ChatManager {
  if (!ctx.remoteChat) {
    throw new Error('Remote app tools are available only to a paired remote session.');
  }
  return ctx.remoteChat;
}

function requireRemoteProject(ctx: AppContext, requested: string): string {
  const id = ctx.projectManager.getProjectConfig(requested).id;
  if (id === '.dev') throw new Error('The dev chat is not available over remote MCP.');
  return id;
}

function jsonResult(payload: Record<string, unknown>, secrets: string[] = []): CallToolResult {
  const text = redact(JSON.stringify(payload), secrets);
  return {
    content: [{ type: 'text', text }],
    structuredContent: payload,
  };
}

function redactSnapshot(snap: ChatSnapshot, secrets: string[]): ChatSnapshot {
  if (!snap.error) return snap;
  return { ...snap, error: redact(snap.error, secrets) };
}

function redactAgents(
  agents: Record<string, AgentState>,
  secrets: string[],
): Record<string, AgentState> {
  const out: Record<string, AgentState> = {};
  for (const [id, state] of Object.entries(agents)) {
    out[id] = state.error ? { ...state, error: redact(state.error, secrets) } : state;
  }
  return out;
}

function sdkSummary(
  agents: Record<string, AgentState>,
  defaultAgent: string,
): { ok: boolean; error?: string } {
  const def = agents[defaultAgent];
  if (!def) return { ok: false };
  return {
    ok: def.ok,
    ...(def.error ? { error: def.error } : {}),
  };
}

function sanitizeRects(raw: unknown): number[][] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const rects = raw
    .filter(
      (r): r is number[] =>
        Array.isArray(r) &&
        r.length === 4 &&
        r.every((n) => typeof n === 'number' && Number.isFinite(n)),
    )
    .slice(0, 500);
  return rects.length ? rects : undefined;
}

function localWorkRefusal(text: string): boolean {
  return LOCAL_WORK_REFUSAL_PREFIXES.some((prefix) => text.startsWith(prefix));
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function resultText(result: CallToolResult): string {
  const first = result.content[0];
  return first && first.type === 'text' ? first.text : '';
}

async function runSyncOnce(
  ctx: AppContext,
  project: string,
  mode: 'auto' | 'rebase',
): Promise<{ isError: boolean; action: string | null; text: string }> {
  let repointNote = '';
  let repointErrorNote = '';
  try {
    ctx.projectManager.refreshedGitConfig(project);
    const cfg = ctx.projectManager.requireRemoteGitProject(project, 'sync with');
    const dir = ctx.projectManager.projectPath(cfg.id);
    const auth = await ctx.credentials.resolve(cfg);

    const result = await ctx.projectManager.runExclusive(cfg.id, async () => {
      ctx.projectManager.assertRegistrationUnchanged(cfg);
      const cloned = await ctx.projectManager.hasClone(cfg.id);

      if (cloned) {
        const origin = await ctx.git.reconcileOrigin(dir, cfg.gitUrl);
        repointNote = originNote(origin, cfg.gitUrl, dir, 'this sync fetches from it');
        repointErrorNote = originNote(origin, cfg.gitUrl, dir, 'this sync fetches from it', {
          forError: true,
        });
      }

      let syncResult: SyncResult;
      if (!cloned) {
        if (mode === 'rebase') {
          throw new Error(
            `Project ${quoteId(cfg.id)} is not cloned yet; use mode "clone" or "auto".`,
          );
        }
        await ctx.git.clone(cfg.gitUrl, dir, auth, cfg.branch);
        const ab = await ctx.git.aheadBehind(dir);
        syncResult = { action: 'cloned', ahead: ab.ahead, behind: ab.behind, diverged: false };
      } else {
        try {
          syncResult = await ctx.git.syncPull(
            cfg.gitUrl,
            dir,
            auth,
            mode === 'rebase'
              ? {
                  rebase: true,
                  beforeRebase: async () => {
                    await ctx.sessions.touch(cfg.id);
                    await ctx.shadows.refresh(cfg.id, dir);
                    await guardPeerWork(
                      { sessions: ctx.sessions, shadows: ctx.shadows, git: ctx.git },
                      cfg.id,
                      dir,
                    );
                  },
                }
              : {},
          );
        } catch (err) {
          const deps = { sessions: ctx.sessions, shadows: ctx.shadows, git: ctx.git };
          const described = await describePullCollision(deps, cfg.id, dir, err);
          const enriched = await enrichPullRefusal(deps, cfg.id, dir, described);
          if (repointErrorNote) {
            throw new Error(`${messageOf(enriched)}${repointErrorNote}`, { cause: err });
          }
          throw enriched;
        }
      }

      const rewrote =
        syncResult.action === 'cloned' ||
        syncResult.action === 'pulled' ||
        syncResult.action === 'rebased';
      if (rewrote) ctx.files.resetBaselines(dir);
      if (syncResult.action === 'pulled' || syncResult.action === 'rebased') {
        await ctx.shadows.refresh(cfg.id, dir);
      }
      return syncResult;
    });

    const { conflict: report } = result;
    const conflict = report ? conflictPayload(report, 'auto') : undefined;
    const headline = `${cfg.id}: ${result.action} (ahead ${result.ahead}, behind ${result.behind})`;
    const body = conflict
      ? conflict.text(
          `${headline} — the rebase stopped on a conflict and was aborted: the clone is ` +
            'exactly as before, and nothing was pushed.',
        )
      : `${headline}${
          result.action === 'diverged'
            ? ' — diverged: nothing was changed. Sync with mode "rebase" to replay the local ' +
              'commit(s) onto the remote (never pushes), or push, which rebases and then pushes.'
            : result.action === 'rebased'
              ? ` — replayed ${result.replayedCommits ?? 0} local commit(s) onto ` +
                `${result.incomingCommits ?? 0} incoming remote commit(s); nothing was pushed.`
              : ''
        }${result.note ? `\n${result.note}` : ''}`;

    return {
      isError: false,
      action: result.action,
      text: `${body}${repointNote}`,
    };
  } catch (err) {
    const secrets = ctx.credentials.allSecrets();
    const raw =
      repointErrorNote && !messageOf(err).includes(repointErrorNote)
        ? `${messageOf(err)}${repointErrorNote}`
        : messageOf(err);
    return {
      isError: true,
      action: null,
      text: redact(raw, secrets),
    };
  }
}

async function loadCommentsHelper(): Promise<CommentsHelper> {
  const file = path.join(packageRoot(), 'ui', 'js', 'comments.js');
  return (await import(pathToFileURL(file).href)) as CommentsHelper;
}

/**
 * Register the full v2 direct-MCP iOS app tools for an authenticated remote-device scope
 * (`ctx.remoteChat && ctx.remoteFull`). Preview scopes (`remoteFull` unset) do not register these.
 */
export function registerRemoteAppTools(server: McpServer, ctx: AppContext): void {
  server.registerTool(
    'app_state',
    {
      title: 'Read remote app state',
      description:
        'Return the full remote app state (version, computer, papers without host paths, groups, agents, and sdk status).',
      inputSchema: {},
    },
    async () => {
      try {
        const chats = requireRemoteChat(ctx);
        const secrets = ctx.credentials.allSecrets();
        const envConfigured = ctx.config.rewriteModeExplicit === true;
        const [listed, rawAgents] = await Promise.all([
          ctx.projectManager.listProjects(),
          chats.agentsState(),
        ]);
        const papers: RemotePaperRow[] = listed.map((p) => {
          const cfg = ctx.projectManager.getProjectConfig(p.project);
          const isGit = cfg.mode !== 'local';
          return {
            id: p.project,
            labels: [],
            mode: p.mode,
            ...(p.gitUrl !== undefined ? { gitUrl: p.gitUrl } : {}),
            ...(isGit && cfg.branch !== undefined ? { branch: cfg.branch } : {}),
            ...(isGit && cfg.tokenEnv !== undefined ? { tokenEnv: cfg.tokenEnv } : {}),
            ...(isGit && cfg.username !== undefined ? { username: cfg.username } : {}),
            envConfigured,
            cloned: p.cloned,
            status: chats.status(p.project),
          };
        });
        const agents = redactAgents(rawAgents, secrets);
        const sdk = sdkSummary(agents, chats.defaultAgent());
        return jsonResult(
          {
            version: getServerVersion(),
            computer: os.hostname(),
            papers,
            groups: [],
            agents,
            sdk,
          },
          secrets,
        );
      } catch (err) {
        return errorResult(err, ctx.credentials.allSecrets());
      }
    },
  );

  server.registerTool(
    'chat_agents',
    {
      title: 'List available chat agents',
      description: 'Return available chat agents and default SDK status for this remote scope.',
      inputSchema: {},
    },
    async () => {
      try {
        const chats = requireRemoteChat(ctx);
        const secrets = ctx.credentials.allSecrets();
        const agents = redactAgents(await chats.agentsState(), secrets);
        const sdk = sdkSummary(agents, chats.defaultAgent());
        return jsonResult({ agents, sdk }, secrets);
      } catch (err) {
        return errorResult(err, ctx.credentials.allSecrets());
      }
    },
  );

  server.registerTool(
    'chat_read',
    {
      title: 'Read chat transcript page',
      description: 'Read a transcript page for a project merged with its live chat snapshot.',
      inputSchema: {
        project: z.string(),
        offset: z.number().int().min(0).optional(),
        epoch: z.string().optional(),
      },
    },
    async (input: { project: string; offset?: number; epoch?: string }) => {
      try {
        const chats = requireRemoteChat(ctx);
        const secrets = ctx.credentials.allSecrets();
        const id = requireRemoteProject(ctx, input.project);
        const read = await chats.store.read(id, input.offset ?? 0, input.epoch || undefined);
        const snap = redactSnapshot(await chats.snapshot(id), secrets);
        return jsonResult({ ...read, ...snap }, secrets);
      } catch (err) {
        return errorResult(err, ctx.credentials.allSecrets());
      }
    },
  );

  server.registerTool(
    'chat_ask_full',
    {
      title: 'Read full pending ask input',
      description:
        'Return the full unclipped input for a pending permission, question, or plan card.',
      inputSchema: {
        project: z.string(),
        id: z.string(),
      },
    },
    async (input: { project: string; id: string }) => {
      try {
        const chats = requireRemoteChat(ctx);
        const secrets = ctx.credentials.allSecrets();
        const project = requireRemoteProject(ctx, input.project);
        const full = chats.getAskFull(project, input.id);
        if (!full) throw new Error('That request is no longer pending.');
        return jsonResult({ full }, secrets);
      } catch (err) {
        return errorResult(err, ctx.credentials.allSecrets());
      }
    },
  );

  server.registerTool(
    'chat_send',
    {
      title: 'Send chat message',
      description: 'Send a message to the project assistant owned by this remote session.',
      inputSchema: {
        project: z.string(),
        text: z.string().max(MAX_CHAT_SEND_CHARS),
        viaVoice: z.boolean().optional(),
      },
    },
    async (input: { project: string; text: string; viaVoice?: boolean }) => {
      try {
        const chats = requireRemoteChat(ctx);
        const secrets = ctx.credentials.allSecrets();
        const id = requireRemoteProject(ctx, input.project);
        await chats.send(id, input.text, input.viaVoice === true);
        const snap = redactSnapshot(await chats.snapshot(id), secrets);
        return jsonResult({ ok: true, ...snap }, secrets);
      } catch (err) {
        return errorResult(err, ctx.credentials.allSecrets());
      }
    },
  );

  server.registerTool(
    'chat_interrupt',
    {
      title: 'Interrupt chat turn',
      description: 'Interrupt the active assistant turn for a project.',
      inputSchema: {
        project: z.string(),
      },
    },
    async (input: { project: string }) => {
      try {
        const chats = requireRemoteChat(ctx);
        const secrets = ctx.credentials.allSecrets();
        const id = requireRemoteProject(ctx, input.project);
        await chats.interrupt(id);
        const snap = redactSnapshot(await chats.snapshot(id), secrets);
        return jsonResult({ ok: true, ...snap }, secrets);
      } catch (err) {
        return errorResult(err, ctx.credentials.allSecrets());
      }
    },
  );

  server.registerTool(
    'chat_reset',
    {
      title: 'Reset chat conversation',
      description: 'Archive the current conversation and start a new one for a project.',
      inputSchema: {
        project: z.string(),
      },
    },
    async (input: { project: string }) => {
      try {
        const chats = requireRemoteChat(ctx);
        const secrets = ctx.credentials.allSecrets();
        const id = requireRemoteProject(ctx, input.project);
        await chats.reset(id);
        const snap = redactSnapshot(await chats.snapshot(id), secrets);
        return jsonResult({ ok: true, ...snap }, secrets);
      } catch (err) {
        return errorResult(err, ctx.credentials.allSecrets());
      }
    },
  );

  server.registerTool(
    'chat_compact',
    {
      title: 'Compact chat conversation',
      description:
        'Compact the active assistant conversation when the backend supports compaction.',
      inputSchema: {
        project: z.string(),
      },
    },
    async (input: { project: string }) => {
      try {
        const chats = requireRemoteChat(ctx);
        const secrets = ctx.credentials.allSecrets();
        const id = requireRemoteProject(ctx, input.project);
        await chats.compact(id);
        const snap = redactSnapshot(await chats.snapshot(id), secrets);
        return jsonResult({ ok: true, ...snap }, secrets);
      } catch (err) {
        return errorResult(err, ctx.credentials.allSecrets());
      }
    },
  );

  server.registerTool(
    'chat_queue_op',
    {
      title: 'Modify queued chat message',
      description: 'Remove or edit a queued user message waiting for the assistant.',
      inputSchema: {
        project: z.string(),
        op: z.enum(['remove', 'edit']),
        uuid: z.string(),
        text: z.string().optional(),
      },
    },
    async (input: { project: string; op: 'remove' | 'edit'; uuid: string; text?: string }) => {
      try {
        const chats = requireRemoteChat(ctx);
        const secrets = ctx.credentials.allSecrets();
        const id = requireRemoteProject(ctx, input.project);
        if (input.op === 'remove') {
          chats.removeQueued(id, input.uuid);
        } else {
          if (typeof input.text !== 'string') {
            throw new Error('text is required to edit a queued message.');
          }
          chats.editQueued(id, input.uuid, input.text);
        }
        const snap = redactSnapshot(await chats.snapshot(id), secrets);
        return jsonResult({ ok: true, ...snap }, secrets);
      } catch (err) {
        return errorResult(err, ctx.credentials.allSecrets());
      }
    },
  );

  server.registerTool(
    'chat_configure',
    {
      title: 'Configure chat settings',
      description: 'Update agent, model, effort, or permission mode for a project chat.',
      inputSchema: {
        project: z.string(),
        agent: z.string().optional(),
        model: z.string().optional(),
        effort: z.string().optional(),
        mode: z.string().optional(),
      },
    },
    async (input: {
      project: string;
      agent?: string;
      model?: string;
      effort?: string;
      mode?: string;
    }) => {
      try {
        const chats = requireRemoteChat(ctx);
        const secrets = ctx.credentials.allSecrets();
        const id = requireRemoteProject(ctx, input.project);
        if (
          input.agent === undefined &&
          input.model === undefined &&
          input.effort === undefined &&
          input.mode === undefined
        ) {
          throw new Error('Nothing to configure: pass agent, model, effort, or mode.');
        }
        if (input.mode !== undefined && !PERMISSION_MODES.includes(input.mode)) {
          throw new Error(`mode must be one of ${PERMISSION_MODES.join(', ')}.`);
        }
        if (input.mode !== undefined) {
          await chats.setMode(id, input.mode);
        }
        if (input.agent !== undefined) {
          await chats.setAgent(id, input.agent);
        }
        if (input.model !== undefined || input.effort !== undefined) {
          await chats.settings(id, {
            ...(input.model !== undefined ? { model: input.model } : {}),
            ...(input.effort !== undefined ? { effort: input.effort } : {}),
          });
        }
        const snap = redactSnapshot(await chats.snapshot(id), secrets);
        return jsonResult({ ok: true, ...snap }, secrets);
      } catch (err) {
        return errorResult(err, ctx.credentials.allSecrets());
      }
    },
  );

  server.registerTool(
    'chat_answer',
    {
      title: 'Answer pending chat ask',
      description: 'Answer a pending permission, question, or plan approval card.',
      inputSchema: {
        project: z.string(),
        id: z.string(),
        decision: z.enum(['allow', 'always', 'deny']),
        message: z.string().optional(),
        answers: z.record(z.string(), z.string()).optional(),
        mode: z.string().optional(),
      },
    },
    async (input: {
      project: string;
      id: string;
      decision: 'allow' | 'always' | 'deny';
      message?: string;
      answers?: Record<string, string>;
      mode?: string;
    }) => {
      try {
        const chats = requireRemoteChat(ctx);
        const secrets = ctx.credentials.allSecrets();
        const project = requireRemoteProject(ctx, input.project);
        if (input.mode !== undefined && !PERMISSION_MODES.includes(input.mode)) {
          throw new Error(`mode must be one of ${PERMISSION_MODES.join(', ')}.`);
        }
        let answers: Record<string, string> | undefined;
        if (input.answers !== undefined) {
          answers = Object.create(null) as Record<string, string>;
          for (const [q, a] of Object.entries(input.answers)) {
            answers[q] = a;
          }
        }
        await chats.answer(project, input.id, {
          decision: input.decision,
          ...(input.message !== undefined ? { message: input.message } : {}),
          ...(answers !== undefined ? { answers } : {}),
          ...(input.mode !== undefined ? { mode: input.mode } : {}),
        });
        return jsonResult({ ok: true }, secrets);
      } catch (err) {
        return errorResult(err, ctx.credentials.allSecrets());
      }
    },
  );

  server.registerTool(
    'paper_sync',
    {
      title: 'Sync paper with remote',
      description:
        'Clone or fast-forward pull a git paper, rebase when diverged, ask the assistant to reconcile local work or conflicts, and recompile after updates.',
      inputSchema: {
        project: z.string(),
      },
    },
    async (input: { project: string }) => {
      try {
        const chats = requireRemoteChat(ctx);
        const secrets = ctx.credentials.allSecrets();
        const id = requireRemoteProject(ctx, input.project);

        let r = await runSyncOnce(ctx, id, 'auto');
        if (!r.isError && r.action === 'diverged') {
          r = await runSyncOnce(ctx, id, 'rebase');
        }
        const safeText = redact(r.text, secrets);
        if (r.isError && !localWorkRefusal(r.text)) {
          throw new Error(safeText || 'Could not sync with Overleaf.');
        }
        if (r.isError || r.action === 'conflict' || r.action === 'diverged') {
          try {
            await chats.send(id, RECONCILE_PULL_PROMPT);
          } catch (err) {
            const reason =
              safeText.split('\n')[0]?.slice(0, 300) || 'The automatic pull was blocked.';
            throw new Error(
              `${reason}\nCould not ask the agent to pull: ${redact(messageOf(err), secrets)}`,
              { cause: err },
            );
          }
          return jsonResult(
            {
              action: 'asked-agent',
              text: 'Asked the agent to complete the pull.',
              compiled: null,
            },
            secrets,
          );
        }
        if (r.action === 'pulled' || r.action === 'cloned' || r.action === 'rebased') {
          const c = await runCompile(ctx, { project: id });
          const sc = c.structuredContent as { success?: unknown } | undefined;
          const compiled = !c.isError && sc?.success === true;
          const compileText = compiled
            ? undefined
            : redact(resultText(c).split('\n')[0]?.slice(0, 300) || 'The compile failed.', secrets);
          return jsonResult(
            {
              action: r.action,
              text: safeText,
              compiled,
              ...(compileText !== undefined ? { compileText } : {}),
            },
            secrets,
          );
        }
        return jsonResult(
          {
            action: r.action,
            text: safeText,
            compiled: null,
          },
          secrets,
        );
      } catch (err) {
        return errorResult(err, ctx.credentials.allSecrets());
      }
    },
  );

  server.registerTool(
    'comment_list',
    {
      title: 'List PDF comments',
      description: 'List open PDF viewer comments for a project (excluding markdown documents).',
      inputSchema: {
        project: z.string(),
      },
    },
    async (input: { project: string }) => {
      try {
        const secrets = ctx.credentials.allSecrets();
        const id = requireRemoteProject(ctx, input.project);
        const comments = ctx.comments.list(id, { document: null });
        return jsonResult({ comments }, secrets);
      } catch (err) {
        return errorResult(err, ctx.credentials.allSecrets());
      }
    },
  );

  server.registerTool(
    'comment_add',
    {
      title: 'Add PDF comment',
      description:
        'Add a PDF comment anchored at a page coordinate, resolving its source line via SyncTeX or unique quote match.',
      inputSchema: {
        project: z.string(),
        page: z.number().int().min(1),
        x: z.number().finite(),
        y: z.number().finite(),
        note: z.string(),
        quote: z.string().optional(),
        rects: z.array(z.array(z.number().finite())).optional(),
      },
    },
    async (input: {
      project: string;
      page: number;
      x: number;
      y: number;
      note: string;
      quote?: string;
      rects?: number[][];
    }) => {
      try {
        const secrets = ctx.credentials.allSecrets();
        const id = requireRemoteProject(ctx, input.project);
        if (input.note.trim() === '') {
          throw new Error('note must be a non-empty string.');
        }
        const note =
          input.note.length > MAX_COMMENT_NOTE_CHARS
            ? input.note.slice(0, MAX_COMMENT_NOTE_CHARS)
            : input.note;
        const quote =
          input.quote !== undefined
            ? input.quote.length > MAX_COMMENT_QUOTE_CHARS
              ? input.quote.slice(0, MAX_COMMENT_QUOTE_CHARS)
              : input.quote
            : undefined;
        let file: string | undefined;
        let line: number | undefined;
        let locatedBy: 'synctex' | 'quote' | undefined;
        try {
          const { dir } = await ctx.projectManager.requireProjectDir(id);
          const root = await resolveRootFile(
            ctx.files,
            dir,
            ctx.projectManager.registeredRootFile(id),
          );
          const located = await locateViewerPdf(ctx.config, id, dir, root.rootFile);
          const synctexPdf = located?.synctexPdf;
          if (synctexPdf) {
            const loc = await ctx.synctex.resolve(synctexPdf, dir, input.page, input.x, input.y);
            if (loc) {
              ({ file, line } = loc);
              locatedBy = 'synctex';
            }
          }
          if (!file && quote) {
            const hit = await locateQuoteInProject(ctx.files, dir, quote);
            if (hit) {
              ({ file, line } = hit);
              locatedBy = 'quote';
            }
          }
        } catch {
          // Leave the location unresolved — the note is still kept.
        }
        const rects = sanitizeRects(input.rects);
        const newComment: NewComment = {
          page: input.page,
          x: input.x,
          y: input.y,
          note,
          ...(quote !== undefined ? { quote } : {}),
          ...(rects ? { rects } : {}),
          ...(file !== undefined ? { file } : {}),
          ...(line !== undefined ? { line } : {}),
          ...(locatedBy !== undefined ? { locatedBy } : {}),
        };
        const comment = ctx.comments.add(id, newComment);
        return jsonResult(comment as unknown as Record<string, unknown>, secrets);
      } catch (err) {
        return errorResult(err, ctx.credentials.allSecrets());
      }
    },
  );

  server.registerTool(
    'comment_update',
    {
      title: 'Update PDF comment',
      description: 'Update the note text of an existing PDF comment.',
      inputSchema: {
        project: z.string(),
        id: z.string(),
        note: z.string(),
      },
    },
    async (input: { project: string; id: string; note: string }) => {
      try {
        const secrets = ctx.credentials.allSecrets();
        const project = requireRemoteProject(ctx, input.project);
        const existing = ctx.comments
          .list(project, { document: null, includeResolved: true })
          .find((c) => c.id === input.id);
        if (!existing) throw new Error('No such comment.');
        const note =
          input.note.length > MAX_COMMENT_NOTE_CHARS
            ? input.note.slice(0, MAX_COMMENT_NOTE_CHARS)
            : input.note;
        const comment = ctx.comments.update(project, input.id, { note });
        if (!comment) throw new Error('No such comment.');
        return jsonResult(comment as unknown as Record<string, unknown>, secrets);
      } catch (err) {
        return errorResult(err, ctx.credentials.allSecrets());
      }
    },
  );

  server.registerTool(
    'comment_delete',
    {
      title: 'Delete PDF comment',
      description: 'Delete a PDF comment (stashing it for undo).',
      inputSchema: {
        project: z.string(),
        id: z.string(),
      },
    },
    async (input: { project: string; id: string }) => {
      try {
        const secrets = ctx.credentials.allSecrets();
        const project = requireRemoteProject(ctx, input.project);
        const existing = ctx.comments
          .list(project, { document: null, includeResolved: true })
          .find((c) => c.id === input.id);
        const deleted = existing ? ctx.comments.remove(project, input.id) : false;
        return jsonResult({ deleted }, secrets);
      } catch (err) {
        return errorResult(err, ctx.credentials.allSecrets());
      }
    },
  );

  server.registerTool(
    'comment_undo',
    {
      title: 'Undo PDF comment delete',
      description: 'Restore the most recently deleted PDF comment for a project.',
      inputSchema: {
        project: z.string(),
      },
    },
    async (input: { project: string }) => {
      try {
        const secrets = ctx.credentials.allSecrets();
        const project = requireRemoteProject(ctx, input.project);
        const restored = ctx.comments.undo(project, null);
        return jsonResult({ restored }, secrets);
      } catch (err) {
        return errorResult(err, ctx.credentials.allSecrets());
      }
    },
  );

  server.registerTool(
    'comments_send',
    {
      title: 'Send PDF comments to chat',
      description:
        'Send selected open PDF comments to the project assistant using the shared wording.',
      inputSchema: {
        project: z.string(),
        ids: z.array(z.string()),
      },
    },
    async (input: { project: string; ids: string[] }) => {
      try {
        const chats = requireRemoteChat(ctx);
        const secrets = ctx.credentials.allSecrets();
        const project = requireRemoteProject(ctx, input.project);
        const words = await loadCommentsHelper();
        const list = ctx.comments.list(project, { document: null });
        const picked = words.pickComments(list, input.ids);
        if (picked.length === 0) throw new Error('Those comments are no longer open.');
        await chats.send(project, words.commentsMessage(picked, null));
        return jsonResult({ ok: true, ids: picked.map((c) => c.id) }, secrets);
      } catch (err) {
        return errorResult(err, ctx.credentials.allSecrets());
      }
    },
  );
}
