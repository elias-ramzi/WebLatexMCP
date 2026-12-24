import { describe, it, expect } from 'vitest';
import { CredentialResolver } from '../../src/services/auth.js';
import type { ExecResult } from '../../src/lib/exec.js';

/** Fake exec that returns a gh token for `gh auth token`, and "no entry" for anything else. */
function ghExec(token: string): (cmd: string, args: string[]) => Promise<ExecResult> {
  return async (cmd, args) => {
    if (cmd === 'gh' && args[0] === 'auth' && args[1] === 'token') {
      return { code: 0, stdout: `${token}\n`, stderr: '', timedOut: false };
    }
    return { code: 1, stdout: '', stderr: 'not found', timedOut: false };
  };
}

const failExec = async (): Promise<ExecResult> => ({
  code: 1,
  stdout: '',
  stderr: 'not found',
  timedOut: false,
});

/** Fake exec: gh fails, but `git credential fill` returns a token. */
function gitCredentialExec(token: string): (cmd: string, args: string[]) => Promise<ExecResult> {
  return async (cmd, args) => {
    if (cmd === 'git' && args[0] === 'credential' && args[1] === 'fill') {
      return {
        code: 0,
        stdout: `protocol=https\nhost=github.com\nusername=x-access-token\npassword=${token}\n`,
        stderr: '',
        timedOut: false,
      };
    }
    return { code: 1, stdout: '', stderr: 'no', timedOut: false };
  };
}

describe('CredentialResolver', () => {
  it('resolves a GitHub remote to GITHUB_TOKEN with the x-access-token username', async () => {
    const r = new CredentialResolver({ GITHUB_TOKEN: 'ghtok' }, failExec);
    expect(await r.resolve({ gitUrl: 'https://github.com/me/repo.git' })).toEqual({
      username: 'x-access-token',
      token: 'ghtok',
    });
  });

  it('resolves an Overleaf remote to OVERLEAF_GIT_TOKEN with the git username', async () => {
    const r = new CredentialResolver({ OVERLEAF_GIT_TOKEN: 'ovtok' }, failExec);
    expect(await r.resolve({ gitUrl: 'https://git.overleaf.com/abc' })).toEqual({
      username: 'git',
      token: 'ovtok',
    });
  });

  it('lets a project override the token env and username', async () => {
    const r = new CredentialResolver({ MY_TOKEN: 'mine', GITHUB_TOKEN: 'gh' }, failExec);
    expect(
      await r.resolve({
        gitUrl: 'https://github.com/me/repo',
        tokenEnv: 'MY_TOKEN',
        username: 'me',
      }),
    ).toEqual({ username: 'me', token: 'mine' });
  });

  it('falls back to the generic WEB_LATEX_MCP_TOKEN for unknown hosts', async () => {
    const r = new CredentialResolver({ WEB_LATEX_MCP_TOKEN: 'gen' }, failExec);
    expect(await r.resolve({ gitUrl: 'https://git.example.com/x/y' })).toEqual({
      username: 'git',
      token: 'gen',
    });
  });

  it('returns no token for an unauthenticated (file://) remote', async () => {
    const r = new CredentialResolver({}, failExec);
    expect(await r.resolve({ gitUrl: 'file:///tmp/x' })).toEqual({ username: 'git' });
  });

  it('uses `gh auth token` when no env token is configured', async () => {
    const r = new CredentialResolver({}, ghExec('gh-cli-token'));
    expect(await r.resolve({ gitUrl: 'https://github.com/me/repo' })).toEqual({
      username: 'x-access-token',
      token: 'gh-cli-token',
    });
  });

  it('prefers an env token over the gh CLI', async () => {
    const r = new CredentialResolver({ GITHUB_TOKEN: 'env-tok' }, ghExec('gh-cli-token'));
    expect((await r.resolve({ gitUrl: 'https://github.com/me/repo' })).token).toBe('env-tok');
  });

  it('falls back to the git credential helper when env and gh have nothing', async () => {
    const r = new CredentialResolver({}, gitCredentialExec('cred-token'));
    expect((await r.resolve({ gitUrl: 'https://github.com/me/repo' })).token).toBe('cred-token');
  });

  it('prefers gh over the git credential helper', async () => {
    const bothExec = async (cmd: string): Promise<ExecResult> => {
      if (cmd === 'gh') return { code: 0, stdout: 'gh-token\n', stderr: '', timedOut: false };
      if (cmd === 'git') return { code: 0, stdout: 'password=cred\n', stderr: '', timedOut: false };
      return { code: 1, stdout: '', stderr: '', timedOut: false };
    };
    const r = new CredentialResolver({}, bothExec);
    expect((await r.resolve({ gitUrl: 'https://github.com/me/repo' })).token).toBe('gh-token');
  });

  it('yields no token when env, gh, and git credential all have nothing', async () => {
    const r = new CredentialResolver({}, failExec);
    expect((await r.resolve({ gitUrl: 'https://github.com/me/repo' })).token).toBeUndefined();
  });

  it('allSecrets enumerates configured host tokens and resolved gh tokens', async () => {
    const r = new CredentialResolver({ GITHUB_TOKEN: 'gh', OVERLEAF_GIT_TOKEN: 'ov' }, ghExec('x'));
    expect(r.allSecrets().sort()).toEqual(['gh', 'ov']);
    // A token resolved via gh is also scrubbed once seen.
    const r2 = new CredentialResolver({}, ghExec('gh-cli-token'));
    await r2.resolve({ gitUrl: 'https://github.com/me/repo' });
    expect(r2.allSecrets()).toContain('gh-cli-token');
  });
});

