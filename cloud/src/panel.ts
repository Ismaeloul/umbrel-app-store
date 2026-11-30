import { constants } from 'node:fs';
import { lstat, open, readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import QRCode from 'qrcode';
import { APP_NAME, type Config } from './config.ts';
import type { Devices } from './devices.ts';
import { encodeFilename } from './filename.ts';
import { badRequest, checkSameOrigin, json, notFound, readJson } from './http.ts';
import { isFsError, type StateStore } from './state.ts';
import { ID_PATTERN } from './uploads.ts';

const deviceRoute = new RegExp('^/panel/api/devices/(' + ID_PATTERN + ')$');
const downloadRoute = new RegExp('^/panel/api/receipts/(' + ID_PATTERN + ')/download$');
const MAX_ADDRESS_LENGTH = 260;
const MAX_QR_PAYLOAD_BYTES = 2300;
const PLACEHOLDER_K = 'A'.repeat(22);
const assets = new Map([
  ['/', { name: 'index.html', contentType: 'text/html; charset=utf-8' }],
  ['/panel/panel.css', { name: 'panel.css', contentType: 'text/css; charset=utf-8' }],
  ['/panel/panel.js', { name: 'panel.js', contentType: 'text/javascript; charset=utf-8' }],
  ['/panel/explorer.js', { name: 'explorer.js', contentType: 'text/javascript; charset=utf-8' }],
  ['/panel/explorer.css', { name: 'explorer.css', contentType: 'text/css; charset=utf-8' }],
  ['/panel/cloud-umbrel.svg', { name: 'cloud-umbrel.svg', contentType: 'image/svg+xml' }],
]);

function normalizeAddress(input: unknown, visible = false): string {
  const value = typeof input === 'string' ? input.trim() : '';
  const match = /^(https:\/\/)?(\[[\da-f:.]+\]|[\p{L}\p{N}\p{M}.-]+)(?::(\d{1,5}))?$/iu.exec(value);
  if (!match || value.length > MAX_ADDRESS_LENGTH + 'https://'.length || (visible && match[1])) {
    throw badRequest('Escribe una dirección como umbrel.local:7799 o https://ejemplo.org.');
  }
  const https = Boolean(match[1]);
  const port = match[3] ? Number(match[3]) : (visible ? 80 : undefined);
  if ((!https && port === undefined) || (port !== undefined && (port < 1 || port > 65535))) {
    throw badRequest('Revisa la dirección y el número de puerto.');
  }
  try {
    const host = new URL('http://' + match[2]).hostname;
    const authority = host + (port === undefined ? '' : ':' + port);
    const labels = host.replace(/\.$/, '').split('.');
    const validHost = host.startsWith('[') ||
      (host.length <= 254 && labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)));
    if (!validHost || authority.length > MAX_ADDRESS_LENGTH) throw new Error();
    return (https ? 'https://' : '') + authority;
  } catch {
    throw badRequest('Revisa la dirección y el número de puerto.');
  }
}

function pairUri(serverName: string, code: string, fingerprint: string, k: string, addresses: string[]): string {
  const query = new URLSearchParams({ code, name: serverName, fp: fingerprint, k });
  for (const address of addresses) query.append('h', address);
  return 'cloud://pair?' + query.toString().replaceAll('+', '%20');
}

function checkQrLength(uri: string): void {
  if (Buffer.byteLength(uri) > MAX_QR_PAYLOAD_BYTES) {
    throw badRequest('El nombre del servidor y las direcciones exceden la capacidad del QR.');
  }
}

function checkMutation(req: IncomingMessage): void {
  if (req.headers['x-cloud-panel'] !== '1') throw badRequest('Falta la cabecera del panel.');
  checkSameOrigin(req);
}

export class Panel {
  private readonly config: Config;
  private readonly store: StateStore;
  private readonly devices: Devices;
  private readonly fingerprint: string;

  constructor(config: Config, store: StateStore, devices: Devices, fingerprint: string) {
    this.config = config;
    this.store = store;
    this.devices = devices;
    this.fingerprint = fingerprint;
  }

  /** The address the panel is seen at, then the private channel on that same host, then the saved ones. */
  /** Addresses for a phone that pairs by hand: the one it reached us at takes the place of the panel's. */
  addressesFor(host: unknown): string[] | undefined {
    try {
      return this.qrAddresses(normalizeAddress(host, true));
    } catch {
      // Without a usable Host header the caller falls back to the list stored with the code.
    }
  }

