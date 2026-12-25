// @ts-check
// Voice mode for the WebLatexMCP web UI, inspired by the Antigravity app:
// a dedicated live voice panel right above the chat bar (which stays usable for typing, slash
// commands, agent/model/mode pills, and permission cards). Displays a real-time turn-by-turn
// transcript feed showing what you say as you speak and what the assistant is about to say /
// speaking live. Supports two voice providers:
//   - Gemini Live (`gemini`): real-time bidirectional WebRTC over Live Interactions v1beta
//     (`gemini-live-1`), with function tools that drive the paper's working agent and answer
//     permission cards hands-free.
//   - Mistral Voxtral (`mistral`): hands-free voice loop (client VAD + optional live interim
//     captions -> Voxtral STT -> working agent -> Voxtral TTS with synchronized word reveal)
//     with barge-in and spoken permission approval.
import { $, h, api, flash, ICONS, TOKEN, sideStore, menuInit, menuOpen, menuClose, menuKeys, focusFirstMenuItem, ANCHORED, S } from "./dom.js";
import { chat, chatSay, interrupt, answerAsk } from "./chat.js";
import { openApiKeys } from "./settings.js";

/** @typedef {"gemini" | "mistral"} VoiceProvider */
/** @typedef {"low" | "normal" | "high"} VadSensitivity */
/** @typedef {"off" | "connecting" | "listening" | "recording" | "transcribing" | "thinking" | "speaking" | "working" | "waiting" | "error"} VoicePhase */
/** @typedef {{ id: string, lastSegmentId?: string, role: "user" | "model" | "status", committed: string, interim: string, text: string, live: boolean, spokenChars?: number, fromClientPreview?: boolean, hasServerTranscript?: boolean }} TranscriptTurn */

const VAD_START_RMS = 0.022;
const VAD_BARGE_RMS = 0.055;
const VAD_SILENCE_MS = 1100;
const VAD_MIN_SPEECH_MS = 320;
const VAD_MAX_UTTERANCE_MS = 28000;
const VAD_SENSITIVITIES = [
  { id: /** @type {VadSensitivity} */ ("low"), label: "Low", mult: 1.6 },
  { id: /** @type {VadSensitivity} */ ("normal"), label: "Normal", mult: 1.0 },
  { id: /** @type {VadSensitivity} */ ("high"), label: "High", mult: 0.65 },
];
const ICE_WAIT_MS = 1500;
const MAX_SPOKEN_FORWARD = 2800;
const MAX_VISIBLE_TURNS = 24;
const VOICE_LANGUAGES = [
  { id: "en-US", label: "English" },
  { id: "fr-FR", label: "Français" },
];
const textDecoder = typeof TextDecoder !== "undefined" ? new TextDecoder() : null;

/** Optional hooks supplied by `app.js`/`source.js` so voice can read live editor context without circular imports. */
export const voiceHooks = {
  /** @type {(() => { rootFile?: string, openFile?: string, compileErrors?: string[] } | null | undefined) | null} */
  getEditorContext: null,
};

export const voice = {
  active: false,
  /** @type {VoiceProvider} */ provider: "gemini",
  /** @type {VoicePhase} */ phase: "off",
  muted: false,
  speakerMuted: false,
  collapsed: false,
  startedAt: 0,
  /** @type {any} */ timerHandle: null,
  /** @type {string | null} */ paper: null,
  /** @type {string | null} */ sessionId: null,
  /** @type {RTCPeerConnection | null} */ pc: null,
  /** @type {RTCDataChannel | null} */ dc: null,
  /** @type {MediaStream | null} */ micStream: null,
  /** @type {AudioContext | null} */ audioCtx: null,
  /** @type {AnalyserNode | null} */ micAnalyser: null,
  /** @type {AnalyserNode | null} */ outAnalyser: null,
  /** @type {MediaStreamAudioSourceNode | null} */ remoteAudioSource: null,
  /** @type {number} */ rafId: 0,
  /** @type {MediaRecorder | null} */ recorder: null,
  /** @type {any} */ speechRec: null,
  /** @type {any} */ geminiRec: null,
  /** @type {number} */ geminiRecRestartTimer: 0,
  /** @type {Blob[]} */ recChunks: [],
  recStartedAt: 0,
  lastSpeechAt: 0,
  speechDetected: false,
  /** @type {string | null} */ ttsUrl: null,
  ttsAbort: /** @type {AbortController | null} */ (null),
  /** @type {string | null} */ activeMistralTurnId: null,
  /** @type {string[]} */ pendingReplyTexts: [],
  /** @type {string} */ announcedAskId: "",
  /** @type {TranscriptTurn[]} */ turns: [],
  turnSeq: 0,
  /** @type {string} */ hint: "",
  reconnecting: false,
  starting: false,
  popOpen: false,
  pttHeld: false,
  /** @type {string} */ lastAgentStatus: "off",
};

/** @returns {Record<string, any>} */
function voiceProviders() {
  return (S.state && S.state.voice && S.state.voice.providers) || {};
}

/** Pick the active paper's agent label for prompts and status text. */
function currentAgentLabel() {
  const id = (chat.last && chat.last.agent) || "antigravity";
  const agents = (S.state && S.state.agents) || {};
  return (agents[id] && agents[id].label) || id;
}

/** Pick the best default provider given saved choice, current paper agent, and configured keys.
 *  @returns {VoiceProvider} */
export function resolveVoiceProvider() {
  const providers = voiceProviders();
  const saved = sideStore("voice-provider");
  if ((saved === "gemini" || saved === "mistral") && providers[saved]?.ok) return saved;
  const curAgent = (chat.last && chat.last.agent) || "";
  if (curAgent === "mistral" && providers.mistral?.ok) return "mistral";
  if (providers.gemini?.ok) return "gemini";
  if (providers.mistral?.ok) return "mistral";
  if (saved === "gemini" || saved === "mistral") return saved;
  return "gemini";
}

/** Saved voice preset id for a provider. @param {VoiceProvider} prov @returns {string} */
function savedVoiceName(prov) {
  const v = sideStore("voice-name-" + prov);
  if (typeof v === "string") return v;
  return prov === "gemini" ? "Fola" : "";
}

/** Saved voice language BCP-47 tag (persisted English or French; defaults to English). @returns {string} */
function savedVoiceLanguage() {
  const v = sideStore("voice-language");
  return typeof v === "string" && VOICE_LANGUAGES.some((l) => l.id === v) ? v : "en-US";
}

/** Saved speech playback rate (used for Mistral TTS playback). @returns {number} */
function savedVoiceRate() {
  const r = Number(sideStore("voice-rate"));
  return r === 0.8 || r === 1 || r === 1.25 || r === 1.5 ? r : 1;
}

/** Saved push-to-talk mode (default: false = hands-free). @returns {boolean} */
function savedPushToTalk() {
  return sideStore("voice-ptt") === true;
}

/** Saved VAD sensitivity preset (default: "normal"). @returns {VadSensitivity} */
function savedVadSensitivity() {
  const v = sideStore("voice-vad-sens");
  return v === "low" || v === "high" ? v : "normal";
}

/** Effective VAD start threshold adjusted by the saved mic sensitivity preset. @returns {number} */
function vadStartThreshold() {
  const sens = savedVadSensitivity();
  const entry = VAD_SENSITIVITIES.find((s) => s.id === sens);
  return VAD_START_RMS * (entry ? entry.mult : 1.0);
}

/** Collect optional editor context from `voiceHooks.getEditorContext`, if registered. */
function collectEditorContext() {
  if (typeof voiceHooks.getEditorContext !== "function") return undefined;
  try {
    const raw = voiceHooks.getEditorContext();
    if (!raw || typeof raw !== "object") return undefined;
    /** @type {{ rootFile?: string, openFile?: string, compileErrors?: string[] }} */
    const ctx = {};
    if (typeof raw.rootFile === "string" && raw.rootFile.trim()) ctx.rootFile = raw.rootFile.trim();
    if (typeof raw.openFile === "string" && raw.openFile.trim()) ctx.openFile = raw.openFile.trim();
    if (Array.isArray(raw.compileErrors)) {
      ctx.compileErrors = raw.compileErrors.filter((e) => typeof e === "string" && e.trim());
    }
    return Object.keys(ctx).length ? ctx : undefined;
  } catch (e) {
    return undefined;
  }
}

/** @param {VoiceProvider} prov */
function providerLabel(prov) {
  const p = voiceProviders()[prov];
  return (p && p.label) || (prov === "mistral" ? "Mistral Voxtral" : "Gemini Live");
}

// ---- turn-by-turn live transcript state
/** Join two transcript segments with smart spacing and deduplication of cumulative repeats.
 *  Handles subword streams (`"re"` + `"loading"` when `sameSegment=true`), word chunks with
 *  leading/trailing spaces (`"Yes, "` + `"reloading"`), punctuation chunks (`"build"` + `"."`),
 *  multi-sentence joins (`sameSegment=false`), and cumulative updates that repeat `base`.
 *  @param {string} base @param {string} chunk @param {boolean} [sameSegment] @returns {string} */
export function appendTranscriptSegment(base, chunk, sameSegment = false) {
  if (!chunk) return base;
  if (!base) return chunk;
  const baseTrim = base.trim();
  const chunkTrim = chunk.trim();
  if (!chunkTrim) return base;
  if (!baseTrim) return chunk;
  const baseLower = baseTrim.toLowerCase();
  const chunkLower = chunkTrim.toLowerCase();
  if (chunkLower.startsWith(baseLower)) return chunk;
  if (baseLower === chunkLower || baseLower.endsWith(chunkLower)) return base;
  if (/\s$/.test(base) || /^\s/.test(chunk)) return base + chunk;
  if (/^[,.;:!?)}\]\u2019\u201d'"–—-]/.test(chunk) || /[([{"'\u2018\u201c–—-]$/.test(base)) {
    return base + chunk;
  }
  if (sameSegment) {
    // Within one transcript_id, subword tokens may split mid-word ("re"+"loading"); only add a
    // space after terminal/clause punctuation when the next chunk starts a new word.
    return /[,.;:!?]$/.test(base) ? base + " " + chunk : base + chunk;
  }
  return base + " " + chunk;
}

