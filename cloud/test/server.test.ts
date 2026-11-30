import assert from 'node:assert/strict';
import { createHash, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { link, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { Agent, request, type Server } from 'node:http';
import { Agent as HttpsAgent, request as requestHttps } from 'node:https';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { connect as connectTls, type ConnectionOptions, type Server as TlsServer } from 'node:tls';
import { generateCertificate, type TlsIdentity } from '../src/certificates.ts';
import { type Config, DAY, MINUTE, readConfig, TUS } from '../src/config.ts';
import { createCloudServer } from '../src/server.ts';
import type { Device } from '../src/state.ts';

const api = '/api/v1';
const uploads = api + '/uploads';
const panel = '/panel/api';
const files = panel + '/files/';
const panelHeaders = { 'X-Cloud-Panel': '1', 'Content-Type': 'application/json' };
const defaultId = 'd692c35a-e8d6-4ff5-8907-d8d90bff78c2';

async function fixture(t: TestContext, diskBytes?: () => bigint, options?: Pick<Config, 'trustedProxies' | 'tlsPort'>) {
  const directory = await mkdtemp(join(tmpdir(), 'cloud-test-'));
  const filesDir = join(directory, 'files');
  const dataDir = join(directory, 'data');
  let now = Date.now();
  let server: Server | undefined;
  let tlsServer: TlsServer | undefined;
  let agent: Agent;
  let httpsAgent: HttpsAgent;
  let port: number;
  let tlsPort = 0;
  async function close() {
    if (!server?.listening) return;
    agent.destroy();
    httpsAgent.destroy();
    const tlsClosed = tlsServer?.listening ? once(tlsServer, 'close') : undefined;
    if (tlsServer?.listening) tlsServer.close();
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    await tlsClosed;
  }
  async function restart() {
    await close();
    ({ server, tlsServer } = await createCloudServer({ port: 0, filesDir, dataDir, serverName: 'Umbrel de prueba', ...options }, {
      now: () => now, diskBytes,
    }));
    await once(server.listen(0, '127.0.0.1'), 'listening');
    const address = server.address();
    assert(address && typeof address === 'object');
    port = address.port;
    if (tlsServer) {
      await once(tlsServer.listen(0, '127.0.0.1'), 'listening');
      const tlsAddress = tlsServer.address();
      assert(tlsAddress && typeof tlsAddress === 'object');
      tlsPort = tlsAddress.port;
    }
    agent = new Agent({ keepAlive: true });
    httpsAgent = new HttpsAgent({ keepAlive: true, maxCachedSessions: 0 });
  }
  t.after(async () => {
    await close();
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  await restart();
  function send(path: string, options: { method?: string; headers?: Record<string, string | string[]>; body?: string } = {},
    certificate?: TlsIdentity) {
    const { method, headers, body } = options;
    // Node's fetch sends Connection: close for HEAD. On Windows that can reset the
    // connection before the response is read, even on a minimal node:http server.
    return new Promise<Response>((resolve, reject) => {
      const transport = certificate ? requestHttps : request;
      const req = transport({
        hostname: '127.0.0.1', port: certificate ? tlsPort : port, path,
        agent: certificate ? httpsAgent : agent, method, headers,
        key: certificate?.key, cert: certificate?.cert, rejectUnauthorized: false,
      }, response => {
        const responseHeaders = new Headers();
        for (let i = 0; i < response.rawHeaders.length; i += 2) {
          responseHeaders.append(response.rawHeaders[i], response.rawHeaders[i + 1]);
        }
        const chunks: Buffer[] = [];
        response.on('data', chunk => chunks.push(chunk));
        response.once('error', reject);
        response.once('end', () => {
          resolve(new Response(chunks.length ? Buffer.concat(chunks) : null, {
            status: response.statusCode, headers: responseHeaders,
          }));
        });
      });
      req.once('error', reject);
      req.end(body);
    });
  }
  const raw = async (path: string, token?: string) =>
    (await send(path, { headers: token ? tusHeaders(token) : {} })).status;
  async function generate(host = '127.0.0.1:' + port) {
    const res = await send(panel + '/pair-code', {
      method: 'POST', headers: panelHeaders, body: JSON.stringify({ host }),
    });
    assert.equal(res.status, 200);
    return await res.json() as { code: string; expiresAt: number; uri: string; qr: string };
  }
  // Contrato 1.4.2 (APP-05): no se empareja sin certificado. Si la prueba no trae uno, se genera aquí.
  async function pair(code: string, name = 'Galaxy Z Fold8', ip?: string, given?: TlsIdentity) {
    const certificate = given ?? await generateCertificate('CN=prueba');
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (ip) headers['X-Forwarded-For'] = ip;
    return send(api + '/pair', {
      method: 'POST', headers, body: JSON.stringify({
        code, deviceName: name, platform: 'android',
        clientCert: new X509Certificate(certificate.cert).raw.toString('base64'),
      }),
    });
  }
  async function device(name?: string, certificate?: TlsIdentity) {
    const { code, uri } = await generate();
    const res = await pair(code, name, undefined, certificate);
    assert.equal(res.status, 200);
    const data = await res.json() as { token: string; deviceId: string; serverName: string; serverCertSha256: string };
    assert.equal(data.serverCertSha256, new URL(uri).searchParams.get('fp'));
    assert.match(data.serverCertSha256, /^[a-f0-9]{64}$/);
    return data;
  }
  function create(token: string, name: string, length: number) {
    return send(uploads, {
      method: 'POST',
      headers: {
        ...tusHeaders(token),
        'Upload-Length': String(length),
        'Upload-Metadata': 'filename ' + Buffer.from(name).toString('base64'),
      },
    });
  }
  async function start(token: string, name: string, length: number) {
    const res = await create(token, name, length);
    assert.equal(res.status, 201);
    assert.equal(res.headers.get('Tus-Resumable'), TUS);
    const location = res.headers.get('Location');
    assert(location?.startsWith(uploads + '/'));
    return location!;
  }
  function patch(token: string, location: string, offset: number, body: string, certificate?: TlsIdentity) {
    return send(location, {
      method: 'PATCH', body,
      headers: {
        ...tusHeaders(token), 'Content-Type': 'application/offset+octet-stream', 'Upload-Offset': String(offset),
      },
    }, certificate);
  }
  function head(token: string, location: string, certificate?: TlsIdentity) {
    return send(location, { method: 'HEAD', headers: tusHeaders(token) }, certificate);
  }
  function cancel(token: string, location: string) {
    return send(location, { method: 'DELETE', headers: tusHeaders(token) });
  }
  return {
    send, raw, generate, pair, device, create, start, patch, head, cancel, restart, filesDir, dataDir,
    port: () => port, tlsPort: () => tlsPort, httpServer: () => server!, now: () => now,
    advance: (elapsed: number) => { now += elapsed; },
  };
}

function tusHeaders(token: string): Record<string, string> {
  return { Authorization: 'Bearer ' + token, 'Tus-Resumable': TUS };
}

async function expectError(res: Response, status: number, code: string): Promise<void> {
  assert.equal(res.status, status);
  const body = await res.json();
  assert.equal(body.error.code, code);
  assert.equal(typeof body.error.message, 'string');
}

function finalName(res: Response): string {
  const header = res.headers.get('Cloud-Final-Name');
  assert(header);
  return decodeURIComponent(header);
}

function probeTls(port: number, token: string, options: ConnectionOptions = {}) {
  return new Promise<{ bytes: Buffer; protocol: string | null; sawError: boolean }>((resolve, reject) => {
    const socket = connectTls({ host: '127.0.0.1', port, rejectUnauthorized: false, ...options });
    const chunks: Buffer[] = [];
    let protocol: string | null = null;
    let sawError = false;
    socket.on('data', (data: Buffer) => chunks.push(data));
    socket.on('error', () => { sawError = true; });
    socket.setTimeout(4_000, () => {
      socket.destroy();
      reject(new Error('El puerto TLS no cerró una conexión no admitida.'));
    });
    socket.once('secureConnect', () => {
      protocol = socket.getProtocol();
      socket.write('GET /api/v1/ping HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ' + token + '\r\n\r\n');
    });
    socket.once('close', () => resolve({ bytes: Buffer.concat(chunks), protocol, sawError }));
  });
}

test('ping público con la versión y el nombre configurado', async t => {
  const f = await fixture(t);
  const res = await f.send(api + '/ping');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    app: 'cloud', contract: 1, version: '0.2.0', serverName: 'Umbrel de prueba',
  });
});

test('emparejado correcto, token de 32 bytes, solo su hash en disco y /me', async t => {
  const f = await fixture(t);
  const { code, expiresAt } = await f.generate();
  assert.match(code, /^\d{6}$/);
  assert.equal(expiresAt - f.now(), 5 * MINUTE);
  await f.restart();
  const pair = await f.pair(code);
  assert.equal(pair.status, 200);
  const { token, deviceId, serverName } = await pair.json();
  assert.equal(Buffer.from(token, 'base64url').length, 32);
  assert.equal(serverName, 'Umbrel de prueba');
  const state = await readFile(join(f.dataDir, 'state.json'), 'utf8');
  assert(!state.includes(token));
  assert.match(JSON.parse(state).devices[0].tokenHash, /^[a-f0-9]{64}$/);
  assert.equal(JSON.parse(state).code, null);
  const me = await f.send(api + '/me', { headers: tusHeaders(token) });
  assert.equal(me.status, 200);
  const info = await me.json();
  assert.equal(info.deviceId, deviceId);
  assert.equal(info.deviceName, 'Galaxy Z Fold8');
  assert(Number.isSafeInteger(info.freeBytes) && info.freeBytes > 0);
});

test('código caducado al llegar a cinco minutos', async t => {
  const f = await fixture(t);
  const { code } = await f.generate();
  f.advance(5 * MINUTE);
  await expectError(await f.pair(code), 400, 'invalid_code');
});

test('un código es de un solo uso aunque se envíe a la vez', async t => {
  const f = await fixture(t);
  const { code } = await f.generate();
  const replies = await Promise.all([f.pair(code), f.pair(code)]);
  assert.deepEqual(replies.map(res => res.status).sort(), [200, 400]);
  await expectError(replies.find(res => res.status === 400)!, 400, 'invalid_code');
});

test('sexto fallo por IP en un minuto → 429, incluso si se falsifica el primer salto', async t => {
  const f = await fixture(t, undefined, { trustedProxies: ['127.0.0.1'] });
  const { code } = await f.generate();
  const wrong = code === '123456' ? '765432' : '123456';
  for (let i = 1; i <= 5; i++) {
    await expectError(await f.pair(wrong, undefined, '192.0.2.' + i + ', ::ffff:c633:6407'), 400, 'invalid_code');
  }
  const limited = await f.pair(wrong, undefined, '198.51.100.7');
  assert.equal(limited.headers.get('Retry-After'), '60');
  await expectError(limited, 429, 'rate_limited');
  await expectError(await f.pair(code, undefined, '198.51.100.7'), 429, 'rate_limited');
  await expectError(await f.pair(wrong, undefined, '198.51.100.8'), 400, 'invalid_code');
  f.advance(MINUTE);
  // Contrato 1.4 (SRV-03): el quinto fallo quemó aquel código, así que hace falta uno nuevo.
  await expectError(await f.pair(code, undefined, '198.51.100.7'), 400, 'invalid_code');
  assert.equal((await f.pair((await f.generate()).code, undefined, '198.51.100.7')).status, 200);
});

test('un proxy de confianza separa la IP del atacante de la del dueño', async t => {
  const f = await fixture(t, undefined, { trustedProxies: ['127.0.0.1'] });
  const { code } = await f.generate();
  const wrong = code === '123456' ? '765432' : '123456';
  for (let i = 1; i <= 6; i++) {
    const response = await f.send(api + '/pair', {
      method: 'POST',
      headers: { 'X-Forwarded-For': ['198.51.100.42', '192.0.2.' + i + ', 198.51.100.7'] },
      body: JSON.stringify({ code: wrong, deviceName: 'Prueba', platform: 'android' }),
    });
    assert.equal(response.status, i < 6 ? 400 : 429);
  }
  // Contrato 1.4 (SRV-03): los fallos quemaron el código; con uno nuevo, la IP del dueño no está limitada.
  assert.equal((await f.pair((await f.generate()).code, undefined, '198.51.100.42')).status, 200);
});

test('una conexión directa no puede cambiar su IP de emparejado con X-Forwarded-For', async t => {
  const f = await fixture(t);
  const { code } = await f.generate();
  const wrong = code === '123456' ? '765432' : '123456';
  for (let i = 1; i <= 5; i++) {
    await expectError(await f.pair(wrong, undefined, '192.0.2.' + i), 400, 'invalid_code');
  }
  await expectError(await f.pair(wrong, undefined, '192.0.2.6'), 429, 'rate_limited');
  await expectError(await f.pair(code, undefined, '192.0.2.7'), 429, 'rate_limited');
});

test('401 sin token, con token desconocido y con token revocado tras reiniciar', async t => {
  const f = await fixture(t);
  await expectError(await f.send(api + '/me'), 401, 'unauthorized');
  await expectError(await f.send(api + '/me', { headers: tusHeaders('a'.repeat(43)) }), 401, 'unauthorized');
  const { token, deviceId } = await f.device();
  assert.equal((await f.send(panel + '/devices/' + deviceId, { method: 'DELETE', headers: panelHeaders })).status, 204);
  await f.restart();
  await expectError(await f.send(api + '/me', { headers: tusHeaders(token) }), 401, 'unauthorized');
  await expectError(await f.create(token, 'privado.txt', 10), 401, 'unauthorized');
});

test('ningún otro método o ruta bajo /api/v1 responde sin token', async t => {
  const f = await fixture(t);
  const cases: [string, string][] = [
    ['GET', api], ['GET', api + '/'], ['GET', api + '/desconocida'], ['GET', api + '/pair'],
    ['POST', api + '/ping'], ['HEAD', api + '/ping'], ['OPTIONS', uploads], ['POST', uploads],
    ['HEAD', uploads + '/' + defaultId], ['PATCH', uploads + '/' + defaultId],
    ['DELETE', uploads + '/' + defaultId], ['GET', api + '/panel/api/state'],
  ];
  for (const [method, path] of cases) {
    assert.equal((await f.send(path, { method })).status, 401, method + ' ' + path);
  }
  assert.equal(await f.raw(api + '/../../panel/api/state'), 401);
  assert.equal(await f.raw(api + '/%2e%2e/%2e%2e/panel/api/state'), 401);
  assert.equal(await f.raw(api + '/..%2f..%2fpanel/api/state'), 401);
  assert.equal(await f.raw('//panel/api/state'), 404);
  assert.equal(await f.raw('/%70anel/api/state'), 404);
  assert.equal(await f.raw('http://127.0.0.1/panel/api/state'), 404);
  const { token } = await f.device();
  assert.equal(await f.raw(uploads + '/%2e%2e%2fstate.json', token), 404);
  assert.equal(await f.raw(uploads + '/..\\..\\state.json', token), 404);
});

test('varios PATCH, publicación solo al finalizar y nombre en HEAD durante 24 horas', async t => {
  const f = await fixture(t);
  const { token } = await f.device();
  const location = await f.start(token, 'Canción #1.txt', 9);
  assert.deepEqual(await readdir(f.filesDir), ['.subiendo']);
  assert.equal((await readdir(join(f.filesDir, '.subiendo'))).length, 1);
  const first = await f.patch(token, location, 0, 'abc');
  assert.equal(first.status, 204);
  assert.equal(first.headers.get('Upload-Offset'), '3');
  assert.equal(first.headers.get('Cloud-Final-Name'), null);
  const second = await f.patch(token, location, 3, 'def');
  assert.equal(second.status, 204);
  assert.deepEqual(await readdir(f.filesDir), ['.subiendo']);
  const last = await f.patch(token, location, 6, 'ghi');
  assert.equal(last.status, 204);
  assert.equal(last.headers.get('Upload-Offset'), '9');
  assert.equal(last.headers.get('Cloud-Final-Name'), 'Canci%C3%B3n%20%231.txt');
  assert.equal(await readFile(join(f.filesDir, finalName(last)), 'utf8'), 'abcdefghi');
  assert.deepEqual(await readdir(join(f.filesDir, '.subiendo')), []);
  await f.restart();
  f.advance(DAY - 1);
  const head = await f.head(token, location);
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('Cache-Control'), 'no-store');
  assert.equal(head.headers.get('Upload-Offset'), '9');
  assert.equal(head.headers.get('Upload-Length'), '9');
  assert.equal(head.headers.get('Cloud-Final-Name'), last.headers.get('Cloud-Final-Name'));
  f.advance(1);
  assert.equal((await f.head(token, location)).status, 404);
  assert.equal(await readFile(join(f.filesDir, 'Canción #1.txt'), 'utf8'), 'abcdefghi');
});

test('reanuda con HEAD después de cortar un PATCH real por TCP y reiniciar el servidor', { timeout: 8_000 }, async t => {
  const f = await fixture(t);
  const { token } = await f.device();
  const location = await f.start(token, 'corte.bin', 10);
  const socket = connect(f.port(), '127.0.0.1');
  t.after(() => { socket.destroy(); });
  await once(socket, 'connect');
  const crlf = '\r\n';
  socket.write([
    'PATCH ' + location + ' HTTP/1.1', 'Host: 127.0.0.1', 'Authorization: Bearer ' + token,
    'Tus-Resumable: 1.0.0', 'Content-Type: application/offset+octet-stream',
    'Content-Length: 10', 'Upload-Offset: 0', '', 'abcde',
  ].join(crlf));
  const partial = join(f.filesDir, '.subiendo', location.split('/').at(-1) + '.part');
  for (let i = 0; i < 300 && (await stat(partial)).size < 5; i++) await delay(10);
  assert.equal((await stat(partial)).size, 5);
  socket.destroy();
  const head = await f.head(token, location);
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('Upload-Offset'), '5');
  await f.restart();
  assert.equal((await f.head(token, location)).headers.get('Upload-Offset'), '5');
  const last = await f.patch(token, location, 5, 'fghij');
  assert.equal(last.status, 204);
  assert.equal(await readFile(join(f.filesDir, finalName(last)), 'utf8'), 'abcdefghij');
});