describe('CredentialResolver.storeCredential', () => {
  /** Records `git credential approve` input, and replays it on the next `fill` (a fake keychain). */
  function keychainExec(): {
    exec: (cmd: string, args: string[], opts?: { input?: string | Buffer }) => Promise<ExecResult>;
    approved: string[];
  } {
    let stored: string | undefined;
    const approved: string[] = [];
    return {
      approved,
      async exec(cmd, args, opts) {
        if (cmd === 'git' && args[0] === 'credential' && args[1] === 'approve') {
          // `ExecOptions.input` also carries Buffers now (binary blobs into `git hash-object`);
          // a credential payload is always text, so normalize before matching.
          const input = opts?.input === undefined ? '' : opts.input.toString();
          approved.push(input);
          stored = /^password=(.*)$/m.exec(input)?.[1];
          return { code: 0, stdout: '', stderr: '', timedOut: false };
        }
        if (cmd === 'git' && args[0] === 'credential' && args[1] === 'fill') {
          if (!stored) return { code: 1, stdout: '', stderr: '', timedOut: false };
          return { code: 0, stdout: `password=${stored}\n`, stderr: '', timedOut: false };
        }
        return { code: 1, stdout: '', stderr: '', timedOut: false };
      },
    };
  }

  it('approves the credential and reports it persisted when it round-trips', async () => {
    const { exec, approved } = keychainExec();
    const r = new CredentialResolver({}, exec);
    const res = await r.storeCredential('git.overleaf.com', 'git', 'olp_secret');
    expect(res.persisted).toBe(true);
    expect(approved[0]).toContain('host=git.overleaf.com');
    expect(approved[0]).toContain('username=git');
    expect(approved[0]).toContain('password=olp_secret');
  });

  it('reports not persisted when no helper keeps the credential', async () => {
    // approve is a no-op, fill finds nothing (a box with no credential helper configured).
    const r = new CredentialResolver({}, failExec);
    expect((await r.storeCredential('git.overleaf.com', 'git', 'olp_secret')).persisted).toBe(
      false,
    );
  });

  it('registers the stored token for redaction', async () => {
    const { exec } = keychainExec();
    const r = new CredentialResolver({}, exec);
    await r.storeCredential('git.overleaf.com', 'git', 'olp_secret');
    expect(r.allSecrets()).toContain('olp_secret');
  });

  it.each([
    ['host', 'git.overleaf.com\npassword=evil', 'git', 'tok'],
    ['username', 'git.overleaf.com', 'git\r\nprotocol=http', 'tok'],
    ['token', 'git.overleaf.com', 'git', 'tok\nurl=https://evil.example'],
    ['token with NUL', 'git.overleaf.com', 'git', 'tok\0rest'],
  ])('rejects CR/LF/NUL in %s before invoking git', async (_label, host, user, token) => {
    let called = false;
    const r = new CredentialResolver({}, async () => {
      called = true;
      return { code: 0, stdout: '', stderr: '', timedOut: false };
    });
    await expect(r.storeCredential(host, user, token)).rejects.toThrow(/CR, LF, or NUL/);
    expect(called).toBe(false);
  });
});

describe('CredentialResolver.credentialHelpers', () => {
  const configExec =
    (code: number, stdout = '') =>
    async (cmd: string, args: string[]): Promise<ExecResult> => {
      expect(cmd).toBe('git');
      expect(args.slice(0, 4)).toEqual(['config', '--includes', '-z', '--get-regexp']);
      return { code, stdout, stderr: '', timedOut: false };
    };

  it('reads the helpers that apply to the host, honouring an empty reset', async () => {
    const out =
      'credential.helper\ncache\0' +
      'credential.https://other.example.com.helper\nlibsecret\0' +
      'credential.https://git.overleaf.com.helper\n\0' +
      'credential.https://git.overleaf.com.helper\nstore\0';
    const r = new CredentialResolver({}, configExec(0, out));
    expect(await r.credentialHelpers('git.overleaf.com')).toEqual(['store']);
  });

  it('is [] when nothing is configured and undefined when git fails', async () => {
    expect(await new CredentialResolver({}, configExec(1)).credentialHelpers('h')).toEqual([]);
    expect(
      await new CredentialResolver({}, configExec(128)).credentialHelpers('h'),
    ).toBeUndefined();
  });
});