/** Apply one streaming transcript update (`interim`, `final`, or `stop`) to a turn object in place.
 *  Crucially, `final` deltas in Gemini Live Interactions are incremental committed chunks — they
 *  append to `committed` rather than overwriting earlier words of the sentence.
 *  @param {{ committed: string, interim: string, text: string, lastSegmentId?: string, fromClientPreview?: boolean }} turn
 *  @param {string} chunk
 *  @param {"interim" | "final" | "stop" | "replace"} kind
 *  @param {string} [segmentId] */
export function applyTranscriptDelta(turn, chunk, kind, segmentId) {
  const sameSegment = Boolean(segmentId && turn.lastSegmentId && segmentId === turn.lastSegmentId);
  if (segmentId) turn.lastSegmentId = segmentId;
  if (kind === "replace") {
    turn.committed = chunk;
    turn.interim = "";
    turn.text = chunk;
    return;
  }
  if (kind === "interim") {
    if (!chunk || !chunk.trim()) return;
    if (turn.fromClientPreview) {
      turn.committed = "";
      turn.interim = "";
      turn.fromClientPreview = false;
    }
    const baseTrim = turn.committed.trim();
    const chunkTrim = chunk.trim();
    if (baseTrim && chunkTrim.toLowerCase().startsWith(baseTrim.toLowerCase())) {
      turn.interim = chunk.slice(turn.committed.length);
      turn.text = chunk;
    } else {
      turn.interim = chunk;
      turn.text = appendTranscriptSegment(turn.committed, chunk, sameSegment);
    }
    return;
  }
  if (kind === "final") {
    if (!chunk || !chunk.trim()) return;
    if (turn.fromClientPreview) {
      turn.committed = "";
      turn.interim = "";
      turn.fromClientPreview = false;
    }
    turn.committed = appendTranscriptSegment(turn.committed, chunk, sameSegment);
    turn.interim = "";
    turn.text = turn.committed;
    return;
  }
  // "stop": fold any trailing chunk or interim into committed without dropping prior words.
  if (chunk && chunk.trim()) {
    if (turn.fromClientPreview) {
      turn.committed = "";
      turn.fromClientPreview = false;
    }
    turn.committed = appendTranscriptSegment(turn.committed, chunk, sameSegment);
  } else if (turn.interim && turn.interim.trim()) {
    turn.committed = appendTranscriptSegment(turn.committed, turn.interim, sameSegment);
  }
  turn.interim = "";
  turn.text = turn.committed;
}

/** Seal currently-live turns (all roles or one specific role) so the next utterance starts fresh.
 *  @param {"user" | "model"} [onlyRole] */
function sealLiveTurns(onlyRole) {
  let changed = false;
  for (const t of voice.turns) {
    if ((!onlyRole || t.role === onlyRole) && t.live) {
      if (t.interim && t.interim.trim()) {
        t.committed = appendTranscriptSegment(t.committed, t.interim);
        t.interim = "";
        t.text = t.committed;
      }
      t.live = false;
      changed = true;
    }
  }
  if (changed) renderTranscript();
}

/** Finalize all currently-live turns of the other role so the active turn switches cleanly.
 *  @param {"user" | "model"} role */
function finishOtherTurns(role) {
  for (const t of voice.turns) {
    if (t.role !== role && t.live) {
      if (t.interim && t.interim.trim()) {
        t.committed = appendTranscriptSegment(t.committed, t.interim);
        t.interim = "";
        t.text = t.committed;
      }
      t.live = false;
    }
  }
}

/** Find or create the active live turn for a speaker so multi-chunk / multi-segment responses
 *  accumulate into one complete sentence/paragraph until the turn ends or the other speaker talks.
 *  @param {"user" | "model"} role @param {string} [preferredId] @returns {TranscriptTurn} */
function activeTurnForRole(role, preferredId) {
  finishOtherTurns(role);
  for (let i = voice.turns.length - 1; i >= 0; i--) {
    const t = voice.turns[i];
    if (t.role === "status") continue;
    if (t.role === role && t.live) return t;
    break;
  }
  const turn = /** @type {TranscriptTurn} */ ({
    id: preferredId || role + ":turn-" + ++voice.turnSeq,
    role,
    committed: "",
    interim: "",
    text: "",
    live: true,
  });
  voice.turns.push(turn);
  if (voice.turns.length > MAX_VISIBLE_TURNS) voice.turns.shift();
  return turn;
}

/** Update or create a live transcript turn by id + role (used by Mistral mode & direct updates).
 *  @param {string} id @param {"user" | "model" | "status"} role @param {string} text
 *  @param {{ mode?: "replace" | "append" | "smart", live?: boolean }} [opts] */
function upsertTurn(id, role, text, opts = {}) {
  const mode = opts.mode || "smart";
  const live = opts.live !== undefined ? opts.live : true;
  if (role === "user" || role === "model") finishOtherTurns(role);
  let turn = voice.turns.find((t) => t.id === id);
  if (!turn) {
    turn = { id, role, committed: "", interim: "", text: "", live };
    voice.turns.push(turn);
    if (voice.turns.length > MAX_VISIBLE_TURNS) voice.turns.shift();
  }
  if (text) {
    if (mode === "replace" || !turn.text) {
      applyTranscriptDelta(turn, text, "replace");
    } else {
      applyTranscriptDelta(turn, text, "final");
    }
  }
  turn.live = live;
  renderTranscript();
  return turn;
}

/** Add a brief non-spoken action line (e.g. delegating a task to the working agent). @param {string} text */
function addStatusTurn(text) {
  const id = "status-" + ++voice.turnSeq;
  voice.turns.push({ id, role: "status", committed: text, interim: "", text, live: false });
  if (voice.turns.length > MAX_VISIBLE_TURNS) voice.turns.shift();
  renderTranscript();
}

function renderTranscript() {
  const box = $("#v-transcript");
  const turnsEl = $("#v-turns");
  const emptyEl = $("#v-empty");
  if (!box || !turnsEl || !emptyEl) return;
  const visible = voice.turns.filter((t) => t.text.trim().length > 0);
  emptyEl.hidden = visible.length > 0 || voice.phase === "error";
  if (!visible.length && voice.phase !== "error") {
    emptyEl.textContent =
      voice.phase === "connecting"
        ? "Connecting microphone…"
        : voice.muted
          ? savedPushToTalk()
            ? "Push-to-talk — hold Space to speak, or type in the chat bar below."
            : "Microphone muted — unmute to speak, or type in the chat bar below."
          : "Listening — start speaking, your words and replies appear live here…";
  }
  const whoModel = currentAgentLabel();
  const lastSpokenIdx = (() => {
    for (let i = visible.length - 1; i >= 0; i--) {
      if (visible[i].role === "user" || visible[i].role === "model") return i;
    }
    return -1;
  })();
  let prevSpokenRole = "";
  turnsEl.replaceChildren(
    ...visible.map((t, idx) => {
      if (t.role === "status") {
        return h("div", { class: "v-turn v-turn-status" }, t.text);
      }
      const isActive = idx === lastSpokenIdx;
      const switched = Boolean(prevSpokenRole && prevSpokenRole !== t.role);
      prevSpokenRole = t.role;
      const txtEl = h("span", { class: "v-txt" });
      if (t.role === "model" && typeof t.spokenChars === "number" && t.spokenChars < t.text.length) {
        const spoken = t.text.slice(0, t.spokenChars);
        const upcoming = t.text.slice(t.spokenChars);
        txtEl.append(
          h("span", { class: "v-spoken" }, spoken),
          h("span", { class: "v-upcoming" }, upcoming),
        );
      } else if (t.live && t.interim && t.interim.trim() && t.committed.trim()) {
        const full = t.text.trim();
        const committedLen = Math.min(full.length, t.committed.trimStart().length);
        txtEl.append(
          h("span", { class: "v-spoken" }, full.slice(0, committedLen)),
          h("span", { class: "v-interim" }, full.slice(committedLen)),
        );
      } else if (t.live && t.interim && t.interim.trim() && !t.committed.trim()) {
        txtEl.append(h("span", { class: "v-interim" }, t.text.trim()));
      } else {
        txtEl.textContent = t.text.trim();
      }
      return h(
        "div",
        {
          class:
            "v-turn v-turn-" +
            t.role +
            (isActive ? " v-turn-active" : " v-turn-history") +
            (switched ? " v-turn-switch" : "") +
            (t.live ? " live" : ""),
        },
        h("span", { class: "v-who" }, t.role === "user" ? "You" : whoModel),
        txtEl,
      );
    }),
  );
  box.scrollTop = box.scrollHeight;
}

/** Format elapsed seconds as `m:ss` (like Antigravity's `0:20` call timer). @param {number} ms */
function fmtCallTimer(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return m + ":" + (rem < 10 ? "0" + rem : String(rem));
}

function updateTimer() {
  const el = $("#v-timer");
  if (!el) return;
  el.textContent = voice.startedAt ? fmtCallTimer(Date.now() - voice.startedAt) : "0:00";
}

function startCallTimer() {
  stopCallTimer();
  voice.startedAt = Date.now();
  updateTimer();
  voice.timerHandle = setInterval(updateTimer, 1000);
}

function stopCallTimer() {
  if (voice.timerHandle) {
    clearInterval(voice.timerHandle);
    voice.timerHandle = null;
  }
  voice.startedAt = 0;
  updateTimer();
}

