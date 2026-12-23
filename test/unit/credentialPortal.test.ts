import { describe, it, expect, afterEach } from 'vitest';
import { CredentialPortal } from '../../src/services/credentialPortal.js';

describe('CredentialPortal', () => {
  let portal: CredentialPortal | undefined;

  afterEach(async () => {
    await portal?.close();
    portal = undefined;
  });

  it('serves the form on the nonce path and 404s everywhere else', async () => {
    const stored: string[] = [];
    portal = new CredentialPortal(async (h, u, t) => {
      stored.push(`${u}@${h}:${t}`);
      return { persisted: true };
    });
    const url = await portal.open({ host: 'git.overleaf.com', username: 'git' });
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}$/);

    const form = await fetch(url!);
    expect(form.status).toBe(200);
    const html = await form.text();
    expect(html).toContain('git.overleaf.com');
    expect(html).toContain('never goes through the agent');
    // Points the user at where an Overleaf token is created, so they don't have to hunt for it.
    expect(html).toContain('href="https://www.overleaf.com/user/settings"');

    // The nonce guards the portal: the root path (and any wrong path) reveals nothing.
    const base = url!.replace(/\/[0-9a-f]{32}$/, '');
    expect((await fetch(`${base}/`)).status).toBe(404);
    expect((await fetch(`${base}/deadbeef`)).status).toBe(404);
  });

  it('shows the workspace and where to change it, escaped, only when given one', async () => {
    portal = new CredentialPortal(async () => ({ persisted: true }));
    const bare = await (
      await fetch((await portal.open({ host: 'git.overleaf.com', username: 'git' }))!)
    ).text();
    expect(bare).not.toContain('Clone workspace folder');

    const url = await portal.open({
      host: 'git.overleaf.com',
      username: 'git',
      workspaceRoot: '/home/me/latex-<b>workspace',
    });
    const html = await (await fetch(url!)).text();
    expect(html).toContain('<code>/home/me/latex-&lt;b&gt;workspace</code>');
    expect(html).toContain('Settings → Extensions → WebLatexMCP → Clone workspace folder');
  });

  it('stores a submitted token and reports the outcome without echoing it', async () => {
    const stored: Array<{ host: string; username: string; token: string }> = [];
    portal = new CredentialPortal(async (host, username, token) => {
      stored.push({ host, username, token });
      return { persisted: true };
    });
    const url = await portal.open({ host: 'git.overleaf.com', username: 'git' });

    const res = await fetch(url!, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: 'olp_secret' }).toString(),
    });
    const body = await res.text();
    expect(res.status).toBe(200);
    // The secret is never reflected back into the page.
    expect(body).not.toContain('olp_secret');
    // With no `storage` given it names the helper generically, never claiming a keychain.
    expect(body).toContain('your git credential helper');
    expect(body).not.toContain('keychain');

    // It reached the store exactly once, with the right target.
    expect(stored).toEqual([{ host: 'git.overleaf.com', username: 'git', token: 'olp_secret' }]);

    // The outcome is readable once, then cleared.
    expect(portal.takeOutcome('git.overleaf.com')).toEqual({
      host: 'git.overleaf.com',
      username: 'git',
      persisted: true,
    });
    expect(portal.takeOutcome('git.overleaf.com')).toBeUndefined();
  });

  it('names where the token goes, escaped, on the form, the result page and the outcome', async () => {
    portal = new CredentialPortal(async () => ({ persisted: true }));
    const storage = 'a plain-text file <x>';
    const url = await portal.open({ host: 'git.overleaf.com', username: 'git', storage });
    const form = await (await fetch(url!)).text();
    expect(form).toContain('stored in a plain-text file &lt;x&gt;');
    expect(form).not.toContain('keychain');
    const res = await fetch(url!, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: 't' }).toString(),
    });
    expect(await res.text()).toContain('in a plain-text file &lt;x&gt;');
    expect(portal.takeOutcome('git.overleaf.com')?.storage).toBe(storage);
  });

  it('reports not-persisted when no helper keeps the token', async () => {
    portal = new CredentialPortal(async () => ({ persisted: false }));
    const url = await portal.open({ host: 'git.overleaf.com', username: 'git' });
    await fetch(url!, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: 'x' }).toString(),
    });
    expect(portal.takeOutcome('git.overleaf.com')?.persisted).toBe(false);
  });

  it('rejects an empty submission with a 400 and stores nothing', async () => {
    let called = false;
    portal = new CredentialPortal(async () => {
      called = true;
      return { persisted: true };
    });
    const url = await portal.open({ host: 'git.overleaf.com', username: 'git' });
    const res = await fetch(url!, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: '' }).toString(),
    });
    expect(res.status).toBe(400);
    expect(called).toBe(false);
  });
});
