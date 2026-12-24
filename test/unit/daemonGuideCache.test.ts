import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

const fsStats = vi.hoisted(() => ({
  readFileCalls: [] as string[],
  statErrorFor: null as string | null,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readFile: vi.fn((...args: Parameters<typeof actual.readFile>) => {
      fsStats.readFileCalls.push(String(args[0]));
      return actual.readFile(...args);
    }),
    stat: vi.fn((...args: Parameters<typeof actual.stat>) => {
      if (fsStats.statErrorFor !== null && String(args[0]) === fsStats.statErrorFor) {
        const err = Object.assign(new Error('simulated EACCES'), { code: 'EACCES' });
        return Promise.reject(err);
      }
      return actual.stat(...args);
    }),
  };
});

import { mkdir, mkdtemp, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { loadSessionGuides } from '../../src/lib/sessionGuides.js';
import { runRelay } from '../../src/proxy/relay.js';
import {
  HEADER_CLIENT_ENV,
  HEADER_CONNECTION,
  HEADER_CREDENTIALS,
} from '../../src/daemon/sessionHeaders.js';

interface Fixture {
  dir: string;
  writingPath: string;
  extraPath: string;
  concurrencyPath: string;
  skillsDir: string;
  skillFile: string;
  env: NodeJS.ProcessEnv;
}

const cleanups: Array<() => Promise<unknown>> = [];

beforeEach(() => {
  fsStats.readFileCalls = [];
  fsStats.statErrorFor = null;
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const c of cleanups.splice(0).reverse()) await c().catch(() => {});
});

async function makeFixture(skillBody = 'First skill body'): Promise<Fixture> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wlm-guide-cache-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));

  const writingPath = path.join(dir, 'writing-guide.md');
  const extraPath = path.join(dir, 'extra-guide.md');
  const concurrencyPath = path.join(dir, 'CONCURRENCY.md');
  const skillsDir = path.join(dir, 'skills');
  const skillDir = path.join(skillsDir, 'alpha');
  const skillFile = path.join(skillDir, 'SKILL.md');

  await mkdir(skillDir, { recursive: true });
  await writeFile(writingPath, '# Base writing guide\nUse clear prose.\n');
  await writeFile(extraPath, 'Write lidar, never LiDAR.\n');
  await writeFile(concurrencyPath, '# Concurrency guide\nNever force push.\n');
  await writeFile(skillFile, `---\nname: alpha\ndescription: Alpha skill\n---\n${skillBody}\n`);

  const env: NodeJS.ProcessEnv = {
    WEB_LATEX_MCP_WRITING_GUIDE: writingPath,
    WEB_LATEX_MCP_CONCURRENCY_GUIDE: concurrencyPath,
    WEB_LATEX_MCP_SKILLS_DIR: skillsDir,
  };
  return { dir, writingPath, extraPath, concurrencyPath, skillsDir, skillFile, env };
}

