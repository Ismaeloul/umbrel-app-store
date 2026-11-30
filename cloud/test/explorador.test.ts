// Pruebas de los fallos encontrados en la revisión del explorador (REVISION-EXPLORADOR.md). Una por arreglo.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { readConfig } from '../src/config.ts';
import { searchKey } from '../src/explorer.ts';
import { newName, pathParts, visibleName } from '../src/explorer-fs.ts';
import { createCloudServer } from '../src/server.ts';

const files = '/panel/api/files/';
const panelHeaders = { 'X-Cloud-Panel': '1', 'Content-Type': 'application/json' };

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'cloud-explorador-'));
  const filesDir = join(directory, 'files');
  const dataDir = join(directory, 'data');
  await mkdir(filesDir);
  await mkdir(dataDir);
  const config = readConfig({ PORT: '0', CLOUD_TLS_PORT: '0', CLOUD_FILES_DIR: filesDir, CLOUD_DATA_DIR: dataDir });
  const { server } = await createCloudServer(config) as { server: Server };
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const address = server.address();
  assert(address && typeof address === 'object');
  const base = 'http://127.0.0.1:' + address.port;
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  const post = (route: string, body: unknown) =>
    fetch(base + files + route, { method: 'POST', headers: panelHeaders, body: JSON.stringify(body) });
  const list = async (query: Record<string, string>) => {
    const response = await fetch(base + files + 'list?' + new URLSearchParams(query));
    assert.equal(response.status, 200);
    return ((await response.json()) as { entries: { name: string; path: string }[] }).entries;
  };
  return { filesDir, post, list, base };
}

// «Seleccionar todo» en una carpeta con unos cientos de archivos: sus rutas no cabían en los 16 KiB
// del cuerpo y mover o borrar fallaba con «La petición es demasiado grande».
test('mover y borrar admiten una selección de 256 elementos con nombres largos, y no más', async t => {
  const f = await fixture(t);
  const origin = join(f.filesDir, 'Fotos del verano');
  await mkdir(origin);
  await mkdir(join(f.filesDir, 'destino'));
  const names = Array.from({ length: 257 }, (_, index) =>
    'documento con un nombre bastante largo, con tildes áéíóú y eñes, para llenar la petición ' + String(index).padStart(3, '0') + '.txt');
  await Promise.all(names.map(name => writeFile(join(origin, name), name)));
  const selected = names.slice(0, 256).map(name => 'Fotos del verano/' + name);
  assert(Buffer.byteLength(JSON.stringify({ paths: selected })) > 16 * 1024, 'la selección tiene que superar el límite antiguo');

  const moved = await f.post('move', { paths: selected, destination: 'destino' });
  assert.equal(moved.status, 200);
  assert.equal(((await moved.json()) as { names: string[] }).names.length, 256);
  assert.deepEqual(await readdir(origin), [names[256]]);
  assert.equal((await readdir(join(f.filesDir, 'destino'))).length, 256);

  const trashed = await f.post('trash', { paths: names.slice(0, 256).map(name => 'destino/' + name) });
  assert.equal(trashed.status, 204);
  assert.deepEqual(await readdir(join(f.filesDir, 'destino')), []);
  assert.equal((await readdir(join(f.filesDir, '.papelera'))).length, 256);

  // El tope de 256 elementos y el del tamaño siguen ahí.
  const many = await f.post('trash', { paths: Array.from({ length: 257 }, (_, index) => 'no existe ' + index) });
  assert.equal(many.status, 400);
  const huge = await f.post('move', { paths: ['x'.repeat(200) + '/' + 'y'.repeat(200)].concat(Array(400).fill('a'.repeat(400))), destination: '' })
    .then(response => response.status, () => 'cortada');
  assert(huge === 400 || huge === 'cortada');
  // Y el resto de rutas conserva su límite pequeño.
  const rename = await f.post('rename', { path: 'Fotos del verano/' + names[256], name: 'n'.repeat(17 * 1024) })
    .then(response => response.status, () => 'cortada');
  assert(rename === 400 || rename === 'cortada');
  assert.deepEqual(await readdir(origin), [names[256]]);
});

