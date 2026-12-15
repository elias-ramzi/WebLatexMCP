import { describe, expect, it, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  symlink,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  CHILD_ENV,
  DevReloader,
  devSystemPrompt,
  ERROR_ENV,
  findDevRepo,
  liveStep,
  pageRev,
  PageWatcher,
  RELOAD_EXIT,
  sourceRev,
  superviseUi,
  TOKEN_ENV,
  WATCH_ENV,
} from '../../src/ui/devMode.js';
import {
  BuildWatcher,
  buildEntry,
  defaultLiveDir,
  keepBuild,
  LIVE_BRANCH,
  liveStatus,
  liveSystemPrompt,
  prepareLive,
  tscWatchArgs,
  type BuildState,
  type LiveRun,
} from '../../src/ui/liveMode.js';
import { execCapture } from '../../src/lib/exec.js';
import { existsSync, writeFileSync } from 'node:fs';

const dirs: string[] = [];
afterEach(async () => {
  // retried: on Windows a compiler just stopped still holds the folder it ran in for a moment
  for (const d of dirs.splice(0))
    await rm(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});
async function tmp(): Promise<string> {
  // resolved: macOS's temp dir is under a link (/var -> /private/var), and repos are found resolved
  const d = await realpath(await mkdtemp(path.join(os.tmpdir(), 'wlm-dev-')));
  dirs.push(d);
  return d;
}

async function checkout(dir: string, name = 'web-latex-mcp'): Promise<string> {
  await mkdir(path.join(dir, '.git'), { recursive: true });
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name }));
  return dir;
}

/** A build: dist/index.js and the page, as the dev build lays them out. */
async function build(dir: string): Promise<string> {
  await mkdir(path.join(dir, 'dist', 'ui'), { recursive: true });
  await mkdir(path.join(dir, 'ui', 'js'), { recursive: true });
  await writeFile(path.join(dir, 'dist', 'index.js'), '');
  await writeFile(path.join(dir, 'ui', 'js', 'app.js'), '');
  return path.join(dir, 'dist', 'index.js');
}

describe('findDevRepo', () => {
  it('finds the checkout the UI runs from, else the one it was started in', async () => {
    const repo = await checkout(await tmp());
    const env = {};
    expect(findDevRepo({ env, cwd: '/', root: repo })).toEqual({ repo });
    const elsewhere = await tmp();
    await mkdir(path.join(repo, 'src', 'ui'), { recursive: true });
    expect(findDevRepo({ env, cwd: path.join(repo, 'src', 'ui'), root: elsewhere })).toEqual({
      repo,
    });
  });

  it('says so when a named folder is no checkout of WebLatexMCP, and when none is found', async () => {
    const other = await checkout(await tmp(), 'something-else');
    const r = findDevRepo({ given: other, env: {}, cwd: '/', root: await tmp() });
    expect(r.repo).toBeUndefined();
    expect(r.problem).toMatch(/not a git checkout of WebLatexMCP/);
    const fromEnv = findDevRepo({
      env: { WEB_LATEX_MCP_DEV_REPO: other },
      cwd: '/',
      root: await tmp(),
    });
    expect(fromEnv.problem).toMatch(/not a git checkout/);
    const none = findDevRepo({ env: {}, cwd: await tmp(), root: await tmp() });
    expect(none.problem).toMatch(/--repo/);
  });
});

describe('the dev brief', () => {
  it('rebuilds a checkout the UI runs from, and says what to do with another build', async () => {
    const repo = await checkout(await tmp());
    expect(liveStep(repo, repo, { PATH: '' })).toMatch(/npm --prefix .* run build/);
    expect(liveStep(repo, await tmp(), { PATH: '' })).toMatch(/cannot update by itself/);
    const bin = await tmp();
    await writeFile(path.join(bin, 'web-latex-mcp-dev-update'), '');
    expect(liveStep(repo, await tmp(), { PATH: bin })).toMatch(/web-latex-mcp-dev-update/);
    const brief = devSystemPrompt(repo, 'LIVE STEP.');
    expect(brief).toContain(repo);
    expect(brief).toContain('LIVE STEP.');
    expect(brief).toMatch(/worktree/);
    expect(brief).toMatch(/pull request into dev/);
    expect(brief).toMatch(/never force-push/i);
  });
});

