import { parseSessionId } from '../config.js';
import { projectIdProblem, quoteId } from '../lib/projectId.js';
import { outputSchemaMode, type OutputSchemaMode } from '../lib/outputSchemaCompat.js';
import { DAEMON_WIDE_ENV, differingEnv } from '../lib/daemonWideEnv.js';
import { parseApprovalsMode, type ApprovalsMode } from '../lib/approvals.js';

/**
 * The per-connection settings a client (in practice the stdio proxy, milestone 5) sends on
 * `initialize` (docs/design/shared-server.md §7.1, §7.2). Everything else is the daemon's own.
 * A header that does not parse refuses the `initialize` with the reason — never a silent default.
 */
export const HEADER_SESSION = 'x-web-latex-mcp-session';
export const HEADER_DEFAULT_PROJECT = 'x-web-latex-mcp-default-project';
export const HEADER_CREDENTIALS = 'x-web-latex-mcp-credentials';
export const HEADER_NO_OUTPUT_SCHEMA = 'x-web-latex-mcp-no-output-schema';
/** JSON: daemon-wide variable name → SHA-256 of the client's value (`clientEnvHashes`). */
export const HEADER_CLIENT_ENV = 'x-web-latex-mcp-client-env';
/** `1`: the client runs a newer build; the daemon stops once its last session closes (§9.2). */
export const HEADER_REPLACE_WHEN_IDLE = 'x-web-latex-mcp-replace-when-idle';
/** The client's `WEB_LATEX_MCP_APPROVALS` (`src/lib/approvals.ts`): per session, like the next. */
export const HEADER_APPROVALS = 'x-web-latex-mcp-approvals';
/**
 * The session this connection accompanies, in place of {@link HEADER_SESSION}: its writes are
 * recorded as that session's (`SessionOptions.companion`). The web UI's editor sends it.
 */
export const HEADER_COMPANION_OF = 'x-web-latex-mcp-companion-of';
/**
 * `1`: this connection reconnects by itself and minds no restart, so it does not hold off the
 * replacement of the daemon by a newer build. The web UI's own connections, always open while it
 * runs, would otherwise keep an old build running for as long as it does.
 */
export const HEADER_YIELDS = 'x-web-latex-mcp-yields';
/**
 * The proxy's connection id: random, one per proxy process, sent on every request. Protocol
 * revision 2026-07-28 has no `Mcp-Session-Id` (every request stands alone), so this is what ties
 * a 2026 client's requests to one session scope on the daemon (#288). A 2025 session is keyed by
 * its `Mcp-Session-Id` and ignores it.
 */
export const HEADER_CONNECTION = 'x-web-latex-mcp-connection';
/**
 * The paired device a remote listener authenticated, attached by that listener after stripping any
 * client-supplied value. The daemon checks this principal against every remote session it serves;
 * it is not a credential and normal stdio proxies never emit it.
 */
export const HEADER_DEVICE = 'x-web-latex-mcp-device';

/** What a connection id must look like: what the proxy sends (a UUID), and nothing it would not. */
const CONNECTION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/**
 * The connection id a request names, `undefined` when it names none, refused when it names one
 * twice or one the proxy would never send.
 */
export function connectionIdOf(
  headers: Record<string, string | string[] | undefined>,
): string | undefined {
  const id = one(headers, HEADER_CONNECTION);
  if (id === undefined) return undefined;
  if (!CONNECTION_ID.test(id)) {
    throw new SessionHeaderError(`${HEADER_CONNECTION} is not a connection id.`);
  }
  return id;
}

/** The device principal a trusted remote listener attached, with duplicates refused. */
export function deviceIdOf(
  headers: Record<string, string | string[] | undefined>,
): string | undefined {
  const id = one(headers, HEADER_DEVICE);
  if (id === undefined) return undefined;
  if (!/^[0-9a-f]{12}$/.test(id)) {
    throw new SessionHeaderError(`${HEADER_DEVICE} is not a paired-device id.`);
  }
  return id;
}

/** Bounds on the credential overlay: a handful of variables, each a token. */
export const MAX_CREDENTIALS = 32;
export const MAX_CREDENTIAL_CHARS = 4096;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

export interface SessionSettings {
  /** The id the client asked for; the daemon may suffix it (`uniqueSessionId`). Absent → random. */
  requestedSessionId?: string;
  defaultProject?: string;
  /** Null-prototype: the names are the client's. */
  credentialOverlay?: Record<string, string>;
  outputSchema: OutputSchemaMode;
  /** Daemon-wide variables the client's env set differently from the daemon's, by name. */
  ignoredEnv: string[];
  /** The client runs a newer build and asks the daemon to stop once nobody uses it. */
  replaceWhenIdle?: boolean;
  /** How this session approves a guarded change; absent → the daemon's own setting. */
  approvals?: ApprovalsMode;
  /** `requestedSessionId` is a session to accompany, not to be ({@link HEADER_COMPANION_OF}). */
  companion?: boolean;
  /** Does not hold off a newer build ({@link HEADER_YIELDS}). */
  yields?: boolean;
}

export class SessionHeaderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SessionHeaderError';
  }
}

type Headers = Record<string, string | string[] | undefined>;

function one(headers: Headers, name: string): string | undefined {
  const v = headers[name];
  if (Array.isArray(v)) {
    if (v.length > 1) throw new SessionHeaderError(`Header ${name} was sent more than once.`);
    return v[0];
  }
  return v;
}

/**
 * Parse the per-connection headers of an `initialize` request. `daemonEnv` supplies the
 * output-schema mode when the client sends none.
 */
