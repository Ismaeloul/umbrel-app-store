import { createCipheriv, pbkdf2Sync, randomBytes } from 'node:crypto';
import type { ConnectionOptions } from 'node:tls';
import { deflateRawSync } from 'node:zlib';
import { torRequest, type TorProxy } from './tor.ts';

/*
 * PrivateBin, format 2 (https://github.com/PrivateBin/PrivateBin/wiki/Encryption-format). The file is encrypted
 * here; the service stores something it cannot read, and the key travels only in the part of the link that a
 * browser never sends to a server.
 */

const ITERATIONS = 100_000;
const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const TIMEOUT = 180_000;

export const EXPIRIES = { '1hour': 3_600_000, '1day': 86_400_000, '1week': 604_800_000 } as const;
export type Expiry = keyof typeof EXPIRIES;

export interface Attachment {
  name: string;
  type: string;
  data: Buffer;
}

export function base58(bytes: Buffer): string {
  let value = BigInt('0x' + (bytes.toString('hex') || '0'));
  let text = '';
  for (; value > 0n; value /= 58n) text = ALPHABET[Number(value % 58n)] + text;
  for (const byte of bytes) {
    if (byte !== 0) break;
    text = ALPHABET[0] + text;
  }
  return text;
}

/** The body of the request that creates the document, and the key that opens it. */
export function seal(file: Attachment, expire: Expiry, burn: boolean): { body: Buffer; key: Buffer } {
  const key = randomBytes(32);
  const iv = randomBytes(16);
  const salt = randomBytes(8);
  const adata = [[iv.toString('base64'), salt.toString('base64'), ITERATIONS, 256, 128, 'aes', 'gcm', 'zlib'], 'plaintext', 0, burn ? 1 : 0];
  const content = JSON.stringify({
    paste: '', attachment: 'data:' + file.type + ';base64,' + file.data.toString('base64'), attachment_name: file.name,
  });
  const cipher = createCipheriv('aes-256-gcm', pbkdf2Sync(key, salt, ITERATIONS, 32, 'sha256'), iv, { authTagLength: 16 });
  cipher.setAAD(Buffer.from(JSON.stringify(adata)));
  const ct = Buffer.concat([cipher.update(deflateRawSync(content)), cipher.final(), cipher.getAuthTag()]).toString('base64');
  return { body: Buffer.from(JSON.stringify({ v: 2, adata, ct, meta: { expire } })), key };
}

export class ServiceError extends Error {}

async function post(proxy: TorProxy, service: URL, body: Buffer, tls?: ConnectionOptions): Promise<Record<string, unknown>> {
  const response = await torRequest(proxy, service, {
    method: 'POST', body, timeout: TIMEOUT, maxResponse: 64 * 1024, tls,
    headers: { 'X-Requested-With': 'JSONHttpRequest', 'Content-Type': 'application/json', Accept: 'application/json' },
  });
  let answer: unknown;
  try {
    answer = JSON.parse(response.body.toString('utf8'));
  } catch {
    // A page instead of JSON: a block, a CAPTCHA or a proxy in front of the service.
    throw new ServiceError('El servicio no ha contestado como se esperaba (estado ' + response.status + '). Puede que no acepte conexiones desde Tor.');
  }
  if (typeof answer !== 'object' || answer === null) throw new ServiceError('El servicio ha contestado algo inesperado.');
  const fields = answer as Record<string, unknown>;
  if (fields.status !== 0) {
    throw new ServiceError('El servicio ha rechazado la petición: ' + (typeof fields.message === 'string' ? fields.message.slice(0, 200) : 'sin explicación') + '.');
  }
  return fields;
}

export interface Stored {
  id: string;
  deleteToken: string;
  link: string;
}

export async function upload(
  proxy: TorProxy, service: URL, file: Attachment, expire: Expiry, burn: boolean, tls?: ConnectionOptions,
): Promise<Stored> {
  const { body, key } = seal(file, expire, burn);
  const answer = await post(proxy, service, body, tls);
  if (typeof answer.id !== 'string' || !/^[a-f0-9]{16}$/.test(answer.id) || typeof answer.deletetoken !== 'string' || !/^[a-f0-9]{1,128}$/.test(answer.deletetoken)) {
    throw new ServiceError('El servicio ha contestado algo inesperado.');
  }
  // The dash keeps link previews (a chat app that opens the link to show a card) from spending a single-use link.
  return { id: answer.id, deleteToken: answer.deletetoken, link: service.origin + service.pathname + '?' + answer.id + '#' + (burn ? '-' : '') + base58(key) };
}

export async function remove(proxy: TorProxy, service: URL, id: string, deleteToken: string, tls?: ConnectionOptions): Promise<void> {
  await post(proxy, service, Buffer.from(JSON.stringify({ pasteid: id, deletetoken: deleteToken })), tls);
}
