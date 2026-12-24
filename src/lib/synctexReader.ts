/**
 * An in-process reader for `<job>.synctex.gz`, so a viewer click maps back to `file:line` on a
 * machine without TeX Live's `synctex` binary — a tectonic-only install, where the CLI the
 * server otherwise shells out to does not exist.
 *
 * The file is gzipped text in SyncTeX's documented format: a header (`Input:<tag>:<path>`,
 * `Unit:`, `Magnification:`, `X Offset:`, `Y Offset:`), then per page `{<n>` … `}<n>` holding box
 * records — `[`/`]` a vbox, `(`/`)` an hbox, `v`/`h` a void box, and the leaves `x` (current
 * point), `k` (kern), `g` (glue), `$` (math) — each `<tag>,<line>[,<column>]:<h>,<v>` followed, for
 * a box, by `:<W>,<H>,<D>`. Positions are in TeX scaled points from the page's top-left corner,
 * `v` downwards to the baseline; a box spans `[v-H, v+D]` vertically and `[h, h+W]` across.
 *
 * The query mirrors what `synctex edit` does closely enough for a comment anchor — it is not a
 * port of it: take the smallest hbox on the page containing the point (a line of text), and
 * within it the last leaf at or before the point's x (the run of text the click fell in); with
 * no hbox under the point, the nearest leaf on the page. The CLI stays the first choice whenever
 * it is installed (`SyncTexService.resolve`); this is the fallback.
 *
 * The file is written by the document's own compile, so its paths are untrusted like every other
 * synctex answer: the caller normalises them onto the project (`normalizeInput`) and `list_comments`
 * withholds one that leaves it.
 */

/** TeX scaled points per PostScript (PDF) point: 65536 sp/pt × 72.27 pt/in ÷ 72 bp/in. */
const SP_PER_BP = 65781.76;

export interface SyncTexHit {
  /** The `Input:` path exactly as the file records it. */
  input: string;
  line: number;
}

interface Box {
  tag: number;
  line: number;
  h: number;
  v: number;
  w: number;
  ht: number;
  dp: number;
  leaves: Leaf[];
}

interface Leaf {
  tag: number;
  line: number;
  h: number;
  v: number;
}