  private qrAddresses(shownAt: string): string[] {
    const port = this.config.tlsPort ? this.config.tlsPublicPort ?? this.config.tlsPort : undefined;
    const privateAtHome = port ? ['https://' + shownAt.slice(0, shownAt.lastIndexOf(':')) + ':' + port] : [];
    return [...new Set([shownAt, ...privateAtHome, ...this.store.current.addresses])];
  }

  private async download(res: ServerResponse, id: string): Promise<void> {
    const receipt = this.store.current.receipts.find(entry => entry.id === id);
    if (!receipt) throw notFound();
    const path = join(this.config.filesDir, receipt.name);
    const handle = await (async () => {
      try {
        if (!(await lstat(path)).isFile()) throw notFound();
        return await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      } catch (error) {
        if (isFsError(error, 'ENOENT', 'ELOOP')) throw notFound();
        throw error;
      }
    })();
    try {
      const stat = await handle.stat({ bigint: true });
      if (!stat.isFile() || String(stat.dev) !== receipt.identity.dev ||
          String(stat.ino) !== receipt.identity.ino || stat.size !== BigInt(receipt.size)) {
        throw notFound();
      }
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Content-Length': String(stat.size),
        'Content-Disposition': "attachment; filename*=UTF-8''" + encodeFilename(receipt.name),
      });
      await pipeline(handle.createReadStream(), res);
    } finally {
      await handle.close();
    }
  }

  async handle(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    const asset = assets.get(path);
    if (req.method === 'GET' && asset) {
      const body = await readFile(new URL('../public/' + asset.name, import.meta.url));
      res.writeHead(200, {
        'Content-Type': asset.contentType,
        'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'self'",
      }).end(body);
      return;
    }
    if (req.method === 'GET' && path === '/panel/api/state') {
      const { devices, addresses, receipts, code, stripMetadata } = this.store.current;
      json(res, 200, {
        appName: APP_NAME,
        serverName: this.config.serverName,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        pairExpiresAt: code && !code.burned ? code.expiresAt : null,
        pairBurned: Boolean(code?.burned),
        addresses,
        stripMetadata: stripMetadata !== false,
        devices: devices.map(({ id, name, createdAt, lastUsedAt, clientCertSha256 }) => ({
          id, name, createdAt, lastUsedAt, certFingerprint: clientCertSha256?.slice(0, 16) ?? null,
        })),
        receipts: receipts.slice(0, 100).map(({ id, name, size, deviceName, receivedAt }) => ({ id, name, size, deviceName, receivedAt })),
      });
      return;
    }
    const downloadId = downloadRoute.exec(path)?.[1];
    if (req.method === 'GET' && downloadId) {
      await this.download(res, downloadId);
      return;
    }
    if (req.method === 'POST' && path === '/panel/api/pair-code') {
      checkMutation(req);
      const body = await readJson(req, res);
      const shownAt = normalizeAddress(body.host, true);
      const addresses = this.qrAddresses(shownAt);
      checkQrLength(pairUri(this.config.serverName, '000000', this.fingerprint, PLACEHOLDER_K, addresses));
      const { code, qrCode, expiresAt, k } = this.devices.generateCode(addresses);
      const uri = pairUri(this.config.serverName, qrCode, this.fingerprint, k, addresses);
      const qr = await QRCode.toDataURL(uri, { margin: 4, scale: 6 });
      json(res, 200, { code, expiresAt, serverNow: Date.now(), uri, qr });
      return;
    }
    if (req.method === 'PUT' && path === '/panel/api/settings') {
      checkMutation(req);
      const { addresses, stripMetadata } = await readJson(req, res);
      // The switch for metadata is saved on its own, without touching the addresses.
      if (addresses === undefined && typeof stripMetadata === 'boolean') {
        this.store.update(state => { state.stripMetadata = stripMetadata; });
        json(res, 200, { stripMetadata });
        return;
      }
      if (!Array.isArray(addresses) || stripMetadata !== undefined) throw badRequest('Indica una lista de direcciones.');
      const normalized = [...new Set(addresses.map(address => normalizeAddress(address)))];
      const roomForVisibleHost = 'x'.repeat(MAX_ADDRESS_LENGTH - ':65535'.length) + ':65535';
      checkQrLength(pairUri(this.config.serverName, '000000', this.fingerprint, PLACEHOLDER_K,
        [roomForVisibleHost, 'https://' + roomForVisibleHost, ...normalized]));
      this.store.update(state => { state.addresses = normalized; });
      json(res, 200, { addresses: normalized });
      return;
    }
    const deviceId = deviceRoute.exec(path)?.[1];
    if (req.method === 'DELETE' && deviceId) {
      checkMutation(req);
      this.devices.revoke(deviceId);
      res.writeHead(204).end();
      return;
    }
    throw notFound();
  }
}
