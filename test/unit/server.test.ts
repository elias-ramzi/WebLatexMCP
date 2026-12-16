import { describe, it, expect } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm, readFile, stat, writeFile } from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { createServer } from '../../src/server.js';
import { WRITING_GUIDE_URI } from '../../src/resources/writingGuide.js';
import { CONCURRENCY_GUIDE_URI } from '../../src/resources/concurrencyGuide.js';
import { composeWritingGuide } from '../../src/lib/writingGuide.js';
import type { AppContext } from '../../src/context.js';
import { CredentialResolver } from '../../src/services/auth.js';
import type { Skill } from '../../src/lib/skills.js';

// Registration is *almost* context-free — handlers read the bag lazily — so an empty stand-in
// exercises the server's initialization surface. The one exception is `search_references`,
// whose description and `source` field text depend on how this server is configured and are
// therefore built at registration: it reads `ctx.config` and tolerates it being absent,
// describing the default, precisely so this stand-in keeps working. If another tool ever
// needs the context that early, it has to tolerate the same thing or this fake grows a field.
const fakeCtx = {} as unknown as AppContext;

async function connect(
  guide?: string,
  concurrencyGuide?: string,
  skills?: Skill[],
): Promise<Client> {
  const server = createServer(fakeCtx, guide, concurrencyGuide, skills);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

describe('createServer writing guide', () => {
  it('advertises the guide as instructions and a fetchable resource', async () => {
    const guide = '# Guide\n\nUse the present tense.';
    const client = await connect(guide);

    expect(client.getInstructions()).toContain('Use the present tense.');
    expect(client.getServerCapabilities()?.resources).toBeDefined();

    const { resources } = await client.listResources();
    const entry = resources.find((r) => r.uri === WRITING_GUIDE_URI);
    expect(entry).toBeDefined();
    expect(entry?.mimeType).toBe('text/markdown');

    const read = await client.readResource({ uri: WRITING_GUIDE_URI });
    const content = read.contents[0];
    expect(content?.mimeType).toBe('text/markdown');
    expect(content && 'text' in content ? content.text : undefined).toBe(guide);

    await client.close();
  });

  it('always advertises the PDF-comment workflow, even with no guide', async () => {
    const client = await connect(undefined);

    // Instructions are always present (the comment workflow), but carry no guide text or resource.
    const instructions = client.getInstructions();
    expect(instructions).toContain('list_comments');
    expect(instructions).toContain('resolve_comments');
    expect(instructions).not.toContain('present tense');
    expect(client.getServerCapabilities()?.resources).toBeUndefined();

    await client.close();
  });

  it('serves the concurrency guide as a resource and points at it, never inlining it', async () => {
    const writing = '# Writing\n\nUse the present tense.';
    const concurrency = '# Concurrency\n\nAlways pull-rebase before pushing.';
    const client = await connect(writing, concurrency);

    // Tens of thousands of characters paid in every conversation, and past every client's cut:
    // the instructions name the resource instead.
    const instructions = client.getInstructions();
    expect(instructions).toContain('Use the present tense.');
    expect(instructions).not.toContain('Always pull-rebase before pushing.');
    expect(instructions).toContain(CONCURRENCY_GUIDE_URI);

    const { resources } = await client.listResources();
    expect(resources.find((r) => r.uri === WRITING_GUIDE_URI)).toBeDefined();
    expect(resources.find((r) => r.uri === CONCURRENCY_GUIDE_URI)).toBeDefined();

    const read = await client.readResource({ uri: CONCURRENCY_GUIDE_URI });
    const content = read.contents[0];
    expect(content?.mimeType).toBe('text/markdown');
    expect(content && 'text' in content ? content.text : undefined).toBe(concurrency);

    await client.close();
  });

  it('surfaces the SAME composed text (base + extra) to instructions AND the writing-guide resource', async () => {
    const { text: composed, hasExtra } = composeWritingGuide(
      '# Base guide\n\nUse the present tense.',
      'Write lidar, never LiDAR.',
    );
    expect(hasExtra).toBe(true);
    const server = createServer(fakeCtx, composed, undefined, undefined, hasExtra);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const instructions = client.getInstructions();
    expect(instructions).toContain('Write lidar, never LiDAR.');
    expect(instructions).toContain('Use the present tense.');

    const read = await client.readResource({ uri: WRITING_GUIDE_URI });
    const content = read.contents[0];
    const resourceText = content && 'text' in content ? content.text : undefined;
    expect(resourceText).toBe(composed);
    // The resource text must be a substring of instructions too (same string, not a re-derivation).
    expect(instructions).toContain(resourceText as string);

    await client.close();
  });
});

describe('createServer tool registration', () => {
  it('registers the citation tools', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toContain('search_references');
    expect(names).toContain('add_citation');
    expect(names).toContain('list_references');
    expect(names).toContain('check_citations');
    await client.close();
  });

  it('registers the add_asset tool', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain('add_asset');
    await client.close();
  });

  it('registers the reset_to_remote recovery tool', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain('reset_to_remote');
    await client.close();
  });

  it('registers the viewer tool', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain('viewer');
    await client.close();
  });

  it('registers the pdf_geometry tool', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain('pdf_geometry');
    await client.close();
  });

  it('registers the extract_text tool', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain('extract_text');
    await client.close();
  });

  it('registers the comment tools', async () => {
    const client = await connect();
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain('list_comments');
    expect(names).toContain('resolve_comments');
    await client.close();
  });

  it('registers the server_info tool', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain('server_info');
    await client.close();
  });

  it('registers the add_writing_convention tool', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain('add_writing_convention');
    await client.close();
  });

  it('registers the register_project tool', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain('register_project');
    await client.close();
  });

  it('registers the set_credential tool', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain('set_credential');
    await client.close();
  });

  it('registers the credential_portal tool', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain('credential_portal');
    await client.close();
  });
});

