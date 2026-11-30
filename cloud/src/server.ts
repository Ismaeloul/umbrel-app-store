import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { ConnectionOptions } from 'node:tls';
import { loadIdentity } from './certificates.ts';
import { APP, CONTRACT, type Config, MINUTE, TUS, VERSION } from './config.ts';
import { Devices } from './devices.ts';
import { Explorer, FILES_API } from './explorer.ts';
import { badRequest, checkExpectation, hasBody, HttpError, json, notFound, readJson, storageError, unauthorized } from './http.ts';
import { Panel } from './panel.ts';
import { panelPeers } from './peers.ts';
import { createPrivateChannel } from './private-channel.ts';
import { Proxies } from './proxy.ts';
import { Shares, SHARES_API } from './share/shares.ts';
import { isFsError, StateStore } from './state.ts';
import { UPLOADS_PATH, Uploads } from './uploads.ts';

const API = '/api/v1';
const UPLOAD_REQUEST_TIMEOUT = 30 * MINUTE;
const PANEL_BODY_TIMEOUT = 5 * MINUTE;
const PAIR_BODY_TIMEOUT = 10_000;
const PAIR_BODY_LIMIT = 4 * 1024;
const REJECTED_SMALL_BODY_TIMEOUT = 2_000;
const HEADERS_TIMEOUT = 15_000;
const CONNECTIONS_CHECK_INTERVAL = 1_000;
const MAX_HEADER_BYTES = 16 * 1024;

function limitRequestBody(req: IncomingMessage, res: ServerResponse, timeout: number): void {
  if (!hasBody(req)) return;
  const deadline = setTimeout(() => {
    if (req.complete || req.destroyed) return;
    if (res.headersSent) {
      req.destroy();
      return;
    }
    res.shouldKeepAlive = false;
    json(res, 408, { error: { code: 'request_timeout', message: 'Ha vencido el plazo para recibir la petición.' } });
  }, timeout);
  deadline.unref();
  req.once('close', () => clearTimeout(deadline));
}

