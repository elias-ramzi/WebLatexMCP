import { McpServer } from '@modelcontextprotocol/server';
import type { AppContext } from './context.js';
import { registerListProjects } from './tools/listProjects.js';
import { registerProjectSync } from './tools/projectSync.js';
import { registerRegisterProject } from './tools/registerProject.js';
import { registerUnregisterProject } from './tools/unregisterProject.js';
import { registerSetCredential } from './tools/setCredential.js';
import { registerCredentialPortal } from './tools/credentialPortal.js';
import { registerListFiles } from './tools/listFiles.js';
import { registerSearchFiles } from './tools/searchFiles.js';
import { registerLocateText } from './tools/locateText.js';
import { registerReadFile } from './tools/readFile.js';
import { registerWriteFile } from './tools/writeFile.js';
import { registerAddAsset } from './tools/addAsset.js';
import { registerEditFile } from './tools/editFile.js';
import { registerSetRewriteMode } from './tools/setRewriteMode.js';
import { registerSetCompileDefaults } from './tools/setCompileDefaults.js';
import { registerSetCitationProfile } from './tools/setCitationProfile.js';
import { registerApplyCitationProfile } from './tools/applyCitationProfile.js';
import { registerCompile } from './tools/compile.js';
import { registerRenderPages } from './tools/renderPages.js';
import { registerPdfGeometry } from './tools/pdfGeometry.js';
import { registerExtractText } from './tools/extractText.js';
import { registerViewer } from './tools/viewer.js';
import { registerOpenUi } from './tools/openUi.js';
import { registerListComments } from './tools/listComments.js';
import { registerResolveComments } from './tools/resolveComments.js';
import { registerStatus } from './tools/status.js';
import { registerDiff } from './tools/diff.js';
import { registerCommit } from './tools/commit.js';
import { registerPush } from './tools/push.js';
import { registerDeleteFile } from './tools/deleteFile.js';
import { registerDiscard } from './tools/discard.js';
import { registerRevert } from './tools/revert.js';
import { registerShelve, registerUnshelve, registerListShelves } from './tools/shelve.js';
import { registerResetToRemote } from './tools/resetToRemote.js';
import { registerSearchReferences } from './tools/searchReferences.js';
import { registerSearchReferencesBatch } from './tools/searchReferencesBatch.js';
import { registerSearchArxiv } from './tools/searchArxiv.js';
import { registerAddCitation } from './tools/addCitation.js';
import { registerListReferences } from './tools/listReferences.js';
import { registerCheckCitations } from './tools/checkCitations.js';
import { registerServerInfo } from './tools/serverInfo.js';
import { registerAddWritingConvention } from './tools/addWritingConvention.js';
import { registerListSkills } from './tools/listSkills.js';
import { registerDoctor } from './tools/doctor.js';
import { registerUpdateServer } from './tools/updateServer.js';
import { registerChatSnapshot } from './tools/chatSnapshot.js';
import { registerRemoteAppTools } from './tools/remoteAppTools.js';
import { registerWritingGuide } from './resources/writingGuide.js';
import { registerConcurrencyGuide } from './resources/concurrencyGuide.js';
import { registerSkillPrompts } from './prompts/skills.js';
import { buildInstructions } from './lib/writingGuide.js';
import { getServerVersion } from './lib/version.js';
import { installToolCallProbe } from './lib/sessionProbe.js';
import { callLogSink, installCallLog } from './lib/callLog.js';
import type { SessionProbe } from './lib/sessionProbe.js';
import type { Skill } from './lib/skills.js';
import { installSchemaShaping } from './lib/outputSchemaCompat.js';
import { installApprovalGates } from './lib/approvals.js';
import { installTasks } from './lib/tasks.js';
import { installToolAllowlist } from './lib/toolAllowlist.js';

/**
 * Create the MCP server and register all tools against the given context.
 *
 * Each provided guide (`writingGuide`, `concurrencyGuide`) reaches the client two
 * ways: folded into the MCP `instructions` hint (advertised at initialization, so
 * clients add it to the model's context automatically) and as a fetchable resource
 * (for on-demand re-reading and clients that ignore `instructions`).
 *
 * `skills` are the bundled `.claude/skills` procedures. They are surfaced twice: as MCP prompts
 * for the user to invoke (see ./prompts/skills.ts) and through the `list_skills` tool so the model
 * can discover and follow one on its own.
 *
 * `probe` is the opt-in session-identity instrument (`src/lib/sessionProbe.ts`, off unless
 * `WEB_LATEX_MCP_SESSION_PROBE` is set). Passed, it wraps `registerTool` **before** any tool is
 * registered, so every tool below reports its call's `_meta` to stderr. Omitted — which is the
 * default and every existing call site — nothing at all is installed: `registerTool` is still the
 * prototype's own method and the server behaves exactly as it did before the probe existed.
 *
 * `shape` is how the tools are advertised to the client this server is built for
 * (`src/lib/outputSchemaCompat.ts`): every schema loses its `$schema` dialect stamp, and with
 * `stripOutputSchema` (Claude Desktop, or `WEB_LATEX_MCP_NO_OUTPUT_SCHEMA`) no tool advertises an
 * `outputSchema` or returns `structuredContent`. `toolAllowlist` also removes instructions,
 * resources, and prompts: the direct-MCP preview has no non-tool surface outside its three tools.
 */
