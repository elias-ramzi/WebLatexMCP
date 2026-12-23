import { randomUUID } from 'node:crypto';
import type { ApiKeyStore } from './apiKeyStore.js';
import type { ChatItem } from './chatItems.js';
import { DEV_CHAT } from './devMode.js';

/**
 * Voice mode backend for the WebLatexMCP web UI: supports both **Gemini Live** (Antigravity-style
 * real-time bidirectional WebRTC voice using Google's Live Interactions API `v1beta`) and
 * **Mistral Voxtral** (real-time voice turn loop using Voxtral STT `/v1/audio/transcriptions` and
 * Voxtral TTS `/v1/audio/speech`).
 *
 * All API keys (`GEMINI_API_KEY` / `GOOGLE_API_KEY` and `MISTRAL_API_KEY`) stay strictly on the
 * UI server — the browser never sees them, and CSP `connect-src 'self'` stays closed.
 */

export const GEMINI_LIVE_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
export const DEFAULT_GEMINI_LIVE_MODEL = 'gemini-live-1';
export const DEFAULT_GEMINI_VOICE = 'Fola';
export const DEFAULT_GEMINI_LANGUAGE = 'en-US';

export const MISTRAL_AUDIO_API_BASE = 'https://api.mistral.ai/v1/audio';
export const DEFAULT_MISTRAL_STT_MODEL = 'voxtral-mini-latest';
export const FALLBACK_MISTRAL_STT_MODEL = 'voxtral-mini-transcribe-3';
export const DEFAULT_MISTRAL_TTS_MODEL = 'voxtral-mini-tts-3-0';
export const FALLBACK_MISTRAL_TTS_MODEL = 'voxtral-mini-tts-2603';
export const DEFAULT_MISTRAL_VOICE = '';

const MAX_ACTIVE_SESSIONS = 64;
const SESSION_TTL_MS = 60 * 60 * 1000;
const MAX_AUDIO_BYTES = 8 * 1024 * 1024;
const MAX_SPEECH_CHARS = 4000;
const MAX_SDP_CHARS = 256 * 1024;
const MAX_CONTEXT_ITEMS = 8;
const MAX_CONTEXT_ITEM_CHARS = 500;
const MAX_EDITOR_PATH_CHARS = 160;
const MAX_COMPILE_ERRORS = 5;
const MAX_COMPILE_ERROR_CHARS = 200;
const REQUEST_TIMEOUT_MS = 30_000;

export type VoiceProviderId = 'gemini' | 'mistral';

export interface VoiceOption {
  id: string;
  label: string;
}

export interface VoiceProviderState {
  id: VoiceProviderId;
  label: string;
  protocol: 'webrtc' | 'turn';
  ok: boolean;
  error?: string;
  model: string;
  voices: VoiceOption[];
}

export interface VoiceState {
  providers: Record<VoiceProviderId, VoiceProviderState>;
  defaultProvider: VoiceProviderId | null;
}

export const GEMINI_VOICES: VoiceOption[] = [
  { id: 'Fola', label: 'Fola (Default)' },
  { id: 'Puck', label: 'Puck' },
  { id: 'Charon', label: 'Charon' },
  { id: 'Kore', label: 'Kore' },
  { id: 'Fenrir', label: 'Fenrir' },
  { id: 'Aoede', label: 'Aoede' },
];

export const MISTRAL_VOICES: VoiceOption[] = [
  { id: '', label: 'Default' },
  { id: 'en_paul_neutral', label: 'Paul' },
  { id: 'gb_jane_neutral', label: 'Jane' },
  { id: 'en_claire_neutral', label: 'Claire' },
  { id: 'fr_marie_neutral', label: 'Marie (FR)' },
];

export class VoiceError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface VoiceServiceDeps {
  env?: NodeJS.ProcessEnv;
  apiKeys?: ApiKeyStore;
  fetchFn?: typeof fetch;
  now?: () => number;
}

export interface VoiceEditorContext {
  rootFile?: string;
  openFile?: string;
  compileErrors?: string[];
}

export interface CreateGeminiSessionInput {
  paper: string;
  paperTitle?: string;
  agentLabel?: string;
  voice?: string;
  language?: string;
  history?: ChatItem[];
  editorContext?: VoiceEditorContext;
}

export interface CreatedGeminiSession {
  sessionId: string;
  interactionId: string;
  provider: 'gemini';
  model: string;
  voice: string;
  language: string;
}

