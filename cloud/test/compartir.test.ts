// Compartir por enlace: el archivo sale cifrado, por Tor, hacia un PrivateBin. Aquí el Tor y el PrivateBin son de mentira.
import assert from 'node:assert/strict';
import { createDecipheriv, pbkdf2Sync } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { createServer as createHttps } from 'node:https';
import { connect, createServer as createTcp, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { inflateRawSync } from 'node:zlib';
import { generateCertificate } from '../src/certificates.ts';
import { readConfig } from '../src/config.ts';
import { createCloudServer } from '../src/server.ts';
import { base58 } from '../src/share/privatebin.ts';
import { LINK_BYTES, normalizeService } from '../src/share/shares.ts';

const panelHeaders = { 'X-Cloud-Panel': '1', 'Content-Type': 'application/json' };
const SERVICE_HOST = 'privatebin.prueba.example';

interface Document {
  body: { v: number; adata: [[string, string, number, number, number, string, string, string], string, number, number]; ct: string; meta: { expire: string } };
  token: string;
}

/** A PrivateBin that checks what a real one checks and keeps what it is sent. */
async function fakeService(t: TestContext) {
  const { key, cert } = await generateCertificate('CN=' + SERVICE_HOST);
  const documents = new Map<string, Document>();
  const requests: { host?: string; requestedWith?: string; type?: string }[] = [];
  const answers: (string | undefined)[] = [];
  const server = createHttps({ key, cert }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      requests.push({ host: req.headers.host, requestedWith: req.headers['x-requested-with'] as string, type: req.headers['content-type'] });
      const forced = answers.shift();
      if (forced !== undefined) return void res.end(forced);
      const reply = (fields: object) => res.end(JSON.stringify(fields));
      if (req.method !== 'POST' || req.url !== '/' || req.headers['x-requested-with'] !== 'JSONHttpRequest') return void res.end('<html>página</html>');
      const body = JSON.parse(Buffer.concat(chunks).toString());
      if (body.pasteid) {
        const found = documents.get(body.pasteid);
        if (!found) return reply({ status: 1, message: 'Document does not exist, has expired or has been deleted.' });
        if (found.token !== body.deletetoken) return reply({ status: 1, message: 'Wrong deletion token. Document was not deleted.' });
        documents.delete(body.pasteid);
        return reply({ status: 0, id: body.pasteid });
      }
      const valid = body.v === 2 && Object.keys(body).sort().join() === 'adata,ct,meta,v' && Object.keys(body.meta).join() === 'expire' &&
        body.adata[0][0].length <= 24 && body.adata[0][1].length <= 14 && body.adata[0][2] > 10000;
      if (!valid) return reply({ status: 1, message: 'Invalid data.' });
      const id = (documents.size + 1).toString(16).padStart(16, 'a');
      documents.set(id, { body, token: 'c0ffee'.repeat(10) + String(documents.size) });
      reply({ status: 0, id, url: '/?' + id, deletetoken: documents.get(id)!.token });
    });
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const { port } = server.address() as { port: number };
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { documents, requests, answers, port };
}

