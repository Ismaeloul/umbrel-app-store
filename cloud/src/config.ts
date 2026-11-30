import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { panelPeers } from './peers.ts';
import { parseProxyIps } from './proxy.ts';

export const APP = 'cloud';
export const APP_NAME = 'Cloud';
export const CONTRACT = 1;
export const VERSION = '0.2.0';
export const TUS = '1.0.0';
export const MINUTE = 60_000;
export const DAY = 24 * 60 * MINUTE;

export interface Config {
  port: number;
  tlsPort?: number;
  /** Port announced in the QR for the private channel when the router maps a different one. */
  tlsPublicPort?: number;
  filesDir: string;
  dataDir: string;
  serverName: string;
  trustedProxies?: string[];
  /** CLOUD_PANEL_PEERS as written: empty, «auto» or a list of IP and CIDR entries. */
  panelPeers?: string;
  /** SOCKS proxy of Tor, the only way out for the links made in the panel. Without it there is no sharing. */
  torProxy?: { host: string; port: number };
}

export function readConfig(env = process.env): Config {
  const defaults = fileURLToPath(new URL('../.datos-pruebas/', import.meta.url));
  const port = Number(env.PORT ?? '7799');
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('PORT debe ser un entero entre 0 y 65535.');
  }
  const tlsPort = Number(env.CLOUD_TLS_PORT ?? '7443');
  if (!Number.isInteger(tlsPort) || tlsPort < 0 || tlsPort > 65535 || (tlsPort !== 0 && tlsPort === port)) {
    throw new Error('CLOUD_TLS_PORT debe ser 0 o un puerto distinto de PORT.');
  }
  const publicPort = env.CLOUD_TLS_PUBLIC_PORT?.trim() ? Number(env.CLOUD_TLS_PUBLIC_PORT) : undefined;
  if (publicPort !== undefined && (!Number.isInteger(publicPort) || publicPort < 1 || publicPort > 65535)) {
    throw new Error('CLOUD_TLS_PUBLIC_PORT debe ser un puerto entre 1 y 65535.');
  }
  // Validates the list at startup, so a typo stops the server instead of leaving the home port open.
  panelPeers(env.CLOUD_PANEL_PEERS);
  // The compose file builds it from two variables of umbrelOS: where they do not exist, what arrives is a lone colon.
  const torProxy = env.CLOUD_TOR_PROXY?.trim() === ':' ? '' : env.CLOUD_TOR_PROXY?.trim() ?? '';
  const tor = /^([a-z0-9.-]+|\[[a-f0-9:]+\]):(\d{1,5})$/i.exec(torProxy);
  if (torProxy && (!tor || Number(tor[2]) < 1 || Number(tor[2]) > 65535)) {
    throw new Error('CLOUD_TOR_PROXY debe ser una dirección como 10.21.21.11:9050.');
  }
  const filesDir = env.CLOUD_FILES_DIR ? resolve(env.CLOUD_FILES_DIR) : resolve(defaults, 'archivos');
  const dataDir = env.CLOUD_DATA_DIR ? resolve(env.CLOUD_DATA_DIR) : resolve(defaults, 'estado');
  return {
    port, tlsPort, tlsPublicPort: publicPort, panelPeers: env.CLOUD_PANEL_PEERS?.trim() ?? '', filesDir, dataDir, serverName: env.CLOUD_SERVER_NAME?.trim() || 'umbrel',
    trustedProxies: parseProxyIps(env.CLOUD_TRUSTED_PROXIES, 'CLOUD_TRUSTED_PROXIES'),
    torProxy: tor ? { host: tor[1].replace(/^\[|\]$/g, ''), port: Number(tor[2]) } : undefined,
  };
}