test('PATCH tiene 30 minutos para el cuerpo, cabeceras cortas y cierre al vencer el plazo', { timeout: 6_000 }, async t => {
  const f = await fixture(t);
  const server = f.httpServer();
  assert.equal(server.requestTimeout, 30 * MINUTE);
  assert.equal(server.headersTimeout, 15_000);

  const { token } = await f.device();
  const location = await f.start(token, 'plazo.bin', 2);
  // Exercise the same Node parser with short deadlines on this listener.
  server.requestTimeout = 250;
  server.headersTimeout = 100;
  const timeout = new Promise<Error>((resolve) => {
    server.once('clientError', (error, socket) => {
      socket.destroy();
      resolve(error);
    });
  });
  const socket = connect(f.port(), '127.0.0.1');
  t.after(() => { socket.destroy(); });
  await once(socket, 'connect');
  socket.on('error', () => {}); // Closing the connection can surface as ECONNRESET on Windows.
  const closed = new Promise<void>(resolve => socket.once('close', () => resolve()));
  socket.write([
    'PATCH ' + location + ' HTTP/1.1', 'Host: 127.0.0.1', 'Authorization: Bearer ' + token,
    'Tus-Resumable: 1.0.0', 'Content-Type: application/offset+octet-stream',
    'Content-Length: 2', 'Upload-Offset: 0', '', 'a',
  ].join('\r\n'));

  assert.equal((await timeout as NodeJS.ErrnoException).code, 'ERR_HTTP_REQUEST_TIMEOUT');
  await closed;
  assert.equal((await f.head(token, location)).headers.get('Upload-Offset'), '1');
  assert.equal((await f.patch(token, location, 1, 'b')).status, 204);
});