/** A SOCKS5 proxy that takes every name to the stand-in service and notes what it was asked for. */
async function fakeTor(t: TestContext, servicePort: number) {
  const asked: { host: string; port: number; user: string }[] = [];
  const sockets = new Set<Socket>();
  const server = createTcp(socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let stage = 0;
    let buffer = Buffer.alloc(0);
    let user = '';
    const step = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (stage === 0 && buffer.length >= 2 && buffer.length >= 2 + buffer[1]) {
        const methods = [...buffer.subarray(2, 2 + buffer[1])];
        buffer = buffer.subarray(2 + buffer[1]);
        socket.write(Buffer.from([5, methods.includes(2) ? 2 : 0]));
        stage = methods.includes(2) ? 1 : 2;
      }
      if (stage === 1 && buffer.length >= 2 && buffer.length >= 3 + buffer[1] && buffer.length >= 3 + buffer[1] + buffer[2 + buffer[1]]) {
        user = buffer.toString('latin1', 2, 2 + buffer[1]);
        buffer = buffer.subarray(3 + buffer[1] + buffer[2 + buffer[1]]);
        socket.write(Buffer.from([1, 0]));
        stage = 2;
      }
      if (stage === 2 && buffer.length >= 5 && buffer.length >= 7 + buffer[4]) {
        assert.deepEqual([...buffer.subarray(0, 4)], [5, 1, 0, 3], 'pide un nombre, no una IP ya resuelta');
        const host = buffer.toString('latin1', 5, 5 + buffer[4]);
        asked.push({ host, port: buffer.readUInt16BE(5 + buffer[4]), user });
        const rest = buffer.subarray(7 + buffer[4]);
        stage = 3;
        socket.off('data', step);
        const upstream = connect(servicePort, '127.0.0.1', () => {
          socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
          if (rest.length) upstream.write(rest);
          socket.pipe(upstream).pipe(socket);
        });
        sockets.add(upstream);
        upstream.on('error', () => socket.destroy());
      }
    };
    socket.on('data', step);
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const { port } = server.address() as { port: number };
  t.after(() => { for (const socket of sockets) socket.destroy(); server.close(); });
  return { asked, port };
}

async function fixture(t: TestContext, options: { tor?: boolean } = {}) {
  const service = await fakeService(t);
  const tor = await fakeTor(t, service.port);
  const directory = await mkdtemp(join(tmpdir(), 'cloud-compartir-'));
  const filesDir = join(directory, 'files');
  const dataDir = join(directory, 'data');
  await mkdir(filesDir);
  await mkdir(dataDir);
  let now = Date.UTC(2026, 10, 30, 12);
  const pauses: number[] = [];
  const config = readConfig({
    PORT: '0', CLOUD_TLS_PORT: '0', CLOUD_FILES_DIR: filesDir, CLOUD_DATA_DIR: dataDir,
    CLOUD_TOR_PROXY: options.tor === false ? '' : '127.0.0.1:' + tor.port,
  });
  const { server } = await createCloudServer(config, {
    now: () => now, shareTls: { rejectUnauthorized: false }, sharePause: async ms => { pauses.push(ms); },
  }) as { server: Server };
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  const api = (method: string, path = '', body?: unknown, headers: Record<string, string> = panelHeaders) =>
    fetch(base + '/panel/api/shares' + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const serviceUrl = 'https://' + SERVICE_HOST + ':' + service.port + '/';
  if (options.tor !== false) assert.equal((await api('PUT', '/service', { service: serviceUrl })).status, 200);
  const share = (paths: string[], expire = '1day', burn = false) => api('POST', '', { paths, expire, burn });
  const listed = async () => await (await api('GET', '', undefined, {})).json() as {
    enabled: boolean; service: string; linkBytes: number;
    shares: { id: string; names: string[]; count: number; size: number; host: string; expiresAt: number; burn: boolean }[];
  };
  return { service, tor, filesDir, dataDir, api, share, listed, pauses, serviceUrl, advance: (ms: number) => { now += ms; }, now: () => now };
}

interface Link {
  id: string;
  link: string;
  names: string[];
  count: number;
  size: number;
}

/** What the browser of whoever gets the link does: take the key from the fragment and open the document. */
function open(link: string, document: Document) {
  const fragment = link.slice(link.indexOf('#') + 1).replace(/^-/, '');
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let value = 0n;
  for (const char of fragment) value = value * 58n + BigInt(alphabet.indexOf(char));
  const key = Buffer.from(value.toString(16).padStart(64, '0'), 'hex');
  const [[iv, salt, iterations, keySize, tagSize, algorithm, mode, compression]] = document.body.adata;
  assert.deepEqual([iterations, keySize, tagSize, algorithm, mode, compression], [100000, 256, 128, 'aes', 'gcm', 'zlib']);
  const ct = Buffer.from(document.body.ct, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', pbkdf2Sync(key, Buffer.from(salt, 'base64'), iterations, 32, 'sha256'), Buffer.from(iv, 'base64'));
  decipher.setAAD(Buffer.from(JSON.stringify(document.body.adata)));
  decipher.setAuthTag(ct.subarray(-16));
  const content = JSON.parse(inflateRawSync(Buffer.concat([decipher.update(ct.subarray(0, -16)), decipher.final()])).toString());
  const [, type, data] = /^data:([^;]+);base64,(.*)$/s.exec(content.attachment)!;
  return { text: content.paste as string, name: content.attachment_name as string, type, data: Buffer.from(data, 'base64') };
}

function unzip(data: Buffer) {
  const end = data.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));
  const entries: { name: string; data: Buffer; time: number; date: number; extra: number }[] = [];
  let at = data.readUInt32LE(end + 16);
  for (let i = 0; i < data.readUInt16LE(end + 10); i++) {
    const nameLength = data.readUInt16LE(at + 28);
    const header = data.readUInt32LE(at + 42);
    const start = header + 30 + data.readUInt16LE(header + 26) + data.readUInt16LE(header + 28);
    const packed = data.subarray(start, start + data.readUInt32LE(at + 20));
    entries.push({
      name: data.toString('utf8', at + 46, at + 46 + nameLength), data: data.readUInt16LE(at + 10) === 8 ? inflateRawSync(packed) : Buffer.from(packed),
      time: data.readUInt16LE(at + 12), date: data.readUInt16LE(at + 14), extra: data.readUInt16LE(at + 30) + data.readUInt16LE(header + 28),
    });
    at += 46 + nameLength + data.readUInt16LE(at + 30) + data.readUInt16LE(at + 32);
  }
  return entries;
}