describe('sourceRev', () => {
  it('changes with any built file, and not with the page, which needs no restart', async () => {
    const entry = await build(await tmp());
    const dist = path.dirname(entry);
    await mkdir(path.join(dist, 'lib'));
    await writeFile(path.join(dist, 'lib', 'exec.js'), '');
    const before = sourceRev(entry);
    expect(sourceRev(entry)).toBe(before);
    const later = new Date(Date.now() + 5000);
    await utimes(path.join(dist, '..', 'ui', 'js', 'app.js'), later, later);
    expect(sourceRev(entry)).toBe(before);
    await utimes(path.join(dist, 'lib', 'exec.js'), later, later);
    expect(sourceRev(entry)).not.toBe(before);
  });

  it.skipIf(process.platform === 'win32')(
    'changes when the link it was started through moves',
    async () => {
      const base = await tmp();
      await build(path.join(base, 'a'));
      await build(path.join(base, 'b'));
      const current = path.join(base, 'current');
      await symlink(path.join(base, 'a'), current);
      const entry = path.join(current, 'dist', 'index.js');
      const before = sourceRev(entry);
      await unlink(current);
      await symlink(path.join(base, 'b'), current);
      expect(sourceRev(entry)).not.toBe(before);
    },
  );
});

describe('pageRev', () => {
  it('tells a style change from any other, and sees a file added or removed', async () => {
    const ui = path.join(path.dirname(await build(await tmp())), '..', 'ui');
    await writeFile(path.join(ui, 'app.css'), 'a{}');
    const first = pageRev(ui);
    expect(pageRev(ui)).toEqual(first);
    await writeFile(path.join(ui, 'app.css'), 'a{color:red}');
    const styled = pageRev(ui);
    expect(styled.page).toBe(first.page);
    expect(styled.style).not.toBe(first.style);
    await writeFile(path.join(ui, 'js', 'new.js'), '');
    const added = pageRev(ui);
    expect(added.page).not.toBe(first.page);
    expect(added.style).toBe(styled.style);
    await rm(path.join(ui, 'js', 'new.js'));
    expect(pageRev(ui)).toEqual(styled);
  });
});

describe('PageWatcher', () => {
  it('shows a change once it reads the same twice, and not while held', () => {
    let disk = { page: 'p1', style: 's1' };
    let held = false;
    const w = new PageWatcher(
      'dir',
      () => held,
      1000,
      () => disk,
    );
    w.check();
    disk = { page: 'p2', style: 's1' };
    w.check();
    expect(w.rev.page).toBe('p1');
    held = true;
    w.check();
    w.check();
    expect(w.rev.page).toBe('p1');
    held = false;
    w.check();
    expect(w.rev.page).toBe('p2');
  });
});

describe('DevReloader', () => {
  it('reloads once a change reads the same twice, and only when no chat is working', () => {
    let rev = 'r1';
    let busy = false;
    let reloads = 0;
    const r = new DevReloader(
      'entry',
      () => busy,
      () => reloads++,
      1000,
      () => rev,
    );
    r.check();
    expect(r.pending).toBe(false);
    rev = 'r2';
    r.check(); // seen once: a build may still be writing
    expect(r.pending).toBe(false);
    busy = true;
    r.check();
    expect(r.pending).toBe(true);
    expect(reloads).toBe(0);
    r.check();
    expect(reloads).toBe(0);
    busy = false;
    r.check();
    expect(reloads).toBe(1);
  });
});