const RECORD =
  /^([[(vhxkg$])(\d+),(\d+)(?:,-?\d+)?:(-?\d+),(-?\d+)(?::(-?\d+)(?:,(-?\d+),(-?\d+))?)?/;
const INPUT_LINE = /^Input:(\d+):(.*)$/;
const SCALE_LINE = /^(Unit|Magnification|X Offset|Y Offset):(-?[\d.]+)$/;

interface SyncTexScale {
  unit: number;
  mag: number;
  xOff: number;
  yOff: number;
}

function createSyncTexScale(): SyncTexScale {
  return { unit: 1, mag: 1000, xOff: 0, yOff: 0 };
}

function parseHeaderLine(
  line: string,
  scale: SyncTexScale,
  onInput: (tag: number, inputPath: string) => void,
): boolean {
  const c = line[0];
  if (c !== 'I' && c !== 'U' && c !== 'M' && c !== 'X' && c !== 'Y') return false;
  const input = INPUT_LINE.exec(line);
  if (input) {
    if (input[2]) onInput(Number(input[1]), input[2]);
    return true;
  }
  const kv = SCALE_LINE.exec(line);
  if (!kv) return false;
  const n = Number(kv[2]);
  if (kv[1] === 'Unit') scale.unit = n || 1;
  else if (kv[1] === 'Magnification') scale.mag = n || 1000;
  else if (kv[1] === 'X Offset') scale.xOff = n;
  else scale.yOff = n;
  return true;
}

function syncTexScaleFactor(scale: SyncTexScale): number {
  return (scale.unit * scale.mag) / 1000 / SP_PER_BP;
}

/**
 * Resolve a point on 1-based `page`, `x`/`y` in PDF points from the page's top-left, against the
 * text of a synctex file. `null` when the page is absent or nothing on it carries a line.
 */
export function synctexEditQuery(
  text: string,
  page: number,
  x: number,
  y: number,
): SyncTexHit | null {
  const inputs = new Map<number, string>();
  const scaleInfo = createSyncTexScale();

  const lines = text.split(/\r?\n/);
  let i = 0;
  // Header (and any `Input:` line anywhere: engines may declare inputs after `Content:`).
  const header = (l: string): boolean =>
    parseHeaderLine(l, scaleInfo, (tag, inputPath) => inputs.set(tag, inputPath));

  // Find the page.
  const open = `{${page}`;
  for (; i < lines.length; i++) {
    const l = lines[i] ?? '';
    if (l === open) break;
    header(l);
  }
  if (i >= lines.length) return null;

  // The point, in the file's own units.
  const scale = syncTexScaleFactor(scaleInfo);
  const px = (x - scaleInfo.xOff / SP_PER_BP) / scale;
  const py = (y - scaleInfo.yOff / SP_PER_BP) / scale;

  const hboxes: Box[] = [];
  const allLeaves: Leaf[] = [];
  const stack: Box[] = [];
  for (i++; i < lines.length; i++) {
    const l = lines[i] ?? '';
    if (l === `}${page}`) break;
    if (l === ')' || l === ']') {
      stack.pop();
      continue;
    }
    if (header(l)) continue;
    const m = RECORD.exec(l);
    if (!m) continue;
    const kind = m[1];
    const tag = Number(m[2]);
    const line = Number(m[3]);
    const h = Number(m[4]);
    const v = Number(m[5]);
    if (kind === '(' || kind === '[') {
      const box: Box = {
        tag,
        line,
        h,
        v,
        w: Number(m[6] ?? 0),
        ht: Number(m[7] ?? 0),
        dp: Number(m[8] ?? 0),
        leaves: [],
      };
      if (kind === '(') hboxes.push(box);
      stack.push(box);
      continue;
    }
    // `v`/`h` void boxes and the leaves all anchor a position.
    const leaf: Leaf = { tag, line, h, v };
    allLeaves.push(leaf);
    const parent = stack[stack.length - 1];
    if (parent) parent.leaves.push(leaf);
  }

  const located = (r: { tag: number; line: number }): SyncTexHit | null => {
    const input = inputs.get(r.tag);
    return input !== undefined && r.line > 0 ? { input, line: r.line } : null;
  };

  // The smallest hbox containing the point: one output line, or a word box inside it.
  let best: Box | undefined;
  for (const b of hboxes) {
    if (px < b.h || px > b.h + b.w || py < b.v - b.ht || py > b.v + b.dp) continue;
    if (!best || b.w * (b.ht + b.dp) < best.w * (best.ht + best.dp)) best = b;
  }
  if (best) {
    const leaves = best.leaves.filter((f) => located(f));
    let pick: Leaf | undefined;
    for (const f of leaves) if (f.h <= px && (!pick || f.h >= pick.h)) pick = f;
    pick ??= leaves[0];
    const hit = pick ? located(pick) : located(best);
    if (hit) return hit;
  }

  // Nothing under the point: the nearest leaf on the page.
  let near: Leaf | undefined;
  let nearD = Infinity;
  for (const f of allLeaves) {
    if (!located(f)) continue;
    const d = (f.h - px) ** 2 + (f.v - py) ** 2;
    if (d < nearD) {
      nearD = d;
      near = f;
    }
  }
  return near ? located(near) : null;
}

/** A rectangle on a page, in PDF points from the page's top-left corner. */
export interface PdfRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Where a source line was typeset: the first page that shows it, and its output lines there. */
export interface SyncTexView {
  page: number;
  rects: PdfRect[];
  /** The line actually found: the asked one, or the nearest that typeset something. */
  line: number;
}

/** Output lines returned for one source line: a paragraph written on one line fills a page at most. */
const MAX_VIEW_RECTS = 80;

/**
 * The other direction: where `line` of the input(s) `isInput` accepts was typeset. A line that
 * typeset nothing (a comment, a blank, a `\\begin`) answers with the next one that did, else the one
 * before. `null` when the file put nothing in the PDF. Like the query above it reads the file
 * rather than port the CLI's algorithm: every leaf carries its source line, and the hbox around it
 * is the output line to show.
 */
export function synctexViewQuery(
  text: string,
  isInput: (input: string) => boolean,
  line: number,
): SyncTexView | null {
  const tags = new Set<number>();
  const scaleInfo = createSyncTexScale();
  let page = 0;
  const stack: Array<Rect | undefined> = [];
  interface Rect {
    h: number;
    v: number;
    w: number;
    ht: number;
    dp: number;
  }
  /** Source line → its first page, and the output lines on it. */
  const found = new Map<number, { page: number; boxes: Set<Rect> }>();

  for (const l of text.split(/\r?\n/)) {
    if (
      parseHeaderLine(l, scaleInfo, (tag, inputPath) => {
        if (isInput(inputPath)) tags.add(tag);
      })
    ) {
      continue;
    }
    const c = l[0];
    if (c === '{') {
      page = Number(l.slice(1));
      stack.length = 0;
      continue;
    }
    if (c === ')' || c === ']') {
      stack.pop();
      continue;
    }
    const m = RECORD.exec(l);
    if (!m) continue;
    const kind = m[1];
    if (kind === '(' || kind === '[') {
      const box: Rect = {
        h: Number(m[4]),
        v: Number(m[5]),
        w: Number(m[6] ?? 0),
        ht: Number(m[7] ?? 0),
        dp: Number(m[8] ?? 0),
      };
      stack.push(kind === '(' ? box : undefined);
      continue;
    }
    const at = Number(m[3]);
    if (at <= 0 || !tags.has(Number(m[2]))) continue;
    const box = stack[stack.length - 1];
    if (!box || box.w <= 0) continue;
    const seen = found.get(at);
    if (!seen) found.set(at, { page, boxes: new Set([box]) });
    else if (seen.page === page && seen.boxes.size < MAX_VIEW_RECTS) seen.boxes.add(box);
  }

  let best: number | undefined;
  for (const at of found.keys()) {
    if (best === undefined) best = at;
    else if (at >= line ? best < line || at < best : best < line && at > best) best = at;
  }
  const hit = best === undefined ? undefined : found.get(best);
  if (best === undefined || !hit) return null;
  const scale = syncTexScaleFactor(scaleInfo);
  return {
    page: hit.page,
    line: best,
    rects: [...hit.boxes].map((b) => ({
      x: b.h * scale + scaleInfo.xOff / SP_PER_BP,
      y: (b.v - b.ht) * scale + scaleInfo.yOff / SP_PER_BP,
      w: b.w * scale,
      h: (b.ht + b.dp) * scale,
    })),
  };
}
