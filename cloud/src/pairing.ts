import { createCipheriv, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';

// Contract 1.4, «Emparejado por QR autenticado». Fixed vectors live in VECTORES-EMPAREJADO.md.
const PROOF_PREFIX = 'cloud-pair-v1|';
const TOKEN_INFO = 'cloud-pair-v1 token';
const K_PATTERN = /^[A-Za-z0-9_-]{22}$/;

export function newPairSecret(): string {
  return randomBytes(16).toString('base64url');
}

function secretBytes(k: string): Buffer {
  if (!K_PATTERN.test(k)) throw new Error('El secreto de emparejado no es válido.');
  return Buffer.from(k, 'base64url');
}

/** base64url(HMAC-SHA256(k, "cloud-pair-v1|" + code + "|" + sha256hex(clientCert DER))) */
export function pairProof(k: string, code: string, clientCertSha256: string): string {
  return createHmac('sha256', secretBytes(k)).update(PROOF_PREFIX + code + '|' + clientCertSha256).digest('base64url');
}

export function proofMatches(k: string, code: string, clientCertSha256: string, proof: unknown): boolean {
  if (typeof proof !== 'string') return false;
  const expected = Buffer.from(pairProof(k, code, clientCertSha256));
  const received = Buffer.from(proof);
  return received.length === expected.length && timingSafeEqual(received, expected);
}

/** base64url(nonce (12) || ciphertext || tag (16)); the associated data is the server fingerprint as hex text. */
export function sealToken(k: string, code: string, token: string, serverCertSha256: string, nonce = randomBytes(12)): string {
  if (nonce.length !== 12) throw new Error('El nonce debe tener 12 bytes.');
  const key = Buffer.from(hkdfSync('sha256', secretBytes(k), code, TOKEN_INFO, 32));
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(serverCertSha256));
  return Buffer.concat([nonce, cipher.update(token, 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64url');
}
