import { describe, it, expect, afterEach } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { createFakeRemote, pushCommit, type FakeRemote } from './helpers/bareRepo.js';
import { createContext } from '../../src/context.js';
import { createServer } from '../../src/server.js';
import { CredentialResolver } from '../../src/services/auth.js';
import { GitService } from '../../src/services/gitService.js';
import type { ServerConfig } from '../../src/types.js';

/**
 * `project_sync`'s pull refusal says, per colliding file, which lines the uncommitted edit and the
 * incoming commits change, whether they meet, and whose edit it is (`src/lib/pullCollision.ts`).
 * Real git against a local bare repo, a real MCP client, no network.
 */

const REL = 'sec/exp.tex';
const BASE =
  Array.from({ length: 10 }, (_, i) => `Line ${i + 1} of the section.`).join('\n') + '\n';
const IDENTITY = { name: 'Test', email: 'test@example.com' };

describe('project_sync pull refusal: what each side changes', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const c of cleanups.splice(0)) await c();
  });

  async function setup(): Promise<{ remote: FakeRemote; dir: string; client: Client }> {
    const remote = await createFakeRemote({ [REL]: BASE });
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'wlm-synccoll-'));
    cleanups.push(remote.cleanup, () => rm(workspace, { recursive: true, force: true }));
    const dir = path.join(workspace, 'demo');
    await new GitService(IDENTITY).clone(remote.url, dir, { username: 'git' });
    const config: ServerConfig = {
      workspaceRoot: workspace,
      projects: [{ id: 'demo', gitUrl: remote.url }],
      defaultProject: 'demo',
      sessionId: 'alpha',
    };
    const server = createServer(createContext(config, new CredentialResolver({}), IDENTITY));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-alpha', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    cleanups.push(() => client.close());
    return { remote, dir, client };
  }

  async function syncRefusal(client: Client): Promise<string> {
    const res = await client.callTool({ name: 'project_sync', arguments: {} });
    expect(res.isError, 'project_sync was expected to refuse').toBe(true);
    return (res.content as Array<{ text?: string }>).map((b) => b.text ?? '').join('\n');
  }

  it("names both sides' lines, forecasts a clean push, and credits this session", async () => {
    const { remote, client } = await setup();
    const edit = await client.callTool({
      name: 'edit_file',
      arguments: {
        path: REL,
        edits: [{ oldString: 'Line 2 of the section.', newString: 'Line two, edited here.' }],
      },
    });
    expect(edit.isError).not.toBe(true);
    await pushCommit(
      remote,
      { [REL]: BASE.replace('Line 8 of the section.', 'Line eight, from Overleaf.') },
      'remote edit',
    );

    const text = await syncRefusal(client);
    expect(text).toContain('nothing overlaps');
    expect(text).toContain(
      `${REL}: the uncommitted edit changes line 2 (+1 −1); the incoming commits change line 8 (+1 −1).`,
    );
    expect(text).toContain('should apply both without a conflict');
    expect(text).toContain('This session made the uncommitted edit.');
    expect(text).toContain('HEAD..origin/master');
  });

  it('forecasts a conflict on the same line, and says no open session made an outside edit', async () => {
    const { remote, dir, client } = await setup();
    await writeFile(
      path.join(dir, REL),
      BASE.replace('Line 5 of the section.', 'Line five, typed outside.'),
    );
    await pushCommit(
      remote,
      { [REL]: BASE.replace('Line 5 of the section.', 'Line five, from Overleaf.') },
      'remote edit',
    );

    const text = await syncRefusal(client);
    expect(text).toContain('the uncommitted edit changes line 5');
    expect(text).toContain('will stop with a conflict');
    expect(text).toContain('No open session recorded the uncommitted edit');
  });
});
