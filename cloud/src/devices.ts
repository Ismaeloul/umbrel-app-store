import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { clientCertificateSha256 } from './certificates.ts';
import { MINUTE } from './config.ts';
import { badRequest, HttpError, notFound, unauthorized } from './http.ts';
import { newPairSecret, proofMatches, sealToken } from './pairing.ts';
import type { Device, StateStore } from './state.ts';

const hash = (secret: string) => createHash('sha256').update(secret).digest('hex');
const sameHash = (left: string, right: string) =>
  timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));

const MAX_FAILURE_BUCKETS = 16_384;
const CODE_FAILURES = 5;

function pairRateError(retryAfter: number): HttpError {
  return new HttpError(429, 'rate_limited', 'Demasiados intentos. Espera antes de probar de nuevo.', {
    'Retry-After': String(retryAfter),
  });
}

export class Devices {
  private readonly store: StateStore;
  private readonly now: () => number;
  private readonly onRevoke: (id: string) => void;
  private readonly failures = new Map<string, number[]>();

  constructor(store: StateStore, now: () => number, onRevoke: (id: string) => void) {
    this.store = store;
    this.now = now;
    this.onRevoke = onRevoke;
  }

  /** Two different codes per pairing: the one in the QR needs a proof, and the one on screen works without it. */
  generateCode(addresses: string[]) {
    const digits = () => randomInt(1_000_000).toString().padStart(6, '0');
    const qrCode = digits();
    let code = digits();
    while (code === qrCode) code = digits();
    const expiresAt = this.now() + 5 * MINUTE;
    const k = newPairSecret();
    this.store.update(state => {
      state.code = { hash: hash(qrCode), manualHash: hash(code), addresses, expiresAt, k, failures: 0 };
    });
    return { code, qrCode, expiresAt, k };
  }

  private recentFailures(ip: string, now: number): number[] {
    return (this.failures.get(ip) ?? []).filter(time => time > now - MINUTE);
  }

  sweep(): void {
    const now = this.now();
    for (const ip of this.failures.keys()) {
      if (this.recentFailures(ip, now).length === 0) this.failures.delete(ip);
    }
    const code = this.store.current.code;
    if (code && code.expiresAt <= now) this.store.update(state => { state.code = null; });
  }

  checkPairLimit(ip: string): void {
    const now = this.now();
    const failures = this.recentFailures(ip, now);
    if (failures.length > 5) {
      const retryAfter = Math.max(1, Math.ceil((failures[0] + MINUTE - now) / 1000));
      throw pairRateError(retryAfter);
    }
  }

  /** A wrong code or proof counts against the active code, whatever the IP. The fifth one burns it. */
  private rejectAttempt(ip: string): never {
    const active = this.store.current.code;
    if (active && !active.burned && active.expiresAt > this.now()) {
      this.store.update(state => {
        if (++state.code!.failures >= CODE_FAILURES) state.code!.burned = true;
      });
    }
    this.rejectCode(ip);
  }

  pair(ip: string, body: Record<string, unknown>, serverCertSha256: string) {
    const now = this.now();
    this.checkPairLimit(ip);
    const active = this.store.current.code;
    const code = typeof body.code === 'string' && /^\d{6}$/.test(body.code) ? body.code : undefined;
    // QR mode: the phone proves it read the secret in the QR and binds its certificate to that proof.
    const sealed = body.proof !== undefined;
    // Each code belongs to one mode, so the QR code seen on the network is useless without the secret.
    if (!code || !active || active.burned || active.expiresAt <= now ||
        !sameHash(hash(code), sealed ? active.hash : active.manualHash)) {
      this.rejectAttempt(ip);
    }
    const name = typeof body.deviceName === 'string' ? body.deviceName.trim() : '';
    if (!name || name.length > 200 || /[\p{Cc}]/u.test(name) || body.platform !== 'android') {
      this.recordFailure(ip);
      throw badRequest('Indica un nombre de dispositivo válido y la plataforma android.');
    }
    let fingerprint: string | undefined;
    try {
      fingerprint = clientCertificateSha256(body.clientCert);
      if (fingerprint && this.findByCertificate(fingerprint)) {
        throw badRequest('Ese certificado ya está emparejado.');
      }
    } catch (error) {
      this.recordFailure(ip);
      throw error;
    }
    // No device is paired without a key: one without a certificate would keep sending over plain HTTP.
    if (!fingerprint) {
      this.recordFailure(ip);
      throw badRequest('El emparejado necesita el certificado del móvil.');
    }
    if (sealed && !proofMatches(active.k, code, fingerprint, body.proof)) this.rejectAttempt(ip);
    const token = randomBytes(32).toString('base64url');
    const deviceId = randomUUID();
    this.store.update(state => {
      state.code = null;
      state.devices.push({
        id: deviceId, name, tokenHash: hash(token), clientCertSha256: fingerprint, createdAt: now, lastUsedAt: now,
      });
    });
    return sealed
      ? { sealed: sealToken(active.k, code, token, serverCertSha256), deviceId, addresses: active.addresses }
      : { token, deviceId };
  }

  findByCertificate(fingerprint: string): Device | undefined {
    return this.store.current.devices.find(device => device.clientCertSha256 === fingerprint);
  }

  private recordFailure(ip: string): void {
    const now = this.now();
    this.checkPairLimit(ip);
    if (!this.failures.has(ip) && this.failures.size >= MAX_FAILURE_BUCKETS) throw pairRateError(60);
    this.failures.set(ip, [...this.recentFailures(ip, now), now]);
    this.checkPairLimit(ip);
  }

  rejectCode(ip: string): never {
    this.recordFailure(ip);
    throw new HttpError(400, 'invalid_code', 'El código es incorrecto, ha caducado o ya se ha usado.');
  }

  authenticate(req: IncomingMessage): Device {
    const auth = req.headersDistinct.authorization;
    const token = auth?.length === 1 ? /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(auth[0])?.[1] : undefined;
    if (!token) throw unauthorized();
    const candidate = hash(token);
    let matched: Device | undefined;
    for (const device of this.store.current.devices) {
      if (sameHash(candidate, device.tokenHash)) matched = device;
    }
    if (!matched) throw unauthorized();
    const id = matched.id;
    const now = this.now();
    // One state write per device and minute at most: every request used to rewrite the whole state.
    if (now - matched.lastUsedAt >= MINUTE || now < matched.lastUsedAt) {
      this.store.update(state => {
        state.devices.find(device => device.id === id)!.lastUsedAt = now;
      });
    }
    return matched;
  }

  revoke(id: string): void {
    if (!this.store.current.devices.some(device => device.id === id)) throw notFound();
    this.store.update(state => { state.devices = state.devices.filter(device => device.id !== id); });
    this.onRevoke(id);
  }
}
