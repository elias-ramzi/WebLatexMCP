import { afterEach, describe, expect, it } from 'vitest';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { ChatManager, type ChatStreamEvent } from '../../src/ui/chatEngine.js';
import { ChatStore } from '../../src/ui/chatStore.js';
import { PaperMetaStore } from '../../src/ui/paperMeta.js';
import { UiServer } from '../../src/ui/uiServer.js';
import type {
  AgentBackend,
  AgentMessage,
  AgentSession,
  AgentStartContext,
  UserInput,
} from '../../src/ui/agents.js';

const TOKEN = 'stream-test-token-123456';
const dirs: string[] = [];

afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function tmp(): Promise<string> {
  const d = await mkdtemp(path.join(os.tmpdir(), 'wlm-ui-stream-'));
  dirs.push(d);
  return d;
}

class FakeSession implements AgentSession {
  private readonly queue: AgentMessage[] = [];
  private waiting: ((r: IteratorResult<AgentMessage>) => void) | undefined;
  private closed = false;

  push(msg: AgentMessage): void {
    if (this.closed) return;
    if (this.waiting) {
      const w = this.waiting;
      this.waiting = undefined;
      w({ value: msg, done: false });
    } else {
      this.queue.push(msg);
    }
  }

  close(): void {
    this.closed = true;
    const w = this.waiting;
    this.waiting = undefined;
    w?.({ value: undefined, done: true });
  }

  async interrupt(): Promise<void> {}