export function parseSessionHeaders(
  headers: Headers,
  daemonEnv: NodeJS.ProcessEnv,
): SessionSettings {
  const settings: SessionSettings = {
    outputSchema: outputSchemaMode(daemonEnv),
    ignoredEnv: [],
  };

  const companionOf = one(headers, HEADER_COMPANION_OF);
  const named = one(headers, HEADER_SESSION);
  if (companionOf !== undefined && named !== undefined) {
    throw new SessionHeaderError(
      `${HEADER_COMPANION_OF} and ${HEADER_SESSION} were both sent: a connection is a session or ` +
        'accompanies one.',
    );
  }
  const session = companionOf ?? named;
  if (session !== undefined) {
    // The proxy sends its own WEB_LATEX_MCP_SESSION, judged by the same rules as in stdio — but
    // here a value it would have to rewrite is refused: the client named a session and must get
    // that one or an error, not a silently different directory.
    let parsed: string;
    try {
      parsed = parseSessionId(session);
    } catch (err) {
      throw new SessionHeaderError((err as Error).message);
    }
    if (!session.trim() || parsed !== session) {
      throw new SessionHeaderError(
        `Session id ${quoteId(session)} is not usable; use letters, digits, ".", "_" or "-" ` +
          '(at most 64).',
      );
    }
    settings.requestedSessionId = session;
    if (companionOf !== undefined) settings.companion = true;
  }
  if (one(headers, HEADER_YIELDS) === '1') settings.yields = true;

  const project = one(headers, HEADER_DEFAULT_PROJECT);
  if (project !== undefined && project.trim() !== '') {
    const problem = projectIdProblem(project);
    if (problem) {
      throw new SessionHeaderError(`Default project ${quoteId(project)} is not usable: ${problem}`);
    }
    settings.defaultProject = project;
  }

  const credentials = one(headers, HEADER_CREDENTIALS);
  if (credentials !== undefined) settings.credentialOverlay = parseCredentials(credentials);

  const noOutputSchema = one(headers, HEADER_NO_OUTPUT_SCHEMA);
  if (noOutputSchema !== undefined && noOutputSchema.trim() !== '') {
    settings.outputSchema = outputSchemaMode({ WEB_LATEX_MCP_NO_OUTPUT_SCHEMA: noOutputSchema });
  }

  const clientEnv = one(headers, HEADER_CLIENT_ENV);
  if (clientEnv !== undefined) {
    settings.ignoredEnv = differingEnv(parseClientEnv(clientEnv), daemonEnv);
  }

  settings.replaceWhenIdle = one(headers, HEADER_REPLACE_WHEN_IDLE) === '1';

  const approvals = one(headers, HEADER_APPROVALS);
  if (approvals !== undefined && approvals.trim() !== '') {
    // An unknown value reads as `ask`, as the variable does in-process: the safe direction.
    settings.approvals = parseApprovalsMode(approvals).mode;
  }
  return settings;
}

/** The client-env header: names of daemon-wide settings, each with a hex SHA-256. */
function parseClientEnv(raw: string): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new SessionHeaderError(`${HEADER_CLIENT_ENV} is not JSON.`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new SessionHeaderError(`${HEADER_CLIENT_ENV} must be a JSON object.`);
  }
  const out = Object.create(null) as Record<string, string>;
  for (const [name, hash] of Object.entries(parsed as Record<string, unknown>)) {
    // A name this daemon does not treat as daemon-wide is no business of this header: dropped.
    if (!DAEMON_WIDE_ENV.includes(name)) continue;
    if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) {
      throw new SessionHeaderError(
        `${HEADER_CLIENT_ENV}: ${name} must map to a SHA-256 hex digest.`,
      );
    }
    out[name] = hash;
  }
  return out;
}

/** The credential header: a JSON object of variable name → value. Never echoes a value. */
function parseCredentials(raw: string): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new SessionHeaderError(`${HEADER_CREDENTIALS} is not JSON.`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new SessionHeaderError(`${HEADER_CREDENTIALS} must be a JSON object.`);
  }
  const entries = Object.entries(parsed as Record<string, unknown>);
  if (entries.length > MAX_CREDENTIALS) {
    throw new SessionHeaderError(
      `${HEADER_CREDENTIALS} carries ${entries.length} variables; at most ${MAX_CREDENTIALS}.`,
    );
  }
  const overlay = Object.create(null) as Record<string, string>;
  for (const [name, value] of entries) {
    if (!ENV_NAME.test(name)) {
      throw new SessionHeaderError(`${HEADER_CREDENTIALS} names ${quoteId(name)}, not a variable.`);
    }
    if (typeof value !== 'string' || value.length > MAX_CREDENTIAL_CHARS) {
      throw new SessionHeaderError(
        `${HEADER_CREDENTIALS}: the value of ${name} must be a string of at most ` +
          `${MAX_CREDENTIAL_CHARS} characters.`,
      );
    }
    overlay[name] = value;
  }
  return overlay;
}

/**
 * `requested` if no open session holds it, else the first free `requested-2`, `requested-3`, …
 * (§5.2). Two open sessions with one id would share a shadow index and each would see no peer in
 * the other. The suffix keeps the id within `parseSessionId`'s 64 characters.
 */
export function uniqueSessionId(requested: string, taken: (id: string) => boolean): string {
  if (!taken(requested)) return requested;
  for (let n = 2; ; n++) {
    const suffix = `-${n}`;
    const candidate = `${requested.slice(0, 64 - suffix.length)}${suffix}`;
    if (!taken(candidate)) return candidate;
  }
}