test('publicación concurrente sin pisar nombres externos o de otra subida', async t => {
  const f = await fixture(t);
  const { token } = await f.device();
  await writeFile(join(f.filesDir, 'nombre.ext'), 'externo');
  const first = await f.start(token, 'nombre.ext', 1);
  const second = await f.start(token, 'nombre.ext', 1);
  const results = await Promise.all([f.patch(token, first, 0, 'a'), f.patch(token, second, 0, 'b')]);
  assert.deepEqual(results.map(finalName).sort(), ['nombre (2).ext', 'nombre (3).ext']);
  assert.equal(await readFile(join(f.filesDir, 'nombre.ext'), 'utf8'), 'externo');
  for (let i = 0; i < results.length; i++) {
    assert.equal(results[i].status, 204);
    assert.equal(await readFile(join(f.filesDir, finalName(results[i])), 'utf8'), i === 0 ? 'a' : 'b');
  }
});

test('sanea traversal, barras, vacío, nombres largos, caracteres de Windows y nombres reservados', async t => {
  const f = await fixture(t);
  const { token } = await f.device();
  const cases = [
    ['../../x', 'x'], ['..\\carpeta\\y.doc', 'carpetay.doc'], ['', 'archivo'],
    ['mo<>:"|?*\x00\x1Fvi..l.txt', 'movi.l.txt'], [' . ..z.  ', 'z'], ['CON.txt', '_CON.txt'],
  ];
  for (const [sent, expected] of cases) {
    const location = await f.start(token, sent, 2);
    const done = await f.patch(token, location, 0, 'ok');
    assert.equal(done.status, 204);
    assert.equal(finalName(done), expected);
    assert.equal(await readFile(join(f.filesDir, expected), 'utf8'), 'ok');
  }
  const name = '🎧'.repeat(100) + '.mp3';
  const path = await f.start(token, name, 1);
  const another = await f.start(token, name, 1);
  const first = finalName(await f.patch(token, path, 0, 'a'));
  const second = finalName(await f.patch(token, another, 0, 'b'));
  assert(first.endsWith('.mp3') && second.endsWith(' (2).mp3'));
  assert(Buffer.byteLength(first) <= 200 && Buffer.byteLength(second) <= 200);
  assert(!first.includes('�') && !second.includes('�'));
});

test('solo el dueño accede a la subida y DELETE cancela y retira el parcial', async t => {
  const f = await fixture(t);
  const { token } = await f.device();
  const other = await f.device('Otro móvil');
  const location = await f.start(token, 'privado.bin', 3);
  assert.equal((await f.patch(token, location, 0, 'a')).status, 204);
  assert.equal((await f.head(other.token, location)).status, 404);
  await expectError(await f.patch(other.token, location, 1, 'b'), 404, 'not_found');
  await expectError(await f.cancel(other.token, location), 404, 'not_found');
  assert.equal((await f.head(token, location)).headers.get('Upload-Offset'), '1');
  assert.equal((await f.cancel(token, location)).status, 204);
  assert.equal((await f.head(token, location)).status, 404);
  assert.deepEqual(await readdir(join(f.filesDir, '.subiendo')), []);
  assert.deepEqual(await readdir(f.filesDir), ['.subiendo']);
});

