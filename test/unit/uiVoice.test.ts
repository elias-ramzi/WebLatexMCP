import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildVoiceSystemInstruction,
  DEFAULT_GEMINI_LIVE_MODEL,
  DEFAULT_MISTRAL_STT_MODEL,
  DEFAULT_MISTRAL_TTS_MODEL,
  FALLBACK_MISTRAL_STT_MODEL,
  FALLBACK_MISTRAL_TTS_MODEL,
  formatTextForSpeech,
  GEMINI_LIVE_API_BASE,
  GEMINI_LIVE_TOOLS,
  MISTRAL_AUDIO_API_BASE,
  summarizeEditorContextForVoice,
  summarizeHistoryForVoice,
  VoiceError,
  VoiceService,
} from '../../src/ui/voice.js';
import { pageCsp, UiServer, type UiBackend } from '../../src/ui/uiServer.js';
import { ChatManager } from '../../src/ui/chatEngine.js';
import { ChatStore } from '../../src/ui/chatStore.js';
import { PaperMetaStore } from '../../src/ui/paperMeta.js';
import { packageRoot } from '../../src/ui/uiFiles.js';

const TOKEN = 'test-voice-token-123';

function mockResponse(body: unknown, status = 200, contentType = 'application/json'): Response {
  if (body instanceof Uint8Array) {
    return new Response(body, { status, headers: { 'content-type': contentType } });
  }
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return new Response(text, { status, headers: { 'content-type': contentType } });
}