interface StoredGeminiSession {
  id: string;
  interactionId: string;
  authToken?: string;
  paper: string;
  createdAt: number;
}

/** Custom function tools exposed to the Gemini Live talker so it drives the paper's working agent. */
export const GEMINI_LIVE_TOOLS = [
  {
    type: 'function',
    name: 'send_to_agent',
    description:
      'Send a task, question, or LaTeX editing, review, compilation, citation, or git instruction ' +
      'to the paper working agent (Antigravity, Claude, Mistral Vibe, or Codex). Always call this when the ' +
      'user asks to read files, edit LaTeX, compile the PDF, search references, run skills, or ' +
      'make changes to the paper.',
    parameters: {
      type: 'object',
      properties: {
        message: {
          type: 'string',
          description: 'Clear, complete request for the paper working agent.',
        },
      },
      required: ['message'],
    },
  },
  {
    type: 'function',
    name: 'interrupt_agent',
    description: 'Interrupt or cancel what the paper working agent is currently running.',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
  {
    type: 'function',
    name: 'answer_permission',
    description:
      'Answer the working agent pending permission prompt, plan approval (ExitPlanMode), or ' +
      'question card (AskUserQuestion) hands-free when the user speaks an approval, denial, or answer.',
    parameters: {
      type: 'object',
      properties: {
        decision: {
          type: 'string',
          enum: ['allow', 'always', 'deny'],
          description: 'allow once, always allow, or deny.',
        },
        message: {
          type: 'string',
          description: 'Optional reason when denying or feedback on a plan.',
        },
        answers: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description:
            'Optional map of question text to answer string when answering an AskUserQuestion card.',
        },
        mode: {
          type: 'string',
          description:
            "Optional permission mode when approving an ExitPlanMode plan card (e.g. 'default', 'acceptEdits', 'plan', 'bypassPermissions').",
        },
      },
      required: ['decision'],
    },
  },
] as const;

function resolveGeminiKey(env: NodeJS.ProcessEnv): string {
  return env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim() || '';
}

function resolveMistralKey(env: NodeJS.ProcessEnv): string {
  return env.MISTRAL_API_KEY?.trim() || '';
}

function geminiLiveModel(env: NodeJS.ProcessEnv): string {
  return env.WEB_LATEX_MCP_GEMINI_LIVE_MODEL?.trim() || DEFAULT_GEMINI_LIVE_MODEL;
}

function mistralSttModel(env: NodeJS.ProcessEnv): string {
  return env.WEB_LATEX_MCP_MISTRAL_STT_MODEL?.trim() || DEFAULT_MISTRAL_STT_MODEL;
}

function mistralTtsModel(env: NodeJS.ProcessEnv): string {
  return env.WEB_LATEX_MCP_MISTRAL_TTS_MODEL?.trim() || DEFAULT_MISTRAL_TTS_MODEL;
}