test('tus anuncia extensiones y valida versión, tipo de PATCH, offset, longitud y metadatos', async t => {
  const f = await fixture(t);
  const { token } = await f.device();
  const options = await f.send(uploads, { method: 'OPTIONS', headers: tusHeaders(token) });
  assert.equal(options.status, 204);
  assert.equal(options.headers.get('Tus-Extension'), 'creation,termination');
  assert.equal(options.headers.get('Tus-Version'), TUS);
  const malformed = await f.send(uploads, {
    method: 'POST', headers: { ...tusHeaders(token), 'Upload-Length': '1', 'Upload-Metadata': 'filename %' },
  });
  await expectError(malformed, 400, 'bad_request');
  const location = await f.start(token, 'tus.txt', 3);
  const unsupported = await f.send(location, { method: 'HEAD', headers: { Authorization: 'Bearer ' + token } });
  assert.equal(unsupported.status, 412);
  assert.equal(unsupported.headers.get('Tus-Version'), TUS);
  const wrongContent = await f.send(location, {
    method: 'PATCH', body: 'x', headers: { ...tusHeaders(token), 'Upload-Offset': '0' },
  });
  assert.equal(wrongContent.status, 415);
  assert.equal((await f.patch(token, location, 1, 'x')).status, 409);
  assert.equal((await f.patch(token, location, 0, '1234')).status, 400);
  assert.equal((await f.head(token, location)).headers.get('Upload-Offset'), '0');
});

test('507 cuando falta espacio o las subidas activas ya lo han reservado', async t => {
  const f = await fixture(t, () => 10n);
  const { token } = await f.device();
  await expectError(await f.create(token, 'enorme.zip', 11), 507, 'insufficient_storage');
  const location = await f.start(token, 'primero.bin', 7);
  await expectError(await f.create(token, 'segundo.bin', 4), 507, 'insufficient_storage');
  assert.equal((await f.cancel(token, location)).status, 204);
  assert.equal((await f.create(token, 'segundo.bin', 4)).status, 201);
});

test('límite de ocho subidas abiertas por dispositivo y cupo liberado al cerrar', async t => {
  const f = await fixture(t);
  const { token } = await f.device();
  const another = await f.device('Otro móvil');
  const replies = await Promise.all(Array.from({ length: 9 }, (_, i) => f.create(token, 'archivo' + i, 1)));
  const accepted = replies.filter(reply => reply.status === 201).map(reply => reply.headers.get('Location')!);
  assert.equal(accepted.length, 8);
  await expectError(replies.find(reply => reply.status !== 201)!, 429, 'rate_limited');
  assert.equal((await f.create(another.token, 'otro', 1)).status, 201);
  assert.equal((await f.cancel(token, accepted[0])).status, 204);
  assert.equal((await f.create(token, 'cancelado', 1)).status, 201);
  assert.equal((await f.patch(token, accepted[1], 0, 'X')).status, 204);
  assert.equal((await f.create(token, 'completado', 1)).status, 201);
});

test('se limita la creación repetida aunque los archivos vacíos finalicen inmediatamente', async t => {
  const f = await fixture(t);
  const { token } = await f.device();
  for (let i = 0; i < 60; i++) {
    assert.equal((await f.create(token, 'vacio-' + i, 0)).status, 201);
  }
  const limited = await f.create(token, 'vacio-extra', 0);
  assert.equal(limited.headers.get('Retry-After'), '60');
  await expectError(limited, 429, 'rate_limited');
  f.advance(MINUTE);
  assert.equal((await f.create(token, 'vacio-extra', 0)).status, 201);
});

test('PATCH limita los cuerpos chunked a 8 MiB y conserva el offset al rechazar un exceso', { timeout: 8_000 }, async t => {
  const f = await fixture(t);
  const { token } = await f.device();
  const size = 8 * 1024 * 1024;
  const location = await f.start(token, 'trozos.bin', size + 2);
  const rejected = await f.send(location, {
    method: 'PATCH', body: 'A'.repeat(size + 1),
    headers: {
      ...tusHeaders(token), 'Transfer-Encoding': 'chunked',
      'Content-Type': 'application/offset+octet-stream', 'Upload-Offset': '0',
    },
  });
  await expectError(rejected, 413, 'payload_too_large');
  assert.equal((await f.head(token, location)).headers.get('Upload-Offset'), '0');
  const id = location.split('/').at(-1);
  assert.equal((await stat(join(f.filesDir, '.subiendo', id + '.part'))).size, 0);
  const chunk = await f.patch(token, location, 0, 'A'.repeat(size));
  assert.equal(chunk.status, 204);
  assert.equal(chunk.headers.get('Upload-Offset'), String(size));
  assert.equal((await f.patch(token, location, size, 'BC')).status, 204);
});

test('valida token, longitud y cabeceras antes de emitir 100 Continue', { timeout: 6_000 }, async t => {
  const f = await fixture(t);
  const { token } = await f.device();
  const size = 8 * 1024 * 1024 + 1;
  const location = await f.start(token, 'espera.bin', size);
  const server = f.httpServer();
  const base = [
    'PATCH ' + location + ' HTTP/1.1', 'Host: 127.0.0.1', 'Expect: 100-continue',
    'Tus-Resumable: 1.0.0', 'Content-Type: application/offset+octet-stream', 'Upload-Offset: 0',
  ];
  // Inspect the real response before the deliberate early close. Windows loopback can drop that last packet.
  async function check(headers: string[], status: number) {
    const response = new Promise<{ status: number; continued: boolean; keepAlive: boolean }>(resolve => {
      server.prependOnceListener('checkContinue', (_req, res) => {
        let continued = false;
        const writeContinue = res.writeContinue.bind(res);
        res.writeContinue = callback => { continued = true; writeContinue(callback); };
        res.once('finish', () => resolve({ status: res.statusCode, continued, keepAlive: res.shouldKeepAlive }));
      });
    });
    const socket = connect(f.port(), '127.0.0.1');
    socket.on('error', () => {});
    await once(socket, 'connect');
    try {
      socket.write([...base, ...headers, '', ''].join('\r\n'));
      assert.deepEqual(await response, { status, continued: false, keepAlive: false });
    } finally {
      socket.destroy();
    }
  }
  await check(['Content-Length: 1'], 401);
  await check(['Content-Length: ' + size, 'Authorization: Bearer ' + token], 413);
  await check(['Content-Length: 1', 'Authorization: Bearer ' + token, 'Upload-Offset: 1'], 400);

  await expectError(await f.send(api + '/me', {
    headers: { Authorization: ['Bearer ' + token, 'Bearer ' + token] },
  }), 401, 'unauthorized');
});

test('el arranque elimina parciales inactivos durante siete días', async t => {
  const f = await fixture(t);
  const { token } = await f.device();
  const location = await f.start(token, 'caduca.bin', 3);
  assert.equal((await f.patch(token, location, 0, 'a')).status, 204);
  f.advance(7 * DAY);
  await f.restart();
  assert.equal((await f.head(token, location)).status, 404);
  assert.deepEqual(await readdir(join(f.filesDir, '.subiendo')), []);
});

test('recupera una publicación interrumpida tras el enlace y antes de guardar el recibo', async t => {
  const f = await fixture(t);
  const { token } = await f.device();
  const location = await f.start(token, 'recuperado.txt', 2);
  const id = location.split('/').at(-1)!;
  const partial = join(f.filesDir, '.subiendo', id + '.part');
  await writeFile(partial, 'ok');
  await link(partial, join(f.filesDir, 'recuperado.txt'));
  const statePath = join(f.dataDir, 'state.json');
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  Object.assign(state.uploads[id], { offset: 2, pendingName: 'recuperado.txt' });
  await writeFile(statePath, JSON.stringify(state));
  await f.restart();
  assert.equal(finalName(await f.head(token, location)), 'recuperado.txt');
  assert.deepEqual((await readdir(f.filesDir)).sort(), ['.subiendo', 'recuperado.txt']);
  const data = await (await f.send(panel + '/state')).json();
  assert.equal(data.receipts.length, 1);
});

test('subida vacía finaliza en el POST y se confirma con HEAD', async t => {
  const f = await fixture(t);
  const { token } = await f.device();
  const uploaded = await f.create(token, 'vacio.txt', 0);
  assert.equal(uploaded.status, 201);
  assert.equal(finalName(uploaded), 'vacio.txt');
  assert.equal(finalName(await f.head(token, uploaded.headers.get('Location')!)), 'vacio.txt');
  assert.equal((await stat(join(f.filesDir, 'vacio.txt'))).size, 0);
});

