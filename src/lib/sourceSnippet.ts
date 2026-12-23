import path from 'node:path';
import { splitLines } from './lines.js';
import { isViewableDocument } from './docComments.js';

/** Source lines of context on either side of the reported line — 2 + the line itself + 2 = 5. */
export const SNIPPET_CONTEXT_LINES = 2;

/**
 * Longest snippet line kept, before an ellipsis. A `.tex` line has no length limit: a document with
 * its whole body on one line (a converted or generated file) would otherwise put megabytes into the
 * result text *and* again into `structuredContent`. Two hundred characters is more than enough to
 * recognise where you are, and caps a whole snippet at ~1KB.
 */
export const MAX_SNIPPET_LINE_CHARS = 200;

/**
 * Files the server will open to show context.
 *
 * A compile log is **document-controlled**: `\typeout{creds.txt:1: Undefined control sequence.}`
 * prints a line indistinguishable from a real `-file-line-error` diagnostic, and without this the
 * server would read that file and echo it back. Restricting to the kinds of file a LaTeX
 * diagnostic can genuinely belong to costs nothing real and takes the interesting targets off the
 * table. It matters most for a `mode: 'local'` project registered over a working directory, where
 * the neighbours are the user's own files.
 */
const SOURCE_EXT = new Set([
  '.tex',
  '.ltx',
  '.sty',
  '.cls',
  '.def',
  '.clo',
  '.bib',
  '.bbl',
  '.bst',
  '.tikz',
  '.pgf',
]);

export interface SourceSnippet {
  /** The source lines, newline-joined, each truncated to {@link MAX_SNIPPET_LINE_CHARS}. */
  snippet: string;
  /** 1-based source line of the snippet's first line, so the caller can number it. */
  snippetStartLine: number;
}

/** The slice of `FileService` the reporting guard needs — narrow so tests can hand in a stub. */
export interface LinkChecker {
  leavesProjectThroughLink(projectDir: string, relPath: string): Promise<boolean>;
}

/** The slice of `FileService` this needs — narrow so tests can hand in a stub. */
export interface SnippetReader extends LinkChecker {
  read(
    projectDir: string,
    opts: { path: string; recordBaseline?: boolean; strictLinks?: boolean },
  ): Promise<{ content: string; note?: string }>;
}

/**
 * Ceiling on how many distinct log-named paths are resolved to decide whether they may be handed
 * back. A document that names more than this many distinct files in its diagnostics is already
 * outside what any of this is for; past the cap a path is withheld rather than trusted unchecked,
 * because the two costs are not symmetric — hiding a location costs a `file`/`line` in the result,
 * offering an unverified one costs a file outside the project.
 */
export const MAX_REPORTED_PATH_CHECKS = 200;

/** Paths held back from the result, and **why** — the two reasons are not the same claim. */
export interface WithheldPaths {
  /** Every path withheld, whichever reason: what {@link withoutUnopenableLocation} keys on. */
  all: Set<string>;
  /** Of those, how many were resolved and really do leave the project through a symlink. */
  escaped: number;
  /** Of those, how many were never resolved at all, being past {@link MAX_REPORTED_PATH_CHECKS}. */
  unchecked: number;
}

/**
 * Of the paths these diagnostics name, the ones that must not be handed back as openable.
 *
 * A compile log and a synctex record are both written by the *document*, and a path out of one is
 * offered to the caller as somewhere to read next (`compile`'s `file`, `list_comments`' `file`).
 * Refusing only the server's own read leaves the guard one hop deep: the document chooses the
 * path, the server declines to read it, and then tells the caller they may. Resolved once per
 * distinct path, since a failing document names the same few files over and over.
 *
 * The two reasons are counted apart because they say different things. A path that escaped was
 * looked at and found to leave the project. A path past the cap was never looked at — withholding
 * it is caution, and reporting it as an escape accuses the document of something nobody checked,
 * which sends the caller hunting for a symlink that is not there.
 */
export async function unopenablePaths(
  files: LinkChecker,
  projectDir: string,
  diagnostics: Array<{ file?: string }>,
): Promise<WithheldPaths> {
  const distinct = new Set<string>();
  for (const d of diagnostics) if (d.file) distinct.add(d.file);
  const distinctList = [...distinct];
  const toCheck = distinctList.slice(0, MAX_REPORTED_PATH_CHECKS);
  const all = new Set<string>();
  let escaped = 0;
  const unchecked = Math.max(0, distinctList.length - MAX_REPORTED_PATH_CHECKS);
  for (let i = MAX_REPORTED_PATH_CHECKS; i < distinctList.length; i++) {
    all.add(distinctList[i]!);
  }
  const LINK_CHECK_CONCURRENCY = 8;
  for (let i = 0; i < toCheck.length; i += LINK_CHECK_CONCURRENCY) {
    const batch = toCheck.slice(i, i + LINK_CHECK_CONCURRENCY);
    const results = await Promise.all(
      batch.map((file) => files.leavesProjectThroughLink(projectDir, file)),
    );
    for (let j = 0; j < batch.length; j++) {
      if (results[j]) {
        all.add(batch[j]!);
        escaped++;
      }
    }
  }
  return { all, escaped, unchecked };
}

/**
 * The diagnostic without the location, when its path is not ours to hand back. The message is
 * kept: that the document failed is true whatever its log named, and dropping the whole
 * diagnostic would hide a real error behind a path problem.
 *
 * The **snippet goes with it**. It is five lines numbered from `snippetStartLine` and rendered
 * against `line`, so source with no location to put it against is at best unreadable — and where
 * the path escaped, it is source from outside the project, which is the thing being withheld.
 */