function sanitizeContextText(raw: unknown, maxChars: number): string {
  if (typeof raw !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars - 1).trimEnd()}…` : cleaned;
}

/** Format bounded workspace/editor state (open file, root file, compile errors) for the voice talker. */
export function summarizeEditorContextForVoice(
  editorContext: VoiceEditorContext | undefined,
): string {
  if (!editorContext || typeof editorContext !== 'object') return '';
  const lines: string[] = [];
  const rootFile = sanitizeContextText(editorContext.rootFile, MAX_EDITOR_PATH_CHARS);
  if (rootFile) lines.push(`- Root file: ${JSON.stringify(rootFile)}`);
  const openFile = sanitizeContextText(editorContext.openFile, MAX_EDITOR_PATH_CHARS);
  if (openFile) lines.push(`- Open file: ${JSON.stringify(openFile)}`);
  if (Array.isArray(editorContext.compileErrors)) {
    const cleanedErrors = editorContext.compileErrors
      .map((err) => sanitizeContextText(err, MAX_COMPILE_ERROR_CHARS))
      .filter(Boolean);
    if (cleanedErrors.length === 0) {
      lines.push('- Build status: no compile errors');
    } else {
      const shown = cleanedErrors.slice(0, MAX_COMPILE_ERRORS);
      const extra = cleanedErrors.length - shown.length;
      lines.push(
        `- Compile errors (${cleanedErrors.length}):${extra > 0 ? ` (showing first ${shown.length})` : ''}`,
      );
      for (const err of shown) {
        lines.push(`  - ${JSON.stringify(err)}`);
      }
    }
  }
  if (lines.length === 0) return '';
  return `\n\nCurrent workspace context:\n${lines.join('\n')}`;
}

/** Format recent conversation items into a compact context digest for the voice talker. */
export function summarizeHistoryForVoice(history: ChatItem[] | undefined): string {
  if (!history || history.length === 0) return '';
  const relevant = history
    .filter((it) => it.k === 'user' || it.k === 'text')
    .slice(-MAX_CONTEXT_ITEMS);
  if (relevant.length === 0) return '';
  const lines = relevant.map((it) => {
    const who = it.k === 'user' ? 'User' : 'Assistant';
    const raw = (it.text ?? '').replace(/\s+/g, ' ').trim();
    const text =
      raw.length > MAX_CONTEXT_ITEM_CHARS ? `${raw.slice(0, MAX_CONTEXT_ITEM_CHARS - 1)}…` : raw;
    return `- ${who}: ${text}`;
  });
  return `\n\nRecent conversation context:\n${lines.join('\n')}`;
}

function normalizeVoiceLanguage(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'auto') return undefined;
  return trimmed.slice(0, 24);
}

/** Build Antigravity-style shared-persona voice instructions for the Gemini Live talker. */
export function buildVoiceSystemInstruction(input: CreateGeminiSessionInput): string {
  const target =
    input.paper === DEV_CHAT
      ? 'the WebLatexMCP codebase (dev chat)'
      : `the LaTeX paper ${JSON.stringify(input.paperTitle || input.paper)}`;
  const agent = input.agentLabel || 'the working agent';
  const language = normalizeVoiceLanguage(input.language);
  const langRule = language
    ? `6. Respond in the language matching BCP-47 tag ${JSON.stringify(language)} unless the user explicitly asks to switch languages.`
    : '6. Automatically detect the language the user is speaking and respond in that same language, switching naturally if they change languages.';
  const workspaceContext = summarizeEditorContextForVoice(input.editorContext);
  const context = summarizeHistoryForVoice(input.history);
  return (
    `You are the live voice interface of WebLatexMCP, helping the user work on ${target} ` +
    `alongside ${agent}. Speak naturally, concisely, and conversationally — you share one ` +
    `persona with ${agent} and never refer to yourself as a separate voice layer.\n\n` +
    'How to work with the paper agent:\n' +
    '1. Handle brief conversational exchanges, clarifying questions, and quick conceptual chats ' +
    'directly.\n' +
    '2. Whenever the user asks to read, search, edit, compile, review, cite, sync, push, or ' +
    'inspect the paper or its files, call `send_to_agent` immediately with a clear instruction. ' +
    'Give a brief one-sentence acknowledgment after dispatching, and do not pretend the edit or ' +
    'compile is done until the working agent reply arrives.\n' +
    '3. When a message starting with `[Working agent reply` arrives, speak the key findings and ' +
    'results concisely in natural spoken prose — avoid reading raw LaTeX syntax, file paths, or ' +
    'long tables verbatim since the user sees them on screen.\n' +
    '4. When a message starting with `[Permission needed` arrives, briefly explain what the agent ' +
    'wants to do and ask whether to allow, always allow, or deny; call `answer_permission` when ' +
    'the user answers.\n' +
    '5. If the user says stop or cancel while the agent is working, call `interrupt_agent`.\n' +
    langRule +
    workspaceContext +
    context
  );
}

const LATEX_MATH_SYMBOLS = new Map<string, string>([
  ['alpha', 'alpha'],
  ['beta', 'beta'],
  ['gamma', 'gamma'],
  ['delta', 'delta'],
  ['epsilon', 'epsilon'],
  ['varepsilon', 'epsilon'],
  ['zeta', 'zeta'],
  ['eta', 'eta'],
  ['theta', 'theta'],
  ['vartheta', 'theta'],
  ['iota', 'iota'],
  ['kappa', 'kappa'],
  ['varkappa', 'kappa'],
  ['lambda', 'lambda'],
  ['mu', 'mu'],
  ['nu', 'nu'],
  ['xi', 'xi'],
  ['pi', 'pi'],
  ['varpi', 'pi'],
  ['rho', 'rho'],
  ['varrho', 'rho'],
  ['sigma', 'sigma'],
  ['varsigma', 'sigma'],
  ['tau', 'tau'],
  ['upsilon', 'upsilon'],
  ['phi', 'phi'],
  ['varphi', 'phi'],
  ['chi', 'chi'],
  ['psi', 'psi'],
  ['omega', 'omega'],
  ['Gamma', 'Gamma'],
  ['Delta', 'Delta'],
  ['Theta', 'Theta'],
  ['Lambda', 'Lambda'],
  ['Xi', 'Xi'],
  ['Pi', 'Pi'],
  ['Sigma', 'Sigma'],
  ['Upsilon', 'Upsilon'],
  ['Phi', 'Phi'],
  ['Psi', 'Psi'],
  ['Omega', 'Omega'],
  ['leq', 'less than or equal to'],
  ['le', 'less than or equal to'],
  ['geq', 'greater than or equal to'],
  ['ge', 'greater than or equal to'],
  ['neq', 'not equal to'],
  ['ne', 'not equal to'],
  ['approx', 'approximately'],
  ['equiv', 'equivalent to'],
  ['propto', 'proportional to'],
  ['times', 'times'],
  ['cdot', 'dot'],
  ['pm', 'plus or minus'],
  ['mp', 'minus or plus'],
  ['infty', 'infinity'],
  ['sum', 'sum'],
  ['prod', 'product'],
  ['int', 'integral'],
  ['partial', 'partial'],
  ['nabla', 'nabla'],
  ['in', 'in'],
  ['notin', 'not in'],
  ['subset', 'subset of'],
  ['subseteq', 'subset or equal to'],
  ['rightarrow', 'to'],
  ['to', 'to'],
  ['Rightarrow', 'implies'],
  ['leftrightarrow', 'if and only if'],
  ['forall', 'for all'],
  ['exists', 'there exists'],
  ['ldots', '…'],
  ['cdots', '…'],
  ['dots', '…'],
]);

function cleanLatexMathFragment(expr: string): string {
  let out = expr
    // Drop sizing directives like \left( and \right].
    .replace(/\\(?:left|right)(?=\s*(?:[()[\]|.]|\\[{}|]))/g, '')
    // Unwrap common text/style wrappers.
    .replace(
      /\\(?:text|mathrm|mathbf|mathit|mathcal|mathbb|mathsf|mathtt|boldsymbol|operatorname)\{([^{}]*)\}/g,
      '$1',
    );
  // Expand simple fractions (two passes handles lightly nested fractions).
  for (let i = 0; i < 2; i++) {
    out = out.replace(/\\(?:d|t)?frac\{([^{}]+)\}\{([^{}]+)\}/g, ' $1 over $2 ');
  }
  out = out
    .replace(/\\sqrt\{([^{}]+)\}/g, ' square root of $1 ')
    // Replace known Greek letters and common math operators.
    .replace(/\\([a-zA-Z]+)/g, (_, cmd: string) => {
      const mapped = LATEX_MATH_SYMBOLS.get(cmd);
      return mapped !== undefined ? ` ${mapped} ` : cmd;
    })
    // Lightly separate simple subscripts and superscripts inside math only (preserves snake_case prose).
    .replace(/([A-Za-z0-9])_\{([^{}]+)\}/g, '$1 $2')
    .replace(/([A-Za-z0-9])_([A-Za-z0-9]+)/g, '$1 $2')
    .replace(/([A-Za-z0-9])\^\{([^{}]+)\}/g, '$1 to the $2')
    .replace(/([A-Za-z0-9])\^([A-Za-z0-9]+)/g, '$1 to the $2')
    // Remove escaped braces and remaining stray braces/backslashes.
    .replace(/\\[{}]/g, '')
    .replace(/[{}]/g, '')
    .replace(/\\/g, '');
  return out.replace(/\s+/g, ' ').trim();
}

/** Clean up markdown/LaTeX into natural spoken text for TTS models (Mistral Voxtral). */
export function formatTextForSpeech(raw: string): string {
  let text = raw
    // Drop fenced code blocks so TTS does not read raw LaTeX/JSON punctuation aloud.
    .replace(/```[\s\S]*?```/g, ' (code snippet shown on screen) ')
    // Unwrap inline code and markdown links.
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    // Replace display math blocks before handling inline LaTeX commands.
    .replace(/\$\$[\s\S]*?\$\$/g, ' (equation omitted) ')
    .replace(/\\\[[\s\S]*?\\\]/g, ' (equation omitted) ')
    // Replace citations, cross-references, and labels cleanly.
    .replace(/~?\\(?:cite[pt]?|parencite|autocite)\*?(?:\[[^\]]*\]){0,2}\{[^}]*\}/g, ' citation')
    .replace(/~?\\(?:eq|c|C)?ref\*?\{[^}]*\}/g, ' reference')
    .replace(/~?\\label\{[^}]*\}/g, '')
    // Unwrap inline LaTeX math delimiters and clean common math expressions inside them.
    .replace(/\\\(([\s\S]*?)\\\)/g, (_, expr: string) => cleanLatexMathFragment(expr))
    .replace(
      /(?<!\$)\$(?!\s|\$)([^$\n]+?)(?<!\s|\$)\$(?!\d|\$)/g,
      (_, expr: string) => cleanLatexMathFragment(expr),
    )
    // Unwrap common inline LaTeX text/formatting macros outside math mode.
    .replace(
      /\\(?:textbf|textit|emph|texttt|textrm|text|mathrm|mathbf|mathit|mathcal|mathbb)\{([^{}]*)\}/g,
      '$1',
    );
  // Expand bare fractions and known LaTeX math symbols even when written without $...$.
  for (let i = 0; i < 2; i++) {
    text = text.replace(/\\(?:d|t)?frac\{([^{}]+)\}\{([^{}]+)\}/g, ' $1 over $2 ');
  }
  text = text
    .replace(/\\sqrt\{([^{}]+)\}/g, ' square root of $1 ')
    .replace(/\\([a-zA-Z]+)/g, (_, cmd: string) => {
      const mapped = LATEX_MATH_SYMBOLS.get(cmd);
      return mapped !== undefined ? ` ${mapped} ` : cmd;
    })
    // Remove escaped LaTeX punctuation and any stray braces or backslashes.
    .replace(/\\([%$&#_{}])/g, '$1')
    .replace(/\\(?:\(|\))/g, '')
    .replace(/[{}]/g, '')
    .replace(/~/g, ' ')
    // Simplify slash file paths (leaving URLs intact), e.g. sections/method.tex:42 -> method.tex line 42.
    .replace(
      /(?<![A-Za-z0-9_])https?:\/\/\S+|(?:\/?(?:[\w.-]+\/)+)([\w.-]+\.[a-zA-Z][a-zA-Z0-9]{0,7})(?::(\d+)(?::\d+)?)?(?![\w/])/g,
      (match, file?: string, line?: string) => {
        if (!file) return match;
        return line ? `${file} line ${line}` : file;
      },
    )
    // Strip markdown heading/list/emphasis markers.
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    // Tidy spaces before punctuation left by stripped commands (e.g. \label{}).
    .replace(/\s+([,.;:!?])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length > MAX_SPEECH_CHARS) {
    text = `${text.slice(0, MAX_SPEECH_CHARS - 1).trimEnd()}…`;
  }
  return text;
}

function extensionForMime(mimeType: string): string {
  const lower = mimeType.toLowerCase().split(';')[0]?.trim() ?? '';
  switch (lower) {
    case 'audio/webm':
      return 'webm';
    case 'audio/ogg':
      return 'ogg';
    case 'audio/mp4':
    case 'audio/m4a':
    case 'audio/aac':
      return 'm4a';
    case 'audio/mpeg':
    case 'audio/mp3':
      return 'mp3';
    case 'audio/wav':
    case 'audio/x-wav':
      return 'wav';
    case 'audio/flac':
      return 'flac';
    default:
      return 'webm';
  }
}

async function readErrorMessage(res: Response, fallback: string): Promise<string> {
  const body = await res.text().catch(() => '');
  if (!body) return `${fallback} (HTTP ${res.status}).`;
  try {
    const parsed = JSON.parse(body) as {
      error?: { message?: string } | string;
      message?: string;
      detail?: string | Array<{ msg?: string }>;
    };
    if (typeof parsed.error === 'string' && parsed.error) return parsed.error;
    if (parsed.error && typeof parsed.error === 'object' && parsed.error.message) {
      return parsed.error.message;
    }
    if (typeof parsed.message === 'string' && parsed.message) return parsed.message;
    if (typeof parsed.detail === 'string' && parsed.detail) return parsed.detail;
    if (Array.isArray(parsed.detail) && parsed.detail[0]?.msg) return parsed.detail[0].msg;
  } catch {
    // Plain text response.
  }
  const compact = body.replace(/\s+/g, ' ').trim().slice(0, 240);
  return compact || `${fallback} (HTTP ${res.status}).`;
}

export class VoiceService {
  private readonly env: NodeJS.ProcessEnv;
  private readonly apiKeys: ApiKeyStore | undefined;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly sessions = new Map<string, StoredGeminiSession>();

  constructor(deps: VoiceServiceDeps = {}) {
    this.env = deps.env ?? process.env;
    this.apiKeys = deps.apiKeys;
    this.fetchFn = deps.fetchFn ?? fetch;
    this.now = deps.now ?? (() => Date.now());
  }

  private geminiKey(): string {
    return this.apiKeys?.get('gemini') || resolveGeminiKey(this.env);
  }

  private mistralKey(): string {
    return this.apiKeys?.get('mistral') || resolveMistralKey(this.env);
  }

  private scrub(text: string, extra?: string): string {
    let out = this.apiKeys ? this.apiKeys.redact(text) : text;
    if (extra && extra.length >= 6) out = out.split(extra).join('[redacted]');
    return out;
  }

  /** Report which voice providers are configured and ready for the page. */
  state(): VoiceState {
    const geminiKey = this.geminiKey();
    const mistralKey = this.mistralKey();
    const providers: Record<VoiceProviderId, VoiceProviderState> = {
      gemini: {
        id: 'gemini',
        label: 'Gemini Live',
        protocol: 'webrtc',
        ok: Boolean(geminiKey),
        ...(geminiKey
          ? {}
          : {
              error:
                'Add a Gemini API key in Settings → API keys (or set GEMINI_API_KEY / GOOGLE_API_KEY).',
            }),
        model: geminiLiveModel(this.env),
        voices: GEMINI_VOICES,
      },
      mistral: {
        id: 'mistral',
        label: 'Mistral Voxtral',
        protocol: 'turn',
        ok: Boolean(mistralKey),
        ...(mistralKey
          ? {}
          : { error: 'Add a Mistral API key in Settings → API keys (or set MISTRAL_API_KEY).' }),
        model: mistralSttModel(this.env),
        voices: MISTRAL_VOICES,
      },
    };
    const defaultProvider: VoiceProviderId | null = providers.gemini.ok
      ? 'gemini'
      : providers.mistral.ok
        ? 'mistral'
        : null;
    return { providers, defaultProvider };
  }

  private pruneSessions(): void {
    const cutoff = this.now() - SESSION_TTL_MS;
    for (const [id, s] of this.sessions) {
      if (s.createdAt < cutoff) this.sessions.delete(id);
    }
    while (this.sessions.size >= MAX_ACTIVE_SESSIONS) {
      const oldest = this.sessions.keys().next().value;
      if (!oldest) break;
      this.sessions.delete(oldest);
    }
  }

  /** Create a Gemini Live interaction on `v1beta` and mint an interaction-scoped auth token. */
  async createGeminiSession(input: CreateGeminiSessionInput): Promise<CreatedGeminiSession> {
    const apiKey = this.geminiKey();
    if (!apiKey) {
      throw new VoiceError(
        400,
        'Gemini Live voice mode requires a Gemini API key (Settings → API keys or GEMINI_API_KEY).',
      );
    }
    const model = geminiLiveModel(this.env);
    const voice =
      typeof input.voice === 'string' && input.voice.trim()
        ? input.voice.trim().slice(0, 64)
        : DEFAULT_GEMINI_VOICE;
    const language = normalizeVoiceLanguage(input.language);

    const createRes = await this.fetchFn(`${GEMINI_LIVE_API_BASE}/interactions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        model,
        store: false,
        system_instruction: buildVoiceSystemInstruction(input),
        tools: GEMINI_LIVE_TOOLS,
        generation_config: {
          thinking_level: 'low',
          speech_config: [language ? { voice, language } : { voice }],
        },
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (!createRes.ok) {
      const msg = this.scrub(
        await readErrorMessage(createRes, 'Could not start Gemini Live session'),
        apiKey,
      );
      throw new VoiceError(createRes.status >= 400 && createRes.status < 500 ? 400 : 502, msg);
    }

    const created = (await createRes.json()) as { id?: string };
    if (!created.id || typeof created.id !== 'string') {
      throw new VoiceError(502, 'Gemini Live did not return an interaction id.');
    }

    // Mint an interaction-scoped ephemeral token so `:webrtc` uses scoped auth where available.
    let authToken: string | undefined;
    try {
      const tokRes = await this.fetchFn(
        `${GEMINI_LIVE_API_BASE}/interactions/${encodeURIComponent(created.id)}/auth_tokens`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-goog-api-key': apiKey,
          },
          body: JSON.stringify({}),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        },
      );
      if (tokRes.ok) {
        const tokData = (await tokRes.json()) as { auth_token?: string };
        if (typeof tokData.auth_token === 'string' && tokData.auth_token) {
          authToken = tokData.auth_token;
        }
      }
    } catch {
      // Fall back to the server-side API key during SDP exchange below.
    }

    this.pruneSessions();
    const sessionId = randomUUID();
    this.sessions.set(sessionId, {
      id: sessionId,
      interactionId: created.id,
      ...(authToken ? { authToken } : {}),
      paper: input.paper,
      createdAt: this.now(),
    });

    return {
      sessionId,
      interactionId: created.id,
      provider: 'gemini',
      model,
      voice,
      language: language ?? 'auto',
    };
  }

  /** Proxy the browser's WebRTC SDP offer to Gemini Live and return the SDP answer. */
  async exchangeGeminiWebrtc(
    sessionId: string,
    offerSdp: string,
  ): Promise<{ answerSdp: string }> {
    const apiKey = this.geminiKey();
    if (!apiKey) {
      throw new VoiceError(400, 'Gemini Live voice mode requires a Gemini API key.');
    }
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new VoiceError(404, 'That voice session has expired. Start voice mode again.');
    }
    if (!offerSdp || offerSdp.length > MAX_SDP_CHARS) {
      throw new VoiceError(400, 'Invalid WebRTC SDP offer.');
    }

    const res = await this.fetchFn(
      `${GEMINI_LIVE_API_BASE}/interactions/${encodeURIComponent(session.interactionId)}:webrtc`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': session.authToken || apiKey,
        },
        body: JSON.stringify({ offer_sdp: offerSdp }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    );
    if (!res.ok) {
      const msg = this.scrub(
        await readErrorMessage(res, 'Gemini Live WebRTC handshake failed'),
        session.authToken || apiKey,
      );
      throw new VoiceError(res.status >= 400 && res.status < 500 ? 400 : 502, msg);
    }

    const data = (await res.json()) as { answer_sdp?: string };
    if (!data.answer_sdp || typeof data.answer_sdp !== 'string') {
      throw new VoiceError(502, 'Gemini Live did not return an SDP answer.');
    }
    return { answerSdp: data.answer_sdp };
  }

  /** Close a Gemini Live voice session and best-effort revoke its ephemeral auth token. */
  async closeGeminiSession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.sessions.delete(sessionId);
    const apiKey = this.geminiKey();
    if (!apiKey || !session.authToken) return;
    await this.fetchFn(
      `${GEMINI_LIVE_API_BASE}/interactions/${encodeURIComponent(session.interactionId)}/auth_tokens/${encodeURIComponent(session.authToken)}`,
      {
        method: 'DELETE',
        headers: { 'x-goog-api-key': apiKey },
        signal: AbortSignal.timeout(5_000),
      },
    ).catch(() => undefined);
  }

  /** Transcribe a spoken audio clip using Mistral Voxtral STT (`/v1/audio/transcriptions`). */
  async transcribeMistral(input: {
    audioBase64: string;
    mimeType?: string;
    language?: string;
  }): Promise<{ text: string; model: string }> {
    const apiKey = this.mistralKey();
    if (!apiKey) {
      throw new VoiceError(
        400,
        'Mistral voice mode requires a Mistral API key (Settings → API keys or MISTRAL_API_KEY).',
      );
    }
    if (typeof input.audioBase64 !== 'string' || !input.audioBase64.trim()) {
      throw new VoiceError(400, 'Audio clip is empty.');
    }
    const bytes = Buffer.from(input.audioBase64, 'base64');
    if (bytes.length === 0 || bytes.length > MAX_AUDIO_BYTES) {
      throw new VoiceError(400, 'Audio clip is empty or exceeds the 8 MB limit.');
    }
    const mimeType =
      typeof input.mimeType === 'string' && input.mimeType.trim()
        ? input.mimeType.trim()
        : 'audio/webm';
    const ext = extensionForMime(mimeType);
    const primary = mistralSttModel(this.env);
    const candidates =
      primary === FALLBACK_MISTRAL_STT_MODEL ? [primary] : [primary, FALLBACK_MISTRAL_STT_MODEL];

    let lastErr = 'Mistral transcription failed.';
    let lastStatus = 502;
    const sttLang = normalizeVoiceLanguage(input.language)?.split('-')[0]?.toLowerCase();
    for (let i = 0; i < candidates.length; i++) {
      const model = candidates[i] as string;
      const form = new FormData();
      form.append('model', model);
      if (sttLang && /^[a-z]{2,3}$/.test(sttLang)) form.append('language', sttLang);
      form.append('file', new Blob([bytes], { type: mimeType }), `voice.${ext}`);

      const res = await this.fetchFn(`${MISTRAL_AUDIO_API_BASE}/transcriptions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey}` },
        body: form,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (res.ok) {
        const data = (await res.json()) as { text?: string };
        return { text: typeof data.text === 'string' ? data.text.trim() : '', model };
      }
      lastErr = this.scrub(await readErrorMessage(res, 'Mistral transcription failed'), apiKey);
      lastStatus = res.status >= 400 && res.status < 500 ? 400 : 502;
      // Retry fallback model only on model-not-found / invalid model errors.
      if (i + 1 < candidates.length && (res.status === 404 || res.status === 400)) continue;
      break;
    }
    throw new VoiceError(lastStatus, lastErr);
  }

  /** Synthesize speech from an agent reply using Mistral Voxtral TTS (`/v1/audio/speech`). */
  async speakMistral(input: {
    text: string;
    voiceId?: string;
  }): Promise<{ audioBase64: string; mimeType: string; model: string }> {
    const apiKey = this.mistralKey();
    if (!apiKey) {
      throw new VoiceError(
        400,
        'Mistral voice mode requires a Mistral API key (Settings → API keys or MISTRAL_API_KEY).',
      );
    }
    const spoken = formatTextForSpeech(input.text ?? '');
    if (!spoken) {
      throw new VoiceError(400, 'Nothing to speak.');
    }
    const voiceId =
      typeof input.voiceId === 'string' && input.voiceId.trim()
        ? input.voiceId.trim().slice(0, 64)
        : DEFAULT_MISTRAL_VOICE;

    const primary = mistralTtsModel(this.env);
    const candidates =
      primary === FALLBACK_MISTRAL_TTS_MODEL ? [primary] : [primary, FALLBACK_MISTRAL_TTS_MODEL];

    let lastErr = 'Mistral speech synthesis failed.';
    let lastStatus = 502;
    for (let i = 0; i < candidates.length; i++) {
      const model = candidates[i] as string;
      const payload: Record<string, unknown> = {
        model,
        input: spoken,
        response_format: 'mp3',
        ...(voiceId ? { voice_id: voiceId } : {}),
      };
      const res = await this.fetchFn(`${MISTRAL_AUDIO_API_BASE}/speech`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (res.ok) {
        const ct = (res.headers.get('content-type') || '').toLowerCase();
        if (ct.includes('application/json')) {
          const data = (await res.json()) as { audio_data?: string };
          if (!data.audio_data || typeof data.audio_data !== 'string') {
            throw new VoiceError(502, 'Mistral TTS returned no audio data.');
          }
          return { audioBase64: data.audio_data, mimeType: 'audio/mpeg', model };
        }
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length === 0) throw new VoiceError(502, 'Mistral TTS returned empty audio.');
        return {
          audioBase64: buf.toString('base64'),
          mimeType: ct.startsWith('audio/') ? ct.split(';')[0]!.trim() : 'audio/mpeg',
          model,
        };
      }
      lastErr = this.scrub(await readErrorMessage(res, 'Mistral speech synthesis failed'), apiKey);
      lastStatus = res.status >= 400 && res.status < 500 ? 400 : 502;
      if (i + 1 < candidates.length && (res.status === 404 || res.status === 400)) continue;
      break;
    }
    throw new VoiceError(lastStatus, lastErr);
  }

  /** Clean up all active sessions on server shutdown. */
  closeAll(): void {
    this.sessions.clear();
  }
}