class FakeChild extends EventEmitter {
  stderr = new EventEmitter();
  killed: string[] = [];
  constructor(
    readonly script: string,
    readonly args: string[],
    readonly env: NodeJS.ProcessEnv,
  ) {
    super();
  }
  kill(sig: string): boolean {
    this.killed.push(sig);
    queueMicrotask(() => this.emit('exit', 0, null));
    return true;
  }
  ready(port: number): void {
    this.emit('message', { ready: port });
  }
  exit(code: number): void {
    this.emit('exit', code, null);
  }
}

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 5));
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await tick();
  }
  throw new Error('timed out waiting');
}

describe('superviseUi', () => {
  it('starts the UI again on a reload, on its port with its token, without reopening the page', async () => {
    const children: FakeChild[] = [];
    const io = { env: { PATH: '/bin' }, out: () => undefined, err: () => undefined };
    let stop = (): void => undefined;
    const done = superviseUi(
      {
        entry: '/no/such/entry.js',
        args: ['--port', '0', '--to', 'ws'],
        open: true,
        spawnChild: (script, args, env) => {
          const c = new FakeChild(script, args, env);
          children.push(c);
          return c as unknown as ChildProcess;
        },
        onStop: (s) => (stop = s),
      },
      io,
    );
    await until(() => children.length === 1);
    const first = children[0] as FakeChild;
    expect(first.args).toEqual(['ui', '--to', 'ws', '--port', '0', '--open']);
    expect(first.env[CHILD_ENV]).toBe('1');
    expect(first.env[WATCH_ENV]).toBe('/no/such/entry.js');
    const token = first.env[TOKEN_ENV];
    expect(token).toMatch(/^[\w-]{20,}$/);
    first.ready(4321);
    first.exit(RELOAD_EXIT);
    await until(() => children.length === 2);
    const second = children[1] as FakeChild;
    expect(second.args).toEqual(['ui', '--to', 'ws', '--port', '4321', '--no-open']);
    expect(second.env[TOKEN_ENV]).toBe(token);
    second.ready(4321);
    stop();
    expect(await done).toBe(0);
    expect(second.killed).toEqual(['SIGTERM']);
  });

  it.skipIf(process.platform === 'win32')(
    'goes back to the build before when a new one does not start, and says why',
    async () => {
      const base = await tmp();
      await build(path.join(base, 'a'));
      await build(path.join(base, 'b'));
      const current = path.join(base, 'current');
      await symlink(path.join(base, 'a'), current);
      const entry = path.join(current, 'dist', 'index.js');
      const children: FakeChild[] = [];
      let stop = (): void => undefined;
      const done = superviseUi(
        {
          entry,
          args: [],
          open: false,
          spawnChild: (script, args, env) => {
            const c = new FakeChild(script, args, env);
            children.push(c);
            return c as unknown as ChildProcess;
          },
          onStop: (s) => (stop = s),
        },
        { env: {}, out: () => undefined, err: () => undefined },
      );
      await until(() => children.length === 1);
      (children[0] as FakeChild).ready(5000);
      await unlink(current);
      await symlink(path.join(base, 'b'), current);
      (children[0] as FakeChild).exit(RELOAD_EXIT);
      await until(() => children.length === 2);
      const broken = children[1] as FakeChild;
      expect(broken.script).toBe(entry);
      broken.stderr.emit('data', Buffer.from('SyntaxError: Unexpected token\n'));
      broken.exit(1);
      await until(() => children.length === 3);
      const back = children[2] as FakeChild;
      expect(back.script).toMatch(/[\\/]a[\\/]dist[\\/]index\.js$/);
      expect(back.env[ERROR_ENV]).toMatch(/did not start.*SyntaxError/s);
      expect(back.env[WATCH_ENV]).toBe(entry);
      back.ready(5000);
      // a fixed build: the next reload runs the link's target again, with no error
      back.exit(RELOAD_EXIT);
      await until(() => children.length === 4);
      const fixed = children[3] as FakeChild;
      expect(fixed.script).toBe(entry);
      expect(fixed.env[ERROR_ENV]).toBeUndefined();
      fixed.ready(5000);
      stop();
      expect(await done).toBe(0);
    },
  );

  it('gives up on a UI that keeps stopping, and ends with a first start that fails', async () => {
    const children: FakeChild[] = [];
    const spawnChild = (script: string, args: string[], env: NodeJS.ProcessEnv): ChildProcess => {
      const c = new FakeChild(script, args, env);
      children.push(c);
      return c as unknown as ChildProcess;
    };
    const io = { env: {}, out: () => undefined, err: () => undefined };
    const failing = superviseUi(
      { entry: '/e.js', args: [], open: false, spawnChild, onStop: () => {} },
      io,
    );
    await until(() => children.length === 1);
    (children[0] as FakeChild).exit(3);
    expect(await failing).toBe(3);

    children.length = 0;
    const crashing = superviseUi(
      { entry: '/e.js', args: [], open: false, spawnChild, onStop: () => {} },
      io,
    );
    for (let i = 0; i < 4; i++) {
      await until(() => children.length === i + 1);
      (children[i] as FakeChild).ready(1);
      (children[i] as FakeChild).exit(9);
    }
    expect(await crashing).toBe(9);
  });
});