export function withoutUnopenableLocation<
  T extends { file?: string; line?: number; snippet?: string; snippetStartLine?: number },
>(diagnostic: T, unopenable: Set<string>): T {
  if (!diagnostic.file || !unopenable.has(diagnostic.file)) return diagnostic;
  return {
    ...diagnostic,
    file: undefined,
    line: undefined,
    snippet: undefined,
    snippetStartLine: undefined,
  };
}

/**
 * Whether a path is one to open for context at all — decided without touching the disk, so a log
 * full of paths that could never be shown does not cost a read each.
 */
export function isReadableSourcePath(file: string): boolean {
  if (path.posix.isAbsolute(file) || path.win32.isAbsolute(file)) return false;
  if (file.split(/[\\/]/).includes('..')) return false;
  return SOURCE_EXT.has(path.posix.extname(file.toLowerCase()));
}

/**
 * One line, cut to {@link MAX_SNIPPET_LINE_CHARS} — on a character boundary. `slice` counts UTF-16
 * code units, so a cut landing between the halves of an astral character (an emoji, a rare CJK
 * ideograph, a maths alphanumeric) leaves a lone surrogate: not text, and something JSON encoders
 * either reject or silently replace on its way through `structuredContent`. Backing off the
 * orphaned half loses one character from a line that is already elided.
 */
function clip(line: string): string {
  if (line.length <= MAX_SNIPPET_LINE_CHARS) return line;
  const last = line.charCodeAt(MAX_SNIPPET_LINE_CHARS - 1);
  const isLeadingHalf = last >= 0xd800 && last <= 0xdbff;
  return `${line.slice(0, MAX_SNIPPET_LINE_CHARS - (isLeadingHalf ? 1 : 0))}…`;
}

/**
 * Cut the context around `line` out of a file's already-split lines. Returns undefined when the
 * file has no such line — a log or a synctex record can point past the end of a file that has since
 * been shortened, and five lines that stop short of the reported one are worse than none: they
 * carry line numbers the reader trusts and no marker to show the reported line is not among them.
 */
export function sliceSnippet(lines: string[], line: number): SourceSnippet | undefined {
  if (lines.length === 0 || (lines.length === 1 && lines[0] === '')) return undefined; // empty file
  if (!Number.isInteger(line) || line < 1 || line > lines.length) return undefined;
  const startLine = Math.max(1, line - SNIPPET_CONTEXT_LINES);
  const end = Math.min(lines.length, line + SNIPPET_CONTEXT_LINES);
  return {
    snippet: lines
      .slice(startLine - 1, end)
      .map(clip)
      .join('\n'),
    snippetStartLine: startLine,
  };
}

/**
 * Read one source file into lines, or undefined when it is not ours to open, is not there, or has
 * nothing to show. Never records a revision baseline, and never follows a symlink out of the
 * project: showing context is the server's own initiative acting on a path the *document* named,
 * not the caller reading a file they chose (see `FileService.read` and `setLinkPolicy`). A file that has moved, sits
 * outside the project, or is over the read cap is skipped silently — missing context is not a
 * failure worth reporting, only worth counting.
 */
export async function readSourceLines(
  files: SnippetReader,
  projectDir: string,
  file: string,
): Promise<string[] | undefined> {
  if (!isReadableSourcePath(file)) return undefined;
  try {
    const { content, note } = await files.read(projectDir, {
      path: file,
      recordBaseline: false,
      // The path came from a compile log or a synctex record, both of which the document
      // controls — so a symlink out of the project is refused here even in a project whose
      // owner opted into following the links they put there.
      strictLinks: true,
    });
    if (note) return undefined; // binary, or over the read cap
    return splitLines(content);
  } catch {
    return undefined; // moved, deleted, outside the project, or behind a symlink out of it
  }
}

/**
 * {@link readSourceLines} for a comment made on a markdown document in the viewer. That path came
 * from no log or synctex record: it is the document the viewer was asked to open, already read
 * through the sandbox — so the source-extension gate, which exists for paths a *document* names,
 * gives way to `isViewableDocument`, and the read follows the owner's link policy exactly as the
 * viewer's own read of it did. Records no baseline, for the same reason {@link readSourceLines}
 * does not.
 */
export async function readDocumentLines(
  files: SnippetReader,
  projectDir: string,
  document: string,
): Promise<string[] | undefined> {
  if (!isViewableDocument(document)) return undefined;
  try {
    const { content, note } = await files.read(projectDir, {
      path: document,
      recordBaseline: false,
    });
    if (note) return undefined;
    return splitLines(content);
  } catch {
    return undefined;
  }
}

/** Read one file and cut the context around `line` out of it. */
export async function readSnippet(
  files: SnippetReader,
  projectDir: string,
  file: string,
  line: number,
): Promise<SourceSnippet | undefined> {
  const lines = await readSourceLines(files, projectDir, file);
  return lines && sliceSnippet(lines, line);
}

/**
 * Render a snippet as numbered source lines with `markLine` marked, so the context survives for a
 * client that strips `structuredContent` and only shows the result text.
 */
export function formatSnippet(
  s: { snippet?: string; snippetStartLine?: number },
  markLine?: number,
  indent = '    ',
): string {
  const { snippet, snippetStartLine } = s;
  if (snippet === undefined || snippetStartLine === undefined) return '';
  const lines = snippet.split('\n');
  const width = String(snippetStartLine + lines.length - 1).length;
  return lines
    .map((text, i) => {
      const no = snippetStartLine + i;
      const marker = no === markLine ? '>' : ' ';
      return `${indent}${marker} ${String(no).padStart(width)} | ${text}`;
    })
    .join('\n');
}