test('un archivo se comparte tal cual: sale por Tor, cifrado, y solo el enlace lo abre', async t => {
  const f = await fixture(t);
  const voice = Buffer.from('OggS: una nota de voz de mentira');
  await writeFile(join(f.filesDir, 'Nota de voz.opus'), voice);
  const response = await f.share(['Nota de voz.opus'], '1hour', true);
  assert.equal(response.status, 201, await response.clone().text());
  const [link] = (await response.json() as { links: Link[] }).links;
  assert.match(link.link, new RegExp('^' + f.serviceUrl.replaceAll('.', '\\.') + '\\?a{15}1#-[1-9A-HJ-NP-Za-km-z]{40,44}$'));
  assert.deepEqual([link.names, link.count, link.size], [['Nota de voz.opus'], 1, voice.length]);

  // Tor recibió el nombre del servicio, no una IP resuelta aquí, y el servicio, lo que espera un PrivateBin.
  assert.deepEqual(f.tor.asked.map(({ host, port }) => [host, port]).at(-1), [SERVICE_HOST, f.service.port]);
  assert.match(f.tor.asked.at(-1)!.user, /^[a-f0-9]{24}$/);
  assert.deepEqual(f.service.requests.at(-1), { host: SERVICE_HOST + ':' + f.service.port, requestedWith: 'JSONHttpRequest', type: 'application/json' });
  const stored = [...f.service.documents.values()][0];
  assert.deepEqual([stored.body.meta, stored.body.adata.slice(1)], [{ expire: '1hour' }, ['plaintext', 0, 1]]);
  assert(!JSON.stringify(stored.body).includes('Nota de voz') && !Buffer.from(stored.body.ct, 'base64').includes(voice));
  assert.deepEqual(open(link.link, stored), { text: '', name: 'Nota de voz.opus', type: 'audio/ogg', data: voice });

  // El panel recuerda el enlace para poder cancelarlo, pero no puede abrirlo: ni la clave ni el enlace se guardan.
  const state = await readFile(join(f.dataDir, 'state.json'), 'utf8');
  const key = link.link.slice(link.link.indexOf('#') + 2);
  assert(state.includes(stored.token) && !state.includes(key) && !state.includes(link.link));
  const list = await f.listed();
  assert.deepEqual([list.enabled, list.service, list.linkBytes], [true, f.serviceUrl, LINK_BYTES]);
  assert.deepEqual(list.shares, [{
    id: link.id, names: ['Nota de voz.opus'], count: 1, size: voice.length, host: SERVICE_HOST + ':' + f.service.port,
    createdAt: f.now(), expiresAt: f.now() + 3_600_000, burn: true,
  }]);
  assert(!JSON.stringify(list).includes(stored.token));

  // Cada enlace usa una identidad distinta ante Tor, para que salgan por caminos distintos.
  assert.equal((await f.share(['Nota de voz.opus'])).status, 201);
  assert.notEqual(f.tor.asked.at(-1)!.user, f.tor.asked.at(-2)!.user);
  // Pasada su hora, el enlace desaparece de la lista.
  f.advance(3_600_000);
  assert.deepEqual((await f.listed()).shares.map(share => share.burn), [false]);
});