// El panel parte las selecciones grandes en lotes. Sus topes tienen que caber en los del servidor;
// si alguien cambia unos sin los otros, mover o borrar muchos elementos vuelve a fallar.
test('el lote máximo que manda el panel cabe en lo que acepta el servidor', async t => {
  const f = await fixture(t);
  const script = await readFile(new URL('../public/explorer.js', import.meta.url), 'utf8');
  const constant = (name: string) => {
    const match = new RegExp('const ' + name + ' = ([\\d *]+);').exec(script);
    assert(match, 'falta ' + name + ' en explorer.js');
    return match[1].split('*').reduce((total, factor) => total * Number(factor), 1);
  };
  const items = constant('BATCH_ITEMS');
  const bytes = constant('BATCH_BYTES');
  assert.equal(items, 256);
  // El lote más pesado posible: tantas rutas como bytes quepan, ninguna existente.
  const path = 'carpeta/' + 'ñ'.repeat(180);
  const each = Buffer.byteLength(JSON.stringify(path)) + 1;
  const paths = Array.from({ length: Math.min(items, Math.floor(bytes / each)) }, (_, index) => path + index);
  for (const [route, body] of [['move', { paths, destination: '' }], ['trash', { paths }]] as const) {
    const response = await f.post(route, body);
    // 404 porque no existen: lo que importa es que la petición se ha leído entera y no se ha rechazado por tamaño.
    assert.equal(response.status, 404, route);
  }
  // Una sola ruta larguísima también cabe en un lote.
  const longest = await f.post('trash', { paths: [Array(15).fill('c'.repeat(200)).join('/')] });
  assert.equal(longest.status, 404);
});

// Buscar «cadiz» no encontraba «Cádiz».
test('la búsqueda ignora tildes y mayúsculas pero distingue la ñ', async t => {
  const f = await fixture(t);
  await mkdir(join(f.filesDir, 'Fotos', 'Verano en Cádiz 🌊'), { recursive: true });
  for (const name of ['CAMIÓN.TXT', 'año.txt', 'ano.txt', 'Pingüino.jpg', 'Fotos/Verano en Cádiz 🌊/atardecer.jpg']) {
    await writeFile(join(f.filesDir, name), name);
  }
  // En disco el nombre puede venir descompuesto (macOS): «o» + tilde combinante.
  await writeFile(join(f.filesDir, 'Información.pdf'), 'x');
  const found = async (q: string) => (await f.list({ path: '', q })).map(entry => entry.name).sort();

  assert.deepEqual(await found('cadiz'), ['Verano en Cádiz 🌊']);
  assert.deepEqual(await found('CÁDIZ'), ['Verano en Cádiz 🌊']);
  assert.deepEqual(await found('camion'), ['CAMIÓN.TXT']);
  assert.deepEqual(await found('camión'), ['CAMIÓN.TXT']);
  assert.deepEqual(await found('pinguino'), ['Pingüino.jpg']);
  assert.deepEqual(await found('informacion'), ['Información.pdf']);
  assert.deepEqual(await found('información'), ['Información.pdf']);
  assert.deepEqual(await found('ano.txt'), ['ano.txt']);
  assert.deepEqual(await found('año.txt'), ['año.txt']);
  assert.deepEqual(await found('AÑO.'), ['año.txt']);
  assert.deepEqual(await found('🌊'), ['Verano en Cádiz 🌊']);
  assert.deepEqual(await found('atardecer'), ['atardecer.jpg']);
  assert.deepEqual(await found('no está'), []);

  assert.equal(searchKey('CÁDIZ'), 'cadiz');
  assert.equal(searchKey('Ñandú'), 'ñandu');
  assert.equal(searchKey('Ñandú'), 'ñandu');
});

