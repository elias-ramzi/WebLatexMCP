import path from 'node:path';
import { lstat, readFile } from 'node:fs/promises';
import {
  X509Certificate,
  createHash,
  createPrivateKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  type KeyObject,
} from 'node:crypto';
import { ensureUiDir, writeFileAtomic } from './uiFiles.js';

/**
 * The key and certificate of the remote listener (`ui --remote`, `remoteAccess.ts`).
 *
 * No authority signs it, and none is asked to: the phone learns the certificate's SHA-256 from the
 * pairing link and accepts that certificate only (`ios/WebLatexMCP/Connection.swift`). So the names
 * and dates in it are judged by nobody, and it must **stay the same** across restarts: a new one
 * would unpair every phone. It is made once, in `<workspace>/.ui/remote/identity.pem` (`0600`), and
 * a file there that cannot be read is refused, never replaced.
 *
 * Node has no certificate builder, so the few DER structures a self-signed P-256 certificate needs
 * are written here; `test/unit/uiRemote.test.ts` has Node's own parser and a TLS handshake judge it.
 */

export interface RemoteIdentity {
  /** PEM, as `https.createServer` takes them. */
  key: string;
  cert: string;
  /** SHA-256 of the certificate's DER bytes, base64url: what the phone pins. */
  fingerprint: string;
}

const YEARS = 20;

/** One DER element: its tag, its length, its content. */
function der(tag: number, ...content: Buffer[]): Buffer {
  const body = Buffer.concat(content);
  const n = body.length;
  const length =
    n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : [0x82, n >> 8, n & 0xff]; // nothing here nears 64 KB
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
}

const SEQUENCE = 0x30;
const sequence = (...items: Buffer[]): Buffer => der(SEQUENCE, ...items);
const integer = (bytes: Buffer): Buffer => der(0x02, bytes);
const oid = (hex: string): Buffer => der(0x06, Buffer.from(hex, 'hex'));
const bitString = (bytes: Buffer): Buffer => der(0x03, Buffer.from([0]), bytes);

const ECDSA_SHA256 = sequence(oid('2a8648ce3d040302'));
const COMMON_NAME = '550403';
const SUBJECT_ALT_NAME = '551d11';

/** UTCTime up to 2049, GeneralizedTime from 2050, as RFC 5280 §4.1.2.5 asks. */
function time(d: Date): Buffer {
  const digits = d.toISOString().replace(/[-:T]/g, '').slice(0, 14);
  return d.getUTCFullYear() < 2050
    ? der(0x17, Buffer.from(`${digits.slice(2)}Z`, 'ascii'))
    : der(0x18, Buffer.from(`${digits}Z`, 'ascii'));
}

function pem(label: string, bytes: Buffer): string {
  const lines = bytes.toString('base64').match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

/** A new key and the certificate it signs for itself. */
export function createRemoteIdentity(now = new Date()): RemoteIdentity {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const host = 'web-latex-mcp.local';
  const name = sequence(
    der(0x31, sequence(oid(COMMON_NAME), der(0x0c, Buffer.from('WebLatexMCP', 'utf8')))),
  );
  const until = new Date(now);
  until.setUTCFullYear(until.getUTCFullYear() + YEARS);
  // A positive integer with no leading zero byte: 0x40 is set, 0x80 is not.
  const serial = randomBytes(16);
  serial[0] = ((serial[0] as number) & 0x3f) | 0x40;
  const body = sequence(
    der(0xa0, integer(Buffer.from([2]))), // version 3
    integer(serial),
    ECDSA_SHA256,
    name,
    // an hour back: the phone's clock and this one need not agree to the second
    sequence(time(new Date(now.getTime() - 3_600_000)), time(until)),
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
    der(
      0xa3,
      sequence(
        sequence(
          oid(SUBJECT_ALT_NAME),
          der(0x04, sequence(der(0x82, Buffer.from(host, 'ascii')))),
        ),
      ),
    ),
  );
  const cert = sequence(body, ECDSA_SHA256, bitString(sign('sha256', body, privateKey)));
  return identityOf(
    privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    pem('CERTIFICATE', cert),
  );
}

/** Judge a key and a certificate as a pair; throws when they are not one. */
function identityOf(key: string, cert: string): RemoteIdentity {
  const x509 = new X509Certificate(cert);
  const priv: KeyObject = createPrivateKey(key);
  if (!x509.checkPrivateKey(priv)) throw new Error('the key is not the certificate’s');
  return { key, cert, fingerprint: fingerprintOf(x509.raw) };
}

export function fingerprintOf(certDer: Buffer): string {
  return createHash('sha256').update(certDer).digest('base64url');
}

export function parseIdentity(text: string): RemoteIdentity {
  const block = (label: string): string => {
    const m = new RegExp(`-----BEGIN ${label}-----[\\s\\S]+?-----END ${label}-----\\n?`).exec(text);
    if (!m) throw new Error(`it holds no ${label.toLowerCase()}`);
    return m[0];
  };
  return identityOf(block('PRIVATE KEY'), block('CERTIFICATE'));
}

/** The workspace's identity, made on first use. */
export async function loadRemoteIdentity(workspaceRoot: string): Promise<RemoteIdentity> {
  const file = path.join(await ensureUiDir(workspaceRoot, 'remote'), 'identity.pem');
  let text: string | undefined;
  try {
    // A link would have the key read from, or written, wherever it points.
    if (!(await lstat(file)).isFile()) throw new Error('it is not a regular file');
    text = await readFile(file, 'utf8');
    return parseIdentity(text);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error(
        `${file} cannot be used: ${(err as Error).message}. Every paired phone trusts that file ` +
          'only. To start over, delete it, then pair each phone again.',
        { cause: err },
      );
    }
  }
  const made = createRemoteIdentity();
  await writeFileAtomic(file, made.key + made.cert);
  return made;
}