test('varios archivos y carpetas van en un ZIP sin fechas, y se reparten en varios enlaces si no caben en uno', async t => {
  const f = await fixture(t);
  await mkdir(join(f.filesDir, 'Viaje', 'Día 1'), { recursive: true });
  await mkdir(join(f.filesDir, 'Viaje', '.papelera'));
  await writeFile(join(f.filesDir, 'a.txt'), 'uno');
  await writeFile(join(f.filesDir, 'Viaje', 'b.txt'), 'dos');
  await writeFile(join(f.filesDir, 'Viaje', 'Día 1', 'c.txt'), 'tres');
  await writeFile(join(f.filesDir, 'Viaje', '.papelera', 'oculto.txt'), 'no');
  const response = await f.share(['a.txt', 'Viaje']);
  assert.equal(response.status, 201);
  const { links } = await response.json() as { links: Link[] };
  assert.deepEqual(links.map(link => [link.names, link.count]), [[['a.txt', 'Viaje/Día 1/c.txt', 'Viaje/b.txt'], 3]]);
  const file = open(links[0].link, [...f.service.documents.values()][0]);
  assert.deepEqual([file.name, file.type], ['Cloud.zip', 'application/zip']);
  assert.deepEqual(unzip(file.data).map(entry => [entry.name, entry.data.toString(), entry.time, entry.date, entry.extra]),
    [['a.txt', 'uno', 0, 0x21, 0], ['Viaje/Día 1/c.txt', 'tres', 0, 0x21, 0], ['Viaje/b.txt', 'dos', 0, 0x21, 0]]);
  // Un solo archivo dentro de una carpeta conserva su ruta: también va en ZIP.
  const nested = await (await f.share(['Viaje/Día 1'])).json() as { links: Link[] };
  assert.deepEqual(unzip(open(nested.links[0].link, [...f.service.documents.values()][1]).data).map(entry => entry.name), ['Día 1/c.txt']);

  // Tres archivos de 3 MB no caben en un enlace: dos van juntos y el tercero aparte, con una espera entre subidas.
  const three = Buffer.alloc(3_000_000, 7);
  for (const name of ['v1.bin', 'v2.bin', 'v3.bin']) await writeFile(join(f.filesDir, name), three);
  const split = await f.share(['v1.bin', 'v2.bin', 'v3.bin']);
  assert.equal(split.status, 201);
  const parts = (await split.json() as { links: Link[] }).links;
  assert.deepEqual(parts.map(link => link.names), [['v1.bin', 'v2.bin'], ['v3.bin']]);
  assert.deepEqual(f.pauses, [11_000]);
  const documents = [...f.service.documents.values()];
  assert.equal(open(parts[0].link, documents[2]).name, 'Cloud 1 de 2.zip');
  assert.deepEqual([open(parts[1].link, documents[3]).name, open(parts[1].link, documents[3]).data.equals(three)], ['v3.bin', true]);
  assert.equal((await f.listed()).shares.length, 4);
});