class FakeTsc extends EventEmitter {
  stdout = Object.assign(new EventEmitter(), { setEncoding: () => undefined });
  stderr = Object.assign(new EventEmitter(), { setEncoding: () => undefined });
  killed = 0;
  kill(): boolean {
    this.killed++;
    this.emit('close', null);
    return true;
  }
}

describe('BuildWatcher', () => {
  it('waits for the first compile, then says how each one went', async () => {
    const tsc = new FakeTsc();
    const states: BuildState[] = [];
    const w = new BuildWatcher(
      'dir',
      (s) => states.push(s),
      () => tsc as unknown as ChildProcess,
    );
    let started = false;
    const start = w.start().then(() => (started = true));
    tsc.stdout.emit('data', '10:00:00 AM - Starting compilation in watch mode...\n');
    await tick();
    expect(started).toBe(false);
    // cut anywhere, as a pipe may
    tsc.stdout.emit('data', '10:00:09 AM - Found 0 errors. Watching for');
    tsc.stdout.emit('data', ' file changes.\n');
    await start;
    tsc.stdout.emit(
      'data',
      'src/a.ts(1,2): error TS1005: first\r\nsrc/b.ts(3,4): error TS2304: second\r\n' +
        '10:01:00 AM - Found 2 errors. Watching for file changes.\r\n',
    );
    tsc.stdout.emit('data', '10:02:00 AM - Found 0 errors. Watching for file changes.\n');
    expect(states).toEqual([
      { errors: 0 },
      { errors: 2, first: 'src/a.ts(1,2): error TS1005: first' },
      { errors: 0 },
    ]);
    w.stop();
    expect(tsc.killed).toBe(1);
    expect(states).toHaveLength(3); // a stop asked for is no problem to report
  });

  it('lets the UI start when the compiler cannot, and says why', async () => {
    const tsc = new FakeTsc();
    const w = new BuildWatcher(
      'dir',
      () => undefined,
      () => tsc as unknown as ChildProcess,
    );
    const start = w.start();
    tsc.stderr.emit('data', "Error: Cannot find module 'typescript'\n");
    tsc.emit('close', 1);
    await start;
    expect(w.state).toEqual({
      errors: 0,
      problem: "The build on save stopped: Error: Cannot find module 'typescript'",
    });
  });

  /**
   * A project of one file, `src/a.ts`, built to `dist/` by the real compiler. Named in `files`, not
   * found by `include`: tsc starts watching an `include`d folder once its first compile is over,
   * and on macOS a save made in that same instant can be lost (`BuildWatcher`'s note).
   */
  async function tsProject(): Promise<{ dir: string; src: string; out: string }> {
    const dir = await tmp();
    await mkdir(path.join(dir, 'src'));
    await symlink(path.resolve('node_modules'), path.join(dir, 'node_modules'), 'junction');
    await writeFile(
      path.join(dir, 'tsconfig.build.json'),
      JSON.stringify({
        compilerOptions: { outDir: 'dist', rootDir: 'src', types: [], strict: true },
        files: ['src/a.ts'],
      }),
    );
    const src = path.join(dir, 'src', 'a.ts');
    await writeFile(src, 'export const a: number = 1;\n');
    return { dir, src, out: path.join(dir, 'dist', 'a.js') };
  }

  it('builds on save with the real compiler, and writes nothing on a type error', async () => {
    const { dir, src, out } = await tsProject();
    const w = new BuildWatcher(dir, () => undefined);
    try {
      await w.start();
      expect(w.state).toEqual({ errors: 0 });
      expect(await readFile(out, 'utf8')).toContain('a = 1');
      await writeFile(src, "export const a: number = 'two';\n");
      await expect.poll(() => w.state.errors, { timeout: 30_000 }).toBe(1);
      expect(w.state.first).toMatch(/^src\/a\.ts\(1,14\): error TS2322/);
      expect(await readFile(out, 'utf8')).toContain('a = 1');
      await writeFile(src, 'export const a: number = 3;\n');
      await expect.poll(() => w.state.errors, { timeout: 30_000 }).toBe(0);
      expect(await readFile(out, 'utf8')).toContain('a = 3');
    } finally {
      w.stop();
    }
  }, 90_000);

  it('builds a file saved the moment the first compile is over', async () => {
    // The save comes as soon as tsc says "Found 0 errors", which is before its event loop turns:
    // with --extendedDiagnostics tsc goes on printing figures for some milliseconds more, so the
    // save lands in that instant. tsc's default watcher, which listens from that turn only, never
    // saw it (no second compile came); the test above saves there too, and failed now and then.
    const { dir, src, out } = await tsProject();
    let said = '';
    let saved = false;
    const w = new BuildWatcher(
      dir,
      () => undefined,
      (d) => {
        const tsc = spawn(process.execPath, [...tscWatchArgs(d), '--extendedDiagnostics'], {
          cwd: d,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
        tsc.stdout?.on('data', (text: Buffer) => {
          said += String(text);
          if (saved || !/Found 0 errors\. Watching for file changes\./.test(said)) return;
          saved = true;
          writeFileSync(src, "export const a: number = 'two';\n");
        });
        return tsc;
      },
    );
    try {
      await w.start();
      expect(saved).toBe(true);
      await expect.poll(() => w.state.errors, { timeout: 30_000 }).toBe(1);
      expect(w.state.first).toMatch(/^src\/a\.ts\(1,14\): error TS2322/);
      expect(await readFile(out, 'utf8')).toContain('a = 1');
    } finally {
      w.stop();
    }
  }, 90_000);
});

describe('live mode', () => {
  it('briefs the dev chat to edit the live worktree in place and ship on demand', () => {
    const brief = liveSystemPrompt('/repo', '/repo/.claude/worktrees/live');
    expect(brief).toContain('Edit /repo/.claude/worktrees/live directly');
    expect(brief).toContain(`branch ${LIVE_BRANCH}`);
    expect(brief).toMatch(/no pull request per change/);
    expect(brief).toMatch(/npm --prefix \/repo\/\.claude\/worktrees\/live run build/);
    expect(brief).toMatch(/Shipping[\s\S]*one pull request into dev/);
    expect(brief).toMatch(/never force-push/i);
    expect(defaultLiveDir('/repo')).toBe(path.join('/repo', '.claude', 'worktrees', 'live'));
  });

  it('adds a missing worktree, installs and builds it; leaves a ready one alone', async () => {
    const repo = await checkout(await tmp());
    const dir = path.join(repo, '.claude', 'worktrees', 'live');
    const calls: string[] = [];
    const run: LiveRun = async (cmd, args, cwd) => {
      calls.push(`${path.relative(repo, cwd) || '.'}: ${cmd} ${args.join(' ')}`);
      if (args[0] === 'worktree') await checkout(dir);
      else if (args[0] === 'ci') await mkdir(path.join(dir, 'node_modules'));
      else if (args[0] === 'run') await build(dir);
      // no `ui-live` branch yet
      return { code: args[0] === 'rev-parse' ? 1 : 0, stdout: '', stderr: '' };
    };
    const entry = await prepareLive({ repo, dir, run, log: () => undefined });
    expect(entry).toBe(buildEntry(dir));
    const wt = path.join('.claude', 'worktrees', 'live');
    expect(calls).toEqual([
      '.: git fetch origin dev',
      `.: git rev-parse --verify --quiet refs/heads/${LIVE_BRANCH}`,
      `.: git worktree add -b ${LIVE_BRANCH} ${dir} origin/dev`,
      `${wt}: npm ci --no-audit --no-fund --loglevel=error`,
      `${wt}: npm run build --silent`,
    ]);
    calls.length = 0;
    expect(await prepareLive({ repo, dir, run, log: () => undefined })).toBe(entry);
    expect(calls).toEqual([]);

    const other = await tmp();
    await expect(prepareLive({ repo, dir: other, run, log: () => undefined })).rejects.toThrow(
      /not a git checkout of WebLatexMCP/,
    );
    const failing: LiveRun = async () => ({ code: 128, stdout: '', stderr: 'fatal: no remote\n' });
    await expect(
      prepareLive({ repo, dir: path.join(repo, 'elsewhere'), run: failing, log: () => undefined }),
    ).rejects.toThrow(/git fetch origin dev.*exit status 128.*no remote/s);
  });

  it('keeps an existing ui-live branch, with its commits, when it adds the worktree', async () => {
    const repo = await checkout(await tmp());
    const dir = path.join(repo, 'wt');
    const calls: string[] = [];
    const run: LiveRun = async (_cmd, args) => {
      calls.push(args.join(' '));
      if (args[0] === 'worktree') {
        await checkout(dir);
        await mkdir(path.join(dir, 'node_modules'));
        await build(dir);
      }
      return { code: 0, stdout: '', stderr: '' };
    };
    await prepareLive({ repo, dir, run, log: () => undefined });
    expect(calls).toContain(`worktree add ${dir} ${LIVE_BRANCH}`);
  });

  it.skipIf(process.platform === 'win32')(
    'keeps a whole copy of a build that started, without the checkout’s worktrees',
    async () => {
      const dir = await checkout(await tmp());
      await build(dir);
      await mkdir(path.join(dir, 'node_modules', 'pkg'), { recursive: true });
      await mkdir(path.join(dir, '.claude', 'skills', 's'), { recursive: true });
      await writeFile(path.join(dir, '.claude', 'skills', 's', 'SKILL.md'), 'skill');
      await mkdir(path.join(dir, '.claude', 'worktrees', 'other'), { recursive: true });
      await mkdir(path.join(dir, 'src'));
      const good = path.join(await tmp(), '.ui', 'live-good');
      const entry = keepBuild(dir, good);
      expect(entry).toBe(buildEntry(good));
      expect(existsSync(path.join(good, 'ui', 'js', 'app.js'))).toBe(true);
      expect(existsSync(path.join(good, 'package.json'))).toBe(true);
      expect(existsSync(path.join(good, '.claude', 'skills', 's', 'SKILL.md'))).toBe(true);
      expect(existsSync(path.join(good, '.claude', 'worktrees'))).toBe(false);
      expect(existsSync(path.join(good, 'src'))).toBe(false);
      expect(await realpath(path.join(good, 'node_modules'))).toBe(path.join(dir, 'node_modules'));
      // a later build replaces it whole
      await writeFile(path.join(dir, 'ui', 'js', 'new.js'), '');
      await rm(path.join(dir, 'ui', 'js', 'app.js'));
      keepBuild(dir, good);
      expect(existsSync(path.join(good, 'ui', 'js', 'new.js'))).toBe(true);
      expect(existsSync(path.join(good, 'ui', 'js', 'app.js'))).toBe(false);
      expect(existsSync(`${good}.next`)).toBe(false);
      expect(existsSync(`${good}.old`)).toBe(false);
    },
  );

  it('counts the commits not on origin/dev and the files changed', async () => {
    const dir = await tmp();
    const git = async (...args: string[]): Promise<void> => {
      const r = await execCapture(
        'git',
        ['-c', 'user.name=t', '-c', 'user.email=t@e', '-c', 'commit.gpgsign=false', ...args],
        { cwd: dir },
      );
      if (r.code !== 0) throw new Error(r.stderr);
    };
    await git('init', '-q', '-b', LIVE_BRANCH);
    await writeFile(path.join(dir, 'a.txt'), 'a');
    await git('add', 'a.txt');
    await git('commit', '-qm', 'base');
    await git('update-ref', 'refs/remotes/origin/dev', 'HEAD');
    expect(await liveStatus(dir)).toEqual({ dir, branch: LIVE_BRANCH, ahead: 0, changed: 0 });
    await writeFile(path.join(dir, 'a.txt'), 'b');
    await git('commit', '-qam', 'live change');
    await writeFile(path.join(dir, 'a.txt'), 'c');
    await writeFile(path.join(dir, 'new.txt'), 'n');
    expect(await liveStatus(dir)).toEqual({ dir, branch: LIVE_BRANCH, ahead: 1, changed: 2 });
    await git('update-ref', '-d', 'refs/remotes/origin/dev');
    expect((await liveStatus(dir)).problem).toBeTruthy();
  });

  it('falls back to the kept copy when a build rebuilt in place does not start', async () => {
    const children: FakeChild[] = [];
    const kept: string[] = [];
    let stop = (): void => undefined;
    const done = superviseUi(
      {
        entry: '/live/dist/index.js',
        args: [],
        open: false,
        keep: (started) => {
          kept.push(started);
          return '/good/dist/index.js';
        },
        lastGood: '/older/dist/index.js',
        spawnChild: (script, args, env) => {
          const c = new FakeChild(script, args, env);
          children.push(c);
          return c as unknown as ChildProcess;
        },
        onStop: (s) => (stop = s),
      },
      { env: {}, out: () => undefined, err: () => undefined },
    );
    // a first start that fails goes back to the copy kept last time
    await until(() => children.length === 1);
    (children[0] as FakeChild).exit(1);
    await until(() => children.length === 2);
    expect((children[1] as FakeChild).script).toBe('/older/dist/index.js');
    (children[1] as FakeChild).ready(7000);
    expect(kept).toEqual([]);
    (children[1] as FakeChild).exit(RELOAD_EXIT);
    // the live build starts: it is kept
    await until(() => children.length === 3);
    expect((children[2] as FakeChild).script).toBe('/live/dist/index.js');
    (children[2] as FakeChild).ready(7000);
    expect(kept).toEqual(['/live/dist/index.js']);
    (children[2] as FakeChild).exit(RELOAD_EXIT);
    // rebuilt in place and broken: the kept copy runs, saying why
    await until(() => children.length === 4);
    const broken = children[3] as FakeChild;
    expect(broken.script).toBe('/live/dist/index.js');
    broken.stderr.emit('data', Buffer.from('TypeError: x is not a function\n'));
    broken.exit(1);
    await until(() => children.length === 5);
    const back = children[4] as FakeChild;
    expect(back.script).toBe('/good/dist/index.js');
    expect(back.env[ERROR_ENV]).toMatch(/TypeError/);
    expect(back.env[WATCH_ENV]).toBe('/live/dist/index.js');
    back.ready(7000);
    expect(kept).toHaveLength(1);
    stop();
    expect(await done).toBe(0);
  });
});
