import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import type { AgentStartContext } from '../../src/ui/agents.js';
import { codexBackend } from '../../src/ui/agents/codex.js';
import { InputQueue } from '../../src/ui/chatEngine.js';

async function fixture(meta: AgentStartContext['meta'] = {}) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(),
  });
  const commands = createInterface({ input: child.stdin })[Symbol.asyncIterator]();
  const command = async () => {
    const { value, done } = await commands.next();
    if (done) throw new Error('Codex request stream closed');
    return JSON.parse(value);
  };
  const send = (payload: object) => child.stdout.write(JSON.stringify(payload) + '\n');
  const notify = (method: string, params: object) =>
    send({ method, params: { threadId: 'thread-1', ...params } });
  const input = new InputQueue();
  const abort = new AbortController();
  const permission = vi.fn<AgentStartContext['requestPermission']>();
  const session = await codexBackend(
    () => child as unknown as ChildProcessWithoutNullStreams,
  ).start({
    paper: 'paper',
    cwd: process.cwd(),
    endpoint: { url: 'http://127.0.0.1:7777/mcp', token: 'test-token' },
    meta,
    sessionId: 'ui-paper',
    systemPrompt: 'Use the shared project tools.',
    input,
    abort,
    requestPermission: permission,
    log() {},
    env: {},
  });
  const output = session[Symbol.asyncIterator]();
  const next = async () => (await output.next()).value;
  const push = (text: string) =>
    input.push({
      type: 'user',
      uuid: text,
      message: { role: 'user', content: text },
      session_id: '',
      parent_tool_use_id: null,
    });

  const initialize = await command();
  expect(initialize.method).toBe('initialize');
  send({ id: initialize.id, result: {} });
  expect(await command()).toMatchObject({ method: 'initialized' });
  const thread = await command();
  send({ id: thread.id, result: { thread: { id: 'thread-1' }, model: 'test-model' } });
  expect(await next()).toMatchObject({
    subtype: 'init',
    session_id: 'thread-1',
    model: 'test-model',
  });
  return { abort, child, command, next, notify, output, permission, push, send, session, thread };
}