test('lo que no cabe se rechaza antes de subir nada, y un fallo a medias no deja enlaces huérfanos', async t => {
  const f = await fixture(t);
  await writeFile(join(f.filesDir, 'vídeo.mp4'), Buffer.alloc(LINK_BYTES + 1));
  await writeFile(join(f.filesDir, 'justo.bin'), Buffer.alloc(LINK_BYTES));
  await writeFile(join(f.filesDir, 'nota.txt'), 'hola');
  const before = f.service.requests.length;
  const large = await f.share(['nota.txt', 'vídeo.mp4']);
  assert.equal(large.status, 413);
  assert.match((await large.json() as { error: { message: string } }).error.message, /«vídeo\.mp4» pesa más de lo que cabe en un enlace \(7 MB\)/);
  for (let i = 0; i < 6; i++) await writeFile(join(f.filesDir, 'grande ' + i + '.bin'), Buffer.alloc(4_000_000));
  const many = await f.share([0, 1, 2, 3, 4, 5].map(i => 'grande ' + i + '.bin'));
  assert.equal(many.status, 413);
  assert.match((await many.json() as { error: { message: string } }).error.message, /ocuparía 6 enlaces/);
  assert.equal((await f.share(['no existe.txt'])).status, 404);
  await mkdir(join(f.filesDir, 'vacía'));
  assert.equal((await f.share(['vacía'])).status, 400);
  for (const body of [{ paths: [], expire: '1day', burn: false }, { paths: ['nota.txt'], expire: 'never', burn: false },
    { paths: ['nota.txt'], expire: '1day' }, { paths: ['../fuera'], expire: '1day', burn: false }, { paths: ['.subiendo'], expire: '1day', burn: false }]) {
    assert.equal((await f.api('POST', '', body)).status, 400, JSON.stringify(body));
  }
  assert.equal(f.service.requests.length, before);
  assert.equal((await f.share(['justo.bin'])).status, 201);

  // El segundo enlace falla: el primero se borra del servicio y de la lista.
  f.service.answers.push(undefined, JSON.stringify({ status: 1, message: 'Document is limited to 10 MiB of encrypted data.' }));
  const failed = await f.share(['grande 0.bin', 'grande 1.bin']);
  assert.equal(failed.status, 502);
  assert.match((await failed.json() as { error: { message: string } }).error.message, /El servicio ha rechazado la petición: Document is limited/);
  assert.equal(f.service.documents.size, 1);
  assert.equal((await f.listed()).shares.length, 1);

  // «Espera diez segundos»: alguien más ha usado esa salida de Tor. Se espera y se reintenta una vez.
  f.pauses.length = 0;
  f.service.answers.push(JSON.stringify({ status: 1, message: 'Please wait 10 seconds between each post.' }));
  assert.equal((await f.share(['nota.txt'])).status, 201);
  assert.deepEqual(f.pauses, [11_000]);
  // Una página en vez de JSON: un bloqueo o un CAPTCHA.
  f.service.answers.push('<html>Access denied</html>');
  const blocked = await f.share(['nota.txt']);
  assert.equal(blocked.status, 502);
  assert.match((await blocked.json() as { error: { message: string } }).error.message, /Puede que no acepte conexiones desde Tor/);
});