  [Symbol.asyncIterator](): AsyncIterator<AgentMessage> {
    return {
      next: () => {
        const msg = this.queue.shift();
        if (msg) return Promise.resolve({ value: msg, done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => {
          this.waiting = resolve;
        });
      },
      return: () => {
        this.close();
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }
}

function fakeBackend(): { backend: AgentBackend; sessions: FakeSession[]; inputs: UserInput[] } {
  const sessions: FakeSession[] = [];
  const inputs: UserInput[] = [];
  const backend: AgentBackend = {
    id: 'claude',
    label: 'Claude',
    models: [{ id: 'sonnet', label: 'Sonnet' }],
    unavailable: async () => undefined,
    start: async (ctx: AgentStartContext) => {
      const s = new FakeSession();
      sessions.push(s);
      void (async () => {
        for await (const u of ctx.input) inputs.push(u);
      })();
      return s;
    },
  };
  return { backend, sessions, inputs };
}

async function setupServer() {
  const ws = await tmp();
  const store = new ChatStore(ws);
  const fake = fakeBackend();
  const mgr = new ChatManager({
    workspaceRoot: ws,
    store,
    endpoint: async () => ({ url: 'http://127.0.0.1:1/mcp', token: 't' }),
    backends: [fake.backend],
    skills: [],
    log: () => {},
  });
  const srv = new UiServer({
    token: TOKEN,
    staticDir: path.join(ws, 'static'),
    workspaceRoot: ws,
    papers: new PaperMetaStore(ws),
    chats: mgr,
    backend: {
      async call(name) {
        if (name === 'list_projects') {
          return {
            structured: { projects: [{ project: 'p', path: ws, mode: 'local', cloned: true }] },
            text: '',
            isError: false,
          };
        }
        return { structured: undefined, text: 'unexpected', isError: true };
      },
    },
  });
  const port = await srv.start(0);
  return { ws, store, mgr, fake, srv, port };
}

interface ParsedEvent {
  event: string;
  data: Record<string, unknown>;
}

function openSse(
  port: number,
  urlPath: string,
  headers: Record<string, string> = {},
): Promise<{
  status: number;
  headers: http.IncomingHttpHeaders;
  events: ParsedEvent[];
  waitFor: (pred: (events: ParsedEvent[]) => boolean, timeoutMs?: number) => Promise<ParsedEvent[]>;
  close: () => void;
}> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: urlPath,
        method: 'GET',
        headers: { Host: `127.0.0.1:${port}`, ...headers },
      },
      (res) => {
        const events: ParsedEvent[] = [];
        const waiters: Array<() => void> = [];
        let buf = '';
        const notify = () => {
          for (const w of waiters.splice(0)) w();
        };
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          buf = (buf + chunk).replace(/\r\n/g, '\n');
          let idx: number;
          while ((idx = buf.indexOf('\n\n')) !== -1) {
            const block = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            let event = 'message';
            const dataLines: string[] = [];
            for (const line of block.split('\n')) {
              if (!line || line.startsWith(':')) continue;
              if (line.startsWith('event:')) event = line.slice(6).trim();
              else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
            }
            if (dataLines.length) {
              events.push({
                event,
                data: JSON.parse(dataLines.join('\n')) as Record<string, unknown>,
              });
              notify();
            }
          }
        });
        const waitFor = (
          pred: (ev: ParsedEvent[]) => boolean,
          timeoutMs = 2000,
        ): Promise<ParsedEvent[]> => {
          if (pred(events)) return Promise.resolve([...events]);
          return new Promise((resWait, rejWait) => {
            const timer = setTimeout(
              () =>
                rejWait(
                  new Error(`Timed out waiting for SSE event. Got: ${JSON.stringify(events)}`),
                ),
              timeoutMs,
            );
            const check = () => {
              if (pred(events)) {
                clearTimeout(timer);
                resWait([...events]);
              } else {
                waiters.push(check);
              }
            };
            waiters.push(check);
          });
        };
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          events,
          waitFor,
          close: () => {
            res.destroy();
            req.destroy();
          },
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

async function flushAsync(): Promise<void> {
  await new Promise((r) => setTimeout(r, 20));
}

describe('ChatManager.subscribe', () => {
  it('emits incremental live-delta, live-reset, items, and state events, and unsubscribes cleanly', async () => {
    const ws = await tmp();
    const store = new ChatStore(ws);
    const fake = fakeBackend();
    const mgr = new ChatManager({
      workspaceRoot: ws,
      store,
      endpoint: async () => ({ url: 'http://127.0.0.1:1/mcp', token: 't' }),
      backends: [fake.backend],
      skills: [],
      log: () => {},
    });

    const seen: ChatStreamEvent[] = [];
    const unsub = mgr.subscribe('p', (ev) => seen.push(ev));

    await mgr.send('p', 'Hello');
    const session = fake.sessions[0]!;
    session.push({
      type: 'stream_event',
      parent_tool_use_id: null,
      event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
    });
    session.push({
      type: 'stream_event',
      parent_tool_use_id: null,
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hel' } },
    });
    session.push({
      type: 'stream_event',
      parent_tool_use_id: null,
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'lo!' } },
    });
    await flushAsync();

    expect(seen.filter((e) => e.type === 'live-delta')).toEqual([
      { type: 'live-delta', delta: 'Hel' },
      { type: 'live-delta', delta: 'lo!' },
    ]);
    expect(seen.some((e) => e.type === 'items')).toBe(true);
    expect(seen.some((e) => e.type === 'state' && !('live' in e.snapshot))).toBe(true);

    // Completing the assistant message clears live and emits live-reset.
    session.push({
      type: 'assistant',
      parent_tool_use_id: null,
      message: { content: [{ type: 'text', text: 'Hello!' }] },
    });
    await flushAsync();
    expect(seen.some((e) => e.type === 'live-reset')).toBe(true);
    expect(mgr.live('p')).toBe('');

    // After unsubscribing, no more events are delivered.
    const countBefore = seen.length;
    unsub();
    session.push({
      type: 'stream_event',
      parent_tool_use_id: null,
      event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
    });
    session.push({
      type: 'stream_event',
      parent_tool_use_id: null,
      event: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'after' },
      },
    });
    await flushAsync();
    expect(seen.length).toBe(countBefore);
    mgr.stopAll();
  });
});

