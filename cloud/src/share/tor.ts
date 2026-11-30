import { randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { connect, type LookupFunction, type Socket } from 'node:net';
import { connect as connectTls, type ConnectionOptions } from 'node:tls';

export interface TorProxy {
  host: string;
  port: number;
}

export interface TorResponse {
  status: number;
  body: Buffer;
}

const CONNECT_TIMEOUT = 60_000;
const noLookup: LookupFunction = (_name, _options, done) => done(new Error('Fuera de Tor no se resuelve ningún nombre.'), '');

/** Reads exactly `length` bytes of the proxy's answer. */
function read(socket: Socket, length: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error('El proxy de Tor ha cortado la conexión.'));
    const tryRead = () => {
      const chunk = socket.read(length) as Buffer | null;
      if (!chunk) return;
      socket.off('readable', tryRead).off('close', fail).off('error', fail);
      resolve(chunk);
    };
    socket.on('readable', tryRead).once('close', fail).once('error', fail);
    tryRead();
  });
}

/**
 * Opens a connection to `host:port` through Tor. The name is resolved by Tor, never here, and a random
 * username makes Tor use a circuit of its own, so two links cannot be tied together by their exit address.
 */
async function tunnel(proxy: TorProxy, host: string, port: number): Promise<Socket> {
  const name = Buffer.from(host, 'latin1');
  if (name.length === 0 || name.length > 255) throw new Error('El nombre del servicio no es válido.');
  const socket = connect({ host: proxy.host, port: proxy.port });
  socket.setTimeout(CONNECT_TIMEOUT, () => socket.destroy(new Error('El proxy de Tor no contesta.')));
  try {
    await new Promise<void>((resolve, reject) => socket.once('connect', resolve).once('error', reject));
    socket.write(Buffer.from([5, 2, 2, 0]));
    const method = await read(socket, 2);
    if (method[0] !== 5 || (method[1] !== 0 && method[1] !== 2)) throw new Error('El proxy de Tor no admite la conexión.');
    if (method[1] === 2) {
      const user = Buffer.from(randomBytes(12).toString('hex'), 'latin1');
      socket.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([1, 0x78])]));
      if ((await read(socket, 2))[1] !== 0) throw new Error('El proxy de Tor ha rechazado la conexión.');
    }
    socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from([port >> 8, port & 255])]));
    const reply = await read(socket, 4);
    if (reply[0] !== 5 || reply[1] !== 0) throw new Error('Tor no ha podido llegar al servicio (código ' + reply[1] + ').');
    const rest = reply[3] === 1 ? 6 : reply[3] === 4 ? 18 : reply[3] === 3 ? (await read(socket, 1))[0] + 2 : -1;
    if (rest < 0) throw new Error('El proxy de Tor ha contestado algo inesperado.');
    await read(socket, rest);
    socket.setTimeout(0);
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

/**
 * One HTTPS request through Tor. There is no way around the proxy: if it fails, the request fails.
 * `tls` exists for the tests, which talk to a server with a certificate of their own.
 */
export async function torRequest(proxy: TorProxy, url: URL, options: {
  method: string;
  headers?: Record<string, string>;
  body?: Buffer;
  timeout: number;
  maxResponse: number;
  tls?: ConnectionOptions;
}): Promise<TorResponse> {
  if (url.protocol !== 'https:') throw new Error('El servicio debe usar https.');
  const raw = await tunnel(proxy, url.hostname, Number(url.port || 443));
  const secure = connectTls({ socket: raw, servername: url.hostname, ALPNProtocols: ['http/1.1'], ...options.tls });
  return new Promise<TorResponse>((resolve, reject) => {
    const deadline = setTimeout(() => secure.destroy(new Error('El servicio tarda demasiado en contestar.')), options.timeout);
    const finish = (error: unknown, response?: TorResponse) => {
      clearTimeout(deadline);
      secure.destroy();
      if (response) resolve(response);
      else reject(error instanceof Error ? error : new Error('No se ha podido hablar con el servicio.'));
    };
    secure.once('error', finish);
    const req = request({
      // No agent: with one, Node ignores `createConnection`, resolves the name itself and connects directly.
      // Should that ever happen again, the lookup below makes the request fail instead of leaving Tor.
      createConnection: () => secure, host: url.hostname, method: options.method, path: url.pathname + url.search,
      lookup: noLookup,
      headers: {
        Host: url.host, Connection: 'close', 'Accept-Encoding': 'identity',
        ...(options.body ? { 'Content-Length': String(options.body.length) } : {}), ...options.headers,
      },
    }, response => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > options.maxResponse) finish(new Error('La respuesta del servicio es demasiado grande.'));
        else chunks.push(chunk);
      });
      response.once('error', finish);
      response.once('end', () => finish(undefined, { status: response.statusCode ?? 0, body: Buffer.concat(chunks) }));
    });
    req.once('error', finish);
    req.end(options.body);
  });
}
