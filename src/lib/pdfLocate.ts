import path from 'node:path';
import { stat } from 'node:fs/promises';
import type { AppContext } from '../context.js';
import type { ServerConfig } from '../types.js';
import { buildPdfPath, ensureBuildRoot } from '../services/compiler.js';
import { quoteId } from './projectId.js';
import {
  assertRegisteredRootExists,
  describeRootSource,
  resolveRootFile,
  type ResolvedRoot,
} from './rootFile.js';
import { readAuxFloats } from './auxFloats.js';
import {
  LABEL_LOOKUP_MAX,
  labelRefusalMessage,
  pdfLabelPageReader,
  resolveLabelPages,
  type LabelPagePlan,
} from './labelPages.js';
import {
  findVariantPdf,
  locateVariantPdf,
  resolveVariantBuild,
  type VariantPaths,
} from './variants.js';

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

/** The PDF the viewer shows, and the build PDF whose `.synctex.gz` maps a click on it to source. */
export interface ViewerPdf {
  /** The file the viewer serves. */
  pdf: string;
  /**
   * The PDF to resolve a click through with synctex — the same file as `pdf` when that is the
   * root's own build, and `null` when `pdf` is the surfaced fallback, which may be another
   * root's and has no synctex of its own beside it.
   */
  synctexPdf: string | null;
}

/**
 * Locate the PDF the viewer shows for a project without recompiling, and the synctex source a
 * click on it resolves through — ONE decision, so the two can never name different roots.
 *
 * It follows {@link locateRootPdf}'s rule for an unnamed root that reads no `.aux`: the viewer's root
 * (the registered `rootFile`, else the detected one — `resolveRootFile`) and its build-dir PDF first, in
 * every workspace mode. Unlike the PDF tools, the viewer never counts a registered root as named, so
 * it falls back to the surfaced copy for one too. It used to prefer the surfaced copy
 * (`<workspace>/<id>.pdf`), which holds whichever root compiled LAST, while a comment's click was
 * mapped through the detected root's build synctex — so after compiling a supplement the viewer
 * showed the supplement and filed each comment against the main document's file and line,
 * silently. The surfaced copy is still shown when the build PDF is gone (a wiped temp dir), but
 * then `synctexPdf` is `null` and a click is kept without a source location rather than mapped
 * through a synctex that may belong to a different document.
 *
 * Returns undefined when nothing has been compiled yet.
 */
export async function locateViewerPdf(
  config: ServerConfig,
  id: string,
  dir: string,
  rootFile: string,
): Promise<ViewerPdf | undefined> {
  const built = buildPdfPath(dir, rootFile);
  const pdf = await locateRootPdf(config, id, dir, rootFile, {
    rootNamed: false,
    readsAux: false,
  });
  if (pdf === undefined) return undefined;
  return { pdf, synctexPdf: pdf === built ? built : null };
}

/** What ties a PDF-reading call to one particular root — see {@link locateRootPdf}. */
export interface RootPdfRequest {
  /**
   * The root was named — by the call's `rootFile` or by the project's registered one — rather than
   * left to auto-detection (`resolveRootFile`'s `source !== 'detected'`).
   */
  rootNamed: boolean;
  /** The call also reads the root's build-dir `.aux` (`labels`, or pdf_geometry's `floats`). */
  readsAux: boolean;
}

/**
 * Locate the compiled PDF for ONE root, for the tools that read it (`render_pages`,
 * `extract_text`, `pdf_geometry`) and for the viewer ({@link locateViewerPdf}). It prefers the
 * root's own build-dir PDF (`buildPdfPath(dir, rootFile)`), in every workspace mode.
 *
 * Why not the surfaced copy: `<workspace>/<id>.pdf` is ONE file per project that `compile`
 * overwrites with whichever root it built LAST, while the build dir keeps a PDF and an `.aux`
 * per root. A call that resolves `labels`/`floats` through the requested root's `.aux` and then
 * opens the surfaced copy pairs one root's page numbers with another root's pages — a label on
 * `main.tex`'s page 3 read back as the supplement's page 3, with no refusal. Reading the build
 * PDF also makes the answer independent of `surfacePdf`.
 *
 * The surfaced copy is still a fallback, but only when nothing ties the call to one root: no
 * `rootFile` named and no `.aux` read. There it is honestly "the last compiled PDF" the tools
 * promise, and it outlives a wiped temp build dir. Once a root is named, or an `.aux` is read, a
 * missing build PDF returns undefined (the caller says "compile first") rather than a copy that
 * may belong to a different root.
 *
 * It verifies the build root first ({@link ensureBuildRoot}) and throws its refusal. Every PDF
 * reader's main-build route comes through here — `render_pages`, `extract_text`, `pdf_geometry`
 * (every kind, `floats` alone included) and the viewer — so the `.aux`/`.log` those tools read
 * next, and the PNGs `render_pages` writes, sit under a root already judged. The variant route is
 * covered by `resolveVariantBuild` instead.
 */
export async function locateRootPdf(
  config: ServerConfig,
  id: string,
  dir: string,
  rootFile: string,
  request: RootPdfRequest,
): Promise<string | undefined> {
  // The build root is judged before anything under it is stat'ed, as a compile judges it before
  // building (#215): a root planted as a link to another user's directory would hand this reader
  // a forged PDF. Fail closed — even the surfaced fallback is not offered past a refused root.
  await ensureBuildRoot();
  const built = buildPdfPath(dir, rootFile);
  if (await exists(built)) return built;
  if (config.surfacePdf && !request.rootNamed && !request.readsAux) {
    const surfaced = path.join(config.workspaceRoot, `${id}.pdf`);
    if (await exists(surfaced)) return surfaced;
  }
  return undefined;
}

