import 'reflect-metadata';
import { createHash, createPrivateKey, randomBytes, randomUUID, X509Certificate } from 'node:crypto';
import {
  chmodSync, closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { KeyUsageFlags, KeyUsagesExtension, PemConverter, X509CertificateGenerator } from '@peculiar/x509';
import { badRequest } from './http.ts';
import { isFsError, syncDirectory } from './state.ts';

export interface TlsIdentity {
  cert: string;
  key: string;
  sha256: string;
}

export function certificateSha256(der: Buffer): string {
  return createHash('sha256').update(der).digest('hex');
}

function isSelfSignedP256(cert: X509Certificate): boolean {
  const key = cert.publicKey;
  return key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1' &&
    cert.subject === cert.issuer && cert.verify(key);
}

export function clientCertificateSha256(value: unknown): string | undefined {
  if (value === undefined) return;
  try {
    if (typeof value !== 'string' || !value || value.length > 2_800) throw new Error();
    const der = Buffer.from(value, 'base64');
    const canonical = der.toString('base64');
    if (value !== canonical && value !== canonical.replace(/=+$/, '')) throw new Error();
    const cert = new X509Certificate(der);
    if (!der.equals(cert.raw) || !isSelfSignedP256(cert)) throw new Error();
    return certificateSha256(cert.raw);
  } catch {
    throw badRequest('El certificado del móvil debe ser autofirmado, EC P-256 y estar en DER en Base64.');
  }
}

export async function generateCertificate(name: string): Promise<TlsIdentity> {
  const algorithm = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' };
  const keys = await crypto.subtle.generateKey(algorithm, true, ['sign', 'verify']);
  const notBefore = new Date(Date.now() - 5 * 60_000);
  const notAfter = new Date(notBefore);
  notAfter.setUTCFullYear(notBefore.getUTCFullYear() + 20);
  const serial = randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 0x01;
  const certificate = await X509CertificateGenerator.createSelfSigned({
    name, keys, signingAlgorithm: algorithm, notBefore, notAfter, serialNumber: serial.toString('hex'),
    extensions: [new KeyUsagesExtension(KeyUsageFlags.digitalSignature, true)],
  });
  const pkcs8 = await crypto.subtle.exportKey('pkcs8', keys.privateKey);
  return {
    cert: certificate.toString('pem'),
    key: PemConverter.encode(pkcs8, 'PRIVATE KEY'),
    sha256: certificateSha256(Buffer.from(certificate.rawData)),
  };
}

function readIdentity(path: string): TlsIdentity {
  const stat = lstatSync(path);
  if (!stat.isFile()) throw new Error('La identidad TLS debe ser un archivo regular.');
  if (process.platform !== 'win32' && (stat.mode & 0o777) !== 0o600) chmodSync(path, 0o600);
  const { cert, key } = JSON.parse(readFileSync(path, 'utf8')) as { cert: string; key: string };
  const parsed = new X509Certificate(cert);
  if (parsed.subject !== 'CN=cloud' || !isSelfSignedP256(parsed) || !parsed.checkPrivateKey(createPrivateKey(key))) {
    throw new Error('La identidad TLS guardada no es válida.');
  }
  return { cert, key, sha256: certificateSha256(parsed.raw) };
}

export async function loadIdentity(directory: string): Promise<TlsIdentity> {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, 'tls-identity.json');
  try {
    return readIdentity(path);
  } catch (error) {
    if (!isFsError(error, 'ENOENT')) throw error;
  }

  const identity = await generateCertificate('CN=cloud');
  const temporary = join(directory, 'tls-identity-' + randomUUID() + '.tmp');
  try {
    const fd = openSync(temporary, 'wx', 0o600);
    try {
      writeFileSync(fd, JSON.stringify({ cert: identity.cert, key: identity.key }));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(temporary, path);
    } catch (error) {
      if (isFsError(error, 'EEXIST')) return readIdentity(path);
      throw error;
    }
    syncDirectory(directory);
    return identity;
  } finally {
    rmSync(temporary, { force: true });
  }
}