describe('add_writing_convention confirmGuideEdit gate', () => {
  async function connectWithGuide(): Promise<{ client: Client; target: string; dir: string }> {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'wlm-guide-gate-'));
    const target = path.join(dir, 'conventions.md');
    const ctx = {
      config: { extraWritingGuidePath: target, sessionId: 'test-session' },
      credentials: { allSecrets: () => [] },
    } as unknown as AppContext;
    const server = createServer(ctx);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    return { client, target, dir };
  }

  async function notCreated(target: string): Promise<boolean> {
    try {
      await stat(target);
      return false;
    } catch {
      return true;
    }
  }

  it('refuses without confirmGuideEdit and does not touch the target file', async () => {
    const { client, target, dir } = await connectWithGuide();
    try {
      const res = await client.callTool({
        name: 'add_writing_convention',
        arguments: { rule: 'always write lidar, never LiDAR' },
      });
      expect(res.isError).toBe(true);
      const text = (res.content as Array<{ text: string }>)[0]?.text ?? '';
      expect(text).toContain('confirmGuideEdit');
      expect(await notCreated(target)).toBe(true);
    } finally {
      await client.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses with confirmGuideEdit: false identically to an absent flag', async () => {
    const { client, target, dir } = await connectWithGuide();
    try {
      const res = await client.callTool({
        name: 'add_writing_convention',
        arguments: { rule: 'always write lidar, never LiDAR', confirmGuideEdit: false },
      });
      expect(res.isError).toBe(true);
      const text = (res.content as Array<{ text: string }>)[0]?.text ?? '';
      expect(text).toContain('confirmGuideEdit');
      expect(await notCreated(target)).toBe(true);
    } finally {
      await client.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses without confirmGuideEdit and leaves an existing guide file byte-identical', async () => {
    const { client, target, dir } = await connectWithGuide();
    const original = '# Existing conventions\n\n- an existing hand-written rule\n';
    await writeFile(target, original, 'utf8');
    try {
      const res = await client.callTool({
        name: 'add_writing_convention',
        arguments: { rule: 'always write lidar, never LiDAR' },
      });
      expect(res.isError).toBe(true);
      // Not-created alone would pass a regression that appends before checking the gate as long
      // as the file already existed — this proves the existing content is untouched, not just
      // that the file wasn't freshly created.
      expect(await readFile(target, 'utf8')).toBe(original);
    } finally {
      await client.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('appends the rule when confirmGuideEdit is true', async () => {
    const { client, target, dir } = await connectWithGuide();
    try {
      const res = await client.callTool({
        name: 'add_writing_convention',
        arguments: { rule: 'always write lidar, never LiDAR', confirmGuideEdit: true },
      });
      expect(res.isError).toBeFalsy();
      const structured = res.structuredContent as Record<string, unknown>;
      expect(structured.created).toBe(true);
      const contents = await readFile(target, 'utf8');
      expect(contents).toContain('- always write lidar, never LiDAR');
    } finally {
      await client.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('reports the unconfigured-guide error, not the confirm gate, when no guide is configured', async () => {
    const ctx = {
      config: { extraWritingGuidePath: undefined, sessionId: 'test-session' },
      credentials: { allSecrets: () => [] },
    } as unknown as AppContext;
    const server = createServer(ctx);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      // Called WITHOUT confirmGuideEdit: with no configured path there is nothing to confirm,
      // so the unconfigured-guide check must win outright rather than asking for a confirmation
      // that could never lead anywhere.
      const res = await client.callTool({
        name: 'add_writing_convention',
        arguments: { rule: 'a rule' },
      });
      expect(res.isError).toBe(true);
      const text = (res.content as Array<{ text: string }>)[0]?.text ?? '';
      expect(text).toContain('WEB_LATEX_MCP_WRITING_GUIDE_EXTRA');
      expect(text).toContain('nowhere to remember this convention');
      // The confirm gate never fires in this case.
      expect(text).not.toContain('confirmGuideEdit');
    } finally {
      await client.close();
    }
  });
});

describe('createServer skill prompts', () => {
  const skills: Skill[] = [
    {
      name: 'verify-citations',
      description: 'Audit the .bib against DBLP.',
      body: 'STEP ONE',
      project: 'optional',
    },
    {
      name: 'summarize-paper',
      description: 'Write a local summary.',
      body: 'STEP TWO',
      project: 'optional',
    },
  ];

  it('advertises each skill as a prompt carrying its description', async () => {
    const client = await connect(undefined, undefined, skills);
    expect(client.getServerCapabilities()?.prompts).toBeDefined();

    const listed = (await client.listPrompts()).prompts;
    expect(listed.map((p) => p.name)).toEqual(['verify-citations', 'summarize-paper']);
    expect(listed[0]?.description).toBe('Audit the .bib against DBLP.');
    expect(listed[0]?.arguments?.map((a) => a.name)).toEqual(['project']);
    expect(listed[0]?.arguments?.[0]?.required).toBe(false);

    await client.close();
  });

  it('returns the skill body, scoped to the project argument', async () => {
    const client = await connect(undefined, undefined, skills);

    const scoped = await client.getPrompt({
      name: 'verify-citations',
      arguments: { project: 'pictura' },
    });
    const message = scoped.messages[0];
    expect(message?.role).toBe('user');
    const text = message && 'text' in message.content ? message.content.text : undefined;
    expect(text).toContain('STEP ONE');
    expect(text).toContain('`pictura`');

    const unscoped = await client.getPrompt({ name: 'summarize-paper', arguments: {} });
    const plain = unscoped.messages[0];
    const plainText = plain && 'text' in plain.content ? plain.content.text : undefined;
    expect(plainText).toContain('STEP TWO');
    expect(plainText).toContain('Ask which project');

    await client.close();
  });

  it('advertises no prompts when no skills were loaded', async () => {
    const client = await connect();
    expect(client.getServerCapabilities()?.prompts).toBeUndefined();
    await client.close();
  });
});

describe('server_info', () => {
  it('advertises the package version and reports runtime config', async () => {
    const ctx = {
      config: {
        workspaceRoot: '/tmp/ws',
        sessionId: 'test-session',
        surfacePdf: true,
        compiler: 'latexmk',
      },
      credentials: new CredentialResolver({}),
    } as unknown as AppContext;
    const server = createServer(ctx);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    // The server advertises a real version (read from package.json), not a placeholder.
    expect(client.getServerVersion()?.version).toMatch(/^\d+\.\d+\.\d+/);

    const res = await client.callTool({ name: 'server_info', arguments: {} });
    const structured = res.structuredContent as Record<string, unknown>;
    expect(structured.name).toBe('web-latex-mcp');
    expect(structured.version).toBe(client.getServerVersion()?.version);
    expect(structured.workspaceRoot).toBe('/tmp/ws');
    // No daemon built this context: a stdio session, named by its own id.
    expect(structured.mode).toBe('stdio');
    expect(structured.sessionId).toBe('test-session');
    expect(structured.sessionIdRequested).toBeUndefined();
    expect(structured.compiler).toBe('latexmk');
    // Workspace-local mode and its git exclude are gone; nothing reports them any more.
    expect(structured).not.toHaveProperty('workspaceLocal');
    expect(structured).not.toHaveProperty('workspaceExcludePattern');
    expect(structured.legacyWorkspaceRoot).toBeUndefined();
    const text = (res.content as Array<{ text: string }>)[0]?.text ?? '';
    expect(text).toContain('workspace: /tmp/ws\n');
    expect(text).not.toContain('migrate-workspace');

    await client.close();
  });

  it('names an older workspace-local folder with the command that migrates it', async () => {
    const legacy = await mkdtemp(path.join(os.tmpdir(), 'wlm-legacy-'));
    try {
      await writeFile(
        path.join(legacy, 'registry.json'),
        JSON.stringify({ a: { gitUrl: 'https://h/a' }, b: { gitUrl: 'https://h/b' } }),
      );
      const ctx = {
        config: {
          workspaceRoot: '/tmp/ws',
          sessionId: 'test-session',
          compiler: 'latexmk',
          legacyWorkspaceRoot: legacy,
        },
        credentials: new CredentialResolver({}),
      } as unknown as AppContext;
      const server = createServer(ctx);
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'test', version: '0.0.0' });
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

      const res = await client.callTool({ name: 'server_info', arguments: {} });
      expect((res.structuredContent as Record<string, unknown>).legacyWorkspaceRoot).toBe(
        legacy.split(path.sep).join('/'),
      );
      const text = (res.content as Array<{ text: string }>)[0]?.text ?? '';
      expect(text).toContain('2 projects are registered in');
      expect(text).toContain('npx web-latex-mcp migrate-workspace "');
      // The server's workspace is not the default, so the command says where to move them.
      expect(text).toContain('--to "/tmp/ws"');

      // Once migrated (the folder registers nothing), it is no longer named.
      await writeFile(path.join(legacy, 'registry.json'), '{}');
      const after = await client.callTool({ name: 'server_info', arguments: {} });
      // Undefined, which the JSON wire form drops (InMemoryTransport keeps the key).
      expect(
        (after.structuredContent as Record<string, unknown>).legacyWorkspaceRoot,
      ).toBeUndefined();
      expect((after.content as Array<{ text: string }>)[0]?.text).not.toContain(
        'migrate-workspace',
      );
      await client.close();
    } finally {
      await rm(legacy, { recursive: true, force: true });
    }
  });

  it('omits the extra writing guide fields when not configured', async () => {
    const ctx = {
      config: {
        workspaceRoot: '/tmp/ws',
        sessionId: 'test-session',
        surfacePdf: false,
        compiler: 'latexmk',
      },
      credentials: new CredentialResolver({}),
    } as unknown as AppContext;
    const server = createServer(ctx);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const res = await client.callTool({ name: 'server_info', arguments: {} });
    const structured = res.structuredContent as Record<string, unknown>;
    expect(structured.writingGuideExtraPath).toBeUndefined();
    expect(structured.writingGuideExtraLoaded).toBeUndefined();

    await client.close();
  });

  it('reports the extra writing guide path when configured and loaded', async () => {
    const ctx = {
      config: {
        workspaceRoot: '/tmp/ws',
        sessionId: 'test-session',
        surfacePdf: false,
        compiler: 'latexmk',
        extraWritingGuidePath: '/home/user/paper/conventions.md',
        extraWritingGuideLoaded: true,
      },
      credentials: new CredentialResolver({}),
    } as unknown as AppContext;
    const server = createServer(ctx);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const res = await client.callTool({ name: 'server_info', arguments: {} });
    const structured = res.structuredContent as Record<string, unknown>;
    expect(structured.writingGuideExtraPath).toBe('/home/user/paper/conventions.md');
    expect(structured.writingGuideExtraLoaded).toBe(true);
    const text = (res.content as Array<{ text: string }>)[0]?.text ?? '';
    expect(text).toContain('/home/user/paper/conventions.md');
    expect(text.toLowerCase()).toContain('loaded');

    await client.close();
  });

  it('reports the extra writing guide as NOT in effect when it failed to load', async () => {
    const ctx = {
      config: {
        workspaceRoot: '/tmp/ws',
        sessionId: 'test-session',
        surfacePdf: false,
        compiler: 'latexmk',
        extraWritingGuidePath: '/home/user/paper/conventions.md',
        extraWritingGuideLoaded: false,
      },
      credentials: new CredentialResolver({}),
    } as unknown as AppContext;
    const server = createServer(ctx);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const res = await client.callTool({ name: 'server_info', arguments: {} });
    const structured = res.structuredContent as Record<string, unknown>;
    expect(structured.writingGuideExtraPath).toBe('/home/user/paper/conventions.md');
    expect(structured.writingGuideExtraLoaded).toBe(false);
    const text = (res.content as Array<{ text: string }>)[0]?.text ?? '';
    expect(text).toContain('/home/user/paper/conventions.md');
    // The critical case: a user must be able to see that their conventions are NOT in effect.
    expect(text.toLowerCase()).toContain('not in effect');

    await client.close();
  });

  it('reports envConfigured false when WEB_LATEX_MCP_REWRITE_MODE is unset', async () => {
    const ctx = {
      config: {
        workspaceRoot: '/tmp/ws',
        sessionId: 'test-session',
        surfacePdf: false,
        compiler: 'latexmk',
        rewriteMode: 'off',
        rewriteModeExplicit: false,
      },
      credentials: new CredentialResolver({}),
    } as unknown as AppContext;
    const server = createServer(ctx);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const res = await client.callTool({ name: 'server_info', arguments: {} });
    const structured = res.structuredContent as Record<string, unknown>;
    expect(structured.rewriteMode).toBe('off');
    expect(structured.envConfigured).toBe(false);
    const text = (res.content as Array<{ text: string }>)[0]?.text ?? '';
    expect(text).toContain('built-in');

    await client.close();
  });

  it('omits writingGuideExtraRuleCount when no guide is configured', async () => {
    const ctx = {
      config: {
        workspaceRoot: '/tmp/ws',
        sessionId: 'test-session',
        surfacePdf: false,
        compiler: 'latexmk',
      },
      credentials: new CredentialResolver({}),
    } as unknown as AppContext;
    const server = createServer(ctx);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const res = await client.callTool({ name: 'server_info', arguments: {} });
    const structured = res.structuredContent as Record<string, unknown>;
    expect(structured.writingGuideExtraRuleCount).toBeUndefined();

    await client.close();
  });

  it('reports envConfigured true when WEB_LATEX_MCP_REWRITE_MODE=off is explicitly set', async () => {
    const ctx = {
      config: {
        workspaceRoot: '/tmp/ws',
        sessionId: 'test-session',
        surfacePdf: false,
        compiler: 'latexmk',
        rewriteMode: 'off',
        rewriteModeExplicit: true,
      },
      credentials: new CredentialResolver({}),
    } as unknown as AppContext;
    const server = createServer(ctx);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const res = await client.callTool({ name: 'server_info', arguments: {} });
    const structured = res.structuredContent as Record<string, unknown>;
    // Byte-identical rewriteMode to the unset case above ('off') — envConfigured is the ONLY
    // signal that distinguishes a deliberate server-wide `off` from nobody configuring anything.
    expect(structured.rewriteMode).toBe('off');
    expect(structured.envConfigured).toBe(true);
    const text = (res.content as Array<{ text: string }>)[0]?.text ?? '';
    expect(text).toContain('WEB_LATEX_MCP_REWRITE_MODE');

    await client.close();
  });

  it('reports a live writingGuideExtraRuleCount that reflects a rule appended after server construction', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'wlm-server-info-guide-'));
    const guidePath = path.join(dir, 'conventions.md');
    try {
      await writeFile(guidePath, '- rule one\n- rule two\n', 'utf8');

      const ctx = {
        config: {
          workspaceRoot: '/tmp/ws',
          sessionId: 'test-session',
          surfacePdf: false,
          compiler: 'latexmk',
          extraWritingGuidePath: guidePath,
          extraWritingGuideLoaded: true,
        },
        credentials: new CredentialResolver({}),
      } as unknown as AppContext;
      const server = createServer(ctx);
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'test', version: '0.0.0' });
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

      const first = await client.callTool({ name: 'server_info', arguments: {} });
      const firstStructured = first.structuredContent as Record<string, unknown>;
      expect(firstStructured.writingGuideExtraRuleCount).toBe(2);
      const firstText = (first.content as Array<{ text: string }>)[0]?.text ?? '';
      expect(firstText).toContain('2 conventions');

      // A rule appended AFTER the server (and its startup snapshot) were built must still show
      // up: this is the whole point of reading the file live rather than from that snapshot.
      await writeFile(guidePath, '- rule one\n- rule two\n- rule three\n', 'utf8');

      const second = await client.callTool({ name: 'server_info', arguments: {} });
      const secondStructured = second.structuredContent as Record<string, unknown>;
      expect(secondStructured.writingGuideExtraRuleCount).toBe(3);

      await client.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('includes the conventions count in the text even when the guide did not load', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'wlm-server-info-guide-notloaded-'));
    const guidePath = path.join(dir, 'conventions.md');
    try {
      await writeFile(guidePath, '- rule one\n- rule two\n', 'utf8');

      const ctx = {
        config: {
          workspaceRoot: '/tmp/ws',
          sessionId: 'test-session',
          surfacePdf: false,
          compiler: 'latexmk',
          extraWritingGuidePath: guidePath,
          extraWritingGuideLoaded: false,
        },
        credentials: new CredentialResolver({}),
      } as unknown as AppContext;
      const server = createServer(ctx);
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'test', version: '0.0.0' });
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

      const result = await client.callTool({ name: 'server_info', arguments: {} });
      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured.writingGuideExtraRuleCount).toBe(2);
      const text = (result.content as Array<{ text: string }>)[0]?.text ?? '';
      expect(text).toContain('NOT loaded');
      expect(text).toContain('2 conventions');

      await client.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('doctor', () => {
  it('renders the diagnosis, hints included, from an injected toolchain', async () => {
    const ctx = {
      config: { workspaceRoot: '/tmp/ws', sessionId: 'test-session', compiler: 'latexmk' },
      credentials: { allSecrets: () => [] },
      doctor: {
        diagnose: () =>
          Promise.resolve({
            ok: true,
            engines: ['pdflatex'],
            checks: [
              { name: 'compiler', status: 'ok', detail: 'latexmk: Version 4.67' },
              { name: 'distribution', status: 'warn', detail: 'TeX Live 2019 — past end of life' },
            ],
            hints: ['Upgrade the TeX distribution.'],
          }),
      },
    } as unknown as AppContext;
    const server = createServer(ctx);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    expect((await client.listTools()).tools.map((t) => t.name)).toContain('doctor');

    const res = await client.callTool({ name: 'doctor', arguments: {} });
    const structured = res.structuredContent as Record<string, unknown>;
    expect(structured.ok).toBe(true);
    expect(structured.engines).toEqual(['pdflatex']);
    const text = (res.content as Array<{ text: string }>)[0]?.text ?? '';
    expect(text).toContain('nothing missing, 1 warning(s)');
    expect(text).toContain('past end of life');
    expect(text).toContain('- Upgrade the TeX distribution.');

    await client.close();
  });
});