// ---- UI rendering
function renderVoice() {
  const panel = $("#c-voice");
  const btn = $("#c-voice-btn");
  if (!panel || !btn) return;
  panel.hidden = !voice.active;
  panel.dataset.phase = voice.phase;
  panel.dataset.provider = voice.provider;
  panel.classList.toggle("muted", voice.muted);
  panel.classList.toggle("collapsed", voice.collapsed);
  btn.setAttribute("aria-pressed", String(voice.active));
  btn.title = voice.active
    ? "End voice chat"
    : "Start voice chat";

  const stateEl = $("#v-state");
  const subEl = $("#v-sub");
  const muteEl = $("#v-mute");
  const spkEl = $("#v-spk");
  const colEl = $("#v-collapse");
  const stopEl = $("#v-stop");

  const agent = currentAgentLabel();
  stateEl.textContent = agent;

  if (voice.phase === "connecting") subEl.textContent = "· Connecting…";
  else if (voice.phase === "working") subEl.textContent = "· Working…";
  else if (voice.phase === "transcribing") subEl.textContent = "· Transcribing…";
  else if (voice.phase === "waiting") subEl.textContent = "· Needs your input";
  else if (voice.phase === "error") subEl.textContent = "· Unavailable";
  else if (voice.muted) subEl.textContent = savedPushToTalk() ? "· Hold Space to talk" : "· Muted";
  else subEl.textContent = "";

  muteEl.setAttribute("aria-pressed", String(voice.muted));
  muteEl.title = voice.muted ? "Unmute microphone" : "Mute microphone";
  const muteIcon = voice.muted ? "micOff" : "mic";
  const muteSpan = muteEl.querySelector("[data-icon]");
  if (muteSpan && muteSpan.dataset.icon !== muteIcon) {
    muteSpan.dataset.icon = muteIcon;
    muteSpan.innerHTML = ICONS[muteIcon] || "";
  }

  if (spkEl) {
    spkEl.setAttribute("aria-pressed", String(voice.speakerMuted));
    spkEl.title = voice.speakerMuted ? "Unmute audio output" : "Mute audio output";
    const spkIcon = voice.speakerMuted ? "speakerOff" : "speaker";
    const spkSpan = spkEl.querySelector("[data-icon]");
    if (spkSpan && spkSpan.dataset.icon !== spkIcon) {
      spkSpan.dataset.icon = spkIcon;
      spkSpan.innerHTML = ICONS[spkIcon] || "";
    }
  }

  if (colEl) {
    colEl.setAttribute("aria-expanded", String(!voice.collapsed));
    colEl.title = voice.collapsed ? "Expand transcript" : "Collapse transcript";
  }

  const canInterrupt =
    voice.phase === "speaking" || voice.phase === "working" || voice.phase === "recording";
  stopEl.hidden = !canInterrupt;
  stopEl.title =
    voice.phase === "recording"
      ? "Send spoken message now"
      : voice.phase === "working"
        ? "Stop " + agent
        : "Stop speaking";
  syncVoiceToolbarTabIndex();

  renderTranscript();

  const hintEl = $("#v-hint");
  const hintTxt = $("#v-hint-txt");
  const hintKeys = $("#v-hint-keys");
  hintEl.hidden = !voice.hint;
  if (hintTxt) hintTxt.textContent = voice.hint;
  else hintEl.textContent = voice.hint;
  if (hintKeys) {
    const needsKey = voice.phase === "error" && /API key|API_KEY/i.test(voice.hint);
    hintKeys.hidden = !needsKey;
  }
}

/** @param {VoicePhase} phase @param {string} [hint] */
function setPhase(phase, hint) {
  voice.phase = phase;
  if (hint !== undefined) voice.hint = hint;
  renderVoice();
}

// ---- audio visualization & VAD loop
function stopVisualizer() {
  if (voice.rafId) {
    cancelAnimationFrame(voice.rafId);
    voice.rafId = 0;
  }
  const panel = $("#c-voice");
  if (panel) panel.style.removeProperty("--v-energy");
}

function startVisualizer() {
  stopVisualizer();
  const reduced = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const panel = $("#c-voice");
  const micBuf = new Uint8Array(256);
  const outBuf = new Uint8Array(256);

  const tick = () => {
    if (!voice.active) return;
    let rms = 0;
    if (voice.micAnalyser && !voice.muted) {
      voice.micAnalyser.getByteTimeDomainData(micBuf);
      let sum = 0;
      for (let i = 0; i < micBuf.length; i++) {
        const v = (micBuf[i] - 128) / 128;
        sum += v * v;
      }
      rms = Math.sqrt(sum / micBuf.length);
    }

    let outRms = 0;
    if (voice.outAnalyser && voice.phase === "speaking") {
      voice.outAnalyser.getByteTimeDomainData(outBuf);
      let sum = 0;
      for (let i = 0; i < outBuf.length; i++) {
        const v = (outBuf[i] - 128) / 128;
        sum += v * v;
      }
      outRms = Math.sqrt(sum / outBuf.length);
    }

    if (!reduced && panel) {
      const energy = Math.min(1, Math.max(rms, outRms) * 5.2);
      panel.style.setProperty("--v-energy", energy.toFixed(3));
    }

    if (voice.provider === "mistral") handleMistralVad(rms);
    voice.rafId = requestAnimationFrame(tick);
  };
  voice.rafId = requestAnimationFrame(tick);
}

/** Build an AudioContext + AnalyserNode for the microphone stream. @param {MediaStream} stream */
function attachMicAnalyser(stream) {
  const Ctx = window.AudioContext || /** @type {any} */ (window).webkitAudioContext;
  if (!Ctx) return;
  try {
    voice.audioCtx = new Ctx();
    const src = voice.audioCtx.createMediaStreamSource(stream);
    const analyser = voice.audioCtx.createAnalyser();
    analyser.fftSize = 512;
    src.connect(analyser);
    voice.micAnalyser = analyser;
  } catch (e) {
    voice.micAnalyser = null;
  }
}

/** Attach remote WebRTC audio stream to an AnalyserNode for output waveform animation.
 *  @param {MediaStream} stream */
function attachRemoteAnalyser(stream) {
  if (!voice.audioCtx) return;
  try {
    if (voice.remoteAudioSource) voice.remoteAudioSource.disconnect();
    const src = voice.audioCtx.createMediaStreamSource(stream);
    const analyser = voice.audioCtx.createAnalyser();
    analyser.fftSize = 512;
    src.connect(analyser);
    voice.remoteAudioSource = src;
    voice.outAnalyser = analyser;
  } catch (e) {
    voice.outAnalyser = null;
  }
}

/** Acquire the browser microphone with echo cancellation, noise suppression, and AGC. */
async function openMic() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    throw new Error("Voice needs microphone permission in a modern browser over a secure (HTTPS) connection.");
  }
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });
  voice.micStream = stream;
  attachMicAnalyser(stream);
  return stream;
}

// ---- Gemini Live (Antigravity-style WebRTC)
/** Wait for ICE gathering to finish or hit a short timeout so SDP exchange never stalls.
 *  @param {RTCPeerConnection} pc */
function waitIceComplete(pc) {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      pc.removeEventListener("icegatheringstatechange", onChange);
      resolve();
    };
    const onChange = () => {
      if (pc.iceGatheringState === "complete") done();
    };
    const timer = setTimeout(done, ICE_WAIT_MS);
    pc.addEventListener("icegatheringstatechange", onChange);
  });
}

/** Send a JSON event over the Gemini Live WebRTC `"events"` DataChannel.
 *  @param {Record<string, any>} payload */
function sendLiveEvent(payload) {
  if (!voice.dc || voice.dc.readyState !== "open") return false;
  try {
    voice.dc.send(JSON.stringify(payload));
    return true;
  } catch (e) {
    return false;
  }
}

/** Decode any WebRTC DataChannel payload (`string`, `ArrayBuffer`, `Uint8Array`, or `Blob`).
 *  @param {any} data @returns {Promise<string>} */
async function decodeChannelData(data) {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return textDecoder ? textDecoder.decode(new Uint8Array(data)) : "";
  if (ArrayBuffer.isView(data)) return textDecoder ? textDecoder.decode(data) : "";
  if (typeof Blob !== "undefined" && data instanceof Blob) return await data.text();
  return "";
}

/** Bind handlers to the `"events"` DataChannel (client- or server-opened).
 *  @param {RTCDataChannel} dc */
function attachDataChannel(dc) {
  voice.dc = dc;
  dc.onopen = () => {
    if (!voice.active || voice.dc !== dc) return;
    voice.reconnecting = false;
    setPhase("listening", "");
  };
  dc.onmessage = (ev) => {
    if (!voice.active || voice.dc !== dc) return;
    void decodeChannelData(ev.data).then((text) => {
      if (text) handleGeminiPacket(text);
    });
  };
  dc.onerror = () => {
    if (!voice.active || voice.dc !== dc) return;
    setPhase("error", "Lost audio connection.");
  };
}

/** Connect (or reconnect) the WebRTC PeerConnection to an existing Gemini Live session.
 *  @param {string} sessionId */