test('cancelar borra el enlace del servicio, y solo el panel puede crear, cancelar o cambiar de servicio', async t => {
  const f = await fixture(t);
  await writeFile(join(f.filesDir, 'nota.txt'), 'hola');
  const [first] = (await (await f.share(['nota.txt'])).json() as { links: Link[] }).links;
  const [second] = (await (await f.share(['nota.txt'], '1week', true)).json() as { links: Link[] }).links;
  assert.equal(f.service.documents.size, 2);
  assert.equal((await f.api('DELETE', '/' + first.id)).status, 204);
  assert.equal(f.service.documents.size, 1);
  assert.deepEqual((await f.listed()).shares.map(share => share.id), [second.id]);
  assert.equal((await f.api('DELETE', '/' + first.id)).status, 404);
  // Un enlace de un solo uso que ya se abrió no existe en el servicio: cancelarlo lo quita de la lista sin más.
  f.service.documents.clear();
  assert.equal((await f.api('DELETE', '/' + second.id)).status, 204);
  assert.deepEqual((await f.listed()).shares, []);

  // Sin la cabecera del panel, o desde otro sitio web, no se hace nada.
  const [kept] = (await (await f.share(['nota.txt'])).json() as { links: Link[] }).links;
  const body = { paths: ['nota.txt'], expire: '1day', burn: false };
  assert.equal((await f.api('POST', '', body, { 'Content-Type': 'application/json' })).status, 400);
  assert.equal((await f.api('POST', '', body, { ...panelHeaders, Origin: 'https://otro.example' })).status, 403);
  assert.equal((await f.api('DELETE', '/' + kept.id, undefined, {})).status, 400);
  assert.equal((await f.api('PUT', '/service', { service: 'https://otro.example/' }, { 'Content-Type': 'application/json' })).status, 400);
  assert.equal(f.service.documents.size, 1);
  // Si el servicio no contesta al cancelar, el enlace sigue en la lista para volver a intentarlo.
  f.service.answers.push('<html>caído</html>');
  assert.equal((await f.api('DELETE', '/' + kept.id)).status, 502);
  assert.equal((await f.listed()).shares.length, 1);

  for (const service of ['http://privatebin.example/', 'https://usuario:clave@privatebin.example/', 'https://privatebin.example/?x=1',
    'https://privatebin.example/#clave', 'https://localhost/', 'privatebin.example', '', 7]) {
    assert.equal((await f.api('PUT', '/service', { service })).status, 400, String(service));
  }
  assert.equal(normalizeService(' https://bin.example/carpeta '), 'https://bin.example/carpeta/');
  assert.equal((await f.listed()).service, f.serviceUrl);
  // 0x0102ff = 19·58² + 41·58 + 9, y cada byte cero por delante es un «1».
  assert.equal(base58(Buffer.from('000102ff', 'hex')), '1LiA');
});

test('sin Tor no se comparte: ni con el proxy apagado se sale por la conexión normal', async t => {
  const without = await fixture(t, { tor: false });
  await writeFile(join(without.filesDir, 'nota.txt'), 'hola');
  assert.deepEqual([(await without.listed()).enabled, (await without.listed()).service], [false, 'https://privatebin.net/']);
  const refused = await without.share(['nota.txt']);
  assert.equal(refused.status, 503);
  assert.match((await refused.json() as { error: { message: string } }).error.message, /necesita Tor/);

  // Un proxy configurado pero caído: el servicio de mentira no ve ni una petición.
  const dead = createTcp();
  await once(dead.listen(0, '127.0.0.1'), 'listening');
  const { port } = dead.address() as { port: number };
  dead.close();
  await once(dead, 'close');
  const service = await fakeService(t);
  const directory = await mkdtemp(join(tmpdir(), 'cloud-compartir-'));
  await mkdir(join(directory, 'files'));
  await mkdir(join(directory, 'data'));
  await writeFile(join(directory, 'files', 'nota.txt'), 'hola');
  const { server } = await createCloudServer(readConfig({
    PORT: '0', CLOUD_TLS_PORT: '0', CLOUD_FILES_DIR: join(directory, 'files'), CLOUD_DATA_DIR: join(directory, 'data'), CLOUD_TOR_PROXY: '127.0.0.1:' + port,
  }), { shareTls: { rejectUnauthorized: false } }) as { server: Server };
  await once(server.listen(0, '127.0.0.1'), 'listening');
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/panel/api/shares';
  assert.equal((await fetch(base + '/service', { method: 'PUT', headers: panelHeaders, body: JSON.stringify({ service: 'https://127.0.0.1.example:' + service.port + '/' }) })).status, 200);
  const failed = await fetch(base, { method: 'POST', headers: panelHeaders, body: JSON.stringify({ paths: ['nota.txt'], expire: '1day', burn: false }) });
  assert.equal(failed.status, 502);
  assert.equal(service.requests.length, 0);
  assert.throws(() => readConfig({ CLOUD_TOR_PROXY: 'sin-puerto' }), /CLOUD_TOR_PROXY/);
  // En un umbrelOS sin esas variables el compose deja solo los dos puntos: el servidor arranca, sin compartir.
  assert.equal(readConfig({ CLOUD_TOR_PROXY: ':' }).torProxy, undefined);
  assert.deepEqual(readConfig({ CLOUD_TOR_PROXY: '10.21.21.11:9050' }).torProxy, { host: '10.21.21.11', port: 9050 });
});