export interface ResolveBuildPdfOptions {
  toolName: string;
  rootFile: string | undefined;
  variant: string | undefined;
  readsAux: boolean;
  /**
   * Default true: throw when no PDF exists. Set false for callers like `pdf_geometry` with
   * `kinds: ['floats']` that may proceed without a PDF.
   */
  requirePdf?: boolean;
}

export interface ResolvedBuildPdf<TPdf extends string | undefined = string> {
  v: { rootFile: string; paths: VariantPaths } | undefined;
  resolved: ResolvedRoot;
  root: string;
  pdfPath: TPdf;
}

/**
 * Resolve the target build (variant or main), its root file, and its compiled PDF for the
 * PDF-reading tools (`render_pages`, `extract_text`, `pdf_geometry`). Must run inside the caller's
 * `runExclusive` lock so the root check, PDF lookup, and subsequent reads observe one build.
 *
 * No baseline is recorded by any `FileService` read here (see `rootFile.ts`).
 */
export async function resolveBuildPdf(
  ctx: Pick<AppContext, 'config' | 'files' | 'projectManager'>,
  id: string,
  dir: string,
  opts: ResolveBuildPdfOptions & { requirePdf: false },
): Promise<ResolvedBuildPdf<string | undefined>>;
export async function resolveBuildPdf(
  ctx: Pick<AppContext, 'config' | 'files' | 'projectManager'>,
  id: string,
  dir: string,
  opts: ResolveBuildPdfOptions & { requirePdf?: true },
): Promise<ResolvedBuildPdf<string>>;
export async function resolveBuildPdf(
  ctx: Pick<AppContext, 'config' | 'files' | 'projectManager'>,
  id: string,
  dir: string,
  opts: ResolveBuildPdfOptions,
): Promise<ResolvedBuildPdf<string | undefined>> {
  // A variant (an overlay compile's what-if build) is read from its own out/ and nowhere else:
  // its root, its PDF, and its .aux.
  const v =
    opts.variant !== undefined
      ? await resolveVariantBuild(dir, id, opts.variant, opts.rootFile)
      : undefined;
  // A registered root ties the call to one root as an explicit one does (resolveRootFile).
  const resolved: ResolvedRoot = v
    ? { rootFile: v.rootFile, source: 'argument' as const }
    : await resolveRootFile(
        ctx.files,
        dir,
        ctx.projectManager.registeredRootFile(id),
        opts.rootFile,
      );
  const root = resolved.rootFile;
  // A registered root that is not in the project is refused in its own words (the main build
  // only — a variant carries its own root): it otherwise read as "No compiled PDF found … Run
  // compile first", even right after another root compiled.
  if (!v) await assertRegisteredRootExists(ctx.files, dir, id, resolved);
  // The ROOT's build PDF, never the surfaced copy once a root is named or an .aux is read: the
  // surfaced copy holds whichever root compiled last, and pairing it with this root's .aux would
  // read another root's pages (see locateRootPdf).
  const requirePdf = opts.requirePdf ?? true;
  const pdfPath =
    v && opts.variant !== undefined
      ? requirePdf
        ? await locateVariantPdf(opts.variant, v)
        : await findVariantPdf(v)
      : await locateRootPdf(ctx.config, id, dir, root, {
          rootNamed: resolved.source !== 'detected',
          readsAux: opts.readsAux,
        });
  if (requirePdf && !pdfPath) {
    throw new Error(
      `No compiled PDF found for project ${quoteId(id)}${describeRootSource(resolved)}. Run compile first, then ${opts.toolName}.`,
    );
  }
  return { v, resolved, root, pdfPath };
}

/**
 * Resolve `\label{...}` keys to 1-based PDF page indices through the build's `.aux` (and `.log`
 * shipouts / PDF `/PageLabels`). Must run inside the caller's `runExclusive` lock alongside the
 * PDF read it feeds. Refuses the whole call if any label fails to resolve.
 *
 * No baseline is recorded: `readAuxFloats` uses `node:fs` directly, and the `.aux` is not a
 * caller-named project file.
 */
export async function resolveLabelsForPdf(
  pdfRenderer: AppContext['pdfRenderer'],
  dir: string,
  root: string,
  pdfPath: string,
  labels: string[],
  variantBuildDir?: string,
): Promise<LabelPagePlan> {
  // `pdfPath` pairs the lookup with the PDF whose timestamps are compared (a finished compile
  // writes the .aux first) and must match the PDF the reader below opens.
  const aux = await readAuxFloats(dir, root, {
    max: LABEL_LOOKUP_MAX,
    shipouts: true,
    pdfPath,
    ...(variantBuildDir !== undefined ? { buildDir: variantBuildDir } : {}),
  });
  const labelPlan = await resolveLabelPages(labels, aux, pdfLabelPageReader(pdfRenderer, pdfPath));
  if (labelPlan.failed.length > 0) {
    throw new Error(labelRefusalMessage(labelPlan, aux));
  }
  return labelPlan;
}
