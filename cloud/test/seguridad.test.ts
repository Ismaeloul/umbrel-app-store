// Pruebas de las correcciones de AUDITORIA-SEGURIDAD.md (contrato 1.4). Una por hallazgo.
import assert from 'node:assert/strict';
import { createDecipheriv, createHash, hkdfSync, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { Agent, request, type Server } from 'node:http';
import { Agent as HttpsAgent, request as requestHttps } from 'node:https';
import { connect, type Server as NetServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { generateCertificate, type TlsIdentity } from '../src/certificates.ts';
import { type Config, DAY, MINUTE, readConfig, TUS } from '../src/config.ts';
import { sanitizeFilename } from '../src/filename.ts';
import { pairProof, sealToken } from '../src/pairing.ts';
import { defaultGateway, panelPeers } from '../src/peers.ts';
import { createCloudServer } from '../src/server.ts';
import { freeFloor } from '../src/uploads.ts';

const api = '/api/v1';
const uploads = api + '/uploads';
const panel = '/panel/api';
const panelHeaders = { 'X-Cloud-Panel': '1', 'Content-Type': 'application/json' };
const GIB = 1024n ** 3n;

type Options = Partial<Pick<Config, 'trustedProxies' | 'tlsPort' | 'tlsPublicPort' | 'panelPeers'>>;
type Disk = { diskBytes?: () => bigint; diskFloorBytes?: () => bigint };

async function fixture(t: TestContext, initial: Options = {}, disk: Disk = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'cloud-seguridad-'));
  const filesDir = join(directory, 'files');
  const dataDir = join(directory, 'data');
  let now = Date.now();
  let server: Server | undefined;
  let tlsServer: NetServer | undefined;
  let agent: Agent;
  let httpsAgent: HttpsAgent;
  let port = 0;
  let tlsPort = 0;
  const privateSockets = new Set<Socket>();
  async function close() {
    if (!server?.listening) return;
    // El servidor TLS no termina de cerrar mientras quede una conexión de prueba abierta.
    for (const socket of plainSockets) socket.destroy();
    for (const socket of privateSockets) socket.destroy();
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
  async function restart(options: Options = initial) {
    await close();
    ({ server, tlsServer } = await createCloudServer(
      { port: 0, filesDir, dataDir, serverName: 'Umbrel de prueba', ...options }, { now: () => now, ...disk },
    ));
    await once(server.listen(0, '127.0.0.1'), 'listening');
    port = (server.address() as { port: number }).port;
    if (tlsServer) {
      // Si el servidor dejara abierta una conexión sin intercambio (SRV-01), la prueba debe fallar, no colgarse al cerrar.
      tlsServer.on('connection', (socket: Socket) => {
        privateSockets.add(socket);
        socket.once('close', () => privateSockets.delete(socket));
      });
      await once(tlsServer.listen(0, '127.0.0.1'), 'listening');
      tlsPort = (tlsServer.address() as { port: number }).port;
    }
    agent = new Agent({ keepAlive: true });
    httpsAgent = new HttpsAgent({ keepAlive: true, maxCachedSessions: 0 });
  }
  t.after(async () => {
    await close();
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  await restart();
  function send(path: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {},
    certificate?: TlsIdentity, privateAgent?: HttpsAgent) {
    return new Promise<Response>((resolve, reject) => {
      const transport = certificate ? requestHttps : request;
      const req = transport({
        hostname: '127.0.0.1', port: certificate ? tlsPort : port, path,
        agent: certificate ? privateAgent ?? httpsAgent : agent, method: options.method, headers: options.headers,
        key: certificate?.key, cert: certificate?.cert, rejectUnauthorized: false,
      }, response => {
        const headers = new Headers();
        for (let i = 0; i < response.rawHeaders.length; i += 2) headers.append(response.rawHeaders[i], response.rawHeaders[i + 1]);
        const chunks: Buffer[] = [];
        response.on('data', chunk => chunks.push(chunk));
        response.once('error', reject);
        response.once('end', () => resolve(new Response(chunks.length ? Buffer.concat(chunks) : null, {
          status: response.statusCode, headers,
        })));
      });
      req.once('error', reject);
      // Un cierre del servidor que el cliente no llega a ver (pasa en este loopback) no debe colgar la prueba.
      if (certificate) req.setTimeout(5_000, () => req.destroy(Object.assign(new Error('El canal privado no contesta.'), { code: 'ETIMEDOUT' })));
      req.end(options.body);
    });
  }
  async function generate(host = '127.0.0.1:' + port) {
    const res = await send(panel + '/pair-code', { method: 'POST', headers: panelHeaders, body: JSON.stringify({ host }) });
    assert.equal(res.status, 200);
    const data = await res.json() as { code: string; expiresAt: number; uri: string };
    const query = new URL(data.uri).searchParams;
    // `code` es el código manual, el que se ve en pantalla; el del QR solo va dentro del QR.
    return { ...data, qrCode: query.get('code')!, k: query.get('k')!, fp: query.get('fp')!, hosts: query.getAll('h') };
  }
  // Sin certificado no se empareja (1.4.2): si la prueba no dice nada de `clientCert`, se genera uno.
  async function pair(body: Record<string, unknown>, ip?: string, host?: string) {
    if (!('clientCert' in body)) body = { ...body, clientCert: der(await generateCertificate('CN=prueba')) };
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (host) headers.Host = host;
    if (ip) headers['X-Forwarded-For'] = ip;
    return send(api + '/pair', {
      method: 'POST', headers, body: JSON.stringify({ deviceName: 'Galaxy Z Fold8', platform: 'android', ...body }),
    });
  }
  async function device(certificate?: TlsIdentity) {
    const { code } = await generate();
    const res = await pair(certificate ? { code, clientCert: der(certificate) } : { code });
    assert.equal(res.status, 200);
    return await res.json() as { token: string; deviceId: string };
  }
  function create(token: string, name: string, length: number, metadata?: string) {
    return send(uploads, {
      method: 'POST',
      headers: {
        ...tusHeaders(token), 'Upload-Length': String(length),
        'Upload-Metadata': metadata ?? 'filename ' + Buffer.from(name).toString('base64'),
      },
    });
  }
  async function start(token: string, name: string, length: number) {
    const res = await create(token, name, length);
    assert.equal(res.status, 201);
    return res.headers.get('Location')!;
  }
  const patch = (token: string, location: string, offset: number, body: string) => send(location, {
    method: 'PATCH', body,
    headers: { ...tusHeaders(token), 'Content-Type': 'application/offset+octet-stream', 'Upload-Offset': String(offset) },
  });
  const head = (token: string, location: string) => send(location, { method: 'HEAD', headers: tusHeaders(token) });
  // En el loopback de este PC, en torno al 0,1–1 % de las conexiones TLS se cortan con ECONNRESET también contra un
  // servidor HTTPS mínimo de Node, sin código de Cloud. Una petición de solo lectura se repite hasta dos veces.
  async function me(token: string, certificate?: TlsIdentity, privateAgent?: HttpsAgent): Promise<Response> {
    for (let retries = 2; ; retries--) {
      try {
        return await send(api + '/me', { headers: tusHeaders(token) }, certificate, privateAgent);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (!certificate || retries === 0 || (code !== 'ECONNRESET' && code !== 'ETIMEDOUT')) throw error;
      }
    }
  }
  const statePath = join(dataDir, 'state.json');
  const stateText = () => readFile(statePath, 'utf8');
  const state = async () => JSON.parse(await stateText());
  const panelState = async () => (await send(panel + '/state')).json();
  return {
    send, generate, pair, device, create, start, patch, head, me, restart, state, stateText, statePath, panelState,
    filesDir, port: () => port, tlsPort: () => tlsPort, advance: (elapsed: number) => { now += elapsed; },
    homeConnections: () => new Promise<number>(resolve => server!.getConnections((_error, count) => resolve(count))),
    tlsConnections: () => new Promise<number>(resolve => tlsServer!.getConnections((_error, count) => resolve(count))),
  };
}

const tusHeaders = (token: string): Record<string, string> => ({ Authorization: 'Bearer ' + token, 'Tus-Resumable': TUS });
const der = (certificate: TlsIdentity) => new X509Certificate(certificate.cert).raw.toString('base64');

async function expectError(res: Response, status: number, code: string): Promise<void> {
  assert.equal(res.status, status);
  assert.equal((await res.json()).error.code, code);
}

/**
 * Abre una conexión TCP sin TLS. Que el servidor la ha cerrado se comprueba en el servidor (getConnections):
 * en el loopback de este PC el cliente a veces no recibe el FIN ni el RST de un cierre que sí ha ocurrido.
 */
const plainSockets = new Set<Socket>();

function plainSocket(port: number, options: { write?: Buffer; trickle?: boolean; from?: string } = {}) {
  const socket = connect({ port, host: '127.0.0.1', localAddress: options.from });
  plainSockets.add(socket);
  let bytes = 0;
  let trickle: NodeJS.Timeout | undefined;
  socket.on('data', (chunk: Buffer) => { bytes += chunk.length; });
  socket.on('error', () => {});
  socket.once('close', () => { clearInterval(trickle); plainSockets.delete(socket); });
  socket.once('connect', () => {
    if (options.write) socket.write(options.write);
    if (options.trickle) trickle = setInterval(() => socket.write('A'), 300);
  });
  return {
    connected: once(socket, 'connect'),
    bytes: () => bytes,
    destroy: () => { clearInterval(trickle); socket.destroy(); },
  };
}

function openSealed(k: string, code: string, sealed: string, serverCertSha256: string): string {
  const raw = Buffer.from(sealed, 'base64url');
  const key = Buffer.from(hkdfSync('sha256', Buffer.from(k, 'base64url'), code, 'cloud-pair-v1 token', 32));
  const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
  decipher.setAAD(Buffer.from(serverCertSha256));
  decipher.setAuthTag(raw.subarray(-16));
  return Buffer.concat([decipher.update(raw.subarray(12, -16)), decipher.final()]).toString('utf8');
}

test('SRV-01: un socket mudo y un ClientHello goteado se cierran a los 5 s, con 4 intercambios por IP como máximo', { timeout: 30_000 }, async t => {
  const f = await fixture(t, { tlsPort: 17443 });
  const client = await generateCertificate('CN=movil');
  const { token } = await f.device(client);

  // Cabecera de registro TLS y principio de un ClientHello que nunca termina.
  const hello = Buffer.from([0x16, 0x03, 0x01, 0x40, 0x00, 0x01, 0x00, 0x3f, 0xfc, 0x03, 0x03]);
  const startedAt = Date.now();
  const stalled = [
    plainSocket(f.tlsPort()), plainSocket(f.tlsPort()), plainSocket(f.tlsPort()),
    plainSocket(f.tlsPort(), { write: hello, trickle: true }),
  ];
  t.after(() => { for (const socket of stalled) socket.destroy(); });
  await Promise.all(stalled.map(socket => socket.connected));
  await delay(200);
  assert.equal(await f.tlsConnections(), 4);

  // Con cuatro en curso, la quinta entra y el servidor cierra la más antigua (1.4.2): siguen siendo cuatro.
  const fifth = plainSocket(f.tlsPort());
  t.after(() => fifth.destroy());
  await fifth.connected;
  await delay(300);
  assert.equal(await f.tlsConnections(), 4, 'con la quinta conexión tiene que seguir habiendo cuatro intercambios');

  // El plazo es absoluto: ni el silencio ni el goteo de un ClientHello lo alargan.
  await delay(Math.max(0, startedAt + 3_500 - Date.now()));
  assert.equal(await f.tlsConnections(), 4, 'el plazo no vence antes de tiempo');
  while (await f.tlsConnections() > 0 && Date.now() - startedAt < 10_000) await delay(50);
  const elapsed = Date.now() - startedAt;
  assert.equal(await f.tlsConnections(), 0, 'a los 10 s siguen abiertas conexiones que no completaron el intercambio');
  assert(elapsed >= 4_500 && elapsed <= 7_500, 'se cerraron a los ' + elapsed + ' ms');
  for (const socket of [...stalled, fifth]) assert.equal(socket.bytes(), 0);

  // Las conexiones ya admitidas no cuentan como intercambios: seis abiertas a la vez y entra una séptima.
  const agents = Array.from({ length: 7 }, () => new HttpsAgent({ keepAlive: true, maxSockets: 1, maxCachedSessions: 0 }));
  t.after(() => { for (const agent of agents) agent.destroy(); });
  for (const agent of agents) assert.equal((await f.me(token, client, agent)).status, 200);
});

test('SRV-02: Upload-Metadata de más de 1 KiB → 400 y solo se guarda el nombre saneado', async t => {
  const f = await fixture(t);
  const { token } = await f.device();
  const filename = 'filename ' + Buffer.from('../inf‮orme.txt').toString('base64');
  const padding = (length: number) => filename + ',relleno ' + 'A'.repeat(length - filename.length - ',relleno '.length);
  assert.equal(padding(1024).length, 1024);
  await expectError(await f.create(token, '', 1, padding(1025)), 400, 'bad_request');
  const created = await f.create(token, '', 1, padding(1024));
  assert.equal(created.status, 201);
  const location = created.headers.get('Location')!;

  const text = await f.stateText();
  assert(!text.includes('relleno') && !text.includes('AAAAAAAA'), 'el metadato crudo no debe llegar al estado');
  const stored = (await f.state()).uploads[location.split('/').at(-1)!];
  assert.equal(stored.name, 'informe.txt');
  assert.equal(stored.metadata, undefined);
  const head = await f.head(token, location);
  assert.equal(head.headers.get('Upload-Metadata'), 'filename ' + Buffer.from('informe.txt').toString('base64'));
});

test('SRV-02: 100 subidas vacías al día por dispositivo, también tras reiniciar', async t => {
  const f = await fixture(t);
  const { token } = await f.device();
  const other = await f.device();
  for (let i = 0; i < 100; i++) {
    if (i === 50) f.advance(MINUTE);
    assert.equal((await f.create(token, 'vacio-' + i, 0)).status, 201);
  }
  f.advance(MINUTE);
  const limited = await f.create(token, 'vacio-extra', 0);
  await expectError(limited, 429, 'rate_limited');
  assert(Number(limited.headers.get('Retry-After')) > 23 * 3600);
  await f.restart();
  await expectError(await f.create(token, 'vacio-extra', 0), 429, 'rate_limited');
  assert.equal((await f.create(token, 'con-contenido', 1)).status, 201);
  assert.equal((await f.create(other.token, 'vacio-de-otro', 0)).status, 201);
  f.advance(DAY);
  assert.equal((await f.create(token, 'vacio-extra', 0)).status, 201);
});

test('SRV-02: se retienen 200 confirmaciones por dispositivo como mucho', async t => {
  const f = await fixture(t);
  const { token, deviceId } = await f.device();
  const other = await f.device();
  const state = await f.state();
  const completedAt = Date.now() - 3_600_000;
  const fake = (index: number, owner: string) => {
    const id = '00000000-0000-4000-8000-' + String(index).padStart(12, '0');
    state.uploads[id] = {
      id, deviceId: owner, deviceName: 'x', name: 'f' + index, length: 1, offset: 1, activityAt: completedAt,
      finalName: 'f' + index, completedAt: completedAt + index,
    };
  };
  for (let i = 0; i < 200; i++) fake(i, deviceId);
  for (let i = 200; i < 205; i++) fake(i, other.deviceId);
  await writeFile(f.statePath, JSON.stringify(state));
  await f.restart();

  const location = await f.start(token, 'nuevo.txt', 1);
  assert.equal((await f.patch(token, location, 0, 'x')).status, 204);
  const after: Record<string, { deviceId: string }> = (await f.state()).uploads;
  const mine = Object.values(after).filter(upload => upload.deviceId === deviceId);
  assert.equal(mine.length, 200);
  assert(after[location.split('/').at(-1)!], 'la confirmación más reciente se conserva');
  assert.equal(after['00000000-0000-4000-8000-000000000000'], undefined, 'la más antigua se descarta');
  assert.equal(Object.values(after).filter(upload => upload.deviceId === other.deviceId).length, 5);
  assert.equal((await f.head(token, location)).headers.get('Cloud-Final-Name'), 'nuevo.txt');
});

test('SRV-02: lastUsedAt se escribe como mucho una vez por minuto', async t => {
  const f = await fixture(t);
  const { token } = await f.device();
  const before = await f.stateText();
  f.advance(59_000);
  for (let i = 0; i < 5; i++) assert.equal((await f.me(token)).status, 200);
  assert.equal(await f.stateText(), before, 'una petición autenticada dentro del minuto no reescribe el estado');
  f.advance(1_000);
  assert.equal((await f.me(token)).status, 200);
  const used = (await f.state()).devices[0].lastUsedAt;
  assert.equal(used, JSON.parse(before).devices[0].lastUsedAt + 60_000);
});

test('SRV-03: el quinto fallo quema el código aunque cada intento llegue de una IP distinta, y el panel lo indica', async t => {
  const f = await fixture(t, { trustedProxies: ['127.0.0.1'] });
  const { code } = await f.generate();
  const wrong = code === '123456' ? '765432' : '123456';
  for (let i = 1; i <= 4; i++) await expectError(await f.pair({ code: wrong }, '192.0.2.' + i), 400, 'invalid_code');
  assert.equal((await f.panelState()).pairBurned, false);
  await expectError(await f.pair({ code: wrong }, '192.0.2.5'), 400, 'invalid_code');

  await expectError(await f.pair({ code }, '198.51.100.9'), 400, 'invalid_code');
  const burned = await f.panelState();
  assert.equal(burned.pairBurned, true);
  assert.equal(burned.pairExpiresAt, null);
  assert.equal(burned.devices.length, 0);
  await f.restart();
  await expectError(await f.pair({ code }, '198.51.100.10'), 400, 'invalid_code');

  const fresh = await f.generate();
  assert.equal((await f.panelState()).pairBurned, false);
  assert.equal((await f.pair({ code: fresh.code }, '198.51.100.11')).status, 200);
});

test('SRV-03: cuatro fallos no queman el código y un cuerpo ilegible no cuenta contra él', async t => {
  const f = await fixture(t, { trustedProxies: ['127.0.0.1'] });
  const { code } = await f.generate();
  const wrong = code === '123456' ? '765432' : '123456';
  for (let i = 1; i <= 4; i++) await expectError(await f.pair({ code: wrong }, '192.0.2.' + i), 400, 'invalid_code');
  for (let i = 1; i <= 3; i++) {
    const res = await f.send(api + '/pair', {
      method: 'POST', body: '{', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.' + i },
    });
    await expectError(res, 400, 'invalid_code');
  }
  assert.equal((await f.pair({ code }, '198.51.100.9')).status, 200);
});

test('SRV-04: el suelo es max(5 GiB, 5 %) y una subida que lo invade → 507', async t => {
  assert.equal(freeFloor(50n * GIB), 5n * GIB);
  assert.equal(freeFloor(100n * GIB), 5n * GIB);
  assert.equal(freeFloor(1024n * GIB), 1024n * GIB / 20n);

  const f = await fixture(t, {}, { diskBytes: () => 6n * GIB, diskFloorBytes: () => 5n * GIB });
  const { token } = await f.device();
  await expectError(await f.create(token, 'invade.bin', Number(GIB) + 1), 507, 'insufficient_storage');
  assert.equal((await f.create(token, 'justo.bin', Number(GIB))).status, 201);
  await expectError(await f.create(token, 'un-byte.bin', 1), 507, 'insufficient_storage');
  assert.equal((await f.create(token, 'vacio.txt', 0)).status, 201);
});

test('SRV-04: con el disco real, reservar todo el espacio libre → 507', async t => {
  const f = await fixture(t);
  const { token } = await f.device();
  const { freeBytes } = await (await f.me(token)).json() as { freeBytes: number };
  await expectError(await f.create(token, 'todo-el-disco.bin', freeBytes), 507, 'insufficient_storage');
  assert.equal((await f.create(token, 'pequeno.bin', 1)).status, 201);
});

test('SRV-04: una subida sin ningún byte caduca a la hora aunque se consulte, y una empezada no', async t => {
  const f = await fixture(t);
  const { token } = await f.device();
  const empty = await f.start(token, 'reserva.bin', 3);
  const begun = await f.start(token, 'empezada.bin', 3);
  assert.equal((await f.patch(token, begun, 0, 'a')).status, 204);
  f.advance(59 * MINUTE);
  assert.equal((await f.head(token, empty)).status, 200);
  f.advance(MINUTE);
  assert.equal((await f.head(token, empty)).status, 404);
  assert.equal((await f.head(token, begun)).status, 200);
  assert.deepEqual(await readdir(join(f.filesDir, '.subiendo')), [begun.split('/').at(-1) + '.part']);
  // Consultar no renueva: los siete días cuentan desde el último byte recibido.
  f.advance(7 * DAY - 61 * MINUTE);
  assert.equal((await f.head(token, begun)).status, 200);
  f.advance(MINUTE);
  assert.equal((await f.head(token, begun)).status, 404);

  const swept = await f.start(token, 'barrida.bin', 3);
  f.advance(60 * MINUTE);
  await f.restart();
  assert.equal((await f.state()).uploads[swept.split('/').at(-1)!], undefined);
});

test('SRV-05: revocar borra las subidas a medias del dispositivo, en el estado y en disco', async t => {
  const f = await fixture(t);
  const { token, deviceId } = await f.device();
  const other = await f.device();
  const done = await f.start(token, 'terminado.txt', 2);
  assert.equal((await f.patch(token, done, 0, 'ok')).status, 204);
  const begun = await f.start(token, 'a-medias.bin', 5);
  assert.equal((await f.patch(token, begun, 0, 'abc')).status, 204);
  await f.start(token, 'sin-empezar.bin', 5);
  const kept = await f.start(other.token, 'de-otro.bin', 5);

  const revoked = await f.send(panel + '/devices/' + deviceId, { method: 'DELETE', headers: panelHeaders });
  assert.equal(revoked.status, 204);
  const remaining: { deviceId: string }[] = Object.values((await f.state()).uploads);
  assert.deepEqual(remaining.map(upload => upload.deviceId), [other.deviceId]);
  assert.deepEqual(await readdir(join(f.filesDir, '.subiendo')), [kept.split('/').at(-1) + '.part']);
  assert.equal(await readFile(join(f.filesDir, 'terminado.txt'), 'utf8'), 'ok');
  assert.equal((await f.head(other.token, kept)).status, 200);
});

test('SRV-06: el saneado quita los controles de formato Unicode', async t => {
  assert.equal(sanitizeFilename('factura‮txt.exe'), 'facturatxt.exe');
  const marks = ['‎', '‏', '‪', '‫', '‬', '‭', '‮', '⁦', '⁧', '⁨', '⁩'];
  for (const mark of marks) assert.equal(sanitizeFilename('a' + mark + 'b.txt'), 'ab.txt');
  assert.equal(sanitizeFilename(marks.join('')), 'archivo');
  // Lo que no está en la lista del contrato se conserva: la unión de anchura cero forma emojis compuestos.
  assert.equal(sanitizeFilename('familia \u{1F468}‍\u{1F469}.txt'), 'familia \u{1F468}‍\u{1F469}.txt');

  const f = await fixture(t);
  const { token } = await f.device();
  const uploaded = await f.create(token, 'factura‮txt.exe', 0);
  assert.equal(decodeURIComponent(uploaded.headers.get('Cloud-Final-Name')!), 'facturatxt.exe');
});

// Los mismos valores están en VECTORES-EMPAREJADO.md: la app Android tiene que reproducirlos bit a bit.
const vector = {
  k: 'AAECAwQFBgcICQoLDA0ODw',
  code: '123456',
  clientCert: 'MIIBPDCB4qADAgECAhAxIaRoogGFaiIsszIHB8QDMAoGCCqGSM49BAMCMBYxFDASBgNVBAMTC2Nsb3VkLW1vdmlsMB4XDTI2MTEyNDIyNTg0MFoXDTQ2MTEyNDIyNTg0MFowFjEUMBIGA1UEAxMLY2xvdWQtbW92aWwwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAAQGDYxymyBcc2y4zNWoHRcXZo8Vy/izLw1cwiG85DnAbWuMZcUUp3NGUhUc3BNG/6eg/hgICx+PgzaTsaOIRsVooxIwEDAOBgNVHQ8BAf8EBAMCB4AwCgYIKoZIzj0EAwIDSQAwRgIhAI2P75ZHD10Vlkn2Fm7iHZttdvUgLce8iyZULUZnGD/FAiEA8sNooODGCKF46Lzz10NWa+q1MDNSbHFizXkueP2n2A4=',
  clientCertSha256: 'dc5757012c401b4d6df88d20027b54161e45e8bcb6b7337d885668232f71ada2',
  serverCertSha256: 'a31cfae836d0a04700eeece9cfb9b37123559947972dfa7da364674f426b7ed6',
  token: 'QEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZXWFlaW1xdXl8',
  nonce: 'a0a1a2a3a4a5a6a7a8a9aaab',
  proof: 'gjnUxgDTvlCS5WxcefjknvwPIWl0iSFiyHzGSSXvNRk',
  sealed: 'oKGio6SlpqeoqaqrMHye1V2WbSoCa1y_nYthWYrmygZgL04dF1llDhE7TVmXa9eA6Qm73qPJCXMtmeBNb5-IefjDgTYYhC8',
};

test('RED-01: vectores fijos de proof y sealed', () => {
  assert.equal(Buffer.from(vector.k, 'base64url').toString('hex'), '000102030405060708090a0b0c0d0e0f');
  assert.equal(createHash('sha256').update(Buffer.from(vector.clientCert, 'base64')).digest('hex'), vector.clientCertSha256);
  assert.equal(pairProof(vector.k, vector.code, vector.clientCertSha256), vector.proof);
  const sealed = sealToken(vector.k, vector.code, vector.token, vector.serverCertSha256, Buffer.from(vector.nonce, 'hex'));
  assert.equal(sealed, vector.sealed);
  assert.equal(Buffer.from(sealed, 'base64url').length, 12 + 43 + 16);
  assert.equal(openSealed(vector.k, vector.code, vector.sealed, vector.serverCertSha256), vector.token);
  assert.throws(() => openSealed(vector.k, vector.code, vector.sealed, vector.serverCertSha256.replace('a', 'b')));
  assert.throws(() => openSealed(vector.k, '123457', vector.sealed, vector.serverCertSha256));
  assert.notEqual(sealToken(vector.k, vector.code, vector.token, vector.serverCertSha256), vector.sealed, 'el nonce por defecto es aleatorio');
});

test('RED-01: el emparejado por QR verifica proof y devuelve el token sellado, nunca en claro', async t => {
  const f = await fixture(t, { tlsPort: 17443 });
  const phone = await generateCertificate('CN=movil');
  const intruder = await generateCertificate('CN=intermediario');
  const first = await f.generate();
  assert.match(first.k, /^[A-Za-z0-9_-]{22}$/);
  assert.notEqual((await f.generate()).k, first.k);
  const { qrCode: code, k, fp } = await f.generate();
  const proof = pairProof(k, code, phone.sha256);

  // Un intermediario que cambia el certificado por el suyo no puede rehacer la prueba.
  await expectError(await f.pair({ code, proof, clientCert: der(intruder) }), 400, 'invalid_code');
  await expectError(await f.pair({ code, proof: 42, clientCert: der(phone) }), 400, 'invalid_code');
  await expectError(await f.pair({ code, proof, clientCert: undefined }), 400, 'bad_request');
  assert.equal((await f.panelState()).devices.length, 0);

  const res = await f.pair({ code, proof, clientCert: der(phone) });
  assert.equal(res.status, 200);
  const text = await res.text();
  const body = JSON.parse(text) as { sealed: string; token?: string; deviceId: string; serverCertSha256: string };
  assert.equal(body.token, undefined);
  assert.equal(body.serverCertSha256, fp);
  const token = openSealed(k, code, body.sealed, fp);
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert(!text.includes(token));
  assert.throws(() => openSealed(k, code, body.sealed, 'f'.repeat(64)), 'una huella de servidor distinta no descifra');
  assert.equal((await (await f.me(token, phone)).json()).deviceId, body.deviceId);
  assert(!(await f.stateText()).includes(k), 'el secreto del QR se borra del estado al usarse el código');
});

test('RED-01: cinco pruebas falsas queman el código y el modo manual sigue dando el token en claro', async t => {
  const f = await fixture(t);
  const phone = await generateCertificate('CN=movil');
  const { qrCode: code, k } = await f.generate();
  const bad = pairProof(k, code === '000000' ? '000001' : '000000', phone.sha256);
  for (let i = 0; i < 5; i++) await expectError(await f.pair({ code, proof: bad, clientCert: der(phone) }), 400, 'invalid_code');
  assert.equal((await f.panelState()).pairBurned, true);
  f.advance(MINUTE);
  await expectError(await f.pair({ code, proof: pairProof(k, code, phone.sha256), clientCert: der(phone) }), 400, 'invalid_code');

  const manual = await f.generate();
  const res = await f.pair({ code: manual.code, clientCert: der(phone) });
  assert.equal(res.status, 200);
  const body = await res.json() as { token: string; sealed?: string };
  assert.match(body.token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(body.sealed, undefined);
});

test('RED-02: «auto» admite loopback y la puerta de enlace de /proc/net/route, y una lista admite IP y CIDR', () => {
  const routes = [
    'Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT',
    'eth0\t0000150A\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0',
    'eth0\t00000000\t0100150A\t0003\t0\t0\t0\t00000000\t0\t0\t0',
  ].join('\n') + '\n';
  assert.equal(defaultGateway(routes), '10.21.0.1');
  assert.equal(defaultGateway(routes.split('\n').slice(0, 2).join('\n')), undefined);
  assert.equal(defaultGateway(''), undefined);

  const auto = panelPeers('auto', () => routes);
  assert.equal(auto.restricted, true);
  for (const peer of ['10.21.0.1', '::ffff:10.21.0.1', '127.0.0.1', '::ffff:127.0.0.1', '::1']) {
    assert.equal(auto.allows(peer), true, peer);
  }
  for (const peer of ['10.21.0.2', '10.21.0.10', '192.168.1.50', '::ffff:10.21.0.2', 'fe80::1', '', undefined, 'basura']) {
    assert.equal(auto.allows(peer), false, String(peer));
  }

  // Sin /proc (Windows): solo loopback, nunca «todos».
  const windows = panelPeers(' AUTO ', () => undefined);
  assert.equal(windows.restricted, true);
  assert.equal(windows.allows('127.0.0.1'), true);
  assert.equal(windows.allows('10.21.0.1'), false);
  assert.equal(panelPeers('auto').allows('203.0.113.9'), false);

  const list = panelPeers('10.21.0.1, 192.168.1.0/24,fd00::/8');
  for (const peer of ['10.21.0.1', '192.168.1.77', '::ffff:192.168.1.77', 'fd12::5']) assert.equal(list.allows(peer), true, peer);
  for (const peer of ['10.21.0.2', '192.168.2.1', '127.0.0.1', '::1']) assert.equal(list.allows(peer), false, peer);

  const open = panelPeers('');
  assert.equal(open.restricted, false);
  assert.equal(open.allows('203.0.113.9'), true);
  for (const invalid of ['any', '10.21.0.1/33', 'umbrel.local', '10.21.0.1/8/8', '10.21.0.1;10.21.0.2', 'fd00::/129']) {
    assert.throws(() => panelPeers(invalid), /CLOUD_PANEL_PEERS/, invalid);
    assert.throws(() => readConfig({ CLOUD_PANEL_PEERS: invalid }), /CLOUD_PANEL_PEERS/);
  }
  assert.equal(readConfig({ CLOUD_PANEL_PEERS: ' auto ' }).panelPeers, 'auto');
  assert.equal(readConfig({}).panelPeers, '');
});

test('RED-02: quien no está en la lista recibe un cierre en el puerto de casa y el canal privado sigue sirviendo', { timeout: 15_000 }, async t => {
  const f = await fixture(t, { tlsPort: 17443 });
  const phone = await generateCertificate('CN=movil');
  const { token } = await f.device(phone);
  const ping = Buffer.from('GET /api/v1/ping HTTP/1.1\r\nHost: localhost\r\n\r\n');

  await f.restart({ tlsPort: 17443, panelPeers: '10.21.0.1,192.168.1.0/24' });
  for (const path of ['/api/v1/ping', '/panel/api/state', '/']) {
    const socket = plainSocket(f.port(), { write: Buffer.from('GET ' + path + ' HTTP/1.1\r\nHost: localhost\r\n\r\n') });
    t.after(() => socket.destroy());
    await socket.connected;
    await delay(400);
    assert.equal(await f.homeConnections(), 0, 'el servidor debe cerrar la conexión de ' + path);
    assert.equal(socket.bytes(), 0, 'ni un byte HTTP para ' + path);
    socket.destroy();
  }
  assert.equal((await f.me(token, phone)).status, 200);

  await f.restart({ tlsPort: 17443, panelPeers: '10.21.0.1,127.0.0.0/8' });
  assert.equal((await f.send(api + '/ping')).status, 200);
  assert.equal((await f.send(panel + '/state')).status, 200);

  // En este PC «auto» se queda en loopback, que es de donde vienen las pruebas.
  await f.restart({ tlsPort: 17443, panelPeers: 'auto' });
  const answered = plainSocket(f.port(), { write: ping });
  t.after(() => answered.destroy());
  await answered.connected;
  await delay(400);
  assert(answered.bytes() > 0);
});

test('APP-01: el QR añade la dirección HTTPS del mismo host justo después de la de casa', async t => {
  const f = await fixture(t, { tlsPort: 17443 });
  const saved = ['100.99.38.76:7799', 'https://cloud.ejemplo.es:9443'];
  const settings = await f.send(panel + '/settings', { method: 'PUT', headers: panelHeaders, body: JSON.stringify({ addresses: saved }) });
  assert.equal(settings.status, 200);
  assert.deepEqual((await f.generate('192.168.1.188:7799')).hosts, ['192.168.1.188:7799', 'https://192.168.1.188:17443', ...saved]);
  assert.deepEqual((await f.generate('[fd00::1]:7799')).hosts.slice(0, 2), ['[fd00::1]:7799', 'https://[fd00::1]:17443']);
  assert.deepEqual((await f.generate('umbrel.local')).hosts.slice(0, 2), ['umbrel.local:80', 'https://umbrel.local:17443']);

  await f.restart({ tlsPort: 17443, tlsPublicPort: 9443 });
  assert.deepEqual((await f.generate('cloud.ejemplo.es:7799')).hosts, ['cloud.ejemplo.es:7799', 'https://cloud.ejemplo.es:9443', saved[0]]);

  await f.restart({ tlsPort: 0, tlsPublicPort: 9443 });
  assert.deepEqual((await f.generate('192.168.1.188:7799')).hosts, ['192.168.1.188:7799', ...saved]);
  assert.equal(readConfig({ CLOUD_TLS_PUBLIC_PORT: '8443' }).tlsPublicPort, 8443);
  assert.equal(readConfig({ CLOUD_TLS_PUBLIC_PORT: '' }).tlsPublicPort, undefined);
  assert.throws(() => readConfig({ CLOUD_TLS_PUBLIC_PORT: '70000' }), /CLOUD_TLS_PUBLIC_PORT/);
});

test('el panel muestra los primeros 16 caracteres de la huella de cada dispositivo o «sin llave»', async t => {
  const f = await fixture(t);
  const phone = await generateCertificate('CN=movil');
  await f.device(phone);
  // Un dispositivo sin certificado solo puede venir de un estado anterior a 1.4.2.
  const state = await f.state();
  state.devices.push({ id: '00000000-0000-4000-8000-000000000001', name: 'Antiguo', tokenHash: 'a'.repeat(64), createdAt: 1, lastUsedAt: 1 });
  await writeFile(f.statePath, JSON.stringify(state));
  await f.restart();
  const { devices } = await f.panelState();
  assert.deepEqual(devices.map((device: { certFingerprint: string | null }) => device.certFingerprint), [phone.sha256.slice(0, 16), null]);
  assert.equal(devices[0].clientCertSha256, undefined);
  const script = await (await f.send('/panel/panel.js')).text();
  assert.match(script, /device\.certFingerprint \?\? 'sin llave: hay que volver a emparejarlo'/);
  assert.match(script, /pairBurned/);
  assert.match(await (await f.send('/')).text(), />Huella</);
});

test('1.4.1: el código del QR solo vale con proof, el manual solo sin él, y usar uno invalida los dos', async t => {
  const f = await fixture(t);
  const phone = await generateCertificate('CN=movil');
  const other = await generateCertificate('CN=otro');
  const first = await f.generate();
  assert.match(first.code, /^\d{6}$/);
  assert.match(first.qrCode, /^\d{6}$/);
  assert.notEqual(first.code, first.qrCode);

  // Lo que ve un intermediario es el código del QR: sin la prueba no le sirve, y el intento cuenta como fallo.
  await expectError(await f.pair({ code: first.qrCode, clientCert: der(other) }), 400, 'invalid_code');
  await expectError(await f.pair({ code: first.qrCode }), 400, 'invalid_code');
  // El manual tampoco vale con prueba, ni siquiera con una bien calculada sobre él.
  await expectError(await f.pair({ code: first.code, proof: pairProof(first.k, first.code, phone.sha256), clientCert: der(phone) }), 400, 'invalid_code');
  assert.equal((await f.state()).code.failures, 3);
  assert.equal((await f.panelState()).devices.length, 0);

  // Usar el del QR invalida también el manual.
  const sealed = await f.pair({ code: first.qrCode, proof: pairProof(first.k, first.qrCode, phone.sha256), clientCert: der(phone) });
  assert.equal(sealed.status, 200);
  assert.equal((await f.state()).code, null);
  await expectError(await f.pair({ code: first.code }), 400, 'invalid_code');

  // Y usar el manual invalida el del QR.
  f.advance(MINUTE);
  const second = await f.generate();
  assert.equal((await f.pair({ code: second.code })).status, 200);
  await expectError(await f.pair({ code: second.qrCode, proof: pairProof(second.k, second.qrCode, other.sha256), clientCert: der(other) }), 400, 'invalid_code');

  // El quemado es común: fallos repartidos entre los dos códigos queman ambos.
  f.advance(MINUTE);
  const third = await f.generate();
  for (let i = 0; i < 3; i++) await expectError(await f.pair({ code: third.qrCode }), 400, 'invalid_code');
  for (let i = 0; i < 2; i++) {
    await expectError(await f.pair({ code: third.code, proof: 'x', clientCert: der(other) }), 400, 'invalid_code');
  }
  assert.equal((await f.panelState()).pairBurned, true);
  f.advance(MINUTE);
  await expectError(await f.pair({ code: third.code }), 400, 'invalid_code');
  await expectError(await f.pair({ code: third.qrCode, proof: pairProof(third.k, third.qrCode, other.sha256), clientCert: der(other) }), 400, 'invalid_code');
  assert.equal((await f.panelState()).devices.length, 2);
});

test('1.4.1: pair devuelve addresses en los dos modos, como los h del QR', async t => {
  const f = await fixture(t, { tlsPort: 17443 });
  const phone = await generateCertificate('CN=movil');
  const saved = ['100.99.38.76:7799', 'https://cloud.ejemplo.es:9443'];
  const settings = await f.send(panel + '/settings', { method: 'PUT', headers: panelHeaders, body: JSON.stringify({ addresses: saved }) });
  assert.equal(settings.status, 200);

  // Modo QR: exactamente la lista del QR, aunque el móvil llegue por otra dirección.
  const qr = await f.generate('192.168.1.188:7799');
  assert.deepEqual(qr.hosts, ['192.168.1.188:7799', 'https://192.168.1.188:17443', ...saved]);
  const sealed = await f.pair({ code: qr.qrCode, proof: pairProof(qr.k, qr.qrCode, phone.sha256), clientCert: der(phone) }, undefined, 'otra.local:7799');
  assert.equal(sealed.status, 200);
  assert.deepEqual((await sealed.json()).addresses, qr.hosts);

  // Modo manual: la de casa es la cabecera Host con la que llegó el móvil.
  const manual = await f.generate('192.168.1.188:7799');
  const typed = await f.pair({ code: manual.code }, undefined, 'Umbrel.local:7799');
  assert.equal(typed.status, 200);
  assert.deepEqual((await typed.json()).addresses, ['umbrel.local:7799', 'https://umbrel.local:17443', ...saved]);

  // Sin puerto en Host es el 80, y una dirección guardada que coincide no se repite.
  const plain = await f.generate();
  const bare = await f.pair({ code: plain.code }, undefined, '100.99.38.76:7799');
  assert.deepEqual((await bare.json()).addresses, ['100.99.38.76:7799', 'https://100.99.38.76:17443', saved[1]]);
  const again = await f.generate();
  assert.deepEqual((await (await f.pair({ code: again.code }, undefined, 'umbrel.local')).json()).addresses.slice(0, 2),
    ['umbrel.local:80', 'https://umbrel.local:17443']);

  // Un Host que no es una dirección no rompe el emparejado: se devuelve la lista con la que se generó el código.
  const odd = await f.generate('192.168.1.188:7799');
  const fallback = await f.pair({ code: odd.code }, undefined, 'no es un host');
  assert.equal(fallback.status, 200);
  assert.deepEqual((await fallback.json()).addresses, odd.hosts);

  // Con el canal privado desactivado no hay dirección https propia.
  await f.restart({ tlsPort: 0 });
  const off = await f.generate();
  assert.deepEqual((await (await f.pair({ code: off.code }, undefined, 'umbrel.local:7799')).json()).addresses, ['umbrel.local:7799', ...saved]);
});

test('SRV-07: con 4 sockets mudos renovándose desde su misma IP, el móvil legítimo entra siempre', { timeout: 30_000 }, async t => {
  const f = await fixture(t, { tlsPort: 17443 });
  const phone = await generateCertificate('CN=movil');
  const { token } = await f.device(phone);

  // El atacante mantiene llenas las cuatro ranuras de 127.0.0.1 y renueva una conexión muda cada 250 ms.
  // (Abriendo cuatro durante el intercambio del móvil sí lo expulsaría: eso ya es inundar, el riesgo que queda.)
  const mute: ReturnType<typeof plainSocket>[] = [];
  const open = () => {
    mute.push(plainSocket(f.tlsPort()));
    if (mute.length > 12) mute.shift()!.destroy();
  };
  for (let i = 0; i < 4; i++) open();
  await Promise.all(mute.map(socket => socket.connected));
  const flood = setInterval(open, 250);
  t.after(() => clearInterval(flood));
  await delay(300);

  let entered = 0;
  const problems: string[] = [];
  for (let attempt = 0; attempt < 25; attempt++) {
    const agent = new HttpsAgent({ keepAlive: false, maxCachedSessions: 0 });
    const status = await f.me(token, phone, agent).then(response => response.status, (error: NodeJS.ErrnoException) => error.code ?? error.message);
    agent.destroy();
    if (status === 200) entered++;
    else problems.push(attempt + ': ' + status);
    await delay(80);
  }
  clearInterval(flood);
  assert.equal(entered, 25, 'el móvil entró ' + entered + ' de 25 veces (' + problems.join(', ') + ')');
  await delay(200);
  assert(await f.tlsConnections() <= 4, 'nunca quedan más de cuatro intercambios de una IP');
  for (const socket of mute) assert.equal(socket.bytes(), 0);
});

test('SRV-07: el tope global de 512 intercambios cierra los más antiguos y no deja fuera a nadie', { timeout: 60_000 }, async t => {
  const f = await fixture(t, { tlsPort: 17443 });
  const phone = await generateCertificate('CN=movil');
  const { token } = await f.device(phone);

  // 130 direcciones de origen (127.0.2.x) con 4 conexiones mudas cada una: 520, ocho más de las que caben.
  const sockets: ReturnType<typeof plainSocket>[] = [];
  for (let ip = 1; ip <= 130; ip++) {
    const batch = Array.from({ length: 4 }, () => plainSocket(f.tlsPort(), { from: '127.0.2.' + ip }));
    sockets.push(...batch);
    await Promise.all(batch.map(socket => socket.connected));
    if (ip === 128) {
      await delay(200);
      assert.equal(await f.tlsConnections(), 512);
    }
  }
  await delay(300);
  assert.equal(await f.tlsConnections(), 512, 'se cierran los intercambios más antiguos para admitir los nuevos');

  // Con el tope global lleno, el móvil entra, y su conexión admitida no cuenta como intercambio.
  const agent = new HttpsAgent({ keepAlive: true, maxSockets: 1, maxCachedSessions: 0 });
  t.after(() => agent.destroy());
  for (let attempt = 0; attempt < 5; attempt++) assert.equal((await f.me(token, phone, agent)).status, 200);
  const last = plainSocket(f.tlsPort(), { from: '127.0.3.1' });
  await last.connected;
  await delay(200);
  assert.equal(await f.tlsConnections(), 513, '512 intercambios más la conexión admitida del móvil');
  assert.equal((await f.me(token, phone, agent)).status, 200);
});

test('SRV-04: tras una hora sin recibir bytes una subida deja de reservar espacio, y consultar no la renueva', async t => {
  const f = await fixture(t, {}, { diskBytes: () => 10n * GIB, diskFloorBytes: () => 5n * GIB });
  const hoarder = await f.device();
  const other = await f.device();
  const held = await f.start(hoarder.token, 'reserva.bin', Number(4n * GIB));
  assert.equal((await f.patch(hoarder.token, held, 0, 'x')).status, 204);
  await expectError(await f.create(other.token, 'otro.bin', Number(2n * GIB)), 507, 'insufficient_storage');

  f.advance(59 * MINUTE);
  assert.equal((await f.head(hoarder.token, held)).status, 200);
  await expectError(await f.create(other.token, 'otro.bin', Number(2n * GIB)), 507, 'insufficient_storage');
  f.advance(MINUTE);
  const created = await f.create(other.token, 'otro.bin', Number(2n * GIB));
  assert.equal(created.status, 201, 'a la hora, el espacio de la subida parada vuelve a estar disponible');
  const taken = created.headers.get('Location')!;
  assert.equal((await f.patch(other.token, taken, 0, 'y')).status, 204);

  // La parada sigue existiendo y se puede reanudar, pero solo si lo que le falta todavía cabe.
  assert.equal((await f.head(hoarder.token, held)).headers.get('Upload-Offset'), '1');
  await expectError(await f.patch(hoarder.token, held, 1, 'z'), 507, 'insufficient_storage');
  assert.equal((await f.head(hoarder.token, held)).headers.get('Upload-Offset'), '1');
  assert.equal((await f.send(taken, { method: 'DELETE', headers: tusHeaders(other.token) })).status, 204);
  assert.equal((await f.patch(hoarder.token, held, 1, 'z')).status, 204);
  // Al recibir bytes vuelve a reservar.
  await expectError(await f.create(other.token, 'otro.bin', Number(2n * GIB)), 507, 'insufficient_storage');
});

test('APP-05: sin certificado no se empareja en ningún modo y el código sigue valiendo', async t => {
  const f = await fixture(t);
  const phone = await generateCertificate('CN=movil');
  const manual = await f.generate();
  await expectError(await f.pair({ code: manual.code, clientCert: undefined }), 400, 'bad_request');
  await expectError(await f.pair({ code: manual.code, clientCert: '' }), 400, 'bad_request');
  await expectError(await f.pair({ code: manual.code, clientCert: null }), 400, 'bad_request');
  assert.equal((await f.panelState()).devices.length, 0);
  assert.equal((await f.state()).code.failures, 0, 'no es un fallo del código');
  const paired = await f.pair({ code: manual.code, clientCert: der(phone) });
  assert.equal(paired.status, 200);
  assert.match((await paired.json()).serverCertSha256, /^[a-f0-9]{64}$/);

  f.advance(MINUTE);
  const qr = await f.generate();
  const other = await generateCertificate('CN=otro');
  await expectError(await f.pair({ code: qr.qrCode, proof: pairProof(qr.k, qr.qrCode, other.sha256), clientCert: undefined }), 400, 'bad_request');
  assert.equal((await f.pair({ code: qr.qrCode, proof: pairProof(qr.k, qr.qrCode, other.sha256), clientCert: der(other) })).status, 200);
  const devices: { certFingerprint: string | null }[] = (await f.panelState()).devices;
  assert(devices.length === 2 && devices.every(device => device.certFingerprint));
});

test('EXP-02: las mutaciones del panel y del explorador rechazan lo que llega de otro sitio web', async t => {
  const f = await fixture(t);
  const host = '127.0.0.1:' + f.port();
  const mutations: [string, string, string][] = [
    ['POST', panel + '/files/folder', JSON.stringify({ path: '', name: 'carpeta' })],
    ['POST', panel + '/files/empty', '{}'],
    ['POST', panel + '/pair-code', JSON.stringify({ host })],
    ['PUT', panel + '/settings', JSON.stringify({ addresses: [] })],
  ];
  const foreign: Record<string, string>[] = [
    { 'Sec-Fetch-Site': 'cross-site' },
    { 'Sec-Fetch-Site': 'Cross-Site', Origin: 'http://' + host },
    { Origin: 'http://atacante.example' },
    { Origin: 'http://127.0.0.1:1' },
    { Origin: 'null' },
    { Origin: 'http://atacante.example', Host: 'atacante.example.otro' },
    { Origin: 'http://atacante.example', 'Sec-Fetch-Site': 'same-origin' },
  ];
  for (const [method, path, body] of mutations) {
    for (const headers of foreign) {
      await expectError(await f.send(path, { method, body, headers: { ...panelHeaders, ...headers } }), 403, 'forbidden');
    }
  }
  const revoke = panel + '/devices/00000000-0000-4000-8000-000000000001';
  await expectError(await f.send(revoke, { method: 'DELETE', headers: { ...panelHeaders, Origin: 'http://atacante.example' } }), 403, 'forbidden');
  assert.deepEqual((await readdir(f.filesDir)).filter(name => !name.startsWith('.')), []);
  assert.equal((await f.panelState()).pairExpiresAt, null);

  // Sin esas cabeceras (curl, pruebas) y desde el propio panel, todo sigue funcionando.
  const own: Record<string, string>[] = [
    {},
    { Origin: 'http://' + host, 'Sec-Fetch-Site': 'same-origin' },
    { Origin: 'HTTP://' + host.toUpperCase() },
    { 'Sec-Fetch-Site': 'same-site' },
    { 'Sec-Fetch-Site': 'none' },
    // Detrás de un proxy que cambie Host, el nombre que usó el navegador llega en X-Forwarded-Host.
    { Origin: 'https://umbrel.local', Host: 'cloud_web_1:7799', 'X-Forwarded-Host': 'umbrel.local' },
    { Origin: 'http://umbrel.local', Host: 'umbrel.local:80' },
  ];
  for (const headers of own) {
    for (const [method, path, body] of mutations) {
      const response = await f.send(path, { method, body, headers: { ...panelHeaders, ...headers } });
      assert(response.status < 300, method + ' ' + path + ' ' + JSON.stringify(headers) + ' → ' + response.status);
    }
  }
  // La cabecera del panel sigue haciendo falta, y leer no cambia.
  await expectError(await f.send(panel + '/files/folder', { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json', Origin: 'http://' + host } }), 400, 'bad_request');
  assert.equal((await f.send(panel + '/files/list', { headers: { 'Sec-Fetch-Site': 'cross-site', Origin: 'http://atacante.example' } })).status, 200);
});