async function connectGeminiWebrtc(sessionId) {
  if (!voice.micStream) throw new Error("Microphone stream is not active.");
  if (voice.pc) {
    try { voice.pc.close(); } catch (e) { /* ignore */ }
    voice.pc = null;
    voice.dc = null;
  }
  const pc = new RTCPeerConnection();
  voice.pc = pc;

  for (const track of voice.micStream.getAudioTracks()) {
    track.enabled = !voice.muted;
    pc.addTrack(track, voice.micStream);
  }

  const audioEl = /** @type {HTMLAudioElement} */ ($("#v-audio"));
  audioEl.muted = voice.speakerMuted;
  pc.ontrack = (ev) => {
    const stream = ev.streams && ev.streams[0] ? ev.streams[0] : new MediaStream([ev.track]);
    audioEl.srcObject = stream;
    audioEl.muted = voice.speakerMuted;
    audioEl.play().catch(() => undefined);
    attachRemoteAnalyser(stream);
  };

  pc.ondatachannel = (ev) => {
    if (!voice.active || voice.pc !== pc) return;
    if (!voice.dc || ev.channel.label === "events") attachDataChannel(ev.channel);
  };

  pc.onconnectionstatechange = () => {
    if (!voice.active || voice.pc !== pc) return;
    if (pc.connectionState === "failed" || pc.connectionState === "disconnected") {
      if (!voice.reconnecting) {
        setPhase("error", "Lost audio connection. Click the voice button to reconnect.");
      }
    }
  };

  attachDataChannel(pc.createDataChannel("events", { ordered: true }));

  const offer = await pc.createOffer({ offerToReceiveAudio: true, offerToReceiveVideo: false });
  await pc.setLocalDescription(offer);
  await waitIceComplete(pc);

  const offerSdp = pc.localDescription?.sdp || offer.sdp || "";
  const { answerSdp } = await api("POST", "/api/voice/webrtc", { sessionId, offerSdp });
  if (!voice.active || voice.pc !== pc) return;
  await pc.setRemoteDescription({ type: "answer", sdp: answerSdp });
}

/** Start a Gemini Live voice session on the open paper. */
async function startGemini() {
  setPhase("connecting", "");
  await openMic();
  const editorContext = collectEditorContext();
  const created = await api("POST", "/api/voice/session", {
    provider: "gemini",
    paper: voice.paper,
    voice: savedVoiceName("gemini") || "Fola",
    language: savedVoiceLanguage(),
    ...(editorContext ? { editorContext } : {}),
  });
  if (!voice.active) {
    void api("POST", "/api/voice/close", { sessionId: created.sessionId }).catch(() => undefined);
    return;
  }
  voice.sessionId = created.sessionId;
  await connectGeminiWebrtc(created.sessionId);
  startVisualizer();
  startGeminiUserCaptions();
}

/** Zero-latency browser SpeechRecognition preview for the user's own words during Gemini Live,
 *  seamlessly replaced whenever Gemini Live delivers its official `source: "user"` transcript. */
function startGeminiUserCaptions() {
  stopGeminiUserCaptions();
  if (!voice.active || voice.provider !== "gemini" || voice.muted) return;
  const SR = /** @type {any} */ (window).SpeechRecognition || /** @type {any} */ (window).webkitSpeechRecognition;
  if (!SR) return;
  try {
    let fatalError = false;
    const rec = new SR();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = savedVoiceLanguage();
    rec.onresult = (/** @type {any} */ ev) => {
      if (!voice.active || voice.provider !== "gemini" || voice.muted || voice.phase === "speaking") return;
      let committed = "";
      let interim = "";
      for (let i = ev.resultIndex || 0; i < ev.results.length; i++) {
        const piece = ev.results[i]?.[0]?.transcript || "";
        if (!piece) continue;
        if (ev.results[i].isFinal) committed = appendTranscriptSegment(committed, piece);
        else interim = appendTranscriptSegment(interim, piece);
      }
      const combined = appendTranscriptSegment(committed, interim).trim();
      if (!combined) return;
      const turn = activeTurnForRole("user");
      // Once Gemini Live starts delivering authoritative server transcripts for this turn, don't clobber them.
      if (turn.hasServerTranscript) return;
      turn.fromClientPreview = true;
      turn.committed = committed ? appendTranscriptSegment(turn.committed, committed) : turn.committed;
      turn.interim = interim;
      turn.text = appendTranscriptSegment(turn.committed, turn.interim);
      renderTranscript();
    };
    rec.onerror = (/** @type {any} */ ev) => {
      const code = String(ev?.error || "");
      if (code === "not-allowed" || code === "service-not-allowed") fatalError = true;
    };
    rec.onend = () => {
      if (voice.geminiRec !== rec) return;
      voice.geminiRec = null;
      if (!fatalError && voice.active && voice.provider === "gemini" && !voice.muted && voice.phase !== "speaking") {
        voice.geminiRecRestartTimer = window.setTimeout(() => {
          voice.geminiRecRestartTimer = 0;
          if (voice.active && voice.provider === "gemini" && !voice.muted && voice.phase !== "speaking") {
            startGeminiUserCaptions();
          }
        }, 350);
      }
    };
    voice.geminiRec = rec;
    rec.start();
  } catch (e) {
    voice.geminiRec = null;
  }
}

function stopGeminiUserCaptions() {
  if (voice.geminiRecRestartTimer) {
    clearTimeout(voice.geminiRecRestartTimer);
    voice.geminiRecRestartTimer = 0;
  }
  if (!voice.geminiRec) return;
  const rec = voice.geminiRec;
  voice.geminiRec = null;
  try { rec.stop(); } catch (e) { /* ignore */ }
}

/** Unwrap single or batched JSON events arriving over Gemini Live's `"events"` DataChannel.
 *  @param {string} raw */
function handleGeminiPacket(raw) {
  /** @type {any} */
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return;
  }
  if (!parsed || typeof parsed !== "object") return;
  if (Array.isArray(parsed.events)) {
    for (const item of parsed.events) handleGeminiEvent(item);
    return;
  }
  handleGeminiEvent(parsed);
}

/** Extract transcript text from any Live Interactions transcript event shape.
 *  @param {any} ev @returns {string} */
function extractTranscriptText(ev) {
  if (typeof ev.text === "string") return ev.text;
  if (typeof ev.transcript === "string") return ev.transcript;
  if (ev.transcript && typeof ev.transcript.text === "string") return ev.transcript.text;
  if (typeof ev.delta === "string") return ev.delta;
  if (ev.delta && typeof ev.delta.text === "string") return ev.delta.text;
  if (ev.delta && typeof ev.delta.transcript === "string") return ev.delta.transcript;
  if (typeof ev.content === "string") return ev.content;
  return "";
}

/** Handle one normalized event from Gemini Live's `"events"` DataChannel.
 *  @param {any} ev */
function handleGeminiEvent(ev) {
  if (!ev || typeof ev !== "object") return;
  const type = String(ev.event_type || ev.type || "");

  if (type === "interaction.connected") {
    if (voice.phase === "connecting") setPhase("listening", "");
    return;
  }
  if (type === "interaction.requires_reconnection" && voice.sessionId && !voice.reconnecting) {
    voice.reconnecting = true;
    setPhase("connecting", "Reconnecting…");
    void connectGeminiWebrtc(voice.sessionId).catch((err) => {
      voice.reconnecting = false;
      setPhase("error", /** @type {Error} */ (err).message);
    });
    return;
  }
  if (type === "output.audio.start") {
    stopGeminiUserCaptions();
    finishOtherTurns("model");
    setPhase("speaking");
    return;
  }
  if (type === "output.audio.stop") {
    // Keep the model turn open until `interaction.status_update` ("idle") or user speech so
    // multi-sentence responses stay unified in one clean paragraph rather than splitting on pauses.
    if (voice.phase === "speaking") {
      setPhase(isAgentBusy() ? "working" : hasPendingAsk() ? "waiting" : "listening");
    }
    if (voice.provider === "gemini" && !voice.muted && !voice.geminiRec && voice.phase !== "speaking") {
      startGeminiUserCaptions();
    }
    return;
  }
  if (type === "output.interrupted") {
    sealLiveTurns("model");
    setPhase(isAgentBusy() ? "working" : "listening");
    if (voice.provider === "gemini" && !voice.muted && !voice.geminiRec && voice.phase !== "speaking") {
      startGeminiUserCaptions();
    }
    return;
  }
  if (type === "interaction.status_update") {
    if (ev.status === "idle") {
      sealLiveTurns();
      if (voice.phase !== "working" && voice.phase !== "waiting") setPhase("listening");
      if (voice.provider === "gemini" && !voice.muted && !voice.geminiRec) {
        startGeminiUserCaptions();
      }
    } else if (ev.status === "in_progress" && voice.phase === "listening") {
      setPhase("thinking");
    }
    return;
  }
  // Live transcripts: output.transcript.*, input.transcript.*, input.audio.transcript.*
  if (
    type === "output.transcript.start" ||
    type === "output.transcript.delta" ||
    type === "output.transcript.stop" ||
    type === "input.transcript.start" ||
    type === "input.transcript.delta" ||
    type === "input.transcript.stop" ||
    type === "input.audio.transcript.start" ||
    type === "input.audio.transcript.delta" ||
    type === "input.audio.transcript.stop"
  ) {
    const isInput = type.startsWith("input.");
    const srcRaw = String(ev.source || ev.role || ev.speaker || (isInput ? "user" : "model")).toLowerCase();
    /** @type {"user" | "model"} */
    const role = srcRaw.includes("user") || srcRaw.includes("human") || srcRaw === "input" ? "user" : "model";
    const chunk = extractTranscriptText(ev);
    const hasText = Boolean(chunk && chunk.trim());
    const isInterim = ev.transcription_type === "interim";
    const isStop = type.endsWith(".stop");
    const segmentId = ev.transcript_id ? String(ev.transcript_id) : undefined;
    const preferredId = segmentId ? role + ":" + segmentId : undefined;
    const existing = segmentId
      ? voice.turns.find(
          (t) => t.role === role && (t.id === preferredId || t.lastSegmentId === segmentId),
        )
      : undefined;

    // Never let an empty/whitespace-only event create a blank turn, seal the other role,
    // or mark a turn as server-transcribed (which would suppress browser user captions).
    if (!hasText) {
      if (isStop && existing) {
        applyTranscriptDelta(existing, chunk, "stop", segmentId);
        renderTranscript();
      }
      return;
    }

    const turn = existing || activeTurnForRole(role, preferredId);
    turn.hasServerTranscript = true;

    if (isStop) {
      applyTranscriptDelta(turn, chunk, "stop", segmentId);
    } else {
      applyTranscriptDelta(turn, chunk, isInterim ? "interim" : "final", segmentId);
    }
    renderTranscript();
    if (role === "model" && (voice.phase === "listening" || voice.phase === "thinking")) {
      setPhase("speaking");
    }
    return;
  }
  // Some Live Interactions builds stream text/function calls via step.delta / step.start.
  if (type === "step.delta" && ev.delta && typeof ev.delta === "object") {
    if (ev.delta.type === "text" && typeof ev.delta.text === "string") {
      const turn = activeTurnForRole("model", "model:step-" + String(ev.index ?? "0"));
      if (!turn.hasServerTranscript) {
        applyTranscriptDelta(turn, ev.delta.text, "final");
        renderTranscript();
      }
      return;
    }
    if (ev.delta.type === "function_call") {
      void handleGeminiToolCall(ev.delta);
      return;
    }
  }
  if (type === "step.stop" && ev.index !== undefined) {
    return;
  }
  if (type === "function_call") {
    void handleGeminiToolCall(ev);
    return;
  }
  if (type === "error") {
    const msg =
      (ev.error && (ev.error.message || ev.error.code)) || ev.message || "Gemini Live error.";
    setPhase("error", String(msg));
  }
}