test('panel guarda direcciones, devuelve un QR local y descarga un recibido por identificador', async t => {
  const f = await fixture(t);
  const settings = await f.send(panel + '/settings', {
    method: 'PUT', headers: panelHeaders, body: JSON.stringify({ addresses: ['100.99.38.76:7799'] }),
  });
  assert.equal(settings.status, 200);
  assert.deepEqual(await settings.json(), { addresses: ['100.99.38.76:7799'] });
  assert.equal((await f.send(panel + '/settings', { method: 'PUT', body: '{}' })).status, 400);
  assert.equal((await f.send(panel + '/settings', {
    method: 'PUT', headers: panelHeaders, body: JSON.stringify({ addresses: ['http://127.0.0.1:80/otro'] }),
  })).status, 400);
  const generated = await f.generate('192.168.1.188:7799');
  const uri = new URL(generated.uri);
  assert.equal(uri.protocol, 'cloud:');
  assert.equal(uri.hostname, 'pair');
  // Contrato 1.4.1: el código del QR es otro, distinto del que se enseña en pantalla.
  assert.match(uri.searchParams.get('code')!, /^\d{6}$/);
  assert.notEqual(uri.searchParams.get('code'), generated.code);
  assert.equal(uri.searchParams.get('name'), 'Umbrel de prueba');
  assert.deepEqual(uri.searchParams.getAll('h'), ['192.168.1.188:7799', '100.99.38.76:7799']);
  assert.match(generated.qr, /^data:image\/png;base64,iVBORw0KGgo/);
  const { token } = await f.device();
  const location = await f.start(token, 'Grabación.txt', 4);
  assert.equal((await f.patch(token, location, 0, 'hola')).status, 204);
  const dashboard = await (await f.send(panel + '/state')).json();
  assert.equal(dashboard.devices[0].name, 'Galaxy Z Fold8');
  assert.equal(dashboard.devices[0].tokenHash, undefined);
  assert.equal(dashboard.receipts[0].name, 'Grabación.txt');
  assert.equal(dashboard.receipts[0].size, 4);
  const downloadPath = panel + '/receipts/' + dashboard.receipts[0].id + '/download';
  const download = await f.send(downloadPath);
  assert.equal(download.status, 200);
  assert.match(download.headers.get('Content-Disposition')!, /Grabaci%C3%B3n\.txt/);
  assert.equal(await download.text(), 'hola');
  await rename(join(f.filesDir, 'Grabación.txt'), join(f.filesDir, 'otro.txt'));
  await writeFile(join(f.filesDir, 'Grabación.txt'), 'otro');
  await expectError(await f.send(downloadPath), 404, 'not_found');
});

test('direcciones adicionales HTTPS y HTTP preservan orden y se codifican en h=', async t => {
  const f = await fixture(t);
  const entries = ['https://ejemplo.org:8443', 'umbrel.local:7799', 'https://otra.example', 'https://[2001:db8::1]:443'];
  const res = await f.send(panel + '/settings', {
    method: 'PUT', headers: panelHeaders, body: JSON.stringify({ addresses: entries }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { addresses: entries });
  await f.restart();
  const { uri } = await f.generate('umbrel.local:7799');
  assert.deepEqual(new URL(uri).searchParams.getAll('h'), ['umbrel.local:7799', entries[0], ...entries.slice(2)]);
  assert.match(uri, /&h=https%3A%2F%2Fejemplo\.org%3A8443(?:&|$)/);
  assert.match(uri, /&h=https%3A%2F%2F%5B2001%3Adb8%3A%3A1%5D%3A443$/);

  for (const address of [
    'http://umbrel.local:7799', 'umbrel.local', 'https://ejemplo.org/', 'https://ejemplo.org/subida',
    'https://usuario@ejemplo.org', 'https://ejemplo.org?x=1', 'https://ejemplo.org#x',
    'https://ejemplo.org:0', 'https://ejemplo.org:65536', 'https://ejemplo.org\\subida',
  ]) {
    await expectError(await f.send(panel + '/settings', {
      method: 'PUT', headers: panelHeaders, body: JSON.stringify({ addresses: [address] }),
    }), 400, 'bad_request');
  }
});

test('CLOUD_TLS_PORT por defecto, desactivación y certificado de servidor persistente de 20 años', async t => {
  assert.equal(readConfig({}).tlsPort, 7443);
  assert.equal(readConfig({ CLOUD_TLS_PORT: '' }).tlsPort, 0);
  assert.equal(readConfig({ CLOUD_TLS_PORT: '0' }).tlsPort, 0);
  assert.equal(readConfig({ CLOUD_TLS_PORT: '8443' }).tlsPort, 8443);
  assert.throws(() => readConfig({ CLOUD_TLS_PORT: '7799' }));
  const f = await fixture(t, undefined, { tlsPort: 0 });
  assert.equal(f.tlsPort(), 0);
  const { code, uri } = await f.generate('umbrel.local');
  const pin = new URL(uri).searchParams.get('fp');
  assert.match(pin!, /^[a-f0-9]{64}$/);
  assert.equal(new URL(uri).searchParams.get('h'), 'umbrel.local:80');
  const { serverCertSha256 } = await (await f.pair(code)).json();
  assert.equal(serverCertSha256, pin);

  const path = join(f.dataDir, 'tls-identity.json');
  const saved = await readFile(path);
  const { cert: pem } = JSON.parse(saved.toString());
  const cert = new X509Certificate(pem);
  assert.equal(cert.subject, 'CN=cloud');
  assert.equal(cert.subject, cert.issuer);
  assert.equal(cert.publicKey.asymmetricKeyDetails?.namedCurve, 'prime256v1');
  assert.equal(cert.verify(cert.publicKey), true);
  const from = new Date(cert.validFrom);
  from.setUTCFullYear(from.getUTCFullYear() + 20);
  assert.equal(from.getTime(), new Date(cert.validTo).getTime());
  assert.equal(createHash('sha256').update(cert.raw).digest('hex'), pin);
  if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600);
  await f.restart();
  assert.deepEqual(await readFile(path), saved);
  assert.equal(new URL((await f.generate()).uri).searchParams.get('fp'), pin);
});

test('TLS 1.3 admite al móvil, exige su propio token y permite reanudar entre los dos puertos', { timeout: 8_000 }, async t => {
  const f = await fixture(t, undefined, { tlsPort: 7443 });
  const client = await generateCertificate('CN=movil-1');
  const another = await generateCertificate('CN=movil-2');
  const { token, deviceId, serverCertSha256 } = await f.device('Móvil 1', client);
  const otherDevice = await f.device('Móvil 2', another);
  const state: { devices: Device[] } = JSON.parse(await readFile(join(f.dataDir, 'state.json'), 'utf8'));
  assert.equal(state.devices.find(device => device.id === deviceId)?.clientCertSha256, client.sha256);
  const tls = connectTls({
    host: '127.0.0.1', port: f.tlsPort(), key: client.key, cert: client.cert, rejectUnauthorized: false,
  });
  t.after(() => { tls.destroy(); });
  await once(tls, 'secureConnect');
  assert.equal(tls.getProtocol(), 'TLSv1.3');
  assert.equal(createHash('sha256').update(tls.getPeerCertificate().raw).digest('hex'), serverCertSha256);
  tls.destroy();

  await expectError(await f.send(api + '/ping', {}, client), 401, 'unauthorized');
  const ping = await f.send(api + '/ping', { headers: tusHeaders(token) }, client);
  assert.equal(ping.status, 200);
  assert.equal((await ping.json()).contract, 1);
  await expectError(await f.send(api + '/me', {
    headers: { ...tusHeaders(otherDevice.token), 'X-Forwarded-For': '192.0.2.100' },
  }, client), 401, 'unauthorized');
  const me = await f.send(api + '/me', { headers: tusHeaders(token) }, client);
  assert.equal((await me.json()).deviceId, deviceId);

  const created = await f.send(uploads, {
    method: 'POST', headers: {
      ...tusHeaders(token), 'Upload-Length': '4', 'Upload-Metadata': 'filename ' + Buffer.from('privado.txt').toString('base64'),
    },
  }, client);
  assert.equal(created.status, 201);
  const location = created.headers.get('Location')!;
  assert.equal((await f.patch(token, location, 0, 'ho')).status, 204);
  assert.equal((await f.head(token, location, client)).headers.get('Upload-Offset'), '2');
  const completed = await f.patch(token, location, 2, 'la', client);
  assert.equal(completed.status, 204);
  assert.equal(finalName(completed), 'privado.txt');
  assert.equal(await readFile(join(f.filesDir, 'privado.txt'), 'utf8'), 'hola');
  assert.equal(finalName(await f.head(token, location)), 'privado.txt');

  for (const path of ['/', '/panel/panel.js', '/panel/explorer.js', panel + '/state', '/panel/api/files/list', api + '/../../panel/api/state', api + '/desconocida']) {
    await expectError(await f.send(path, {}, client), 404, 'not_found');
  }
  await expectError(await f.send(api + '/pair', { method: 'POST' }, client), 404, 'not_found');
  for (const route of ['list', 'preview', 'download', 'zip', 'trash']) {
    await expectError(await f.send(files + route, { headers: tusHeaders(token) }, client), 404, 'not_found');
  }
  for (const route of ['folder', 'rename', 'move', 'trash', 'restore', 'empty', 'upload']) {
    await expectError(await f.send(files + route, {
      method: 'POST', headers: { ...panelHeaders, ...tusHeaders(token) },
    }, client), 404, 'not_found');
  }
});

test('sin certificado, con certificado desconocido, revocado o con TLS 1.2 no hay HTTP', { timeout: 10_000 }, async t => {
  const f = await fixture(t, undefined, { tlsPort: 7443 });
  const client = await generateCertificate('CN=movil');
  const unknown = await generateCertificate('CN=desconocido');
  const { token, deviceId } = await f.device('Móvil', client);
  let parsedRequests = 0;
  f.httpServer().on('request', req => {
    if (req.socket.localPort === f.tlsPort()) parsedRequests++;
  });
  assert.equal((await probeTls(f.tlsPort(), token)).bytes.length, 0);
  assert.equal((await probeTls(f.tlsPort(), token, { key: unknown.key, cert: unknown.cert })).bytes.length, 0);
  const legacy = await probeTls(f.tlsPort(), token, { key: client.key, cert: client.cert, maxVersion: 'TLSv1.2' });
  assert.equal(legacy.protocol, null);
  assert.equal(legacy.bytes.length, 0);
  assert.equal(legacy.sawError, true);
  assert.equal(parsedRequests, 0);

  const openSocket = connectTls({
    host: '127.0.0.1', port: f.tlsPort(), cert: client.cert, key: client.key, rejectUnauthorized: false,
  });
  t.after(() => { openSocket.destroy(); });
  await once(openSocket, 'secureConnect');
  const response = once(openSocket, 'data');
  openSocket.write('GET /api/v1/ping HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ' + token + '\r\n\r\n');
  assert.match(String((await response)[0]), /^HTTP\/1\.1 200 /);
  const disconnected = new Promise<void>(resolve => openSocket.once('close', () => resolve()));
  openSocket.on('error', () => {});
  assert.equal((await f.send(panel + '/devices/' + deviceId, { method: 'DELETE', headers: panelHeaders })).status, 204);
  await disconnected;
  assert.equal((await probeTls(f.tlsPort(), token, { key: client.key, cert: client.cert })).bytes.length, 0);
  assert.equal(parsedRequests, 1);
});

test('pair rechaza DER inválido y certificados duplicados, conservando el código activo', async t => {
  const f = await fixture(t);
  const client = await generateCertificate('CN=movil');
  const { code } = await f.generate();
  await expectError(await f.send(api + '/pair', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, deviceName: 'Móvil', platform: 'android', clientCert: 'aGVsbG8=' }),
  }), 400, 'bad_request');
  assert.equal((await f.pair(code, 'Móvil', undefined, client)).status, 200);
  const another = await f.generate();
  await expectError(await f.pair(another.code, 'Otro móvil', undefined, client), 400, 'bad_request');
  assert.equal((await f.pair(another.code)).status, 200);
});

