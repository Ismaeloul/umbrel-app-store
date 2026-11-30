import { constants } from 'node:crypto';
import type { Server as HttpServer } from 'node:http';
import type { Socket } from 'node:net';
import { createServer, type TLSSocket } from 'node:tls';
import { certificateSha256, type TlsIdentity } from './certificates.ts';
import type { Devices } from './devices.ts';
import { normalizeIp } from './proxy.ts';

const HANDSHAKE_TIMEOUT = 5_000;
const HANDSHAKES_PER_IP = 4;
const MAX_HANDSHAKES = 512;
const MAX_ADMITTED = 128;

interface Handshake {
  /** The handshake ended or its connection closed: it stops counting. */
  release(): void;
  /** Closes the connection to make room for a newer one. */
  evict(): void;
}

const connectionKey = (socket: Socket) =>
  [socket.remoteAddress, socket.remotePort, socket.localAddress, socket.localPort].join('|');

export function createPrivateChannel(home: HttpServer, identity: TlsIdentity, devices: Devices) {
  const deviceBySocket = new WeakMap<Socket, string>();
  const socketsByDevice = new Map<string, Set<TLSSocket>>();
  // Handshakes in progress, oldest first, as a whole and for each IP.
  const handshakes = new Map<string, Handshake>();
  const handshakesByIp = new Map<string, Set<Handshake>>();
  let admitted = 0;
  const listener = createServer({
    key: identity.key,
    cert: identity.cert,
    minVersion: 'TLSv1.3',
    maxVersion: 'TLSv1.3',
    requestCert: true,
    ca: [],
    rejectUnauthorized: false,
    handshakeTimeout: HANDSHAKE_TIMEOUT,
    secureOptions: constants.SSL_OP_NO_TICKET,
    ALPNProtocols: ['http/1.1'],
  }, socket => {
    // The handshake is over: this connection stops counting against its IP, whether or not it is admitted.
    handshakes.get(connectionKey(socket))?.release();
    const der = socket.getPeerCertificate().raw;
    const device = !socket.isSessionReused() && der ? devices.findByCertificate(certificateSha256(der)) : undefined;
    if (!device || !home.listening || admitted >= MAX_ADMITTED) {
      socket.destroy();
      return;
    }
    admitted++;
    const sockets = socketsByDevice.get(device.id) ?? new Set<TLSSocket>();
    sockets.add(socket);
    socketsByDevice.set(device.id, sockets);
    deviceBySocket.set(socket, device.id);
    socket.once('close', () => {
      admitted--;
      sockets.delete(socket);
      if (sockets.size === 0) socketsByDevice.delete(device.id);
    });
    // Only admitted TLS sockets are handed to the HTTP parser, sharing its limits with the home listener.
    home.emit('connection', socket);
  });
  // Handshakes and admitted connections have a limit each, enforced below. This one only backs them up.
  listener.maxConnections = MAX_HANDSHAKES + MAX_ADMITTED;
  // Without this listener Node reports the handshake timeout but leaves the connection open.
  listener.on('tlsClientError', (_error, socket) => socket.destroy());

  // Take the TCP connection before TLS does, to bound the handshakes of each IP and give each an absolute deadline.
  const tlsListeners = listener.listeners('connection') as ((socket: Socket) => void)[];
  if (tlsListeners.length !== 1) throw new Error('El servidor TLS no expone un único receptor de conexiones.');
  listener.removeAllListeners('connection');
  listener.on('connection', (raw: Socket) => {
    const ip = normalizeIp(raw.remoteAddress) ?? 'desconocida';
    const sameIp = handshakesByIp.get(ip) ?? new Set<Handshake>();
    // At a limit the newcomer gets in and the oldest handshake goes: a real client finishes in milliseconds,
    // so holding silent sockets no longer keeps anyone out.
    if (sameIp.size >= HANDSHAKES_PER_IP) sameIp.values().next().value!.evict();
    if (handshakes.size >= MAX_HANDSHAKES) handshakes.values().next().value!.evict();
    const key = connectionKey(raw);
    const deadline = setTimeout(() => raw.destroy(), HANDSHAKE_TIMEOUT);
    const handshake: Handshake = {
      release() {
        if (handshakes.get(key) !== handshake) return;
        handshakes.delete(key);
        clearTimeout(deadline);
        sameIp.delete(handshake);
        if (sameIp.size === 0 && handshakesByIp.get(ip) === sameIp) handshakesByIp.delete(ip);
      },
      evict() {
        handshake.release();
        raw.destroy();
      },
    };
    handshakes.set(key, handshake);
    sameIp.add(handshake);
    handshakesByIp.set(ip, sameIp);
    raw.once('close', handshake.release);
    tlsListeners[0].call(listener, raw);
  });
  listener.on('newSession', (_id, _data, callback) => callback());
  listener.on('resumeSession', (_id, callback) => callback(null, null));

  return {
    listener,
    deviceIdFor(socket: Socket): string | undefined { return deviceBySocket.get(socket); },
    disconnect(deviceId: string): void {
      for (const socket of socketsByDevice.get(deviceId) ?? []) socket.destroy();
    },
  };
}