describe('VoiceService', () => {
  it('reports both providers unavailable when no API keys are set', () => {
    const svc = new VoiceService({ env: {} });
    const st = svc.state();
    expect(st.defaultProvider).toBeNull();
    expect(st.providers.gemini.ok).toBe(false);
    expect(st.providers.gemini.error).toContain('GEMINI_API_KEY');
    expect(st.providers.mistral.ok).toBe(false);
    expect(st.providers.mistral.error).toContain('MISTRAL_API_KEY');
  });

  it('detects GEMINI_API_KEY, GOOGLE_API_KEY fallback, and MISTRAL_API_KEY with model overrides', () => {
    const geminiOnly = new VoiceService({
      env: { GOOGLE_API_KEY: 'g-key', WEB_LATEX_MCP_GEMINI_LIVE_MODEL: 'gemini-live-duplex-1' },
    });
    expect(geminiOnly.state().defaultProvider).toBe('gemini');
    expect(geminiOnly.state().providers.gemini.ok).toBe(true);
    expect(geminiOnly.state().providers.gemini.model).toBe('gemini-live-duplex-1');
    expect(geminiOnly.state().providers.mistral.ok).toBe(false);

    const mistralOnly = new VoiceService({
      env: { MISTRAL_API_KEY: 'm-key', WEB_LATEX_MCP_MISTRAL_STT_MODEL: 'voxtral-mini-custom' },
    });
    expect(mistralOnly.state().defaultProvider).toBe('mistral');
    expect(mistralOnly.state().providers.mistral.ok).toBe(true);
    expect(mistralOnly.state().providers.mistral.model).toBe('voxtral-mini-custom');
    expect(mistralOnly.state().providers.gemini.ok).toBe(false);
  });

  it('formats conversation context and cleans markdown for speech', () => {
    const summary = summarizeHistoryForVoice([
      { k: 'user', text: 'Check the abstract.', t: '2026-12-23T10:00:00Z' },
      {
        k: 'tool',
        id: 't1',
        name: 'read_file',
        summary: 'main.tex',
        input: {},
        t: '2026-12-23T10:00:02Z',
      },
      { k: 'text', text: 'I found two typos in the abstract.', t: '2026-12-23T10:00:05Z' },
    ]);
    expect(summary).toContain('- User: Check the abstract.');
    expect(summary).toContain('- Assistant: I found two typos in the abstract.');
    expect(summary).not.toContain('read_file');

    const prompt = buildVoiceSystemInstruction({
      paper: 'icml-2026',
      paperTitle: 'Fast Diffusion',
      agentLabel: 'Claude',
      history: [{ k: 'user', text: 'Compile please', t: '2026-12-23T10:00:00Z' }],
    });
    expect(prompt).toContain('"Fast Diffusion"');
    expect(prompt).toContain('Claude');
    expect(prompt).toContain('send_to_agent');
    expect(prompt).toContain('answer_permission');
    expect(prompt).toContain('Compile please');

    const spoken = formatTextForSpeech(
      '## Summary\n\nUpdated `main.tex` with **bold** [link](https://example.com).\n```latex\n\\alpha + \\beta\n```',
    );
    expect(spoken).toBe('Summary Updated main.tex with bold link. (code snippet shown on screen)');
  });

  it('normalizes LaTeX equations, citations, refs, inline math, and file paths for speech', () => {
    expect(formatTextForSpeech('Consider $$E = mc^2$$ and \\[a^2 + b^2 = c^2\\].')).toBe(
      'Consider (equation omitted) and (equation omitted).',
    );

    expect(
      formatTextForSpeech(
        'See \\cite{smith2024}, \\citep[p. 3]{a,b}, \\citet{c}, \\parencite{d}, and \\autocite{e}.',
      ),
    ).toBe('See citation, citation, citation, citation, and citation.');

    expect(
      formatTextForSpeech(
        'In \\ref{sec:1}, \\eqref{eq:2}, \\cref{fig:3}, and \\Cref{tab:4}.\\label{sec:intro}',
      ),
    ).toBe('In reference, reference, reference, and reference.');

    expect(formatTextForSpeech('We set $x_1 = \\frac{a}{b} + \\alpha$ and \\(y^2\\).')).toBe(
      'We set x 1 = a over b + alpha and y to the 2.',
    );
    expect(formatTextForSpeech('Bare \\frac{u}{v} and \\beta with \\textbf{bold} {brace}.')).toBe(
      'Bare u over v and beta with bold brace.',
    );
    // Preserves currency amounts and non-file ratios.
    expect(formatTextForSpeech('Cost is $5 and $10 for 3/4 of runs.')).toBe(
      'Cost is $5 and $10 for 3/4 of runs.',
    );
    // Simplifies slash file paths without mangling URLs.
    expect(
      formatTextForSpeech(
        'See sections/method.tex:42, /abs/dir/intro.tex:10:2, and figs/plot.pdf (https://example.com/a/b.pdf).',
      ),
    ).toBe(
      'See method.tex line 42, intro.tex line 10, and plot.pdf (https://example.com/a/b.pdf).',
    );
    // Keeps snake_case prose identifiers intact outside math.
    expect(formatTextForSpeech('Called read_file on sections/my_paper.tex.')).toBe(
      'Called read_file on my_paper.tex.',
    );
  });

  it('declares optional answers and mode parameters on answer_permission', () => {
    const tool = GEMINI_LIVE_TOOLS.find((t) => t.name === 'answer_permission');
    expect(tool).toBeDefined();
    expect(tool?.parameters.required).toEqual(['decision']);
    expect(tool?.parameters.properties).toMatchObject({
      decision: { type: 'string', enum: ['allow', 'always', 'deny'] },
      message: { type: 'string' },
      answers: {
        type: 'object',
        additionalProperties: { type: 'string' },
      },
      mode: { type: 'string' },
    });
    expect(tool?.parameters.properties.mode.description).toContain('acceptEdits');
    expect(tool?.parameters.properties.mode.description).toContain('auto');
    expect(tool?.parameters.properties.mode.description).not.toContain('bypassPermissions');
  });

  it('appends bounded, sanitized editorContext to voice system instructions and createGeminiSession', async () => {
    expect(summarizeEditorContextForVoice(undefined)).toBe('');
    expect(summarizeEditorContextForVoice({})).toBe('');

    const noErrors = buildVoiceSystemInstruction({
      paper: 'icml-2026',
      editorContext: {
        rootFile: 'main.tex',
        openFile: 'sections/intro.tex',
        compileErrors: [],
      },
    });
    expect(noErrors).toContain('Current workspace context:');
    expect(noErrors).toContain('- Root file: "main.tex"');
    expect(noErrors).toContain('- Open file: "sections/intro.tex"');
    expect(noErrors).toContain('- Build status: no compile errors');

    const longErr = 'E'.repeat(260);
    const errors = [
      'Undefined control sequence\n\\foo',
      'Missing $ inserted',
      'Error 3',
      'Error 4',
      longErr,
      'Error 6 should be omitted',
    ];
    let sentInstruction = '';
    const fetchFn: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === `${GEMINI_LIVE_API_BASE}/interactions`) {
        const body = JSON.parse(String(init?.body)) as { system_instruction?: string };
        sentInstruction = body.system_instruction ?? '';
        return mockResponse({ id: 'inter_ctx' });
      }
      if (url.endsWith('/auth_tokens')) return mockResponse({ auth_token: 'tok' });
      return mockResponse({}, 404);
    };
    const svc = new VoiceService({ env: { GEMINI_API_KEY: 'g-key' }, fetchFn });
    await svc.createGeminiSession({
      paper: 'icml-2026',
      editorContext: {
        rootFile: 'main.tex\nignored',
        openFile: `sections/${'a'.repeat(200)}.tex`,
        compileErrors: errors,
      },
    });
    expect(sentInstruction).toContain('Current workspace context:');
    expect(sentInstruction).toContain('- Root file: "main.tex ignored"');
    expect(sentInstruction).toContain('…');
    expect(sentInstruction).toContain('- Compile errors (6): (showing first 5)');
    expect(sentInstruction).toContain('"Undefined control sequence \\\\foo"');
    expect(sentInstruction).not.toContain('Error 6 should be omitted');
    expect(sentInstruction).not.toContain(longErr);
  });

  it('creates a Gemini Live v1beta interaction, exchanges WebRTC SDP, and revokes token on close', async () => {
    const calls: Array<{ url: string; method: string; headers: Headers; body?: string }> = [];
    const fetchFn: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === 'string' ? init.body : undefined;
      calls.push({ url, method, headers, body });

      if (url === `${GEMINI_LIVE_API_BASE}/interactions` && method === 'POST') {
        return mockResponse({ id: 'inter_123' });
      }
      if (
        url === `${GEMINI_LIVE_API_BASE}/interactions/inter_123/auth_tokens` &&
        method === 'POST'
      ) {
        return mockResponse({ auth_token: 'auth_tokens/ephemeral-abc' });
      }
      if (url === `${GEMINI_LIVE_API_BASE}/interactions/inter_123:webrtc` && method === 'POST') {
        return mockResponse({ answer_sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n' });
      }
      if (
        url ===
          `${GEMINI_LIVE_API_BASE}/interactions/inter_123/auth_tokens/${encodeURIComponent('auth_tokens/ephemeral-abc')}` &&
        method === 'DELETE'
      ) {
        return mockResponse({});
      }
      return mockResponse({ error: 'unexpected url ' + url }, 500);
    };

    const svc = new VoiceService({ env: { GEMINI_API_KEY: 'secret-gemini-key' }, fetchFn });
    const created = await svc.createGeminiSession({
      paper: 'my-paper',
      agentLabel: 'Claude',
      voice: 'Puck',
      language: 'en-US',
    });

    expect(created.provider).toBe('gemini');
    expect(created.interactionId).toBe('inter_123');
    expect(created.model).toBe(DEFAULT_GEMINI_LIVE_MODEL);
    expect(created.voice).toBe('Puck');

    // Verify Live Interactions v1beta payload constraints.
    const createBody = JSON.parse(calls[0]!.body!) as Record<string, unknown>;
    expect(createBody.model).toBe(DEFAULT_GEMINI_LIVE_MODEL);
    expect(createBody.store).toBe(false);
    expect(createBody.tools).toEqual(GEMINI_LIVE_TOOLS);
    expect(createBody.generation_config).toEqual({
      thinking_level: 'low',
      speech_config: [{ voice: 'Puck', language: 'en-US' }],
    });
    expect(calls[0]!.headers.get('x-goog-api-key')).toBe('secret-gemini-key');

    // Verify WebRTC SDP exchange uses the minted ephemeral auth token.
    const webrtc = await svc.exchangeGeminiWebrtc(created.sessionId, 'v=0\r\no=offer\r\n');
    expect(webrtc.answerSdp).toContain('v=0');
    expect(calls[2]!.headers.get('x-goog-api-key')).toBe('auth_tokens/ephemeral-abc');
    expect(JSON.parse(calls[2]!.body!)).toEqual({ offer_sdp: 'v=0\r\no=offer\r\n' });

    // Close revokes the ephemeral token and expires the session.
    await svc.closeGeminiSession(created.sessionId);
    expect(calls[3]!.method).toBe('DELETE');
    await expect(svc.exchangeGeminiWebrtc(created.sessionId, 'v=0\r\n')).rejects.toMatchObject({
      status: 404,
    });
  });

  it('transcribes audio with Mistral Voxtral STT and falls back on model 404', async () => {
    const modelsSeen: string[] = [];
    const fetchFn: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      expect(url).toBe(`${MISTRAL_AUDIO_API_BASE}/transcriptions`);
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer mistral-secret');
      const form = init?.body as FormData;
      const model = String(form.get('model'));
      modelsSeen.push(model);
      if (model === DEFAULT_MISTRAL_STT_MODEL) {
        return mockResponse({ detail: 'Model not found' }, 404);
      }
      return mockResponse({ text: '  Compile the paper please.  ' });
    };

    const svc = new VoiceService({ env: { MISTRAL_API_KEY: 'mistral-secret' }, fetchFn });
    const res = await svc.transcribeMistral({
      audioBase64: Buffer.from('fake-webm-bytes').toString('base64'),
      mimeType: 'audio/webm;codecs=opus',
    });

    expect(modelsSeen).toEqual([DEFAULT_MISTRAL_STT_MODEL, FALLBACK_MISTRAL_STT_MODEL]);
    expect(res).toEqual({
      text: 'Compile the paper please.',
      model: FALLBACK_MISTRAL_STT_MODEL,
    });
  });

  it('defaults Gemini Live to auto multilingual mode and normalizes Mistral STT language codes', async () => {
    let geminiBody: Record<string, unknown> | undefined;
    const mistralLangs: Array<string | null> = [];
    const fetchFn: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === `${GEMINI_LIVE_API_BASE}/interactions`) {
        geminiBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return mockResponse({ id: 'inter_auto' });
      }
      if (url.endsWith('/auth_tokens')) return mockResponse({ auth_token: 'tok' });
      if (url === `${MISTRAL_AUDIO_API_BASE}/transcriptions`) {
        const form = init?.body as FormData;
        const lang = form.get('language');
        mistralLangs.push(typeof lang === 'string' ? lang : null);
        return mockResponse({ text: 'ok' });
      }
      return mockResponse({ error: 'unexpected ' + url }, 500);
    };

    const svc = new VoiceService({
      env: { GEMINI_API_KEY: 'g-key', MISTRAL_API_KEY: 'm-key' },
      fetchFn,
    });
    const created = await svc.createGeminiSession({ paper: 'my-paper', language: 'auto' });
    expect(created.language).toBe('auto');
    expect(geminiBody?.generation_config).toEqual({
      thinking_level: 'low',
      speech_config: [{ voice: 'Fola' }],
    });
    expect(String(geminiBody?.system_instruction)).toContain('Automatically detect the language');

    await svc.transcribeMistral({
      audioBase64: Buffer.from('a').toString('base64'),
      language: 'auto',
    });
    await svc.transcribeMistral({
      audioBase64: Buffer.from('a').toString('base64'),
      language: 'fr-FR',
    });
    expect(mistralLangs).toEqual([null, 'fr']);
  });

  it('synthesizes speech with Mistral Voxtral TTS for JSON audio_data and binary audio fallback', async () => {
    const seenModels: string[] = [];
    const fetchFn: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      expect(url).toBe(`${MISTRAL_AUDIO_API_BASE}/speech`);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      seenModels.push(String(body.model));
      if (body.model === DEFAULT_MISTRAL_TTS_MODEL) {
        return mockResponse({ detail: 'Unknown model' }, 404);
      }
      if (body.voice_id === 'gb_jane_neutral') {
        return mockResponse({ audio_data: Buffer.from('mp3-json-bytes').toString('base64') });
      }
      return mockResponse(new Uint8Array([1, 2, 3, 4]), 200, 'audio/mpeg');
    };

    const svc = new VoiceService({ env: { MISTRAL_API_KEY: 'mistral-secret' }, fetchFn });
    const jsonRes = await svc.speakMistral({
      text: '**Compiled** cleanly.',
      voiceId: 'gb_jane_neutral',
    });
    expect(seenModels).toEqual([DEFAULT_MISTRAL_TTS_MODEL, FALLBACK_MISTRAL_TTS_MODEL]);
    expect(Buffer.from(jsonRes.audioBase64, 'base64').toString('utf8')).toBe('mp3-json-bytes');
    expect(jsonRes.mimeType).toBe('audio/mpeg');

    const binRes = await svc.speakMistral({ text: 'Done.' });
    expect(Buffer.from(binRes.audioBase64, 'base64')).toEqual(Buffer.from([1, 2, 3, 4]));
    expect(binRes.mimeType).toBe('audio/mpeg');
  });

  it('rejects empty audio or missing keys with VoiceError 400', async () => {
    const noKeys = new VoiceService({ env: {} });
    await expect(noKeys.createGeminiSession({ paper: 'p' })).rejects.toBeInstanceOf(VoiceError);
    await expect(noKeys.transcribeMistral({ audioBase64: 'YWJj' })).rejects.toMatchObject({
      status: 400,
    });
    await expect(noKeys.speakMistral({ text: 'Hi' })).rejects.toMatchObject({ status: 400 });

    const withMistral = new VoiceService({ env: { MISTRAL_API_KEY: 'k' } });
    await expect(withMistral.transcribeMistral({ audioBase64: '' })).rejects.toMatchObject({
      status: 400,
    });
    await expect(withMistral.speakMistral({ text: '   ' })).rejects.toMatchObject({ status: 400 });
  });
});