describe('loadSessionGuides stat-keyed cache', () => {
  it('hits cache when nothing changed on disk and avoids mutating cached skills', async () => {
    const f = await makeFixture();
    // Subdirectory without SKILL.md should still allow cache hits.
    await mkdir(path.join(f.skillsDir, 'not-a-skill'), { recursive: true });

    const first = await loadSessionGuides(f.env, f.extraPath);
    expect(first.extraWritingGuideLoaded).toBe(true);
    expect(first.writingGuideHasExtra).toBe(true);
    expect(first.writingGuide).toContain('Write lidar, never LiDAR.');
    expect(first.skills.map((s) => s.name)).toEqual(['alpha']);
    expect(fsStats.readFileCalls.length).toBeGreaterThanOrEqual(4);

    // Mutate caller's returned array; cached entry must stay intact.
    first.skills.pop();

    fsStats.readFileCalls = [];
    const second = await loadSessionGuides(f.env, f.extraPath);
    expect(fsStats.readFileCalls).toEqual([]);
    expect(second.writingGuide).toBe(first.writingGuide);
    expect(second.concurrencyGuide).toBe(first.concurrencyGuide);
    expect(second.skills.map((s) => s.name)).toEqual(['alpha']);
  });

  it('invalidates immediately on extra writing guide append (add_writing_convention)', async () => {
    const f = await makeFixture();
    const first = await loadSessionGuides(f.env, f.extraPath);
    expect(first.writingGuide).not.toContain('Prefer active voice.');

    fsStats.readFileCalls = [];
    await writeFile(f.extraPath, 'Write lidar, never LiDAR.\nPrefer active voice.\n');

    const second = await loadSessionGuides(f.env, f.extraPath);
    expect(fsStats.readFileCalls.length).toBeGreaterThan(0);
    expect(second.writingGuide).toContain('Prefer active voice.');
  });

  it('invalidates on same-size fast overwrite even when mtime is preserved (via ctimeNs)', async () => {
    const f = await makeFixture();
    const fixedTime = new Date('2025-01-01T00:00:00.000Z');
    await writeFile(f.extraPath, 'AAAA-rule\n');
    await utimes(f.extraPath, fixedTime, fixedTime);

    const first = await loadSessionGuides(f.env, f.extraPath);
    expect(first.writingGuide).toContain('AAAA-rule');

    fsStats.readFileCalls = [];
    await writeFile(f.extraPath, 'BBBB-rule\n');
    // Force identical mtime and exact same byte length; ctimeNs still changes.
    await utimes(f.extraPath, fixedTime, fixedTime);

    const second = await loadSessionGuides(f.env, f.extraPath);
    expect(fsStats.readFileCalls.length).toBeGreaterThan(0);
    expect(second.writingGuide).toContain('BBBB-rule');
    expect(second.writingGuide).not.toContain('AAAA-rule');
  });

  it('invalidates on atomic replace with identical size and mtime (via ino)', async () => {
    const f = await makeFixture();
    const fixedTime = new Date('2025-01-01T00:00:00.000Z');
    await writeFile(f.writingPath, '# Guide XXXX\n');
    await utimes(f.writingPath, fixedTime, fixedTime);

    const first = await loadSessionGuides(f.env, f.extraPath);
    expect(first.writingGuide).toContain('# Guide XXXX');

    const tmpPath = path.join(f.dir, 'writing-guide.tmp');
    await writeFile(tmpPath, '# Guide YYYY\n');
    await utimes(tmpPath, fixedTime, fixedTime);
    await rename(tmpPath, f.writingPath);

    fsStats.readFileCalls = [];
    const second = await loadSessionGuides(f.env, f.extraPath);
    expect(fsStats.readFileCalls.length).toBeGreaterThan(0);
    expect(second.writingGuide).toContain('# Guide YYYY');
    expect(second.writingGuide).not.toContain('# Guide XXXX');
  });

  it('invalidates on concurrency guide edit and SKILL.md edits/additions/removals', async () => {
    const f = await makeFixture('Body V1');
    const emptySub = path.join(f.skillsDir, 'beta');
    await mkdir(emptySub, { recursive: true });

    const first = await loadSessionGuides(f.env, undefined);
    expect(first.concurrencyGuide).toContain('Never force push.');
    expect(first.skills).toHaveLength(1);
    expect(first.skills[0]?.body).toBe('Body V1');

    // Edit CONCURRENCY.md
    fsStats.readFileCalls = [];
    await writeFile(f.concurrencyPath, '# Concurrency guide\nAlways rebase cleanly.\n');
    const afterConcurrency = await loadSessionGuides(f.env, undefined);
    expect(fsStats.readFileCalls.length).toBeGreaterThan(0);
    expect(afterConcurrency.concurrencyGuide).toContain('Always rebase cleanly.');

    // Edit existing SKILL.md
    fsStats.readFileCalls = [];
    await writeFile(f.skillFile, '---\nname: alpha\ndescription: Alpha skill\n---\nBody V2\n');
    const afterSkillEdit = await loadSessionGuides(f.env, undefined);
    expect(fsStats.readFileCalls.length).toBeGreaterThan(0);
    expect(afterSkillEdit.skills[0]?.body).toBe('Body V2');

    // Add SKILL.md to previously empty subdir
    fsStats.readFileCalls = [];
    await writeFile(
      path.join(emptySub, 'SKILL.md'),
      '---\nname: beta\ndescription: Beta skill\n---\nBeta body\n',
    );
    const afterSkillAdd = await loadSessionGuides(f.env, undefined);
    expect(fsStats.readFileCalls.length).toBeGreaterThan(0);
    expect(afterSkillAdd.skills.map((s) => s.name)).toEqual(['alpha', 'beta']);

    // Remove skill dir
    fsStats.readFileCalls = [];
    await rm(emptySub, { recursive: true, force: true });
    const afterSkillRemove = await loadSessionGuides(f.env, undefined);
    expect(fsStats.readFileCalls.length).toBeGreaterThan(0);
    expect(afterSkillRemove.skills.map((s) => s.name)).toEqual(['alpha']);
  });

  it('falls back to normal reload on missing files and stat errors', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const f = await makeFixture();
    const missingExtra = path.join(f.dir, 'does-not-exist.md');

    // Missing extra guide: reloads normally, does not cache, picks it up once created.
    const first = await loadSessionGuides(f.env, missingExtra);
    expect(first.extraWritingGuideLoaded).toBe(false);
    expect(first.writingGuideHasExtra).toBe(false);

    fsStats.readFileCalls = [];
    const second = await loadSessionGuides(f.env, missingExtra);
    expect(fsStats.readFileCalls.length).toBeGreaterThan(0);
    expect(second.extraWritingGuideLoaded).toBe(false);

    await writeFile(missingExtra, 'Newly created rule.\n');
    const third = await loadSessionGuides(f.env, missingExtra);
    expect(third.extraWritingGuideLoaded).toBe(true);
    expect(third.writingGuide).toContain('Newly created rule.');

    // Now delete the previously cached extra guide: must invalidate and reload.
    await rm(missingExtra);
    const fourth = await loadSessionGuides(f.env, missingExtra);
    expect(fourth.extraWritingGuideLoaded).toBe(false);
    expect(fourth.writingGuide).not.toContain('Newly created rule.');

    // Simulated non-ENOENT stat error on base guide: falls back to reloading without throwing.
    fsStats.statErrorFor = f.writingPath;
    fsStats.readFileCalls = [];
    const fifth = await loadSessionGuides(f.env, undefined);
    expect(fsStats.readFileCalls.length).toBeGreaterThan(0);
    expect(fifth.writingGuide).toContain('Base writing guide');

    // Missing writing guide / concurrency guide / skills dir all fall back cleanly.
    fsStats.statErrorFor = null;
    const missingEnv: NodeJS.ProcessEnv = {
      WEB_LATEX_MCP_WRITING_GUIDE: path.join(f.dir, 'no-w.md'),
      WEB_LATEX_MCP_CONCURRENCY_GUIDE: path.join(f.dir, 'no-c.md'),
      WEB_LATEX_MCP_SKILLS_DIR: path.join(f.dir, 'no-skills'),
    };
    const missingAll = await loadSessionGuides(missingEnv, undefined);
    expect(missingAll.writingGuide).toBeUndefined();
    expect(missingAll.concurrencyGuide).toBeUndefined();
    expect(missingAll.skills).toEqual([]);
    expect(errSpy).toHaveBeenCalled();
  });
});

