import { describe, it, expect } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { createServer } from '../../src/server.js';
import type { AppContext } from '../../src/context.js';
import { CredentialResolver } from '../../src/services/auth.js';
import type { ExecResult } from '../../src/lib/exec.js';
import { expectNoUndeclaredKeys } from '../helpers/outputSchema.js';

/**
 * `server_info.tokenVariablesSet` names the standard token variables that hold a value, so a user
 * can tell whether the Desktop extension's token settings survived an update (#243, item 10)
 * without any token ever being shown.
 */

// Any `gh`/`git credential` call would be a bug here: listing names must not ask a helper.
const noExec = async (): Promise<ExecResult> => {
  throw new Error('setTokenVariables must not run a subprocess');
};

describe('CredentialResolver.setTokenVariables', () => {
  it('names the standard variables that hold a value, in a fixed order, values never', () => {
    const resolver = new CredentialResolver(
      {
        OVERLEAF_GIT_TOKEN: 'olp_secret',
        GITHUB_TOKEN: 'ghp_secret',
        GITLAB_TOKEN: '   ',
        THESIS_TOKEN: 'per-project',
      },
      noExec,
    );
    const names = resolver.setTokenVariables();
    // Blank counts as unset (as `resolve` reads it); a per-project variable is not standard.
    expect(names).toEqual(['GITHUB_TOKEN', 'OVERLEAF_GIT_TOKEN']);
    expect(names.join(' ')).not.toContain('secret');
  });

  it("counts a session scope's overlay as well as the process env", () => {
    const base = new CredentialResolver({ WEB_LATEX_MCP_TOKEN: 'generic' }, noExec);
    const scope = base.withOverlay({ GITLAB_TOKEN: 'scope-gl' });
    expect(scope.setTokenVariables()).toEqual(['WEB_LATEX_MCP_TOKEN', 'GITLAB_TOKEN']);
    // Nothing flows back to the process's resolver.
    expect(base.setTokenVariables()).toEqual(['WEB_LATEX_MCP_TOKEN']);
  });

  it('is empty when no standard variable is set', () => {
    expect(new CredentialResolver({}, noExec).setTokenVariables()).toEqual([]);
  });
});

async function serverInfo(env: NodeJS.ProcessEnv) {
  const ctx = {
    config: { workspaceRoot: '/tmp/ws', sessionId: 'test-session', compiler: 'latexmk' },
    credentials: new CredentialResolver(env, noExec),
  } as unknown as AppContext;
  const server = createServer(ctx);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  // Listed first, so the client caches the advertised output validator and checks the result.
  await client.listTools();
  const res = await client.callTool({ name: 'server_info', arguments: {} });
  return { client, res };
}

describe('server_info tokenVariablesSet', () => {
  it('reports the set names in both channels and never a value', async () => {
    const { client, res } = await serverInfo({
      OVERLEAF_GIT_TOKEN: 'olp_canaryValue123',
      GITHUB_TOKEN: 'ghp_canaryValue456',
    });
    expect(res.isError).toBeFalsy();
    const structured = res.structuredContent as Record<string, unknown>;
    expect(structured.tokenVariablesSet).toEqual(['GITHUB_TOKEN', 'OVERLEAF_GIT_TOKEN']);
    await expectNoUndeclaredKeys(client, 'server_info', res.structuredContent);
    const text = (res.content as Array<{ text: string }>)[0]?.text ?? '';
    expect(text).toContain('token variables set: GITHUB_TOKEN, OVERLEAF_GIT_TOKEN\n');
    const wire = JSON.stringify(res);
    expect(wire).not.toContain('canaryValue');
    await client.close();
  });

  it('says none, and that a helper may still supply a token, when nothing is set', async () => {
    const { client, res } = await serverInfo({});
    const structured = res.structuredContent as Record<string, unknown>;
    expect(structured.tokenVariablesSet).toEqual([]);
    await expectNoUndeclaredKeys(client, 'server_info', res.structuredContent);
    const text = (res.content as Array<{ text: string }>)[0]?.text ?? '';
    expect(text).toContain(
      'token variables set: none (gh or the git credential helper may still supply one)\n',
    );
    await client.close();
  });
});
