import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import {
  SHARED_COMMENTS_DIR,
  SHARED_COMMENTS_HISTORY_DIR,
  SharedCommentStore,
} from '../../src/services/sharedCommentStore.js';

const execFileAsync = promisify(execFile);

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

describe('SharedCommentStore', () => {
  let dir: string;
  let store: SharedCommentStore;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'wlm-shared-comments-'));
    store = new SharedCommentStore();
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('returns an empty list when the comments directory does not exist', async () => {
    expect(await store.read(dir)).toEqual([]);
    expect(await store.readHistory(dir)).toEqual([]);
    expect(await store.list(dir, '')).toEqual([]);
  });

  it('stores each thread in its own JSON file under .weblatexmcp/comments/', async () => {
    const first = await store.add(dir, {
      page: 2,
      x: 12.5,
      y: 34.5,
      file: 'intro.tex',
      line: 17,
      quote: 'quantum advantage',
      rects: [[1, 2, 3, 4]],
      note: 'Check citation here.',
      author: 'Alice',
    });
    const second = await store.add(dir, { note: 'Second thread', author: 'Bob', page: 3 });

    expect(first.id).toMatch(/^sc-/);
    expect(first.surface).toBe('');
    expect(first.author).toBe('Alice');
    expect(first.resolved).toBe(false);
    expect(first.file).toBe('intro.tex');
    expect(first.line).toBe(17);
    expect(first.messages).toHaveLength(1);
    expect(first.messages[0]).toMatchObject({
      author: 'Alice',
      text: 'Check citation here.',
    });

    const firstFile = path.join(dir, SHARED_COMMENTS_DIR, `${first.id}.json`);
    const secondFile = path.join(dir, SHARED_COMMENTS_DIR, `${second.id}.json`);
    expect(await exists(firstFile)).toBe(true);
    expect(await exists(secondFile)).toBe(true);

    const raw = await readFile(firstFile, 'utf8');
    expect(raw.endsWith('\n')).toBe(true);
    const parsed = JSON.parse(raw) as { version: number; id: string };
    expect(parsed.version).toBe(1);
    expect(parsed.id).toBe(first.id);

    // Reload from a brand-new store instance.
    const reloaded = new SharedCommentStore();
    expect(await reloaded.read(dir)).toEqual([first, second]);
  });

  it('supports replies, resolve/reopen, archive, and soft-delete into history/', async () => {
    const t = await store.add(dir, { note: 'Initial point', author: 'Alice', page: 1 });
    const activePath = path.join(dir, SHARED_COMMENTS_DIR, `${t.id}.json`);
    const histPath = path.join(dir, SHARED_COMMENTS_HISTORY_DIR, `${t.id}.json`);

    const replied = await store.reply(dir, t.id, { text: 'Good catch, fixed.', author: 'Bob' });
    expect(replied).not.toBeNull();
    expect(replied!.messages).toHaveLength(2);
    expect(replied!.messages[1]).toMatchObject({ author: 'Bob', text: 'Good catch, fixed.' });
    expect(await store.reply(dir, 'sc-missing', { text: 'hello' })).toBeNull();

    const resolved = await store.setResolved(dir, t.id, true, 'Bob');
    expect(resolved).not.toBeNull();
    expect(resolved!.resolved).toBe(true);
    expect(resolved!.resolvedBy).toBe('Bob');
    expect(resolved!.resolvedAt).toBeTruthy();
    expect(await exists(activePath)).toBe(true);

    const reopened = await store.setResolved(dir, t.id, false, 'Alice');
    expect(reopened).not.toBeNull();
    expect(reopened!.resolved).toBe(false);
    expect(reopened!.resolvedAt).toBeUndefined();
    expect(reopened!.resolvedBy).toBeUndefined();
    expect(await store.setResolved(dir, 'sc-missing', true)).toBeNull();

    // Soft-delete moves thread file to history/ with deletedAt + deletedBy.
    expect(await store.remove(dir, t.id, 'Alice')).toBe(true);
    expect(await store.remove(dir, t.id)).toBe(false);
    expect(await exists(activePath)).toBe(false);
    expect(await exists(histPath)).toBe(true);
    expect(await store.read(dir)).toEqual([]);

    const history = await store.readHistory(dir);
    expect(history).toHaveLength(1);
    expect(history[0]!.id).toBe(t.id);
    expect(history[0]!.deletedAt).toBeTruthy();
    expect(history[0]!.deletedBy).toBe('Alice');
    expect((await store.read(dir, { includeHistory: true })).map((x) => x.id)).toEqual([t.id]);

    // Archive also moves thread file to history/ with archivedAt.
    const t2 = await store.add(dir, { note: 'Archive me', author: 'Carol', page: 2 });
    const archived = await store.archive(dir, t2.id, 'Carol');
    expect(archived).not.toBeNull();
    expect(archived!.archivedAt).toBeTruthy();
    expect(archived!.resolved).toBe(true);
    expect(await exists(path.join(dir, SHARED_COMMENTS_DIR, `${t2.id}.json`))).toBe(false);
    expect(await exists(path.join(dir, SHARED_COMMENTS_HISTORY_DIR, `${t2.id}.json`))).toBe(true);
    expect((await store.readHistory(dir)).map((x) => x.id).sort()).toEqual([t.id, t2.id].sort());
  });

  it('refuses path-traversal and malformed thread IDs', async () => {
    const t = await store.add(dir, { note: 'Safe thread', page: 1 });
    const outsideFile = path.join(dir, 'outside.json');
    await writeFile(outsideFile, JSON.stringify({ id: 'outside', createdAt: '2026-01-01' }));

    for (const badId of [
      '',
      '.',
      '..',
      '../outside',
      '..\\outside',
      'a/b',
      'a\\b',
      'sc..1',
      'has space',
      'a'.repeat(81),
    ]) {
      expect(await store.reply(dir, badId, { text: 'x' }), badId).toBeNull();
      expect(await store.setResolved(dir, badId, true), badId).toBeNull();
      expect(await store.archive(dir, badId), badId).toBeNull();
      expect(await store.remove(dir, badId), badId).toBe(false);
    }

    expect(await exists(outsideFile)).toBe(true);
    expect((await store.read(dir)).map((x) => x.id)).toEqual([t.id]);
  });

  it('filters threads by surface', async () => {
    const pdf = await store.add(dir, { note: 'PDF note', page: 1 });
    const doc = await store.add(dir, { surface: 'review.md', note: 'Doc note' });
    const otherDoc = await store.add(dir, { surface: 'notes.md', note: 'Other doc note' });

    expect((await store.list(dir)).map((t) => t.id).sort()).toEqual(
      [pdf.id, doc.id, otherDoc.id].sort(),
    );
    expect((await store.list(dir, '')).map((t) => t.id)).toEqual([pdf.id]);
    expect((await store.list(dir, 'review.md')).map((t) => t.id)).toEqual([doc.id]);
    expect(await store.list(dir, 'missing.md')).toEqual([]);
  });

  it('skips corrupt JSON files safely without affecting healthy threads', async () => {
    const commentsDir = path.join(dir, SHARED_COMMENTS_DIR);
    await mkdir(commentsDir, { recursive: true });
    await writeFile(path.join(commentsDir, 'corrupt.json'), '{not valid json!!!', 'utf8');
    await writeFile(path.join(commentsDir, 'bad-shape.json'), '{"foo":"bar"}', 'utf8');
    expect(await store.read(dir)).toEqual([]);

    const t = await store.add(dir, { note: 'fresh thread' });
    expect(await store.read(dir)).toEqual([t]);
  });

  it('clamps long fields and sanitizes rects', async () => {
    const manyRects = Array.from({ length: 120 }, (_, i) => [i, i + 1, i + 2, i + 3]);
    const badRects = [
      [1, 2, 3],
      [1, 2, Number.NaN, 4],
      [1, Number.POSITIVE_INFINITY, 3, 4],
      'not-a-rect',
    ] as unknown as number[][];

    const t = await store.add(dir, {
      author: 'A'.repeat(200),
      quote: 'q'.repeat(2500),
      note: 'n'.repeat(9000),
      rects: [...badRects, ...manyRects],
    });

    expect(t.author).toHaveLength(120);
    expect(t.quote).toHaveLength(2000);
    expect(t.messages[0]!.text).toHaveLength(8000);
    expect(t.rects).toHaveLength(100);
    expect(t.rects![0]).toEqual([0, 1, 2, 3]);
    expect(t.rects![99]).toEqual([99, 100, 101, 102]);
  });

  it('reads git user.name when available and falls back to Researcher', async () => {
    await execFileAsync('git', ['init', dir]);
    await execFileAsync('git', ['-C', dir, 'config', 'user.name', 'Dr. Ada Lovelace']);
    expect(await store.defaultAuthor(dir)).toBe('Dr. Ada Lovelace');

    const empty = await mkdtemp(path.join(os.tmpdir(), 'wlm-no-git-'));
    const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
    const prevNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
    try {
      process.env.GIT_CONFIG_GLOBAL = '/dev/null';
      process.env.GIT_CONFIG_NOSYSTEM = '1';
      expect(await store.defaultAuthor(empty)).toBe('Researcher');
    } finally {
      if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
      if (prevNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
      else process.env.GIT_CONFIG_NOSYSTEM = prevNoSystem;
      await rm(empty, { recursive: true, force: true });
    }
  });
});
