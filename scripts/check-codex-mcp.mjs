import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import console from 'node:console';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { clearTimeout, setTimeout } from 'node:timers';
import { fileURLToPath, URL } from 'node:url';

const root = await mkdtemp(join(tmpdir(), 'wlm-codex-'));
const server = 'web-latex-mcp';
const entry = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const standalone = process.argv.includes('--standalone');
const project = join(root, 'paper');
const workspace = join(root, 'workspace');
const source = 'A sample LaTeX document.';
let client;
let exited;
let timer;

try {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('WEB_LATEX_MCP_')),
  );
  await mkdir(project);
  await writeFile(join(project, 'main.tex'), source + '\n');
  await writeFile(
    join(root, 'config.toml'),
    `[mcp_servers.${server}]
command = ${JSON.stringify(process.execPath)}
args = ${JSON.stringify(standalone ? [entry, '--standalone'] : [entry])}
startup_timeout_sec = 20
[mcp_servers.${server}.env]
WEB_LATEX_MCP_WORKSPACE = ${JSON.stringify(workspace)}
`,
  );

  // Exercise Codex's own MCP client without making a model request.
  client = spawn('codex', ['app-server'], {
    cwd: root,
    env: { ...env, CODEX_HOME: root },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  exited = once(client, 'close').catch((error) => error);
  const lines = createInterface({ input: client.stdout })[Symbol.asyncIterator]();
  timer = setTimeout(() => client.kill('SIGKILL'), 45_000);
  let nextId = 0;

  async function request(method, params) {
    const id = ++nextId;
    client.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    for (;;) {
      const { done, value } = await lines.next();
      const exit = done ? await exited : undefined;
      if (exit instanceof Error) throw exit;
      assert(!done, `Codex exited or timed out during ${method}`);
      const message = JSON.parse(value);
      if (message.id !== id) continue;
      assert(!message.error, `${method}: ${JSON.stringify(message.error)}`);
      return message.result;
    }
  }

  await request('initialize', {
    clientInfo: { name: 'weblatex-mcp-check', version: '1.0.0' },
    capabilities: { experimentalApi: true },
  });
  client.stdin.write('{"method":"initialized"}\n');
  const { thread } = await request('thread/start', { ephemeral: true });
  const { data } = await request('mcpServerStatus/list', {
    threadId: thread.id,
    serverName: server,
  });
  const status = data.find(({ name }) => name === server);
  assert(status, 'Codex did not find WebLatexMCP');
  assert(!status.toolsError, status.toolsError);
  for (const tool of ['register_project', 'read_file']) {
    assert(status.tools[tool], `Codex did not discover ${tool}`);
  }

  async function call(tool, args) {
    const result = await request('mcpServer/tool/call', {
      threadId: thread.id,
      server,
      tool,
      arguments: args,
    });
    assert(!result.isError, `${tool}: ${JSON.stringify(result.content)}`);
    return result;
  }

  const { structuredContent } = await call('server_info', {});
  const mode = standalone ? 'stdio' : 'daemon';
  if (structuredContent?.mode !== mode && !standalone) {
    const log = await readFile(join(workspace, '.daemon', 'daemon.log'), 'utf8').catch(() => '');
    if (log) console.error(log);
  }
  assert.equal(structuredContent?.mode, mode, JSON.stringify(structuredContent));
  await call('register_project', { project: 'paper', path: project });
  const result = await call('read_file', { project: 'paper', path: 'main.tex' });
  assert(
    result.content.some(({ text }) => text?.includes(source)),
    'Codex did not receive the LaTeX source',
  );
  console.log(
    `Codex discovered WebLatexMCP, registered a local project, and read main.tex (${mode}).`,
  );
} finally {
  if (client) {
    client.stdin.end();
    await exited;
  }
  clearTimeout(timer);
  try {
    if (!standalone && client) {
      const stop = spawn(process.execPath, [entry, 'daemon', 'stop', '--force'], {
        cwd: root,
        env: { ...process.env, WEB_LATEX_MCP_WORKSPACE: workspace },
        stdio: 'ignore',
      });
      const [code] = await once(stop, 'close');
      assert.equal(code, 0, 'Could not stop the temporary WebLatexMCP daemon');
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
