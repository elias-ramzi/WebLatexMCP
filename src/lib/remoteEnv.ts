/**
 * Explicit environment allowlist for daemon-owned remote chat agent subprocesses.
 * Keeps minimal runtime variables and provider home/config directories so local agent CLIs can
 * authenticate using the operator's host login, while stripping WebLatexMCP, git, and daemon
 * secrets so a remote phone never hands ambient credentials to an agent subprocess.
 */

const EXACT_ALLOWED = new Set([
  'HOME',
  'PATH',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'TERM',
  'COLORTERM',
  'TZ',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'XDG_RUNTIME_DIR',
  'APPDATA',
  'LOCALAPPDATA',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  // Provider auth/config directories and non-WebLatexMCP runtime knobs.
  'ANTHROPIC_CONFIG_DIR',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'MISTRAL_HOME',
  'VIBE_HOME',
  'GEMINI_HOME',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
]);

const PREFIX_ALLOWED = ['LC_'];

const BLOCKED_PREFIXES = [
  'WEB_LATEX_MCP_',
  'WLM_',
  'OVERLEAF_',
  'GITLAB_',
  'GITHUB_',
  'GIT_',
  'SSH_',
  'AWS_',
  'GCP_',
];

const BLOCKED_EXACT = new Set([
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GITLAB_TOKEN',
  'HF_TOKEN',
  'NPM_TOKEN',
  'NODE_AUTH_TOKEN',
]);

/** Build a scrubbed environment for daemon-owned remote agent subprocesses. */
export function buildRemoteAgentEnv(hostEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(hostEnv)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (BLOCKED_EXACT.has(upper)) continue;
    if (BLOCKED_PREFIXES.some((prefix) => upper.startsWith(prefix))) continue;
    if (EXACT_ALLOWED.has(upper) || PREFIX_ALLOWED.some((prefix) => upper.startsWith(prefix))) {
      out[key] = value;
    }
  }
  return out;
}