describe('GET /api/chat/stream', () => {
  it('refuses requests without X-WLM-Token (401), including token in query string', async () => {
    const { srv, port } = await setupServer();
    try {
      const noToken = await openSse(port, '/api/chat/stream?paper=p');
      expect(noToken.status).toBe(401);
      noToken.close();

      const queryToken = await openSse(port, `/api/chat/stream?paper=p&token=${TOKEN}`);
      expect(queryToken.status).toBe(401);
      queryToken.close();

      const wrongToken = await openSse(port, '/api/chat/stream?paper=p', {
        'X-WLM-Token': 'wrong',
      });
      expect(wrongToken.status).toBe(401);
      wrongToken.close();
    } finally {
      await srv.close();
    }
  });

  it('sends initial snapshot, streams incremental live-delta and live-reset, and unsubscribes on disconnect', async () => {
    const { store, mgr, fake, srv, port } = await setupServer();
    const s = await openSse(port, '/api/chat/stream?paper=p&offset=0', {
      'X-WLM-Token': TOKEN,
    });
    try {
      expect(s.status).toBe(200);
      expect(s.headers['content-type']).toContain('text/event-stream');
      expect(s.headers['cache-control']).toBe('no-cache');
      expect(s.headers['x-accel-buffering']).toBe('no');

      const withSnapshot = await s.waitFor((ev) => ev.some((e) => e.event === 'snapshot'));
      expect(withSnapshot[0]!.data).toMatchObject({
        items: [],
        next: 0,
        status: 'off',
        live: '',
      });

      await mgr.send('p', 'Hi');
      const session = fake.sessions[0]!;
      session.push({
        type: 'stream_event',
        parent_tool_use_id: null,
        event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
      });
      session.push({
        type: 'stream_event',
        parent_tool_use_id: null,
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'One ' },
        },
      });
      session.push({
        type: 'stream_event',
        parent_tool_use_id: null,
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'two' },
        },
      });

      const afterDeltas = await s.waitFor(
        (ev) => ev.filter((e) => e.event === 'live-delta').length === 2,
      );
      expect(afterDeltas.filter((e) => e.event === 'live-delta').map((e) => e.data)).toEqual([
        { delta: 'One ' },
        { delta: 'two' },
      ]);
      expect(afterDeltas.some((e) => e.event === 'items')).toBe(true);
      expect(afterDeltas.some((e) => e.event === 'state')).toBe(true);

      session.push({
        type: 'assistant',
        parent_tool_use_id: null,
        message: { content: [{ type: 'text', text: 'One two' }] },
      });
      await s.waitFor((ev) => ev.some((e) => e.event === 'live-reset'));

      // Verify offset parameter skips already-seen items on reconnect.
      const count = await store.count('p');
      expect(count).toBe(2);
      const s2 = await openSse(port, `/api/chat/stream?paper=p&offset=${count}`, {
        'X-WLM-Token': TOKEN,
      });
      try {
        const snap2 = await s2.waitFor((ev) => ev.some((e) => e.event === 'snapshot'));
        expect(snap2[0]!.data).toMatchObject({ items: [], next: count });
      } finally {
        s2.close();
      }

      // Disconnect cleanly unsubscribes from ChatManager.
      s.close();
      await flushAsync();
      const afterClose = s.events.length;
      session.push({
        type: 'stream_event',
        parent_tool_use_id: null,
        event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
      });
      session.push({
        type: 'stream_event',
        parent_tool_use_id: null,
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'gone' },
        },
      });
      await flushAsync();
      expect(s.events.length).toBe(afterClose);

      // Verify no listener remains registered on ChatManager for this closed stream.
      const remaining = (mgr as unknown as { subscribers: Map<string, Set<unknown>> }).subscribers;
      expect(remaining.get('p')?.size ?? 0).toBe(0);
    } finally {
      s.close();
      mgr.stopAll();
      await srv.close();
    }
  });
});
