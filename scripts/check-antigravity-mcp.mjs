import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import console from 'node:console';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';
import { fileURLToPath, URL } from 'node:url';

const root = await mkdtemp(join(tmpdir(), 'wlm-antigravity-'));
const server = 'web-latex-mcp';
const entry = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const standalone = process.argv.includes('--standalone');
const project = join(root, 'paper');
const workspace = join(root, 'workspace');
const source = 'A sample LaTeX document for Antigravity.';
const expectedMode = standalone ? 'stdio' : 'daemon';
let client;
let timer;

try {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('WEB_LATEX_MCP_')),
  );
  await mkdir(join(root, '.agents'), { recursive: true });
  await mkdir(project, { recursive: true });
  await mkdir(workspace, { recursive: true });
  await writeFile(join(project, 'main.tex'), source + '\n');
  await writeFile(
    join(root, '.agents', 'mcp_config.json'),
    JSON.stringify(
      {
        mcpServers: {
          [server]: {
            command: process.execPath,
            args: standalone ? [entry, '--standalone'] : [entry],
            env: {
              WEB_LATEX_MCP_WORKSPACE: workspace,
            },
          },
        },
      },
      null,
      2,
    ) + '\n',
  );

  const prompt = [
    `Use only the ${server} MCP server tools (not built-in file tools):`,
    '1) call server_info,',
    `2) call register_project with project="paper" and path=${JSON.stringify(project)},`,
    '3) call read_file with project="paper" and path="main.tex".',
    'Reply with the server mode (daemon or stdio) and the exact contents of main.tex.',
  ].join(' ');

  client = spawn(
    'agy',
    ['--dangerously-skip-permissions', '--print-timeout', '90s', '-p', prompt],
    {
      cwd: root,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let stdout = '';
  let stderr = '';
  client.stdout.on('data', (chunk) => {
    stdout += chunk.toString();
  });
  client.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  timer = setTimeout(() => client.kill('SIGKILL'), 105_000);

  const [code, signal] = await once(client, 'close');
  if (code !== 0) {
    if (!standalone) {
      const log = await readFile(join(workspace, '.daemon', 'daemon.log'), 'utf8').catch(() => '');
      if (log) console.error(log);
    }
    if (stderr) console.error(stderr);
    assert.fail(
      `agy exited with code=${String(code)} signal=${String(signal)}:\n${stdout || stderr}`,
    );
  }

  assert(
    stdout.toLowerCase().includes(expectedMode),
    `Expected server mode "${expectedMode}" in Antigravity output:\n${stdout}`,
  );
  assert(stdout.includes(source), `Expected LaTeX source in Antigravity output:\n${stdout}`);
  console.log(
    `Antigravity discovered WebLatexMCP, registered a local project, and read main.tex (${expectedMode}).`,
  );
} finally {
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
