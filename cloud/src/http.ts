import type { IncomingMessage, ServerResponse } from 'node:http';

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly headers: Record<string, string>;

  constructor(status: number, code: string, message: string, headers: Record<string, string> = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

export const badRequest = (message: string) => new HttpError(400, 'bad_request', message);
export const notFound = () => new HttpError(404, 'not_found', 'No se ha encontrado el recurso.');
export const unauthorized = () => new HttpError(401, 'unauthorized', 'El token es inválido o está revocado.', {
  'WWW-Authenticate': 'Bearer',
});
export const storageError = () => new HttpError(507, 'insufficient_storage', 'No hay espacio suficiente en el disco.');

/**
 * Rejects a state-changing panel request that a browser sent from another site. Requests without these headers
 * (curl, tests) pass: the X-Cloud-Panel header, which they must also carry, is what a foreign page cannot add.
 */
export function checkSameOrigin(req: IncomingMessage): void {
  const refuse = () => new HttpError(403, 'forbidden', 'La petición viene de otro sitio web.');
  if (req.headersDistinct['sec-fetch-site']?.some(value => value.toLowerCase() === 'cross-site')) throw refuse();
  const origins = req.headersDistinct.origin;
  if (!origins) return;
  // Behind a proxy that rewrites Host, the name the browser used arrives in X-Forwarded-Host.
  const hosts = [req.headers.host, ...(req.headersDistinct['x-forwarded-host'] ?? [])]
    .flatMap(value => (value ?? '').split(',')).map(value => value.trim().toLowerCase()).filter(Boolean);
  for (const origin of origins) {
    let host: string | undefined;
    try {
      host = new URL(origin).host.toLowerCase();
    } catch {
      // «null» and anything else that is not an origin.
    }
    const withoutDefaultPort = (value: string) => value.replace(/:(?:80|443)$/, '');
    if (!host || !hosts.some(candidate => withoutDefaultPort(candidate) === withoutDefaultPort(host))) throw refuse();
  }
}

export function hasBody(req: IncomingMessage): boolean {
  return Boolean(req.headers['transfer-encoding']) || Number(req.headers['content-length']) > 0;
}

export function checkExpectation(req: IncomingMessage): void {
  const expect = req.headersDistinct.expect;
  if (expect && (expect.length !== 1 || expect[0].toLowerCase() !== '100-continue')) {
    throw new HttpError(417, 'expectation_failed', 'La expectativa de la petición no se admite.');
  }
}

export function acceptBody(req: IncomingMessage, res: ServerResponse): void {
  if (req.headers.expect) res.writeContinue();
}

export function json(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

export async function readJson(req: IncomingMessage, res: ServerResponse, limit = 16 * 1024): Promise<Record<string, unknown>> {
  if (Number(req.headers['content-length']) > limit) throw badRequest('La petición es demasiado grande.');
  acceptBody(req, res);
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > limit) throw badRequest('La petición es demasiado grande.');
      chunks.push(chunk);
    }
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      return body as Record<string, unknown>;
    }
  } catch (error) {
    if (error instanceof HttpError) throw error;
  }
  throw badRequest('Se esperaba un objeto JSON válido.');
}

export function uintHeader(value: string | string[] | undefined, name: string): number {
  const number = Number(value);
  if (typeof value !== 'string' || !/^\d+$/.test(value) || !Number.isSafeInteger(number)) {
    throw badRequest('La cabecera ' + name + ' debe ser un entero no negativo.');
  }
  return number;
}