describe('relay control-request header trimming', () => {
  it('omits credentials and client-env headers from GET /hold and DELETE, keeps them on POST /mcp', async () => {
    const seen: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders }> = [];
    const server = http.createServer((req, res) => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers });
      req.resume();
      if (req.url === '/hold') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.flushHeaders();
        return;
      }
      if (req.method === 'POST' && req.url === '/mcp') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: {
              protocolVersion: '2025-11-25',
              capabilities: {},
              serverInfo: { name: 'test', version: '0.0.0' },
            },
          }),
        );
        return;
      }
      res.writeHead(200).end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    cleanups.push(() => new Promise((r) => server.close(r)));
    const { port } = server.address() as AddressInfo;

    const connId = '6f1d3a52-6c0e-4b8e-9d55-0a9d2b7e8c11';
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const relay = runRelay({
      stdin,
      stdout,
      headers: {
        [HEADER_CONNECTION]: connId,
        [HEADER_CREDENTIALS]: JSON.stringify({ GITHUB_TOKEN: 'secret-token' }),
        [HEADER_CLIENT_ENV]: JSON.stringify({ WEB_LATEX_MCP_COMPILER: '0'.repeat(64) }),
      },
      endpoint: { url: `http://127.0.0.1:${port}/mcp`, token: 'bearer-tok' },
      reconnect: () => Promise.reject(new Error('no restart expected')),
      isAlive: async () => true,
      log: () => {},
    });

    await expect.poll(() => seen.some((r) => r.url === '/hold')).toBe(true);
    stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'test', version: '0.0.0' },
        },
      }) + '\n',
    );
    await expect.poll(() => seen.some((r) => r.method === 'POST' && r.url === '/mcp')).toBe(true);
    stdin.end();
    await relay;

    const holdReq = seen.find((r) => r.method === 'GET' && r.url === '/hold');
    const deleteReq = seen.find((r) => r.method === 'DELETE' && r.url === '/mcp');
    const postReq = seen.find((r) => r.method === 'POST' && r.url === '/mcp');

    expect(holdReq).toBeDefined();
    expect(holdReq!.headers[HEADER_CONNECTION]).toBe(connId);
    expect(holdReq!.headers.authorization).toBe('Bearer bearer-tok');
    expect(holdReq!.headers[HEADER_CREDENTIALS]).toBeUndefined();
    expect(holdReq!.headers[HEADER_CLIENT_ENV]).toBeUndefined();

    expect(deleteReq).toBeDefined();
    expect(deleteReq!.headers[HEADER_CONNECTION]).toBe(connId);
    expect(deleteReq!.headers.authorization).toBe('Bearer bearer-tok');
    expect(deleteReq!.headers[HEADER_CREDENTIALS]).toBeUndefined();
    expect(deleteReq!.headers[HEADER_CLIENT_ENV]).toBeUndefined();

    expect(postReq).toBeDefined();
    expect(postReq!.headers[HEADER_CREDENTIALS]).toContain('secret-token');
    expect(postReq!.headers[HEADER_CLIENT_ENV]).toContain('WEB_LATEX_MCP_COMPILER');
  });
});
