import { readFileSync } from 'node:fs';
import { BlockList, isIP } from 'node:net';
import { normalizeIp } from './proxy.ts';

const PROC_ROUTE = '/proc/net/route';
const AUTO_TTL = 30_000;

/** Default gateway from the text of /proc/net/route, or undefined when there is none. */
export function defaultGateway(routes: string): string | undefined {
  for (const line of routes.split('\n').slice(1)) {
    const [, destination, gateway, flags] = line.trim().split(/\s+/);
    // RTF_GATEWAY is 0x2. The kernel prints the address as little-endian hexadecimal.
    if (destination !== '00000000' || !/^[0-9a-f]{8}$/i.test(gateway ?? '') || !(parseInt(flags, 16) & 0x2)) continue;
    return gateway.match(/../g)!.reverse().map(byte => parseInt(byte, 16)).join('.');
  }
}

function readRoutes(): string | undefined {
  try {
    return readFileSync(PROC_ROUTE, 'ascii');
  } catch {
    // Windows and macOS have no /proc: «auto» then admits loopback only.
  }
}

function parseList(spec: string): BlockList {
  const list = new BlockList();
  for (const part of spec.split(',').map(entry => entry.trim()).filter(Boolean)) {
    const [address, prefix, extra] = part.split('/');
    const ip = normalizeIp(address);
    const family = ip && isIP(ip) === 4 ? 'ipv4' : 'ipv6';
    const bits = prefix === undefined ? undefined : Number(prefix);
    const validPrefix = bits === undefined ||
      (/^\d{1,3}$/.test(prefix) && bits <= (family === 'ipv4' ? 32 : 128));
    if (!ip || extra !== undefined || !validPrefix) {
      throw new Error('CLOUD_PANEL_PEERS debe ser «auto» o una lista de IP o redes CIDR separadas por comas.');
    }
    if (bits === undefined) list.addAddress(ip, family);
    else list.addSubnet(ip, bits, family);
  }
  return list;
}

/**
 * Who may talk to the home port. An empty value admits everyone, a list admits exactly its entries, and
 * «auto» admits loopback and the container's default gateway, where Umbrel's proxy connects from.
 */
export function panelPeers(spec = '', routes: () => string | undefined = readRoutes, clock: () => number = Date.now) {
  const value = spec.trim();
  if (!value) return { restricted: false, describe: () => 'sin restricción', allows: () => true };
  if (value.toLowerCase() !== 'auto') {
    const list = parseList(value);
    return { restricted: true, describe: () => value, allows: (address: string | undefined) => check(list, address) };
  }
  let cached: { at: number; list: BlockList; gateway?: string } | undefined;
  const current = () => {
    const now = clock();
    if (!cached || now - cached.at >= AUTO_TTL || now < cached.at) {
      const list = new BlockList();
      list.addSubnet('127.0.0.0', 8, 'ipv4');
      list.addAddress('::1', 'ipv6');
      const gateway = defaultGateway(routes() ?? '');
      if (gateway) list.addAddress(gateway, 'ipv4');
      cached = { at: now, list, gateway };
    }
    return cached;
  };
  return {
    restricted: true,
    describe: () => 'auto: loopback' + (current().gateway ? ' y la puerta de enlace ' + current().gateway : ' (sin puerta de enlace detectada)'),
    allows: (address: string | undefined) => check(current().list, address),
  };
}

function check(list: BlockList, address: string | undefined): boolean {
  const ip = normalizeIp(address);
  return Boolean(ip) && list.check(ip!, isIP(ip!) === 4 ? 'ipv4' : 'ipv6');
}

export type PanelPeers = ReturnType<typeof panelPeers>;