test('el panel sirve HTML, CSS y JavaScript propios desde el mismo origen', async t => {
  const f = await fixture(t);
  const page = await f.send('/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('Content-Type')!, /text\/html/);
  const html = await page.text();
  assert.match(html, /lang="es"/);
  assert.match(html, /Emparejar un móvil/);
  assert.match(html, /src="\/panel\/panel\.js"/);
  assert.match(html, /href="\/panel\/panel\.css"/);
  assert.doesNotMatch(html, /(?:src|href)="https?:/);
  const css = await f.send('/panel/panel.css');
  assert.equal(css.status, 200);
  assert.match(css.headers.get('Content-Type')!, /text\/css/);
  const script = await f.send('/panel/panel.js');
  assert.equal(script.status, 200);
  assert.match(script.headers.get('Content-Type')!, /text\/javascript/);
  const icon = await f.send('/panel/cloud-umbrel.svg');
  assert.equal(icon.status, 200);
  assert.equal(icon.headers.get('Content-Type'), 'image/svg+xml');
});

function fileUrl(route: string, fields: Record<string, string>): string {
  return files + route + '?' + new URLSearchParams(fields);
}

function operation(f: Awaited<ReturnType<typeof fixture>>, route: string, body: object, header = true) {
  return f.send(files + route, { method: 'POST', headers: header ? panelHeaders : {}, body: JSON.stringify(body) });
}

function webUpload(f: Awaited<ReturnType<typeof fixture>>, path: string, name: string, body: string) {
  return f.send(fileUrl('upload', { path, name }), { method: 'POST', headers: { 'X-Cloud-Panel': '1' }, body });
}

test('el explorador rechaza rutas absolutas, escapes, nombres internos y dispositivos de Windows en todas sus entradas', async t => {
  const f = await fixture(t);
  const outside = join(f.filesDir, '..', 'secreto.txt');
  await writeFile(outside, 'intacto');
  await writeFile(join(f.filesDir, 'local.txt'), 'local');
  // «C:» solo es una unidad en Windows. En Linux los dos puntos son un carácter más (explorer-fs.ts, windowsOnly):
  // esa ruta nombra una carpeta dentro de la raíz y da 404, no 400.
  const hostile = ['../secreto.txt', '/secreto.txt', ...(process.platform === 'win32' ? ['C:/secreto.txt'] : []),
    'dir\\..\\secreto.txt', '.subiendo', '.PAPELERA/entrada', 'NUL.txt', '.papelera. '];
  for (const path of hostile) {
    for (const route of ['list', 'preview', 'download', 'zip']) {
      assert.equal((await f.send(fileUrl(route, { path, q: 'secreto' }))).status, 400, route + ' ' + path);
    }
    for (const [route, body] of [
      ['folder', { path, name: 'nueva' }], ['rename', { path, name: 'cambio' }],
      ['move', { paths: [path], destination: '' }], ['move', { paths: ['local.txt'], destination: path }],
      ['trash', { paths: [path] }], ['restore', { ids: [path] }],
    ] as const) {
      assert.equal((await operation(f, route, body)).status, 400, route + ' ' + path);
    }
    assert.equal((await webUpload(f, path, 'nueva.txt', 'mensaje')).status, 400, path);
  }
  // Contrato 1.4.2 (EXP-01): «%2e%2e» y similares son nombres literales; se prueban en explorador.test.ts.
  for (const name of ['.subiendo', '.papelera', 'CON', '..', 'a/b', 'a\\b']) {
    assert.equal((await operation(f, 'folder', { path: '', name })).status, 400, name);
    assert.equal((await webUpload(f, '', name, 'mensaje')).status, 400, name);
  }
  assert.equal(await readFile(outside, 'utf8'), 'intacto');
  assert.equal(await readFile(join(f.filesDir, 'local.txt'), 'utf8'), 'local');
  assert.equal(await f.raw(api + '/../../panel/api/files/list'), 401);
});

test('los enlaces aparecen en la lista y quedan excluidos del acceso, la búsqueda, el ZIP y las mutaciones', async t => {
  const f = await fixture(t);
  const outside = join(f.filesDir, '..', 'fuera');
  const folder = join(f.filesDir, 'carpeta');
  await mkdir(outside);
  await mkdir(folder);
  await writeFile(join(outside, 'secreto.txt'), 'fuera del volumen');
  await writeFile(join(folder, 'seguro.txt'), 'dentro');
  await symlink(outside, join(folder, 'atajo'), process.platform === 'win32' ? 'junction' : 'dir');
  const list = await (await f.send(fileUrl('list', { path: 'carpeta' }))).json();
  assert.equal(list.entries.find((entry: { name: string }) => entry.name === 'atajo').kind, 'link');
  const search = await (await f.send(fileUrl('list', { path: 'carpeta', q: 'secreto' }))).json();
  assert.deepEqual(search.entries, []);
  for (const [route, path] of [
    ['list', 'carpeta/atajo'], ['preview', 'carpeta/atajo/secreto.txt'],
    ['download', 'carpeta/atajo/secreto.txt'], ['zip', 'carpeta/atajo'], ['zip', 'carpeta/atajo/secreto.txt'],
  ]) {
    assert.equal((await f.send(fileUrl(route, { path }))).status, 400);
  }
  for (const [route, body] of [
    ['folder', { path: 'carpeta/atajo', name: 'nuevo' }],
    ['move', { paths: ['carpeta/seguro.txt'], destination: 'carpeta/atajo' }],
    ['move', { paths: ['carpeta/atajo'], destination: '' }],
    ['rename', { path: 'carpeta/atajo', name: 'cambio' }],
    ['rename', { path: 'carpeta/atajo/secreto.txt', name: 'cambio' }],
    ['trash', { paths: ['carpeta/atajo/secreto.txt'] }],
    ['trash', { paths: ['carpeta/atajo'] }],
  ] as const) {
    assert.equal((await operation(f, route, body)).status, 400);
  }
  assert.equal((await webUpload(f, 'carpeta/atajo', 'cambio.txt', 'nuevo')).status, 400);
  assert.deepEqual(await readdir(outside), ['secreto.txt']);

  const zip = await f.send(fileUrl('zip', { path: 'carpeta' }));
  assert.equal(zip.status, 200);
  assert.equal(zip.headers.get('Transfer-Encoding'), 'chunked');
  assert.equal(zip.headers.get('Content-Length'), null);
  assert.match(zip.headers.get('Content-Disposition')!, /^attachment;/);
  const bytes = Buffer.from(await zip.arrayBuffer());
  assert.deepEqual(zipNames(bytes), ['carpeta/', 'carpeta/seguro.txt']);
  assert.equal((await operation(f, 'trash', { paths: ['carpeta'] })).status, 204);
  assert.equal((await operation(f, 'empty', {})).status, 204);
  assert.equal(await readFile(join(outside, 'secreto.txt'), 'utf8'), 'fuera del volumen');
});

test('los directorios internos sustituidos por enlaces no permiten escribir ni vaciar fuera de Cloud', async t => {
  const f = await fixture(t);
  const outside = join(f.filesDir, '..', 'fuera');
  const original = join(f.filesDir, 'local.txt');
  await mkdir(outside);
  await writeFile(join(outside, 'secreto.txt'), 'fuera');
  await writeFile(original, 'dentro');
  await mkdir(join(f.filesDir, '.papelera'), { recursive: true });
  for (const name of ['.subiendo', '.papelera']) {
    await rename(join(f.filesDir, name), join(f.filesDir, name + '-original'));
    await symlink(outside, join(f.filesDir, name), process.platform === 'win32' ? 'junction' : 'dir');
  }
  assert.equal((await webUpload(f, '', 'local.txt', 'otro')).status, 400);
  assert.equal((await operation(f, 'trash', { paths: ['local.txt'] })).status, 400);
  assert.equal((await f.send(files + 'trash')).status, 400);
  assert.equal((await operation(f, 'empty', {})).status, 400);
  assert.equal(await readFile(original, 'utf8'), 'dentro');
  assert.deepEqual(await readdir(outside), ['secreto.txt']);
});

function zipNames(archive: Buffer): string[] {
  const footer = archive.length - 22;
  assert.equal(archive.readUInt32LE(footer), 0x06054b50);
  const names: string[] = [];
  let entry = archive.readUInt32LE(footer + 16);
  for (let i = 0; i < archive.readUInt16LE(footer + 10); i++) {
    assert.equal(archive.readUInt32LE(entry), 0x02014b50);
    const bytes = archive.readUInt16LE(entry + 28);
    names.push(archive.toString('utf8', entry + 46, entry + 46 + bytes));
    entry += 46 + bytes + archive.readUInt16LE(entry + 30) + archive.readUInt16LE(entry + 32);
  }
  return names;
}

test('la papelera conserva ruta y contenido, restaura con colisión, vacía y purga exactamente a los 30 días', async t => {
  const f = await fixture(t);
  await mkdir(join(f.filesDir, 'viajes'));
  await writeFile(join(f.filesDir, 'viajes', 'original.txt'), 'papelera');
  assert.equal((await operation(f, 'trash', { paths: ['viajes/original.txt'] })).status, 204);
  assert.deepEqual(await readdir(join(f.filesDir, 'viajes')), []);
  const { entries: [item] } = await (await f.send(files + 'trash')).json();
  assert.equal(item.original, 'viajes/original.txt');
  assert.equal(await readFile(join(f.filesDir, '.papelera', item.id, 'entry'), 'utf8'), 'papelera');
  await writeFile(join(f.filesDir, 'viajes', 'original.txt'), 'nuevo');
  assert.deepEqual(await (await operation(f, 'restore', { ids: [item.id] })).json(), { names: ['original (2).txt'] });
  assert.equal(await readFile(join(f.filesDir, 'viajes', 'original.txt'), 'utf8'), 'nuevo');
  assert.equal(await readFile(join(f.filesDir, 'viajes', 'original (2).txt'), 'utf8'), 'papelera');
  assert.equal((await operation(f, 'trash', { paths: ['viajes'] })).status, 204);
  f.advance(30 * DAY - 1);
  await f.restart();
  assert.equal((await (await f.send(files + 'trash')).json()).entries.length, 1);
  f.advance(1);
  await f.restart();
  assert.equal((await (await f.send(files + 'trash')).json()).entries.length, 0);
  assert.deepEqual(await readdir(join(f.filesDir, '.papelera')), []);
  await writeFile(join(f.filesDir, 'temporal.txt'), 'eliminar');
  assert.equal((await operation(f, 'trash', { paths: ['temporal.txt'] })).status, 204);
  assert.equal((await operation(f, 'empty', {})).status, 204);
  assert.deepEqual(await readdir(join(f.filesDir, '.papelera')), []);
});

test('restaurar recrea la carpeta original pero rechaza un enlace en ese destino', async t => {
  const f = await fixture(t);
  const outside = join(f.filesDir, '..', 'fuera');
  await mkdir(outside);
  const folder = join(f.filesDir, 'original');
  await mkdir(folder);
  await writeFile(join(folder, 'nota.txt'), 'guardada');
  assert.equal((await operation(f, 'trash', { paths: ['original/nota.txt'] })).status, 204);
  const { entries: [item] } = await (await f.send(files + 'trash')).json();
  await rename(folder, join(f.filesDir, 'movida'));
  await symlink(outside, folder, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal((await operation(f, 'restore', { ids: [item.id] })).status, 400);
  assert.deepEqual(await readdir(outside), []);
  await rm(folder, { recursive: true });
  assert.equal((await operation(f, 'restore', { ids: [item.id] })).status, 200);
  assert.equal(await readFile(join(folder, 'nota.txt'), 'utf8'), 'guardada');
});

test('mover, renombrar, subir y restaurar de forma concurrente conservan ambas versiones', async t => {
  const f = await fixture(t);
  for (const dir of ['a', 'b', 'destino']) await mkdir(join(f.filesDir, dir));
  const a = join(f.filesDir, 'a');
  const b = join(f.filesDir, 'b');
  const dest = join(f.filesDir, 'destino');
  await writeFile(join(a, 'archivo.txt'), 'a');
  await writeFile(join(b, 'archivo.txt'), 'b');
  const moves = await Promise.all(['a', 'b'].map(dir => operation(f, 'move', { paths: [dir + '/archivo.txt'], destination: 'destino' })));
  assert.deepEqual((await Promise.all(moves.map(res => res.json()))).flatMap(result => result.names).sort(), ['archivo (2).txt', 'archivo.txt']);
  assert.deepEqual((await Promise.all(['archivo.txt', 'archivo (2).txt'].map(name => readFile(join(dest, name), 'utf8')))).sort(), ['a', 'b']);
  for (const dir of [a, b]) await mkdir(join(dir, 'carpeta'));
  const folders = await Promise.all(['a', 'b'].map(dir => operation(f, 'move', { paths: [dir + '/carpeta'], destination: 'destino' })));
  assert.deepEqual((await Promise.all(folders.map(res => res.json()))).flatMap(result => result.names).sort(), ['carpeta', 'carpeta (2)'].sort());
  assert.equal((await operation(f, 'move', { paths: ['destino'], destination: 'destino' })).status, 400);
  assert.equal((await operation(f, 'move', { paths: ['destino'], destination: 'destino/carpeta' })).status, 400);
  const uploaded = await Promise.all([webUpload(f, '', 'subida.txt', 'uno'), webUpload(f, '', 'subida.txt', 'dos')]);
  assert.deepEqual((await Promise.all(uploaded.map(reply => reply.json()))).map(obj => obj.name).sort(), ['subida (2).txt', 'subida.txt']);
  const renameResults = await Promise.all(['subida.txt', 'subida (2).txt'].map(path => operation(f, 'rename', { path, name: 'renombrado.txt' })));
  assert.deepEqual((await Promise.all(renameResults.map(reply => reply.json()))).map(obj => obj.name).sort(), ['renombrado (2).txt', 'renombrado.txt']);
  const ids: string[] = [];
  for (const contents of ['primero', 'segundo']) {
    await writeFile(join(f.filesDir, 'volver.txt'), contents);
    assert.equal((await operation(f, 'trash', { paths: ['volver.txt'] })).status, 204);
    const { entries } = await (await f.send(files + 'trash')).json();
    ids.push(entries.find((item: { id: string }) => !ids.includes(item.id)).id);
  }
  const restored = await Promise.all(ids.map(id => operation(f, 'restore', { ids: [id] })));
  assert.deepEqual((await Promise.all(restored.map(reply => reply.json()))).flatMap(obj => obj.names).sort(), ['volver (2).txt', 'volver.txt']);
  assert.deepEqual((await Promise.all(['volver.txt', 'volver (2).txt'].map(name => readFile(join(f.filesDir, name), 'utf8')))).sort(), ['primero', 'segundo']);
});

test('las vistas previas son inertes y audio y vídeo admiten Range', async t => {
  const f = await fixture(t);
  for (const name of ['página.html', 'vector.svg', 'script.js', 'texto.txt']) {
    await writeFile(join(f.filesDir, name), '<script>document.cookie</script>');
    const download = await f.send(fileUrl('download', { path: name }));
    assert.equal(download.headers.get('Content-Type'), 'application/octet-stream');
    assert.match(download.headers.get('Content-Disposition')!, /^attachment;/);
    assert.equal(download.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.match(download.headers.get('Content-Security-Policy')!, /sandbox/);
    const preview = await f.send(fileUrl('preview', { path: name }));
    if (name === 'texto.txt') {
      assert.match(preview.headers.get('Content-Type')!, /^text\/plain/);
      assert.match(preview.headers.get('Content-Security-Policy')!, /sandbox/);
    } else {
      assert.equal(preview.status, 415);
    }
  }
  for (const [name, type] of [['voz.mp3', 'audio/mpeg'], ['video.mp4', 'video/mp4']]) {
    await writeFile(join(f.filesDir, name), '0123456789');
    const partial = await f.send(fileUrl('preview', { path: name }), { headers: { Range: 'bytes=2-5' } });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get('Content-Type'), type);
    assert.equal(partial.headers.get('Content-Range'), 'bytes 2-5/10');
    assert.equal(await partial.text(), '2345');
    assert.equal(await (await f.send(fileUrl('preview', { path: name }), { headers: { Range: 'bytes=-2' } })).text(), '89');
    const invalid = await f.send(fileUrl('preview', { path: name }), { headers: { Range: 'bytes=10-12' } });
    assert.equal(invalid.status, 416);
    assert.equal(invalid.headers.get('Content-Range'), 'bytes */10');
  }
});

test('mutaciones exigen la cabecera, las subidas respetan reservas y el contenido incompleto nunca se publica', { timeout: 8_000 }, async t => {
  const f = await fixture(t, () => 7n);
  for (const route of ['folder', 'rename', 'move', 'trash', 'empty', 'restore', 'upload']) {
    assert.equal((await operation(f, route, {}, false)).status, 400);
  }
  const { token } = await f.device();
  const reservation = await f.start(token, 'móvil.bin', 6);
  await expectError(await webUpload(f, '', 'web.txt', 'xx'), 507, 'insufficient_storage');
  assert.equal((await f.cancel(token, reservation)).status, 204);
  const socket = connect(f.port(), '127.0.0.1');
  t.after(() => { socket.destroy(); });
  socket.on('error', () => {});
  await once(socket, 'connect');
  socket.write([
    'POST ' + fileUrl('upload', { path: '', name: 'web.txt' }) + ' HTTP/1.1', 'Host: 127.0.0.1',
    'X-Cloud-Panel: 1', 'Content-Length: 4', '', 'ab',
  ].join('\r\n'));
  const partials = join(f.filesDir, '.subiendo');
  let staged;
  for (let i = 0; i < 300; i++) {
    staged = (await readdir(partials)).find(name => name.startsWith('web-'));
    if (staged && (await stat(join(partials, staged))).size === 2) break;
    await delay(10);
  }
  assert(staged);
  assert.equal((await stat(join(partials, staged))).size, 2);
  assert.deepEqual(await readdir(f.filesDir), ['.subiendo']);
  await expectError(await f.create(token, 'reservado.bin', 6), 507, 'insufficient_storage');
  socket.write('cd');
  const result = once(socket, 'data');
  assert.match(String((await result)[0]), /^HTTP\/1\.1 201 /);
  assert.equal(await readFile(join(f.filesDir, 'web.txt'), 'utf8'), 'abcd');
});

test('lista y búsqueda muestran carpetas y archivos sin internos, ordenan y conservan el dispositivo de origen', async t => {
  const f = await fixture(t);
  const { token } = await f.device('Pixel de prueba');
  const location = await f.start(token, 'nota.txt', 1);
  assert.equal((await f.patch(token, location, 0, 'A')).status, 204);
  assert.equal((await operation(f, 'folder', { path: '', name: 'Viajes<>' })).status, 201);
  assert.equal((await operation(f, 'move', { paths: ['nota.txt'], destination: 'Viajes' })).status, 200);
  await webUpload(f, 'Viajes', 'otra-nota.txt', 'B'.repeat(30));
  await writeFile(join(f.filesDir, 'borrar.txt'), 'oculto');
  assert.equal((await operation(f, 'trash', { paths: ['borrar.txt'] })).status, 204);
  const first = await (await f.send(files + 'list')).json();
  assert.deepEqual(first.entries.map((entry: { name: string }) => entry.name), ['Viajes']);
  const found = await (await f.send(fileUrl('list', { q: 'NOTA', sort: 'size', direction: 'desc' }))).json();
  assert.deepEqual(found.entries.map((entry: { name: string }) => entry.name), ['otra-nota.txt', 'nota.txt']);
  assert.equal(found.entries[1].deviceName, 'Pixel de prueba');
  assert.equal(found.entries[1].path, 'Viajes/nota.txt');
});
