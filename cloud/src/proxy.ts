import type { IncomingMessage } from 'node:http';
import { isIP, SocketAddress } from 'node:net';

export function normalizeIp(value: string | undefined): string | undefined {
  if (!value || value.includes('%')) return;
  const family = isIP(value);
  if (!family) return;
  const canonical = new SocketAddress({ address: value, family: family === 4 ? 'ipv4' : 'ipv6' }).address;
  const mapped = canonical.startsWith('::ffff:') ? canonical.slice(7) : undefined;
  return mapped && isIP(mapped) === 4 ? mapped : canonical;
}

export function parseProxyIps(value = '', variable: string): string[] {
  if (!value.trim()) return [];
  return value.split(',').map(part => {
    const ip = normalizeIp(part.trim());
    if (!ip) throw new Error(variable + ' debe contener IP literales separadas por comas.');
    return ip;
  });
}

export class Proxies {
  private readonly trusted: Set<string>;

  constructor(trusted: string[] = []) {
    this.trusted = new Set(trusted);
  }

  clientIp(req: IncomingMessage): string {
    const peer = normalizeIp(req.socket.remoteAddress) ?? 'desconocida';
    if (!this.trusted.has(peer)) return peer;

    // The immediate trusted proxy appends the connection IP after any client-supplied values.
    const lastHeader = req.headersDistinct['x-forwarded-for']?.at(-1);
    const client = normalizeIp(lastHeader?.slice(lastHeader.lastIndexOf(',') + 1).trim());
    return client ?? peer;
  }
}