export function createServer(
  ctx: AppContext,
  writingGuide?: string,
  concurrencyGuide?: string,
  skills: Skill[] = [],
  writingGuideHasExtra = false,
  probe?: SessionProbe,
  shape: { stripOutputSchema?: boolean; toolAllowlist?: readonly string[] } = {},
): McpServer {
  // A tool allowlist denotes the restricted direct-MCP preview, not merely a shorter tools/list.
  // Keep its initialization and non-tool surfaces within that boundary too; ordinary loopback and
  // stdio servers retain the guides, resources, and skill prompts.
  const restricted = shape.toolAllowlist !== undefined;
  const instructions = restricted
    ? undefined
    : buildInstructions(writingGuide, concurrencyGuide, writingGuideHasExtra);
  const server = new McpServer(
    {
      name: 'web-latex-mcp',
      version: getServerVersion(),
    },
    instructions ? { instructions } : undefined,
  );

  // Before the registrations below: each wrapper only covers tools registered after it. Shaping
  // goes first, so it sits innermost, next to the SDK's own `registerTool`.
  installSchemaShaping(server, shape);
  // Guarded changes ask the user first, when the client can show a form (src/lib/approvals.ts).
  // Read per call: a scope's config is its own, set when the session opened.
  installApprovalGates(server, () => ctx.config?.approvals ?? 'ask');
  if (probe) installToolCallProbe(server, probe);
  // Likewise before the registrations: one line per tool call (src/lib/callLog.ts).
  if (ctx.config?.callLog === true) {
    installCallLog(server, {
      sink: callLogSink(ctx.config.workspaceRoot),
      session: ctx.config.sessionId,
      mode: ctx.config.serverMode ?? 'stdio',
      defaultProject: () => ctx.config.defaultProject,
    });
  }
  // A direct-MCP preview is intentionally not a backdoor to every daemon tool. This wrapper is
  // outermost, so an omitted tool is neither advertised nor given any of the wrappers above.
  if (shape.toolAllowlist !== undefined) installToolAllowlist(server, shape.toolAllowlist);

  registerListProjects(server, ctx);
  registerProjectSync(server, ctx);
  registerRegisterProject(server, ctx);
  registerUnregisterProject(server, ctx);
  registerSetCredential(server, ctx);
  registerCredentialPortal(server, ctx);
  registerListFiles(server, ctx);
  registerSearchFiles(server, ctx);
  registerLocateText(server, ctx);
  registerReadFile(server, ctx);
  registerWriteFile(server, ctx);
  registerAddAsset(server, ctx);
  registerEditFile(server, ctx);
  registerSetRewriteMode(server, ctx);
  registerSetCompileDefaults(server, ctx);
  registerSetCitationProfile(server, ctx);
  registerApplyCitationProfile(server, ctx);
  registerDeleteFile(server, ctx);
  registerCompile(server, ctx);
  registerRenderPages(server, ctx);
  registerPdfGeometry(server, ctx);
  registerExtractText(server, ctx);
  registerViewer(server, ctx);
  registerOpenUi(server, ctx);
  registerListComments(server, ctx);
  registerResolveComments(server, ctx);
  registerStatus(server, ctx);
  registerDiff(server, ctx);
  registerCommit(server, ctx);
  registerPush(server, ctx);
  registerDiscard(server, ctx);
  registerRevert(server, ctx);
  // The third exit from push's dirty-tree refusal: neither publishes the work nor
  // destroys it. Registered beside discard/revert because that is the family it belongs
  // to — path-limited operations that rewrite the working tree under the caller.
  registerShelve(server, ctx);
  registerUnshelve(server, ctx);
  registerListShelves(server, ctx);
  registerResetToRemote(server, ctx);
  registerSearchReferences(server, ctx);
  registerSearchReferencesBatch(server, ctx);
  registerSearchArxiv(server, ctx);
  registerAddCitation(server, ctx);
  registerListReferences(server, ctx);
  registerCheckCitations(server, ctx);
  registerServerInfo(server, ctx);
  registerAddWritingConvention(server, ctx);
  registerListSkills(server, skills, {
    isRegisteredProject: (id) => ctx.projectManager.knownIds().includes(id),
    getSecrets: () => ctx.credentials?.allSecrets() ?? [],
  });
  registerDoctor(server, ctx);
  registerUpdateServer(server, ctx);

  if (!restricted) {
    if (writingGuide) registerWritingGuide(server, writingGuide);
    if (concurrencyGuide) registerConcurrencyGuide(server, concurrencyGuide);
    // The lookup is what keeps a mis-bound argument from becoming an instruction: a client that
    // binds free text positionally can put any word in `project`, so an id that names nothing
    // must render as a question rather than as `Apply it to the project \`please\``.
    registerSkillPrompts(server, skills, {
      isRegisteredProject: (id) => ctx.projectManager.knownIds().includes(id),
    });
  }

  // Only an authenticated remote-device scope gets an assistant and this tool. Ordinary stdio,
  // loopback, discovery and nested agent sessions do not even advertise it.
  if (ctx.remoteChat) {
    registerChatSnapshot(server, ctx);
    if (ctx.remoteFull) registerRemoteAppTools(server, ctx);
  }

  // Last: it wraps the `tools/call` handler the registrations above installed (src/lib/tasks.ts).
  installTasks(server, ctx, shape);
  return server;
}