// Nombres válidos en Linux que Windows prohíbe (una captura «12:30», «¿qué?»): quedaban invisibles en el explorador.
// En Windows no se pueden crear en disco, así que aquí se prueba la validación de rutas, que es lo que los ocultaba.
test('en Linux los nombres con ? : * " < > | se pueden direccionar, y siguen prohibidos al crear', () => {
  const linuxOnly = ['captura 12:30.png', '¿qué?.txt', 'a*b', 'dijo "hola".md', '<borrador>', 'a|b', 'C:', 'a:b:c'];
  for (const name of linuxOnly) {
    assert.equal(visibleName(name, 'linux'), true, name);
    assert.equal(visibleName(name, 'win32'), false, name);
    assert.deepEqual(pathParts('carpeta/' + name + '/dentro.txt', 'linux'), ['carpeta', name, 'dentro.txt']);
    assert.throws(() => pathParts('carpeta/' + name, 'win32'), /no está permitida/);
    // Al crear o renombrar, el nombre nuevo nunca los lleva, en ningún sistema.
    let created: string | undefined;
    try {
      created = newName(name);
    } catch {
      // Rechazado entero (los dos puntos), que también vale.
    }
    assert(created === undefined || !/[?:*"<>|]/.test(created), name + ' → ' + created);
  }
  assert.throws(() => newName('captura 12:30.png'), /nombre permitido/);
  assert.equal(newName('¿qué?.txt'), '¿qué.txt');

  // El confinamiento no cambia en ningún sistema: nada que separe, suba o apunte a las carpetas internas.
  const forbidden = [
    '..', '.', '', 'a/../b', '../fuera', '/etc/passwd', 'a//b', 'a\\b', '..\\fuera', 'C:\\Windows', 'nul', 'CON', 'aux.txt',
    '.papelera', '.subiendo', '.PAPELERA', '.papelera.', '.subiendo ', 'a\u0000b', 'a\nb', 'a\u007fb', 'termina. ', 'termina.',
  ];
  for (const platform of ['linux', 'win32']) {
    for (const path of forbidden) {
      if (path === '') continue;
      assert.throws(() => pathParts(path, platform), /no está permitida/, platform + ' ' + JSON.stringify(path));
      assert.throws(() => pathParts('carpeta/' + path + '/x', platform), /no está permitida/, platform + ' ' + JSON.stringify(path));
    }
    assert.equal(visibleName('', platform), false);
    assert.throws(() => pathParts('a?/../../b:', platform), /no está permitida/);
    assert.throws(() => pathParts(Array(129).fill('a').join('/'), platform), /no está permitida/);
    assert.deepEqual(pathParts('', platform), []);
  }
});

// `notas.md` → `Notas.md` daba `Notas (2).md` donde el sistema de archivos no distingue mayúsculas.
test('renombrar cambiando solo mayúsculas o minúsculas no añade (2)', async t => {
  const f = await fixture(t);
  await writeFile(join(f.filesDir, 'notas.md'), 'texto');
  await mkdir(join(f.filesDir, 'fotos'));
  await writeFile(join(f.filesDir, 'fotos', 'dentro.txt'), 'x');

  const file = await f.post('rename', { path: 'notas.md', name: 'Notas.MD' });
  assert.equal(file.status, 200);
  assert.deepEqual(await file.json(), { name: 'Notas.MD' });
  const folder = await f.post('rename', { path: 'fotos', name: 'FOTOS' });
  assert.deepEqual(await folder.json(), { name: 'FOTOS' });
  assert.deepEqual((await readdir(f.filesDir)).filter(name => !name.startsWith('.')).sort(), ['FOTOS', 'Notas.MD']);
  assert.equal(await readFile(join(f.filesDir, 'Notas.MD'), 'utf8'), 'texto');
  assert.deepEqual(await readdir(join(f.filesDir, 'FOTOS')), ['dentro.txt']);

  // Una colisión de verdad con otro elemento sigue conservando los dos.
  await writeFile(join(f.filesDir, 'otro.md'), 'otro');
  const collision = await f.post('rename', { path: 'otro.md', name: 'Notas.MD' });
  assert.deepEqual(await collision.json(), { name: 'Notas (2).MD' });
  assert.equal(await readFile(join(f.filesDir, 'Notas.MD'), 'utf8'), 'texto');
});

// Un corte a mitad de borrar deja un cubo sin item.json o sin entry: no salía en la lista ni se vaciaba.
test('un cubo de papelera dañado aparece como elemento dañado y se puede vaciar', async t => {
  const f = await fixture(t);
  await writeFile(join(f.filesDir, 'sano.txt'), 'sano');
  assert.equal((await f.post('trash', { paths: ['sano.txt'] })).status, 204);
  const trash = join(f.filesDir, '.papelera');
  const noRecord = '11111111-1111-4111-8111-111111111111';
  const noEntry = '22222222-2222-4222-8222-222222222222';
  const badRecord = '33333333-3333-4333-8333-333333333333';
  await mkdir(join(trash, noRecord, 'entry'), { recursive: true });
  await writeFile(join(trash, noRecord, 'entry', 'resto.txt'), 'resto');
  await mkdir(join(trash, noEntry));
  await writeFile(join(trash, noEntry, 'item.json'), JSON.stringify({ original: 'perdido.txt', deletedAt: Date.now() }));
  await mkdir(join(trash, badRecord));
  await writeFile(join(trash, badRecord, 'item.json'), '{ cortado');
  await writeFile(join(trash, badRecord, 'entry'), 'contenido');
  await writeFile(join(trash, 'no-es-un-cubo.txt'), 'ajeno');

  const listed = await (await fetch(f.base + files + 'trash')).json() as { entries: { id: string; name: string; damaged?: boolean; original: string }[] };
  assert.equal(listed.entries.length, 4);
  const damaged = listed.entries.filter(entry => entry.damaged);
  assert.deepEqual(damaged.map(entry => entry.id).sort(), [noRecord, noEntry, badRecord]);
  assert(damaged.every(entry => entry.name === 'Elemento dañado' && entry.original === ''));
  assert.deepEqual(listed.entries.filter(entry => !entry.damaged).map(entry => entry.name), ['sano.txt']);

  // Uno dañado no se restaura, y el intento no toca nada.
  assert.equal((await f.post('restore', { ids: [noRecord] })).status, 404);
  assert.equal((await readdir(trash)).length, 5);

  assert.equal((await f.post('empty', {})).status, 204);
  assert.deepEqual(await readdir(trash), ['no-es-un-cubo.txt']);
  assert.deepEqual((await (await fetch(f.base + files + 'trash')).json()).entries, []);
});

test('el panel avisa antes de salir con subidas en curso, refresca tras un «no encontrado» y marca lo dañado', async () => {
  const script = await readFile(new URL('../public/explorer.js', import.meta.url), 'utf8');
  assert.match(script, /addEventListener\('beforeunload'/);
  assert.match(script, /response\.status === 404 && route !== 'list'\) refreshAfterMissing\(\)/);
  assert.match(script, /entry\.damaged/);
});

// EXP-01: un móvil podía subir «oferta 50%2f.pdf» y el dueño no lo veía ni podía borrarlo desde el panel.
test('los nombres con %2f, %2e, %3a, %5c o %00 literales se listan y se manejan, y no sacan de la carpeta', async t => {
  const f = await fixture(t);
  const outside = join(f.filesDir, '..', 'secreto.txt');
  await writeFile(outside, 'intacto');
  const names = ['oferta 50%2f.pdf', 'a%2e%2e%2fb.txt', 'nota%00.txt', 'c%3adatos.txt', 'barra%5c.txt', '%252e%252e.txt'];
  for (const name of names) await writeFile(join(f.filesDir, name), 'contenido de ' + name);
  await mkdir(join(f.filesDir, '%2e%2e'));
  await writeFile(join(f.filesDir, '%2e%2e', 'secreto.txt'), 'dentro de Cloud');
  for (const platform of ['linux', 'win32']) {
    for (const name of [...names, '%2e%2e']) assert.deepEqual(pathParts('%2e%2e/' + name, platform), ['%2e%2e', name]);
  }

  assert.deepEqual((await f.list({})).map(entry => entry.name).sort(), ['%2e%2e', ...names].sort());
  assert.deepEqual((await f.list({ q: '%2f' })).map(entry => entry.name).sort(), ['a%2e%2e%2fb.txt', 'oferta 50%2f.pdf']);
  for (const name of names) {
    const download = await fetch(f.base + files + 'download?' + new URLSearchParams({ path: name }));
    assert.equal(download.status, 200, name);
    assert.equal(await download.text(), 'contenido de ' + name);
  }
  // La carpeta «%2e%2e» es una carpeta de Cloud con ese nombre, no la de arriba.
  assert.deepEqual((await f.list({ path: '%2e%2e' })).map(entry => entry.path), ['%2e%2e/secreto.txt']);
  const inside = await fetch(f.base + files + 'download?' + new URLSearchParams({ path: '%2e%2e/secreto.txt' }));
  assert.equal(await inside.text(), 'dentro de Cloud');
  // Una ruta que llegara codificada dos veces no se vuelve a decodificar: es otro nombre, que no existe.
  for (const path of ['%252e%252e/secreto.txt', '%2e%2e%2fsecreto.txt', '..%2fsecreto.txt']) {
    const response = await fetch(f.base + files + 'download?' + new URLSearchParams({ path }));
    assert.equal(response.status, 404, path);
  }

  const renamed = await f.post('rename', { path: 'oferta 50%2f.pdf', name: 'oferta 50%2f final.pdf' });
  assert.deepEqual(await renamed.json(), { name: 'oferta 50%2f final.pdf' });
  const moved = await f.post('move', { paths: ['nota%00.txt', 'c%3adatos.txt'], destination: '%2e%2e' });
  assert.equal(moved.status, 200);
  assert.deepEqual((await readdir(join(f.filesDir, '%2e%2e'))).sort(), ['c%3adatos.txt', 'nota%00.txt', 'secreto.txt']);
  const zip = await fetch(f.base + files + 'zip?' + new URLSearchParams({ path: '%2e%2e' }));
  assert.equal(zip.status, 200);
  const archive = Buffer.from(await zip.arrayBuffer()).toString('latin1');
  assert(archive.includes('%2e%2e/nota%00.txt') && archive.includes('%2e%2e/c%3adatos.txt'));
  assert.equal((await f.post('trash', { paths: ['%2e%2e', 'a%2e%2e%2fb.txt'] })).status, 204);
  assert.deepEqual((await readdir(f.filesDir)).filter(name => !name.startsWith('.')).sort(), ['%252e%252e.txt', 'barra%5c.txt', 'oferta 50%2f final.pdf']);
  const trashed = await (await fetch(f.base + files + 'trash')).json() as { entries: { id: string; original: string }[] };
  assert.deepEqual(trashed.entries.map(entry => entry.original).sort(), ['%2e%2e', 'a%2e%2e%2fb.txt']);
  const restored = await f.post('restore', { ids: trashed.entries.map(entry => entry.id) });
  assert.equal(restored.status, 200);
  assert.deepEqual((await readdir(join(f.filesDir, '%2e%2e'))).length, 3);
  assert.equal(await readFile(outside, 'utf8'), 'intacto');
  assert.deepEqual(await readdir(join(f.filesDir, '..')).then(found => found.filter(name => name !== 'files' && name !== 'data')), ['secreto.txt']);
});