describe('list_skills', () => {
  const skills: Skill[] = [
    {
      name: 'verify-citations',
      description: 'Audit the .bib against DBLP.',
      body: 'STEP ONE',
      project: 'optional',
    },
    {
      name: 'summarize-paper',
      description: 'Write a local summary.',
      body: 'STEP TWO',
      project: 'optional',
    },
  ];

  it('lists every bundled skill with its description', async () => {
    const client = await connect(undefined, undefined, skills);

    const res = await client.callTool({ name: 'list_skills', arguments: {} });
    const structured = res.structuredContent as { skills: Array<Record<string, string>> };
    expect(structured.skills.map((s) => s.name)).toEqual(['verify-citations', 'summarize-paper']);
    expect(structured.skills[0]?.description).toBe('Audit the .bib against DBLP.');
    // The catalogue alone is useless without the way to fetch one, so the text carries it.
    expect((res.content as Array<{ text: string }>)[0]?.text).toContain('list_skills');
    // Listing is not fetching — no procedure comes back until one is asked for.
    expect((res.structuredContent as Record<string, unknown>).instructions).toBeUndefined();

    await client.close();
  });

  it('returns one skill in full, scoped to a project', async () => {
    const client = await connect(undefined, undefined, skills);

    const res = await client.callTool({
      name: 'list_skills',
      arguments: { skill: 'verify-citations', project: 'pictura' },
    });
    const instructions = (res.structuredContent as Record<string, string>).instructions ?? '';
    expect(instructions).toContain('STEP ONE');
    expect(instructions).toContain('`pictura`');
    expect((res.content as Array<{ text: string }>)[0]?.text).toBe(instructions);

    await client.close();
  });

  it('names the available skills when asked for one that does not exist', async () => {
    const client = await connect(undefined, undefined, skills);

    const res = await client.callTool({ name: 'list_skills', arguments: { skill: 'nope' } });
    expect(res.isError).toBe(true);
    const text = (res.content as Array<{ text: string }>)[0]?.text ?? '';
    expect(text).toContain('Unknown skill "nope"');
    expect(text).toContain('verify-citations, summarize-paper');

    await client.close();
  });

  it('is registered, and reports an empty catalogue, even with no skills bundled', async () => {
    const client = await connect();
    expect((await client.listTools()).tools.map((t) => t.name)).toContain('list_skills');

    const res = await client.callTool({ name: 'list_skills', arguments: {} });
    expect((res.structuredContent as { skills: unknown[] }).skills).toEqual([]);
    expect((res.content as Array<{ text: string }>)[0]?.text).toContain('No skills are bundled');

    await client.close();
  });
});