/** Execute a function call requested by Gemini Live against the paper's working agent.
 *  @param {any} ev */
async function handleGeminiToolCall(ev) {
  const callId = String(ev.call_id || ev.id || "");
  const name = String(ev.name || "");
  const args = (ev.arguments && typeof ev.arguments === "object" ? ev.arguments : {}) || {};
  /** @param {any} result @param {boolean} [isError] */
  const reply = (result, isError = false) => {
    sendLiveEvent({
      event_type: "function_result",
      call_id: callId,
      name,
      is_error: isError,
      result,
    });
  };

  try {
    if (name === "send_to_agent") {
      const message = typeof args.message === "string" ? args.message.trim() : "";
      if (!message) {
        reply({ error: "No task message was provided." }, true);
        return;
      }
      addStatusTurn("Sent to " + currentAgentLabel());
      setPhase("working");
      await chatSay(message, { viaVoice: true });
      reply({
        status: "dispatched",
        agent: currentAgentLabel(),
        note: "The working agent is handling this now; its answer will arrive shortly.",
      });
      return;
    }
    if (name === "interrupt_agent") {
      await interrupt();
      addStatusTurn("Stopped " + currentAgentLabel());
      setPhase("listening");
      reply({ status: "interrupted" });
      return;
    }
    if (name === "answer_permission") {
      const asks = (chat.last && chat.last.asks) || [];
      if (!asks.length) {
        reply({ status: "none_pending", note: "There is no pending permission request right now." });
        return;
      }
      const decision =
        args.decision === "allow" || args.decision === "always" || args.decision === "deny"
          ? args.decision
          : "deny";
      const message = typeof args.message === "string" && args.message.trim() ? args.message.trim() : undefined;
      /** @type {Record<string, string> | undefined} */
      let answers;
      if (args.answers && typeof args.answers === "object" && !Array.isArray(args.answers)) {
        const clean = /** @type {Record<string, string>} */ (Object.create(null));
        let hasAnswer = false;
        for (const [q, a] of Object.entries(args.answers)) {
          if (typeof a === "string") {
            clean[q] = a;
            hasAnswer = true;
          }
        }
        if (hasAnswer) answers = clean;
      }
      const mode = typeof args.mode === "string" && args.mode.trim() ? args.mode.trim() : undefined;
      await answerAsk(asks[0].id, {
        decision,
        ...(message ? { message } : {}),
        ...(answers ? { answers } : {}),
        ...(mode ? { mode } : {}),
      });
      addStatusTurn(permissionStatusTurn(decision, mode, answers));
      reply({
        status: "answered",
        decision,
        ...(answers ? { answers } : {}),
        ...(mode ? { mode } : {}),
      });
      return;
    }
    reply({ error: "Unknown tool: " + name }, true);
  } catch (err) {
    reply({ error: /** @type {Error} */ (err).message }, true);
  }
}

// ---- Mistral Voxtral (VAD + optional live interim captions -> Voxtral STT -> Agent -> Voxtral TTS)
/** Pick the best supported MediaRecorder MIME type in this browser. */
function preferredAudioMime() {
  if (typeof MediaRecorder === "undefined") return "";
  for (const m of ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"]) {
    if (MediaRecorder.isTypeSupported(m)) return m;
  }
  return "";
}

/** Convert an audio Blob to base64 without blowing the call stack on large buffers.
 *  @param {Blob} blob @returns {Promise<string>} */
async function blobToBase64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

/** Optional live browser speech preview while Mistral records (purely visual until Voxtral STT returns).
 *  @param {string} turnId */
function startInterimPreview(turnId) {
  stopInterimPreview();
  const SR = /** @type {any} */ (window).SpeechRecognition || /** @type {any} */ (window).webkitSpeechRecognition;
  if (!SR) return;
  try {
    const rec = new SR();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = savedVoiceLanguage();
    rec.onresult = (/** @type {any} */ ev) => {
      if (!voice.active || voice.activeMistralTurnId !== turnId) return;
      let text = "";
      for (let i = 0; i < ev.results.length; i++) {
        text += ev.results[i][0]?.transcript || "";
      }
      if (text.trim()) upsertTurn(turnId, "user", text.trim(), { mode: "replace", live: true });
    };
    rec.onerror = () => undefined;
    voice.speechRec = rec;
    rec.start();
  } catch (e) {
    voice.speechRec = null;
  }
}

function stopInterimPreview() {
  if (!voice.speechRec) return;
  try { voice.speechRec.stop(); } catch (e) { /* ignore */ }
  voice.speechRec = null;
}

/** Start a Mistral Voxtral voice loop on the open paper. */
async function startMistral() {
  setPhase("connecting", "");
  if (typeof MediaRecorder === "undefined") {
    throw new Error("Voice recording isn't supported in this browser. Try Chrome, Edge, or Safari.");
  }
  await openMic();
  if (!voice.active) return;
  setPhase("listening", "");
  startVisualizer();
}

/** Stop any active Mistral TTS audio playback immediately (barge-in or end). */
function stopMistralPlayback() {
  if (voice.ttsAbort) {
    voice.ttsAbort.abort();
    voice.ttsAbort = null;
  }
  const audioEl = /** @type {HTMLAudioElement} */ ($("#v-audio"));
  if (audioEl) {
    audioEl.ontimeupdate = null;
    audioEl.pause();
    audioEl.removeAttribute("src");
  }
  if (voice.ttsUrl) {
    URL.revokeObjectURL(voice.ttsUrl);
    voice.ttsUrl = null;
  }
}

/** Start recording one spoken utterance for Mistral Voxtral STT. */
function beginMistralRecording() {
  if (!voice.micStream || voice.recorder || voice.muted) return;
  const mime = preferredAudioMime();
  const turnId = "user:mistral-" + ++voice.turnSeq;
  voice.activeMistralTurnId = turnId;
  try {
    const rec = mime
      ? new MediaRecorder(voice.micStream, { mimeType: mime })
      : new MediaRecorder(voice.micStream);
    voice.recChunks = [];
    voice.recStartedAt = Date.now();
    voice.lastSpeechAt = Date.now();
    voice.speechDetected = true;
    startInterimPreview(turnId);
    rec.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) voice.recChunks.push(ev.data);
    };
    rec.onstop = () => {
      stopInterimPreview();
      const chunks = voice.recChunks;
      voice.recChunks = [];
      const dur = Date.now() - voice.recStartedAt;
      const mimeType = rec.mimeType || mime || "audio/webm";
      voice.recorder = null;
      voice.speechDetected = false;
      if (!voice.active || !chunks.length || dur < VAD_MIN_SPEECH_MS) {
        voice.turns = voice.turns.filter((t) => t.id !== turnId);
        voice.activeMistralTurnId = null;
        if (voice.active && voice.phase === "recording") {
          setPhase(isAgentBusy() ? "working" : hasPendingAsk() ? "waiting" : "listening");
        } else {
          renderTranscript();
        }
        return;
      }
      void finishMistralUtterance(turnId, new Blob(chunks, { type: mimeType }), mimeType);
    };
    voice.recorder = rec;
    rec.start();
    setPhase("recording");
  } catch (err) {
    voice.activeMistralTurnId = null;
    setPhase("error", "Could not start recording: " + /** @type {Error} */ (err).message);
  }
}

/** Flush the active Mistral recording (silence detected or user pressed send). */
function flushMistralRecording() {
  if (voice.recorder && voice.recorder.state === "recording") {
    try { voice.recorder.stop(); } catch (e) { /* ignore */ }
  }
}

/** Client-side voice activity detection driving Mistral Voxtral recording + barge-in.
 *  @param {number} rms */
function handleMistralVad(rms) {
  if (!voice.active || voice.muted || voice.phase === "transcribing" || voice.phase === "connecting") {
    return;
  }
  const now = Date.now();
  if (voice.phase === "speaking") {
    if (rms >= VAD_BARGE_RMS) {
      stopMistralPlayback();
      beginMistralRecording();
    }
    return;
  }
  const startThreshold = vadStartThreshold();
  if (!voice.recorder) {
    if (rms >= startThreshold) beginMistralRecording();
    return;
  }
  if (rms >= startThreshold * 0.75) {
    voice.lastSpeechAt = now;
  }
  if (now - voice.lastSpeechAt >= VAD_SILENCE_MS || now - voice.recStartedAt >= VAD_MAX_UTTERANCE_MS) {
    flushMistralRecording();
  }
}

/** Match spoken hands-free permission answers ("allow", "always allow", "deny ...").
 *  @param {string} spoken @returns {{ decision: "allow" | "always" | "deny", message?: string } | null} */