describe('UiServer voice routes and static assets', () => {
  const dirs: string[] = [];
  let server: UiServer | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  async function bootServer(voice: VoiceService): Promise<string> {
    const dir = mkdtempSync(path.join(tmpdir(), 'wlm-voice-ui-'));
    dirs.push(dir);
    const backend: UiBackend = {
      async call(name) {
        if (name === 'list_projects') {
          return {
            text: '',
            structured: { projects: [{ project: 'paper-a', mode: 'local', cloned: true }] },
            isError: false,
          };
        }
        return { text: 'ok', structured: {}, isError: false };
      },
    };
    const chats = new ChatManager({
      workspaceRoot: dir,
      store: new ChatStore(dir),
      endpoint: async () => ({ url: 'http://127.0.0.1:1/mcp', token: 't' }),
      backends: [],
      skills: [],
    });
    server = new UiServer({
      token: TOKEN,
      staticDir: path.join(packageRoot(), 'ui'),
      backend,
      papers: new PaperMetaStore(dir),
      chats,
      workspaceRoot: dir,
      voice,
    });
    const port = await server.start(0);
    return `http://127.0.0.1:${port}`;
  }

  it('allows blob/data media in CSP while keeping connect-src strict', () => {
    const csp = pageCsp('nonce1');
    expect(csp).toContain("media-src 'self' blob: data:");
    expect(csp).toContain("connect-src 'self'");
  });

  it('serves voice UI markup, voice.js script, and /api/voice endpoints', async () => {
    const fetchFn: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/interactions')) return mockResponse({ id: 'live-1' });
      if (url.endsWith('/auth_tokens')) return mockResponse({ auth_token: 'auth_tokens/t1' });
      if (url.endsWith(':webrtc')) return mockResponse({ answer_sdp: 'v=0\r\ns=ok\r\n' });
      if (url.endsWith('/transcriptions')) return mockResponse({ text: 'Hello paper' });
      if (url.endsWith('/speech')) {
        return mockResponse({ audio_data: Buffer.from('ok-audio').toString('base64') });
      }
      if (init?.method === 'DELETE') return mockResponse({});
      return mockResponse({}, 404);
    };

    const base = await bootServer(
      new VoiceService({
        env: { GEMINI_API_KEY: 'g-key', MISTRAL_API_KEY: 'm-key' },
        fetchFn,
      }),
    );

    // Static assets & HTML mount points.
    const pageRes = await fetch(`${base}/?token=${TOKEN}`);
    expect(pageRes.status).toBe(200);
    const html = await pageRes.text();
    expect(html).toContain('id="c-voice"');
    expect(html).toContain('id="c-voice-btn"');

    const jsRes = await fetch(`${base}/static/js/voice.js`);
    expect(jsRes.status).toBe(200);
    expect(await jsRes.text()).toContain('export function wireVoice');

    // Unauthenticated voice API calls are rejected.
    const unauth = await fetch(`${base}/api/voice`);
    expect(unauth.status).toBe(401);

    const headers = {
      'content-type': 'application/json',
      'x-wlm-token': TOKEN,
      origin: base,
    };

    // GET /api/state and GET /api/voice report both providers ready.
    const state = (await (await fetch(`${base}/api/state`, { headers })).json()) as {
      voice: { defaultProvider: string; providers: Record<string, { ok: boolean }> };
    };
    expect(state.voice.defaultProvider).toBe('gemini');
    expect(state.voice.providers.gemini?.ok).toBe(true);
    expect(state.voice.providers.mistral?.ok).toBe(true);

    // Gemini Live session -> WebRTC -> close.
    const sess = (await (
      await fetch(`${base}/api/voice/session`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ paper: 'paper-a', provider: 'gemini' }),
      })
    ).json()) as { sessionId: string; interactionId: string };
    expect(sess.interactionId).toBe('live-1');

    const rtc = (await (
      await fetch(`${base}/api/voice/webrtc`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ sessionId: sess.sessionId, offerSdp: 'v=0\r\n' }),
      })
    ).json()) as { answerSdp: string };
    expect(rtc.answerSdp).toContain('s=ok');

    const closed = await fetch(`${base}/api/voice/close`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sessionId: sess.sessionId }),
    });
    expect(closed.status).toBe(200);

    // Mistral Voxtral transcribe + speak.
    const stt = (await (
      await fetch(`${base}/api/voice/mistral/transcribe`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          audioBase64: Buffer.from('audio').toString('base64'),
          mimeType: 'audio/webm',
        }),
      })
    ).json()) as { text: string };
    expect(stt.text).toBe('Hello paper');

    const tts = (await (
      await fetch(`${base}/api/voice/mistral/speak`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ text: 'Compiled successfully.' }),
      })
    ).json()) as { audioBase64: string; mimeType: string };
    expect(Buffer.from(tts.audioBase64, 'base64').toString('utf8')).toBe('ok-audio');
    expect(tts.mimeType).toBe('audio/mpeg');
  });
});