describe('createServer wires the registered-project lookup into the skill prompts', () => {
  const skills: Skill[] = [
    {
      name: 'verify-citations',
      description: 'Audit the .bib against DBLP.',
      body: 'STEP ONE',
      project: 'optional',
    },
  ];

  // A context whose ProjectManager actually answers, unlike `fakeCtx` above (which throws and so
  // only ever exercises the `unverified` branch). Without `createServer` passing
  // `isRegisteredProject` through, every id renders as known and the second case below turns back
  // into a confident instruction to act on a project that does not exist — the #105 finding 6 bug
  // one layer in. This test is what makes dropping that argument fail rather than go quiet.
  async function connectWithProjects(known: string[]): Promise<Client> {
    const ctx = { projectManager: { knownIds: () => known } } as unknown as AppContext;
    const server = createServer(ctx, undefined, undefined, skills);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    return client;
  }

  async function promptText(client: Client, project: string): Promise<string | undefined> {
    const got = await client.getPrompt({ name: 'verify-citations', arguments: { project } });
    const message = got.messages[0];
    return message && 'text' in message.content ? message.content.text : undefined;
  }

  it('asserts a registered project and refuses to assert an unregistered one', async () => {
    const client = await connectWithProjects(['pictura']);

    expect(await promptText(client, 'pictura')).toContain('Apply it to the project `pictura`');

    const unknown = await promptText(client, 'please');
    expect(unknown).not.toContain('Apply it to the project `please`');
    expect(unknown).toContain('No project named `please` is registered');

    await client.close();
  });
});