export function parseSpokenPermission(spoken) {
  const norm = spoken.trim().toLowerCase().replace(/[.!?,]+$/g, "").trim();
  if (!norm) return null;
  if (/^(always allow|allow always|always approve|approve always|yes always|don't ask again|do not ask again)$/.test(norm)) {
    return { decision: "always" };
  }
  if (/^(allow|allow it|allow once|yes|yeah|yep|approve|approved|go ahead|ok|okay|sure)$/.test(norm)) {
    return { decision: "allow" };
  }
  const denyMatch = norm.match(/^(?:deny|decline|no|nope|reject|don't|do not)(?:\s+(.*))?$/);
  if (denyMatch) {
    const rest = (denyMatch[1] || "").trim();
    return { decision: "deny", ...(rest && rest !== "it" ? { message: rest } : {}) };
  }
  return null;
}

/** Transcribe a finished Mistral utterance and route it to permissions, interrupt, or the agent.
 *  @param {string} turnId @param {Blob} blob @param {string} mimeType */
async function finishMistralUtterance(turnId, blob, mimeType) {
  setPhase("transcribing");
  try {
    const audioBase64 = await blobToBase64(blob);
    const res = await api("POST", "/api/voice/mistral/transcribe", {
      audioBase64,
      mimeType,
      language: savedVoiceLanguage(),
    });
    if (!voice.active) return;
    const text = typeof res.text === "string" ? res.text.trim() : "";
    voice.activeMistralTurnId = null;
    if (!text) {
      voice.turns = voice.turns.filter((t) => t.id !== turnId);
      setPhase(isAgentBusy() ? "working" : hasPendingAsk() ? "waiting" : "listening");
      return;
    }
    upsertTurn(turnId, "user", text, { mode: "replace", live: false });

    const asks = (chat.last && chat.last.asks) || [];
    if (asks.length) {
      const parsed = parseSpokenPermission(text);
      if (parsed) {
        await answerAsk(asks[0].id, parsed);
        addStatusTurn(permissionStatusTurn(parsed.decision, asks[0].kind === "plan" ? "plan" : undefined));
        setPhase("working");
        return;
      }
    }
    if (isAgentBusy() && /^(stop|cancel|abort|never\s*mind)[.!?]*$/i.test(text)) {
      await interrupt();
      addStatusTurn("Stopped " + currentAgentLabel());
      setPhase("listening");
      return;
    }
    setPhase("working");
    await chatSay(text, { viaVoice: true });
  } catch (err) {
    voice.activeMistralTurnId = null;
    voice.turns = voice.turns.filter((t) => t.id !== turnId);
    if (!voice.active) return;
    setPhase("error", /** @type {Error} */ (err).message);
  }
}

/** Speak text using Mistral Voxtral TTS and light up words as audio plays. @param {string} text */
async function speakWithMistral(text) {
  if (!voice.active || !text.trim()) return;
  stopMistralPlayback();
  const ac = new AbortController();
  voice.ttsAbort = ac;
  const turnId = "model:mistral-" + ++voice.turnSeq;
  const turn = upsertTurn(turnId, "model", text, { mode: "replace", live: true });
  turn.spokenChars = 0;
  setPhase("speaking");
  try {
    const r = await api("POST", "/api/voice/mistral/speak", {
      text: text.slice(0, MAX_SPOKEN_FORWARD),
      voiceId: savedVoiceName("mistral"),
    });
    if (!voice.active || ac.signal.aborted) return;
    const raw = atob(r.audioBase64);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    const url = URL.createObjectURL(new Blob([bytes], { type: r.mimeType || "audio/mpeg" }));
    voice.ttsUrl = url;
    const audioEl = /** @type {HTMLAudioElement} */ ($("#v-audio"));
    audioEl.srcObject = null;
    audioEl.src = url;
    audioEl.playbackRate = savedVoiceRate();
    audioEl.muted = voice.speakerMuted;
    audioEl.ontimeupdate = () => {
      if (!audioEl.duration || !isFinite(audioEl.duration)) return;
      const frac = Math.min(1, audioEl.currentTime / audioEl.duration);
      turn.spokenChars = Math.round(turn.text.length * frac);
      renderTranscript();
    };
    audioEl.onended = () => {
      audioEl.ontimeupdate = null;
      turn.spokenChars = turn.text.length;
      turn.live = false;
      if (voice.ttsUrl === url) {
        URL.revokeObjectURL(url);
        voice.ttsUrl = null;
      }
      if (voice.active && voice.phase === "speaking") {
        setPhase(isAgentBusy() ? "working" : hasPendingAsk() ? "waiting" : "listening");
      } else {
        renderTranscript();
      }
    };
    audioEl.onerror = () => {
      audioEl.ontimeupdate = null;
      turn.spokenChars = turn.text.length;
      turn.live = false;
      if (voice.active && voice.phase === "speaking") setPhase("listening");
    };
    await audioEl.play();
  } catch (err) {
    turn.spokenChars = turn.text.length;
    turn.live = false;
    if (!voice.active || ac.signal.aborted) return;
    flash("Voice playback failed: " + /** @type {Error} */ (err).message, 6000);
    setPhase(isAgentBusy() ? "working" : hasPendingAsk() ? "waiting" : "listening");
  }
}

// ---- working agent <-> voice bridge
function isAgentBusy() {
  const s = chat.last && chat.last.status;
  return s === "working" || s === "starting";
}

function hasPendingAsk() {
  return Boolean(chat.last && chat.last.asks && chat.last.asks.length);
}

/** @type {Record<string, string>} */
const VOICE_ASK_VERB = {
  Bash: "run a check",
  Edit: "edit",
  MultiEdit: "edit",
  edit_file: "edit",
  Write: "update",
  write_file: "update",
  NotebookEdit: "edit",
  Read: "read",
  read_file: "read",
  delete_file: "delete",
  Glob: "list files",
  list_files: "list files",
  Grep: "search your paper",
  search_files: "search your paper",
  WebFetch: "check a web page",
  WebSearch: "search the web",
  add_asset: "add a figure or file",
  compile: "update the PDF",
  commit: "save a version",
  push: "upload to Overleaf",
  discard: "discard uncommitted changes",
  revert: "undo a version",
  reset_to_remote: "restore the Overleaf version",
  project_sync: "sync with Overleaf",
  add_citation: "add a citation",
  shelve: "set changes aside",
  unshelve: "restore set-aside changes",
  set_rewrite_mode: "change editing style",
  set_compile_defaults: "change PDF build settings",
  register_project: "add a paper",
  unregister_project: "remove a paper",
};

/** @param {any} ask */
function spokenPermissionPhrase(ask) {
  const tool = typeof ask.tool === "string" ? ask.tool : "";
  const verb = tool && Object.hasOwn(VOICE_ASK_VERB, tool) ? VOICE_ASK_VERB[tool] : "make a change";
  const inp = ask.input || {};
  const target = inp.path || inp.file_path;
  if (verb === "edit" || verb === "update" || verb === "read" || verb === "delete") {
    if (typeof target === "string" && target.trim()) {
      const base = target.trim().split(/[\\/]/).pop() || target.trim();
      return verb + " " + base;
    }
    return verb + " a file";
  }
  return verb;
}

/** @param {string} decision @param {string} [mode] @param {Record<string, string>} [answers] */
function permissionStatusTurn(decision, mode, answers) {
  if (answers) return "Answered question";
  if (mode) return decision === "allow" ? "Plan approved — applying edits" : "Requested plan changes";
  if (decision === "always") return "Approved (won't ask again)";
  if (decision === "allow") return "Approved";
  return "Declined";
}

/** Describe a pending permission/question card concisely for voice output. @param {any} ask */
function describeAskForVoice(ask) {
  const who = currentAgentLabel();
  if (ask.kind === "question") {
    const q = ask.input && Array.isArray(ask.input.questions) && ask.input.questions[0];
    return who + " has a question: " + (q && q.question ? q.question : "needs your input.");
  }
  if (ask.kind === "plan") {
    return who + " has shared a plan. Say approve, or tell me what to change.";
  }
  return who + " wants to " + spokenPermissionPhrase(ask) + ". Say approve, always approve, or decline.";
}

/** Forward a completed working-agent reply to the active voice provider. @param {string} text */
function deliverAgentReply(text) {
  const trimmed = text.trim();
  if (!trimmed || !voice.active) return;
  const clipped =
    trimmed.length > MAX_SPOKEN_FORWARD ? trimmed.slice(0, MAX_SPOKEN_FORWARD - 1) + "…" : trimmed;
  if (voice.provider === "gemini") {
    sealLiveTurns("model");
    sendLiveEvent({
      event_type: "input",
      content: [
        {
          type: "text",
          text: "[Working agent reply from " + currentAgentLabel() + "]\n" + clipped,
        },
      ],
      mode: "queue",
    });
  } else {
    void speakWithMistral(clipped);
  }
}

/** Called by `chat.js` after every `/api/chat` poll.
 *  @param {string} paper @param {any} snapshot @param {any[]} newItems @param {boolean} isFirst */
export function onChatPoll(paper, snapshot, newItems, isFirst) {
  if (!voice.active || paper !== voice.paper) return;
  if (isFirst) {
    voice.lastAgentStatus = snapshot.status || "off";
    return;
  }

  for (const it of newItems || []) {
    if (it && it.k === "text" && typeof it.text === "string" && it.text.trim()) {
      voice.pendingReplyTexts.push(it.text.trim());
    }
  }

  const asks = snapshot.asks || [];
  if (asks.length && asks[0].id !== voice.announcedAskId) {
    voice.announcedAskId = asks[0].id;
    const summary = describeAskForVoice(asks[0]);
    if (voice.provider === "gemini") {
      sendLiveEvent({
        event_type: "input",
        content: [{ type: "text", text: "[Permission needed] " + summary }],
        mode: "immediate",
      });
    } else {
      void speakWithMistral(summary);
    }
    setPhase("waiting", "Say approve, or tell me what to change.");
  } else if (!asks.length) {
    voice.announcedAskId = "";
    if (voice.hint === "Say approve, or tell me what to change.") voice.hint = "";
  }

  const busy = snapshot.status === "working" || snapshot.status === "starting";
  if (busy) {
    if (voice.phase === "listening" || voice.phase === "thinking") setPhase("working");
  } else {
    if (voice.pendingReplyTexts.length) {
      const combined = voice.pendingReplyTexts.join("\n\n");
      voice.pendingReplyTexts = [];
      deliverAgentReply(combined);
    }
    if (voice.phase === "working") {
      setPhase(asks.length ? "waiting" : "listening");
    }
  }
  voice.lastAgentStatus = snapshot.status || "off";
}

/** Called by `chat.js` when switching to a different paper. @param {string | null} paper */
export function onPaperChange(paper) {
  if (voice.active && paper !== voice.paper) {
    void stopVoice();
  }
}

// ---- lifecycle controls
/** Start voice mode with the chosen (or default) provider. @param {VoiceProvider} [requested] */
export async function startVoice(requested) {
  if (voice.starting) return;
  if (!chat.paper) {
    flash("Open a paper before starting voice chat.", 4000);
    return;
  }
  if (voice.active) await stopVoice();

  const prov = requested || resolveVoiceProvider();
  voice.provider = prov;
  voice.paper = chat.paper;
  voice.active = true;
  voice.pttHeld = false;
  voice.muted = savedPushToTalk();
  voice.speakerMuted = false;
  voice.collapsed = false;
  voice.pendingReplyTexts = [];
  voice.turns = [];
  voice.activeMistralTurnId = null;
  voice.hint = "";
  voice.announcedAskId = (chat.last && chat.last.asks && chat.last.asks[0]?.id) || "";

  const info = voiceProviders()[prov];
  if (info && !info.ok) {
    setPhase("error", info.error || providerLabel(prov) + " is not configured.");
    return;
  }

  voice.starting = true;
  startCallTimer();
  renderVoice();
  try {
    if (prov === "gemini") await startGemini();
    else await startMistral();
  } catch (err) {
    if (voice.active) {
      stopCallTimer();
      cleanupMedia();
      setPhase("error", /** @type {Error} */ (err).message);
    }
  } finally {
    voice.starting = false;
  }
}

function cleanupMedia() {
  stopVisualizer();
  stopInterimPreview();
  stopGeminiUserCaptions();
  stopMistralPlayback();
  if (voice.recorder && voice.recorder.state !== "inactive") {
    try { voice.recorder.stop(); } catch (e) { /* ignore */ }
  }
  voice.recorder = null;
  voice.recChunks = [];
  if (voice.dc) {
    try { voice.dc.close(); } catch (e) { /* ignore */ }
    voice.dc = null;
  }
  if (voice.pc) {
    try { voice.pc.close(); } catch (e) { /* ignore */ }
    voice.pc = null;
  }
  if (voice.micStream) {
    for (const t of voice.micStream.getTracks()) t.stop();
    voice.micStream = null;
  }
  if (voice.remoteAudioSource) {
    try { voice.remoteAudioSource.disconnect(); } catch (e) { /* ignore */ }
    voice.remoteAudioSource = null;
  }
  if (voice.audioCtx) {
    void voice.audioCtx.close().catch(() => undefined);
    voice.audioCtx = null;
  }
  voice.micAnalyser = null;
  voice.outAnalyser = null;
  const audioEl = /** @type {HTMLAudioElement | null} */ ($("#v-audio"));
  if (audioEl) {
    audioEl.pause();
    audioEl.srcObject = null;
    audioEl.removeAttribute("src");
  }
}

/** Stop voice mode cleanly and release microphone and network resources. */
export async function stopVoice() {
  const sid = voice.sessionId;
  voice.sessionId = null;
  if (voice.provider === "gemini" && voice.dc && voice.dc.readyState === "open") {
    sendLiveEvent({ event_type: "interaction.complete" });
  }
  voice.active = false;
  voice.reconnecting = false;
  voice.pttHeld = false;
  voice.muted = false;
  voice.speakerMuted = false;
  voice.collapsed = false;
  voice.phase = "off";
  voice.hint = "";
  voice.pendingReplyTexts = [];
  voice.turns = [];
  stopCallTimer();
  closeVoicePop();
  cleanupMedia();
  renderVoice();
  if (sid) {
    void api("POST", "/api/voice/close", { sessionId: sid }).catch(() => undefined);
  }
}

/** Apply microphone mute state to the live stream, captions, and active recorder. @param {boolean} muted */
function setMicMuted(muted) {
  voice.muted = muted;
  if (voice.micStream) {
    for (const t of voice.micStream.getAudioTracks()) t.enabled = !muted;
  }
  if (voice.provider === "gemini") {
    if (muted) stopGeminiUserCaptions();
    else startGeminiUserCaptions();
  }
  if (muted && voice.provider === "mistral") flushMistralRecording();
  renderVoice();
}

function toggleMute() {
  if (!voice.active) return;
  voice.pttHeld = false;
  setMicMuted(!voice.muted);
}

/** True when keyboard focus is inside a text entry control or CodeMirror editor. @param {EventTarget | null} target */
function isTypingTarget(target) {
  if (!(target instanceof Element)) return false;
  return Boolean(
    target.closest("input, textarea, select, [contenteditable='true'], [contenteditable=''], .cm-editor"),
  );
}

function toggleSpeaker() {
  if (!voice.active) return;
  voice.speakerMuted = !voice.speakerMuted;
  const audioEl = /** @type {HTMLAudioElement | null} */ ($("#v-audio"));
  if (audioEl) audioEl.muted = voice.speakerMuted;
  renderVoice();
}

function toggleCollapse() {
  if (!voice.active) return;
  voice.collapsed = !voice.collapsed;
  renderVoice();
}

async function interruptVoice() {
  if (!voice.active) return;
  if (voice.provider === "mistral" && voice.phase === "recording") {
    flushMistralRecording();
    return;
  }
  if (voice.provider === "mistral" && voice.phase === "speaking") {
    stopMistralPlayback();
    setPhase(isAgentBusy() ? "working" : hasPendingAsk() ? "waiting" : "listening");
    return;
  }
  if (voice.provider === "gemini" && voice.phase === "speaking") {
    sendLiveEvent({
      event_type: "input",
      content: [{ type: "text", text: "Stop." }],
      mode: "immediate",
    });
    setPhase("listening");
  }
  if (isAgentBusy()) {
    await interrupt();
    setPhase("listening");
  }
}

// ---- provider & voice selector menu
function closeVoicePop() {
  const pop = $("#v-pop");
  if (!pop) return;
  menuClose(pop);
  voice.popOpen = false;
  $("#v-prov")?.setAttribute("aria-expanded", "false");
}

function openVoicePop() {
  const pop = $("#v-pop");
  const trigger = $("#v-prov");
  if (!pop || !trigger) return;
  if (voice.popOpen) {
    closeVoicePop();
    return;
  }
  pop.setAttribute("role", "dialog");
  pop.setAttribute("aria-label", "Voice settings");
  const providers = voiceProviders();
  /** @type {any[]} */
  const kids = [h("div", { class: "ph v-pop-head" }, "Voice service")];
  const providerGroup = h("div", { role: "radiogroup", "aria-label": "Voice service" });
  for (const id of /** @type {VoiceProvider[]} */ (["gemini", "mistral"])) {
    const info = providers[id];
    const ok = info ? info.ok : false;
    const desc = ok
      ? id === "gemini"
        ? "Real-time conversation"
        : "Reads replies aloud"
      : (info && info.error) || "Not configured";
    providerGroup.append(
      h(
        "button",
        {
          type: "button",
          class: "row",
          role: "radio",
          "aria-checked": String(voice.provider === id),
          onclick: (/** @type {Event} */ e) => {
            e.stopPropagation();
            closeVoicePop();
            sideStore("voice-provider", id);
            void startVoice(id);
          },
        },
        h("span", { class: "what" }, providerLabel(id), h("span", { class: "d v-pop-note" }, desc)),
        h("span", { class: "ck" }, voice.provider === id ? "✓" : ""),
      ),
    );
  }
  kids.push(providerGroup);

  const curInfo = providers[voice.provider];
  const voices = (curInfo && Array.isArray(curInfo.voices) && curInfo.voices) || [];
  if (voices.length) {
    const curVoice = savedVoiceName(voice.provider);
    kids.push(h("hr", { class: "v-pop-sep" }), h("div", { class: "ph v-pop-head" }, "Voice"));
    const voiceGroup = h("div", { role: "radiogroup", "aria-label": "Voice" });
    for (const v of voices) {
      voiceGroup.append(
        h(
          "button",
          {
            type: "button",
            class: "row",
            role: "radio",
            "aria-checked": String(curVoice === v.id),
            onclick: (/** @type {Event} */ e) => {
              e.stopPropagation();
              closeVoicePop();
              sideStore("voice-name-" + voice.provider, v.id);
              if (voice.active && voice.provider === "gemini") void startVoice("gemini");
              else flash("Voice: " + v.label, 2500);
            },
          },
          h("span", { class: "what" }, v.label),
          h("span", { class: "ck" }, curVoice === v.id ? "✓" : ""),
        ),
      );
    }
    kids.push(voiceGroup);
  }

  const curLang = savedVoiceLanguage();
  kids.push(h("hr", { class: "v-pop-sep" }), h("div", { class: "ph v-pop-head" }, "Language"));
  const langGroup = h("div", { role: "radiogroup", "aria-label": "Language" });
  for (const lang of VOICE_LANGUAGES) {
    langGroup.append(
      h(
        "button",
        {
          type: "button",
          class: "row",
          role: "radio",
          "aria-checked": String(curLang === lang.id),
          onclick: (/** @type {Event} */ e) => {
            e.stopPropagation();
            closeVoicePop();
            sideStore("voice-language", lang.id);
            if (voice.active && voice.provider === "gemini") void startVoice("gemini");
            else flash("Language: " + lang.label, 2500);
          },
        },
        h("span", { class: "what" }, lang.label),
        h("span", { class: "ck" }, curLang === lang.id ? "✓" : ""),
      ),
    );
  }
  kids.push(langGroup);

  const curRate = savedVoiceRate();
  kids.push(h("hr", { class: "v-pop-sep" }), h("div", { class: "ph v-pop-head" }, "Playback speed"));
  const rateGroup = h("div", { role: "radiogroup", "aria-label": "Playback speed" });
  for (const rate of [0.8, 1, 1.25, 1.5]) {
    const label = rate === 1 ? "1× (Normal)" : rate + "×";
    rateGroup.append(
      h(
        "button",
        {
          type: "button",
          class: "row",
          role: "radio",
          "aria-checked": String(curRate === rate),
          onclick: (/** @type {Event} */ e) => {
            e.stopPropagation();
            closeVoicePop();
            sideStore("voice-rate", String(rate));
            const audioEl = /** @type {HTMLAudioElement | null} */ ($("#v-audio"));
            if (audioEl && voice.provider === "mistral") audioEl.playbackRate = rate;
            flash("Playback speed: " + rate + "×", 2500);
          },
        },
        h("span", { class: "what" }, label),
        h("span", { class: "ck" }, curRate === rate ? "✓" : ""),
      ),
    );
  }
  kids.push(rateGroup);

  const curPtt = savedPushToTalk();
  const curSens = savedVadSensitivity();
  kids.push(
    h("hr", { class: "v-pop-sep" }),
    h("div", { class: "ph v-pop-head" }, "Input"),
    h(
      "div",
      { class: "seg v-seg-row", role: "group", "aria-label": "Input mode" },
      h(
        "button",
        {
          type: "button",
          class: curPtt ? "" : "on",
          "aria-pressed": String(!curPtt),
          onclick: (/** @type {Event} */ e) => {
            e.stopPropagation();
            sideStore("voice-ptt", false);
            voice.pttHeld = false;
            if (voice.active) setMicMuted(false);
            closeVoicePop();
            flash("Input mode: Hands-free", 2500);
          },
        },
        "Hands-free",
      ),
      h(
        "button",
        {
          type: "button",
          class: curPtt ? "on" : "",
          "aria-pressed": String(curPtt),
          onclick: (/** @type {Event} */ e) => {
            e.stopPropagation();
            sideStore("voice-ptt", true);
            voice.pttHeld = false;
            if (voice.active) setMicMuted(true);
            closeVoicePop();
            flash("Input mode: Push-to-talk (hold Space)", 2500);
          },
        },
        "Push-to-talk",
      ),
    ),
    h("div", { class: "ph v-pop-head" }, "Mic sensitivity"),
    h(
      "div",
      { class: "seg v-seg-row", role: "group", "aria-label": "Mic sensitivity" },
      ...VAD_SENSITIVITIES.map((s) =>
        h(
          "button",
          {
            type: "button",
            class: curSens === s.id ? "on" : "",
            "aria-pressed": String(curSens === s.id),
            onclick: (/** @type {Event} */ e) => {
              e.stopPropagation();
              sideStore("voice-vad-sens", s.id);
              closeVoicePop();
              flash("Mic sensitivity: " + s.label, 2500);
            },
          },
          s.label,
        ),
      ),
    ),
  );

  pop.replaceChildren(...kids);
  if (!ANCHORED) {
    const r = trigger.getBoundingClientRect();
    pop.style.bottom = window.innerHeight - r.top + 6 + "px";
    pop.style.right = window.innerWidth - r.right + "px";
  }
  menuOpen(pop, trigger, "--v-prov");
  voice.popOpen = true;
  trigger.setAttribute("aria-expanded", "true");
  focusFirstMenuItem(pop, "button:not([disabled]):not([hidden])");
}

/** Keep roving `tabIndex` in sync for `.v-controls` buttons when `#v-stop.hidden` flips. */
function syncVoiceToolbarTabIndex() {
  const bar = $("#c-voice .v-controls");
  if (!bar || "focusGroup" in HTMLElement.prototype) return;
  const all = /** @type {HTMLButtonElement[]} */ ([...bar.querySelectorAll("button")]);
  const visible = all.filter((b) => !b.hidden);
  all.forEach((b) => { if (b.hidden) b.tabIndex = -1; });
  if (!visible.length) return;
  const focused = /** @type {HTMLButtonElement | null} */ (document.activeElement);
  if (focused && visible.includes(focused)) {
    visible.forEach((b) => { b.tabIndex = b === focused ? 0 : -1; });
    return;
  }
  let keep = visible.find((b) => b.tabIndex === 0) || visible[0];
  visible.forEach((b) => { b.tabIndex = b === keep ? 0 : -1; });
}

/** Roving-tabindex fallback for `.v-controls` toolbar only when native `focusgroup` is absent. */
function wireToolbarFallback() {
  const bar = $("#c-voice .v-controls");
  if (!bar || "focusGroup" in HTMLElement.prototype) return;
  const visibleButtons = () =>
    /** @type {HTMLButtonElement[]} */ ([...bar.querySelectorAll("button")]).filter((b) => !b.hidden);
  syncVoiceToolbarTabIndex();
  bar.addEventListener("focusin", (/** @type {FocusEvent} */ ev) => {
    const items = visibleButtons();
    const target = /** @type {HTMLButtonElement} */ (ev.target);
    if (items.includes(target)) items.forEach((b) => { b.tabIndex = b === target ? 0 : -1; });
  });
  bar.addEventListener("keydown", (/** @type {KeyboardEvent} */ ev) => {
    const items = visibleButtons();
    if (!items.length) return;
    const at = items.indexOf(/** @type {HTMLButtonElement} */ (document.activeElement));
    if (at < 0) return;
    const rtl = getComputedStyle(bar).direction === "rtl";
    let next = -1;
    if (ev.key === "ArrowRight") next = (at + (rtl ? -1 : 1) + items.length) % items.length;
    else if (ev.key === "ArrowLeft") next = (at + (rtl ? 1 : -1) + items.length) % items.length;
    else if (ev.key === "Home") next = 0;
    else if (ev.key === "End") next = items.length - 1;
    if (next >= 0) {
      ev.preventDefault();
      items[next].focus();
    }
  });
}

export function wireVoice() {
  const btn = $("#c-voice-btn");
  if (!btn) return;
  btn.onclick = () => {
    if (voice.active) void stopVoice();
    else void startVoice();
  };
  $("#v-mute").onclick = toggleMute;
  const spkBtn = $("#v-spk");
  if (spkBtn) spkBtn.onclick = toggleSpeaker;
  const colBtn = $("#v-collapse");
  if (colBtn) colBtn.onclick = toggleCollapse;
  $("#v-stop").onclick = () => { void interruptVoice(); };
  $("#v-end").onclick = () => { void stopVoice(); };
  const hintKeys = $("#v-hint-keys");
  if (hintKeys) hintKeys.onclick = () => openApiKeys();
  $("#v-prov").onclick = (/** @type {MouseEvent} */ e) => {
    e.stopPropagation();
    openVoicePop();
  };
  const vPop = $("#v-pop");
  if (vPop) {
    vPop.setAttribute("role", "dialog");
    vPop.setAttribute("aria-label", "Voice settings");
    menuInit(vPop, () => {
      voice.popOpen = false;
      $("#v-prov")?.setAttribute("aria-expanded", "false");
    });
    vPop.addEventListener("keydown", menuKeys(vPop, {
      selector: "button:not([disabled]):not([hidden])",
      onClose: () => {
        closeVoicePop();
        $("#v-prov")?.focus();
      },
      loop: true,
    }));
  }
  $("#c-voice").addEventListener("keydown", (/** @type {KeyboardEvent} */ e) => {
    if (e.key === "Escape" && !voice.popOpen && voice.active) {
      e.preventDefault();
      void stopVoice();
      btn.focus();
    }
  });
  document.addEventListener("keydown", (/** @type {KeyboardEvent} */ e) => {
    if (e.altKey && (e.key === "v" || e.key === "V")) {
      e.preventDefault();
      if (voice.active) void stopVoice();
      else void startVoice();
      return;
    }
    if (
      voice.active &&
      savedPushToTalk() &&
      !voice.popOpen &&
      (e.code === "Space" || e.key === " ") &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      !isTypingTarget(e.target)
    ) {
      e.preventDefault();
      if (e.repeat || voice.pttHeld) return;
      voice.pttHeld = true;
      setMicMuted(false);
    }
  });
  document.addEventListener("keyup", (/** @type {KeyboardEvent} */ e) => {
    if (!voice.pttHeld) return;
    if (e.code === "Space" || e.key === " ") {
      e.preventDefault();
      voice.pttHeld = false;
      if (voice.active && savedPushToTalk()) setMicMuted(true);
    }
  });
  window.addEventListener("blur", () => {
    if (!voice.pttHeld) return;
    voice.pttHeld = false;
    if (voice.active && savedPushToTalk()) setMicMuted(true);
  });
  wireToolbarFallback();
  window.addEventListener("beforeunload", () => {
    if (!voice.active) return;
    const sid = voice.sessionId;
    cleanupMedia();
    if (sid) {
      try {
        fetch("/api/voice/close", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-WLM-Token": TOKEN,
          },
          body: JSON.stringify({ sessionId: sid }),
          keepalive: true,
        });
      } catch (e) { /* unloading */ }
    }
  });
  renderVoice();
}