describe('Codex UI agent', () => {
  it('offers the account catalog alongside Default and coalesces model lookups', async () => {
    const model = { id: 'gpt-test', label: 'GPT Test' };
    const catalog = vi.fn(async () => [model]);
    const backend = codexBackend(undefined, catalog);
    const [first, second] = await Promise.all([backend.listModels!(), backend.listModels!()]);
    expect(first).toEqual([
      { id: '', label: 'Default', desc: 'The model configured in Codex' },
      model,
    ]);
    expect(second).toEqual(first);
    expect(await backend.listModels!()).toEqual(first);
    expect(catalog).toHaveBeenCalledOnce();
  });

  it('keeps Default available when discovery fails', async () => {
    const backend = codexBackend(undefined, async () => {
      throw new Error('model/list unavailable');
    });
    expect(await backend.listModels!()).toEqual(backend.models);
  });

  it('resumes a thread, streams replies and MCP output, and keeps messages queued across turns', async () => {
    const f = await fixture({
      sessionId: 'thread-1',
      model: 'gpt-test',
      effort: 'high',
      mode: 'default',
    });
    try {
      expect(f.thread).toMatchObject({
        method: 'thread/resume',
        params: {
          threadId: 'thread-1',
          model: 'gpt-test',
          approvalsReviewer: 'user',
          developerInstructions: 'Use the shared project tools.',
        },
      });
      f.push('first');
      const first = await f.command();
      expect(first).toMatchObject({
        method: 'turn/start',
        params: {
          threadId: 'thread-1',
          input: [{ type: 'text', text: 'first' }],
          effort: 'high',
          sandboxPolicy: { type: 'readOnly', networkAccess: false },
        },
      });
      expect(await f.next()).toMatchObject({ state: 'running' });
      expect(await f.next()).toMatchObject({ type: 'user', uuid: 'first' });
      f.push('second');

      // Notifications may arrive before the corresponding turn/start response.
      f.notify('turn/started', { turn: { id: 'turn-1' } });
      const tool = {
        type: 'mcpToolCall',
        id: 'call-1',
        server: 'web-latex-mcp-ui',
        tool: 'read_file',
        arguments: { path: 'main.tex' },
      };
      f.notify('item/started', { item: tool });
      f.notify('item/completed', {
        item: {
          ...tool,
          status: 'completed',
          result: { content: [{ type: 'text', text: 'LaTeX' }] },
        },
      });
      f.notify('item/agentMessage/delta', { itemId: 'reply-1', delta: 'Hello' });
      f.notify('item/completed', { item: { type: 'agentMessage', id: 'reply-1', text: 'Hello' } });
      f.notify('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
      f.send({ id: first.id, result: { turn: { id: 'turn-1', status: 'inProgress' } } });

      expect(await f.next()).toMatchObject({
        message: { content: [{ type: 'tool_use', name: 'mcp__web-latex-mcp__read_file' }] },
      });
      expect(await f.next()).toMatchObject({
        message: { content: [{ type: 'tool_result', content: [{ text: 'LaTeX' }] }] },
      });
      expect(await f.next()).toMatchObject({ event: { type: 'content_block_start' } });
      expect(await f.next()).toMatchObject({ event: { delta: { text: 'Hello' } } });
      expect(await f.next()).toMatchObject({ message: { content: [{ text: 'Hello' }] } });
      expect(await f.next()).toMatchObject({ state: 'running' });
      expect(await f.next()).toMatchObject({ type: 'user', uuid: 'second' });
      const second = await f.command();
      expect(second.params.input).toEqual([{ type: 'text', text: 'second' }]);
      f.send({ id: second.id, result: { turn: { id: 'turn-2', status: 'inProgress' } } });
      f.notify('turn/completed', { turn: { id: 'turn-2', status: 'completed' } });
      expect(await f.next()).toMatchObject({ state: 'idle' });
    } finally {
      f.abort.abort();
    }
    expect(f.child.kill).toHaveBeenCalledOnce();
    expect((await f.output.next()).done).toBe(true);
  });

  it('returns UI answers to Codex and interrupts the active turn', async () => {
    const f = await fixture({ mode: 'default' });
    try {
      expect(f.thread.method).toBe('thread/start');
      f.push('read');
      const turn = await f.command();
      f.send({ id: turn.id, result: { turn: { id: 'turn-1', status: 'inProgress' } } });
      const questions = [
        { id: 'approve', question: 'Allow read_file?', options: [{ label: 'Accept' }] },
      ];
      f.permission.mockResolvedValueOnce({
        behavior: 'allow',
        updatedInput: { answers: { 'Allow read_file?': 'Accept' } },
      });
      f.send({
        id: 'question-1',
        method: 'item/tool/requestUserInput',
        params: { threadId: 'thread-1', questions },
      });
      expect(await f.command()).toEqual({
        id: 'question-1',
        result: { answers: { approve: { answers: ['Accept'] } } },
      });
      expect(f.permission).toHaveBeenCalledWith(
        'AskUserQuestion',
        { questions },
        expect.anything(),
      );

      f.permission.mockResolvedValueOnce({ behavior: 'allow', updatedInput: {} });
      f.send({
        id: 'tool-approval',
        method: 'mcpServer/elicitation/request',
        params: {
          threadId: 'thread-1',
          serverName: 'web-latex-mcp-ui',
          mode: 'form',
          message: 'Allow read_file?',
          requestedSchema: { properties: {} },
          _meta: { codex_approval_kind: 'mcp_tool_call' },
        },
      });
      expect(await f.command()).toMatchObject({
        id: 'tool-approval',
        result: { action: 'accept', content: {} },
      });

      f.permission.mockResolvedValueOnce({ behavior: 'deny', message: 'Keep my changes' });
      f.send({
        id: 'question-2',
        method: 'mcpServer/elicitation/request',
        params: {
          threadId: 'thread-1',
          serverName: 'web-latex-mcp-ui',
          mode: 'form',
          message: 'Discard the changes?',
          requestedSchema: { properties: { approve: { type: 'boolean' } } },
        },
      });
      expect(await f.command()).toMatchObject({ id: 'question-2', result: { action: 'decline' } });
      const stopped = f.session.interrupt();
      const interrupt = await f.command();
      expect(interrupt).toMatchObject({
        method: 'turn/interrupt',
        params: { threadId: 'thread-1', turnId: 'turn-1' },
      });
      f.send({ id: interrupt.id, result: {} });
      f.notify('turn/completed', { turn: { id: 'turn-1', status: 'interrupted' } });
      await stopped;
    } finally {
      f.abort.abort();
    }
  });

  it('reports the latest request’s context and waits for native compaction before the next turn', async () => {
    const f = await fixture();
    try {
      f.push('/compact');
      const request = await f.command();
      expect(request).toMatchObject({
        method: 'thread/compact/start',
        params: { threadId: 'thread-1' },
      });
      expect(await f.next()).toMatchObject({ state: 'running' });
      expect(await f.next()).toMatchObject({ type: 'user' });
      const write = vi.spyOn(f.child.stdin, 'write');
      f.send({ id: request.id, result: {} });
      f.push('after compaction');
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(write).not.toHaveBeenCalled();

      f.notify('turn/started', { turn: { id: 'compact-1' } });
      f.notify('item/completed', { item: { id: 'item-1', type: 'contextCompaction' } });
      f.notify('thread/tokenUsage/updated', {
        tokenUsage: {
          last: { totalTokens: 1200 },
          total: { totalTokens: 45000 },
          modelContextWindow: 80000,
        },
      });
      expect(await f.next()).toMatchObject({ type: 'system', subtype: 'compact_boundary' });
      expect(await f.next()).toMatchObject({
        subtype: 'context_usage',
        context: { tokens: 1200, window: 80000 },
      });
      f.notify('turn/completed', { turn: { id: 'compact-1', status: 'completed' } });
      expect(await f.command()).toMatchObject({
        method: 'turn/start',
        params: { input: [{ type: 'text', text: 'after compaction' }] },
      });
    } finally {
      f.abort.abort();
    }
  });
});