describe('list_skills reports an unregistered project rather than asserting it', () => {
  const skills: Skill[] = [
    {
      name: 'verify-citations',
      description: 'Audit the .bib against DBLP.',
      body: 'STEP ONE',
      project: 'optional',
    },
  ];

  // `list_skills` renders the same instruction text as the prompt path, so it needs the same
  // verdict. The positional mis-binding behind #105 finding 6 cannot happen here — a tool gets
  // named arguments — but a caller can still name a project that does not exist, and
  // "Apply it to the project `X`" is just as false a claim on this route as on the other one.
  async function callWithProjects(known: string[], project: string): Promise<string> {
    const ctx = { projectManager: { knownIds: () => known } } as unknown as AppContext;
    const server = createServer(ctx, undefined, undefined, skills);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const res = await client.callTool({
      name: 'list_skills',
      arguments: { skill: 'verify-citations', project },
    });
    await client.close();
    return (res.structuredContent as { instructions: string }).instructions;
  }

  it('asserts a registered project and refuses to assert an unregistered one', async () => {
    expect(await callWithProjects(['pictura'], 'pictura')).toContain(
      'Apply it to the project `pictura`',
    );

    const unknown = await callWithProjects(['pictura'], 'ghost');
    expect(unknown).not.toContain('Apply it to the project `ghost`');
    expect(unknown).toContain('No project named `ghost` is registered');
  });
});