export async function createCloudServer(config: Config, dependencies: {
  now?: () => number;
  diskBytes?: () => bigint;
  /** Bytes that uploads must leave free. Defaults to max(5 GiB, 5 %) of the real disk, or to 0 when diskBytes is injected. */
  diskFloorBytes?: () => bigint;
  /** For the tests of sharing: how to trust their stand-in service, and how not to wait between uploads. */
  shareTls?: ConnectionOptions;
  sharePause?: (ms: number) => Promise<unknown>;
} = {}) {
  const now = dependencies.now ?? Date.now;
  const identity = await loadIdentity(config.dataDir);
  const proxies = new Proxies(config.trustedProxies);
  const store = new StateStore(config.dataDir);
  let privateChannel: ReturnType<typeof createPrivateChannel> | undefined;
  const devices = new Devices(store, now, id => {
    privateChannel?.disconnect(id);
    uploads.forgetDevice(id);
  });
  const uploads = new Uploads(config.filesDir, store, now, dependencies.diskBytes, dependencies.diskFloorBytes);
  const peers = panelPeers(config.panelPeers);
  const explorer = new Explorer(config.filesDir, store, uploads, now);
  await explorer.cleanupWebPartials();
  const sweepTrash = () => explorer.purge().catch(() => {
    console.error('No se ha podido revisar la papelera de Cloud.');
  });
  await sweepTrash();
  const panel = new Panel(config, store, devices, identity.sha256);
  const shares = new Shares(config.filesDir, store, config.torProxy, now, { tls: dependencies.shareTls, pause: dependencies.sharePause });

  function sweep(): void {
    try {
      devices.sweep();
      uploads.sweep();
    } catch {
      console.error('No se ha podido completar el mantenimiento de Cloud.');
    }
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Match the path exactly as received. Decoding or resolving dot segments could cross the auth boundary.
    const path = req.url?.split('?', 1)[0] ?? '';
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const api = path === API || path.startsWith(API + '/');
    const tus = path === UPLOADS_PATH || path.startsWith(UPLOADS_PATH + '/');
    const ping = req.method === 'GET' && path === API + '/ping';
    const me = req.method === 'GET' && path === API + '/me';
    const peerDeviceId = privateChannel?.deviceIdFor(req.socket);
    if (peerDeviceId && !ping && !me && !tus) throw notFound();
    if (tus && req.method !== 'OPTIONS') res.setHeader('Tus-Resumable', TUS);
    const peerDevice = peerDeviceId ? devices.authenticate(req) : undefined;
    if (peerDevice && peerDevice.id !== peerDeviceId) throw unauthorized();
    if (!api) {
      if (!path.startsWith('/') || path.startsWith('//')) throw notFound();
      checkExpectation(req);
      if (path !== FILES_API + 'upload') limitRequestBody(req, res, PANEL_BODY_TIMEOUT);
      if (path.startsWith(FILES_API)) {
        await explorer.handle(req, res, path.slice(FILES_API.length));
        return;
      }
      if (path === SHARES_API || path.startsWith(SHARES_API + '/')) {
        await shares.handle(req, res, path);
        return;
      }
      await panel.handle(req, res, path);
      return;
    }
    if (ping) {
      checkExpectation(req);
      if (hasBody(req)) throw badRequest('Esta petición no admite un cuerpo.');
      json(res, 200, { app: APP, contract: CONTRACT, version: VERSION, serverName: config.serverName });
      return;
    }
    if (req.method === 'POST' && path === API + '/pair') {
      const ip = proxies.clientIp(req);
      devices.checkPairLimit(ip);
      checkExpectation(req);
      limitRequestBody(req, res, PAIR_BODY_TIMEOUT);
      const body = await readJson(req, res, PAIR_BODY_LIMIT).catch(() => devices.rejectCode(ip));
      const codeAddresses = store.current.code?.addresses ?? [];
      const paired = devices.pair(ip, body, identity.sha256);
      // By hand, the home address is the one the phone used to get here.
      const addresses = paired.addresses ?? panel.addressesFor(req.headers.host) ?? codeAddresses;
      json(res, 200, { ...paired, addresses, serverName: config.serverName, serverCertSha256: identity.sha256 });
      return;
    }
    const device = peerDevice ?? devices.authenticate(req);
    checkExpectation(req);
    if (req.method !== 'PATCH' && hasBody(req)) throw badRequest('Esta petición no admite un cuerpo.');
    if (me) {
      json(res, 200, { deviceId: device.id, deviceName: device.name, freeBytes: uploads.freeBytes() });
      return;
    }
    if (tus) {
      await uploads.handle(req, res, path, device);
      return;
    }
    throw notFound();
  }

  function handle(req: IncomingMessage, res: ServerResponse): void {
    void route(req, res).catch((error: unknown) => {
      if (res.destroyed) return;
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (!req.complete && hasBody(req)) {
        const declared = Number(req.headers['content-length']);
        if (!req.headers.expect && !req.headers['transfer-encoding'] && declared <= PAIR_BODY_LIMIT) {
          // Reply now, and let a small already-sent body finish without an immediate socket reset.
          limitRequestBody(req, res, REJECTED_SMALL_BODY_TIMEOUT);
        } else {
          res.shouldKeepAlive = false;
        }
      }
      const failure = isFsError(error, 'ENOSPC', 'EDQUOT') ? storageError() : error;
      if (failure instanceof HttpError) {
        for (const [name, value] of Object.entries(failure.headers)) res.setHeader(name, value);
        json(res, failure.status, { error: { code: failure.code, message: failure.message } });
      } else {
        console.error('Cloud no ha podido procesar una petición.');
        json(res, 500, { error: { code: 'internal_error', message: 'Ha ocurrido un error interno.' } });
      }
    }).finally(() => {
      if (res.shouldKeepAlive && !req.destroyed && !req.readableEnded) req.resume();
    });
  }

  const server = createServer({
    requestTimeout: UPLOAD_REQUEST_TIMEOUT,
    headersTimeout: HEADERS_TIMEOUT,
    connectionsCheckingInterval: CONNECTIONS_CHECK_INTERVAL,
    maxHeaderSize: MAX_HEADER_BYTES,
  }, handle);
  server.on('checkContinue', handle);
  server.on('checkExpectation', handle);
  if (config.tlsPort) privateChannel = createPrivateChannel(server, identity, devices);
  if (peers.restricted) {
    console.log('El puerto de casa solo acepta conexiones de: ' + peers.describe() + '.');
    // Sockets admitted by the private channel arrive through this same event and are not home peers.
    server.on('connection', socket => {
      if (!privateChannel?.deviceIdFor(socket) && !peers.allows(socket.remoteAddress)) socket.destroy();
    });
  }
  sweep();
  let trashSweepInProgress = false;
  const maintenance = setInterval(() => {
    sweep();
    if (trashSweepInProgress) return;
    trashSweepInProgress = true;
    void sweepTrash().finally(() => { trashSweepInProgress = false; });
  }, MINUTE);
  maintenance.unref();
  server.once('close', () => clearInterval(maintenance));
  return { server, tlsServer: privateChannel?.listener };
}
