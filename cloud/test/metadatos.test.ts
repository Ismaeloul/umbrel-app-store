// Quitar los metadatos de lo que llega: una prueba por tipo de archivo y otra de punta a punta.
// Cada archivo de prueba lleva la marca SECRETO donde van los metadatos y CONTENIDO donde va lo que hay que conservar.
import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { crc32, deflateSync, inflateRawSync, inflateSync } from 'node:zlib';
import { generateCertificate } from '../src/certificates.ts';
import { readConfig, TUS } from '../src/config.ts';
import { createCloudServer } from '../src/server.ts';
import { stripMetadata } from '../src/strip/index.ts';

const bytes = (...parts: (string | number[] | Buffer)[]) =>
  Buffer.concat(parts.map(part => typeof part === 'string' ? Buffer.from(part, 'latin1') : Buffer.from(part)));
const u16 = (value: number) => { const b = Buffer.alloc(2); b.writeUInt16BE(value); return b; };
const u32 = (value: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(value); return b; };
const le16 = (value: number) => { const b = Buffer.alloc(2); b.writeUInt16LE(value); return b; };
const le32 = (value: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(value); return b; };
const has = (data: Buffer, text: string) => data.includes(Buffer.from(text, 'latin1'));

async function strip(t: TestContext, name: string, data: Buffer) {
  const directory = await mkdtemp(join(tmpdir(), 'cloud-metadatos-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3 }));
  const path = join(directory, 'archivo.part');
  await writeFile(path, data);
  const result = await stripMetadata(path, name, path + '.limpio');
  assert.deepEqual(await readdir(directory), ['archivo.part'], 'no queda ninguna copia temporal');
  return { result, out: await readFile(path) };
}

/** Un bloque TIFF con el fabricante (SECRETO) y la orientación. */
function tiff(orientation: number): Buffer {
  const make = bytes('SECRETO-fabricante\0');
  return bytes('MM', [0, 42], u32(8), u16(2),
    u16(0x010f), u16(2), u32(make.length), u32(38),
    u16(0x0112), u16(3), u32(1), u16(orientation), u16(0),
    u32(0), make);
}
const onlyOrientation = (orientation: number) =>
  bytes('MM', [0, 42], u32(8), u16(1), u16(0x0112), u16(3), u32(1), u16(orientation), u16(0), u32(0));

const segment = (marker: number, ...body: (string | number[] | Buffer)[]) => {
  const content = bytes(...body);
  return bytes([0xff, marker], u16(content.length + 2), content);
};

test('JPEG: se van EXIF, XMP, IPTC, comentarios, miniatura y cola; quedan la imagen, el perfil de color y la orientación', async t => {
  const jfif = (thumbnail: number[]) => segment(0xe0, 'JFIF\0', [1, 1, 0, 0, 1, 0, 1, thumbnail.length ? 1 : 0, thumbnail.length ? 1 : 0], thumbnail);
  const icc = segment(0xe2, 'ICC_PROFILE\0', [1, 1], 'perfil');
  const tables = bytes(segment(0xdb, 'tabla'), segment(0xc2, 'marco'), segment(0xc4, 'huffman'));
  const firstScan = bytes(segment(0xda, 'cab'), [0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56]);
  const secondScan = bytes(segment(0xc4, 'otra'), segment(0xda, 'cab'), [0x78, 0xff, 0x00, 0x9a]);
  const picture = (orientation: number) => bytes(
    [0xff, 0xd8], jfif([83, 69, 67]),
    segment(0xe1, 'Exif\0\0', tiff(orientation)),
    segment(0xe1, 'http://ns.adobe.com/xap/1.0/\0<x>SECRETO</x>'),
    icc, segment(0xe2, 'MPF\0SECRETO'), segment(0xed, 'Photoshop 3.0\0SECRETO'), segment(0xfe, 'SECRETO'),
    tables, firstScan, segment(0xfe, 'SECRETO entre pasadas'), secondScan, [0xff, 0xd9], 'SECRETO: un vídeo pegado detrás');

  const turned = await strip(t, 'foto.jpg', picture(6));
  assert.equal(turned.result, 'clean');
  assert.deepEqual(turned.out, bytes(
    [0xff, 0xd8], jfif([]), segment(0xe1, 'Exif\0\0', onlyOrientation(6)), icc, tables, firstScan, secondScan, [0xff, 0xd9]));

  // Una foto que ya está derecha no necesita ni la orientación.
  const upright = await strip(t, 'foto.jpg', picture(1));
  assert.deepEqual(upright.out, bytes([0xff, 0xd8], jfif([]), icc, tables, firstScan, secondScan, [0xff, 0xd9]));

  // Una foto cortada no se toca.
  const cut = picture(6).subarray(0, 300);
  assert.deepEqual(await strip(t, 'foto.jpg', cut), { result: 'kept', out: cut });
});

test('PNG y GIF: solo quedan los bloques que dibujan la imagen', async t => {
  const chunk = (type: string, data: string | Buffer) => {
    const body = bytes(type, data);
    return bytes(u32(body.length - 4), body, u32(crc32(body)));
  };
  const signature = bytes('\x89PNG\r\n\x1a\n');
  const header = chunk('IHDR', bytes(u32(1), u32(1), [8, 2, 0, 0, 0]));
  const png = await strip(t, 'imagen.png', bytes(
    signature, header, chunk('tEXt', 'Author\0SECRETO'), chunk('iTXt', 'XML:com.adobe.xmp\0\0\0\0\0SECRETO'),
    chunk('eXIf', tiff(1)), chunk('iCCP', 'perfil'), chunk('IDAT', 'CONTENIDO'), chunk('tIME', 'SECRETO'),
    chunk('zzZz', 'SECRETO privado'), chunk('IEND', ''), 'SECRETO detrás'));
  assert.equal(png.result, 'clean');
  assert.deepEqual(png.out, bytes(signature, header, chunk('iCCP', 'perfil'), chunk('IDAT', 'CONTENIDO'), chunk('IEND', '')));

  const start = bytes('GIF89a', le16(1), le16(1), [0x80, 0, 0], [0, 0, 0, 255, 255, 255]);
  const loop = bytes([0x21, 0xff, 11], 'NETSCAPE2.0', [3, 1, 0, 0, 0]);
  const frame = bytes([0x21, 0xf9, 4, 0, 10, 0, 0, 0], [0x2c], le16(0), le16(0), le16(1), le16(1), [0], [2, 2, 0x4c, 0x01, 0]);
  const gif = await strip(t, 'animado.gif', bytes(
    start, loop, [0x21, 0xfe, 7], 'SECRETO', [0], [0x21, 0xff, 11], 'XMP DataXMP', [7], 'SECRETO', [0],
    frame, [0x21, 0xfe, 7], 'SECRETO', [0], frame, [0x3b], 'SECRETO detrás'));
  assert.equal(gif.result, 'clean');
  assert.deepEqual(gif.out, bytes(start, loop, frame, frame, [0x3b]));
});

test('WebP y WAV: se van los bloques de EXIF, XMP y etiquetas, y el tamaño del contenedor cuadra', async t => {
  const chunk = (type: string, data: string | Buffer) => {
    const body = bytes(data);
    return bytes(type, le32(body.length), body, body.length % 2 ? [0] : []);
  };
  const riff = (form: string, ...chunks: Buffer[]) => {
    const body = bytes(form, ...chunks);
    return bytes('RIFF', le32(body.length), body);
  };
  const vp8x = (flags: number) => chunk('VP8X', bytes([flags, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
  const picture = chunk('VP8 ', 'CONTENIDO');
  const webp = (orientation: number) => riff('WEBP', vp8x(0x2c), chunk('ICCP', 'perfil'), picture,
    chunk('EXIF', tiff(orientation)), chunk('XMP ', '<x>SECRETO</x>'), chunk('raro', 'SECRETO'));
  const upright = await strip(t, 'foto.webp', webp(1));
  assert.equal(upright.result, 'clean');
  assert.deepEqual(upright.out, riff('WEBP', vp8x(0x20), chunk('ICCP', 'perfil'), picture));
  const turned = await strip(t, 'foto.webp', webp(6));
  assert.deepEqual(turned.out, riff('WEBP', vp8x(0x28), chunk('ICCP', 'perfil'), picture, chunk('EXIF', onlyOrientation(6))));

  const format = chunk('fmt ', bytes(le16(1), le16(1), le32(8000), le32(8000), le16(1), le16(8)));
  const wav = await strip(t, 'audio.wav', riff('WAVE', format, chunk('LIST', 'INFOIART\x08\0\0\0SECRETO\0'),
    chunk('data', 'CONTENIDO'), chunk('id3 ', 'SECRETO'), chunk('bext', 'SECRETO')));
  assert.equal(wav.result, 'clean');
  assert.deepEqual(wav.out, riff('WAVE', format, chunk('data', 'CONTENIDO')));
});

const box = (type: string, ...content: (string | number[] | Buffer)[]) => {
  const body = bytes(...content);
  return bytes(u32(body.length + 8), type, body);
};
const handler = (type: string) => box('hdlr', u32(0), u32(0), type, u32(0), u32(0), u32(0), 'nombre\0');

test('MP4 y MOV: los metadatos se tachan sin mover un byte del vídeo', async t => {
  const dates = bytes([0xaa, 0xbb, 0xcc, 0xdd, 0xaa, 0xbb, 0xcc, 0xdd]);
  const movie = box('moov',
    box('mvhd', u32(0), dates, u32(1000), u32(2000), 'resto de la cabecera'),
    box('udta', box('\xa9xyz', 'SECRETO +48.85+002.35/'), box('meta', u32(0), 'SECRETO')),
    box('meta', u32(0), handler('mdta'), 'SECRETO com.apple.quicktime.location'),
    box('trak',
      box('tkhd', [1, 0, 0, 3], dates, dates, u32(1), 'resto'),
      box('udta', 'SECRETO de la pista'),
      box('mdia', box('mdhd', u32(0), dates, u32(1000), u32(2000)), handler('vide'), box('minf', 'tablas del VIDEO'))),
    box('trak', box('tkhd', u32(0), dates, u32(2)), box('mdia', handler('meta'), box('minf', 'SECRETO: pista de posición'))));
  const original = bytes(
    box('ftyp', 'isom', u32(512), 'isom', 'mp42'), movie, box('uuid', 'SECRETO xmp'), box('free', 'SECRETO viejo'),
    box('mdat', 'CONTENIDO del vídeo'));
  const { result, out } = await strip(t, 'video.mp4', original);
  assert.equal(result, 'clean');
  assert.equal(out.length, original.length);
  assert(!has(out, 'SECRETO') && !has(out, 'udta') && !has(out, 'uuid') && !has(out, '\xaa\xbb\xcc\xdd'));
  assert(has(out, 'CONTENIDO del vídeo') && has(out, 'tablas del VIDEO') && has(out, 'resto de la cabecera'));
  // La pista de vídeo sigue siendo una pista; la de posición ya no.
  assert.equal(out.toString('latin1').split('trak').length - 1, 1);
  // Duración y escala, que van detrás de las fechas, no se tocan.
  const header = out.indexOf('mvhd') + 4;
  assert.deepEqual(out.subarray(header, header + 20), bytes(u32(0), u32(0), u32(0), u32(1000), u32(2000)));
  // Todo lo que no es metadato está en el mismo sitio que antes.
  assert.equal(out.indexOf('mdat'), original.indexOf('mdat'));

  // Un formato de cajas que Cloud no conoce (una foto RAW, por ejemplo) no se toca.
  const raw = bytes(box('ftyp', 'crx ', u32(1), 'crx '), box('moov', box('uuid', 'SECRETO necesario')), box('mdat', 'x'));
  assert.deepEqual(await strip(t, 'foto.cr3', raw), { result: 'kept', out: raw });
});

test('HEIC y AVIF: los bloques EXIF y XMP se dejan en blanco donde están', async t => {
  const exif = bytes(u32(6), 'Exif\0\0', tiff(6));
  const xmp = bytes('<x:xmpmeta>SECRETO</x:xmpmeta>');
  const item = (id: number, type: string, extra = '') => box('infe', [2, 0, 0, 0], u16(id), u16(0), type, 'nombre\0', extra);
  const where = (id: number, method: number, offset: number, length: number) =>
    bytes(u16(id), u16(method), u16(0), u16(1), u32(offset), u32(length));
  const meta = (imageAt: number, exifAt: number) => box('meta', u32(0), handler('pict'),
    box('iinf', u32(0), u16(3), item(1, 'hvc1'), item(2, 'Exif'), item(3, 'mime', 'application/rdf+xml\0')),
    box('iloc', [1, 0, 0, 0], [0x44, 0x00], u16(3), where(1, 0, imageAt, 9), where(2, 0, exifAt, exif.length), where(3, 1, 4, xmp.length)),
    box('idat', 'pre:', xmp, ':post'));
  const type = box('ftyp', 'heic', u32(0), 'mif1', 'heic');
  const data = type.length + meta(0, 0).length + 8;
  const original = bytes(type, meta(data, data + 9), box('mdat', 'CONTENIDO', exif));
  const { result, out } = await strip(t, 'foto.heic', original);
  assert.equal(result, 'clean');
  assert.equal(out.length, original.length);
  assert(!has(out, 'SECRETO') && has(out, 'CONTENIDO'));
  // El EXIF queda como un bloque vacío y válido, y el XMP, en espacios.
  assert.deepEqual(out.subarray(data + 9, data + 9 + 18), bytes(u32(0), 'MM', [0, 42], u32(8), u16(0), u32(0)));
  assert(has(out, 'pre:' + ' '.repeat(xmp.length) + ':post'));
  // El índice de la imagen (dónde está cada cosa) no cambia.
  const index = original.indexOf('pre:');
  assert.deepEqual(out.subarray(0, index), original.subarray(0, index));
});

function oggCrc(page: Buffer): number {
  let crc = 0;
  for (const byte of page) {
    crc = (crc ^ (byte << 24)) >>> 0;
    for (let bit = 0; bit < 8; bit++) crc = (crc & 0x80000000 ? (crc << 1) ^ 0x04c11db7 : crc << 1) >>> 0;
  }
  return crc;
}

function oggPage(sequence: number, flags: number, lacing: number[], body: Buffer): Buffer {
  const page = bytes('OggS', [0, flags], [0, 0, 0, 0, 0, 0, 0, 0], le32(77), le32(sequence), le32(0), [lacing.length], lacing, body);
  page.writeUInt32LE(oggCrc(page), 22);
  return page;
}

function oggPages(data: Buffer) {
  const pages: { sequence: number; flags: number; body: Buffer; valid: boolean }[] = [];
  for (let at = 0; at < data.length;) {
    const lacing = data.subarray(at + 27, at + 27 + data[at + 26]);
    const length = 27 + lacing.length + lacing.reduce((sum, value) => sum + value, 0);
    const page = Buffer.from(data.subarray(at, at + length));
    const stored = page.readUInt32LE(22);
    page.writeUInt32LE(0, 22);
    pages.push({ sequence: page.readUInt32LE(18), flags: page[5], body: page.subarray(27 + lacing.length), valid: oggCrc(page) === stored });
    at += length;
  }
  return pages;
}

test('MP3, FLAC y Ogg: queda el sonido y se van las etiquetas y las carátulas', async t => {
  const frames = bytes([0xff, 0xfb, 0x90, 0x00], 'CONTENIDO del sonido');
  const id3 = (body: string) => bytes('ID3', [3, 0, 0], [0, 0, 0, body.length], body);
  const ape = bytes('APETAGEX', le32(2000), le32(32 + 7), le32(1), le32(0), Buffer.alloc(8));
  const mp3 = await strip(t, 'cancion.mp3', bytes(id3('TIT2 SECRETO'), frames, 'SECRETO', ape, 'TAG', Buffer.alloc(125, 'S')));
  assert.equal(mp3.result, 'clean');
  assert.deepEqual(mp3.out, frames);
  // Sin etiqueta delante solo se reconoce por el nombre.
  assert.deepEqual((await strip(t, 'cancion.mp3', bytes(frames, 'TAG', Buffer.alloc(125, 'S')))).out, frames);
  assert.equal((await strip(t, 'cancion.dat', bytes(frames, 'TAG', Buffer.alloc(125, 'S')))).result, 'kept');

  const block = (type: number, last: boolean, data: string | Buffer) => {
    const body = bytes(data);
    return bytes([type | (last ? 0x80 : 0), 0, body.length >> 8, body.length & 255], body);
  };
  const sound = bytes([0xff, 0xf8], 'CONTENIDO del sonido');
  const flac = bytes('fLaC', block(0, false, Buffer.alloc(34, 7)), block(4, false, 'SECRETO artista'),
    block(3, false, Buffer.alloc(18, 3)), block(1, false, Buffer.alloc(64)), block(6, true, 'SECRETO carátula'), sound);
  const expected = bytes('fLaC', block(0, false, Buffer.alloc(34, 7)), block(3, true, Buffer.alloc(18, 3)), sound);
  assert.deepEqual(await strip(t, 'cancion.flac', flac), { result: 'clean', out: expected });
  assert.deepEqual(await strip(t, 'cancion.flac', bytes(id3('SECRETO'), flac)), { result: 'clean', out: expected });

  const head = bytes('OpusHead', [1, 1], le16(312), le32(48000), le16(0), [0]);
  const comments = (size: number) => bytes('OpusTags', le32(7), 'SECRETO', le32(1), le32(size), Buffer.alloc(size, 'S'));
  const first = oggPage(0, 2, [head.length], head);
  const small = comments(20);
  const opus = await strip(t, 'nota.opus', bytes(first, oggPage(1, 0, [small.length], small),
    oggPage(2, 0, [11], bytes('CONTENIDO-1')), oggPage(3, 4, [11], bytes('CONTENIDO-2'))));
  assert.equal(opus.result, 'clean');
  const cleaned = oggPages(opus.out);
  assert.deepEqual(cleaned.map(page => [page.sequence, page.flags, page.valid]), [[0, 2, true], [1, 0, true], [2, 0, true], [3, 4, true]]);
  assert.deepEqual(cleaned.map(page => page.body.toString('latin1')), [head.toString('latin1'), 'OpusTags' + '\0'.repeat(8), 'CONTENIDO-1', 'CONTENIDO-2']);

  // Unos comentarios que ocupaban dos páginas pasan a ocupar una: las siguientes se renumeran y se vuelven a sellar.
  const big = comments(300);
  const long = await strip(t, 'nota.opus', bytes(first, oggPage(1, 0, [255], big.subarray(0, 255)),
    oggPage(2, 1, [big.length - 255], big.subarray(255)), oggPage(3, 0, [11], bytes('CONTENIDO-1')), oggPage(4, 4, [11], bytes('CONTENIDO-2'))));
  assert.equal(long.result, 'clean');
  assert.deepEqual(oggPages(long.out).map(page => [page.sequence, page.flags, page.valid]), [[0, 2, true], [1, 0, true], [2, 0, true], [3, 4, true]]);
  assert(!has(long.out, 'SECRETO') && has(long.out, 'CONTENIDO-2'));

  // Vorbis lleva además un tercer paquete de cabecera, que se conserva.
  const setup = bytes('\x05vorbis', Buffer.alloc(600, 9));
  const lacing = [255, 255, setup.length - 510];
  const tags = bytes('\x03vorbis', le32(7), 'SECRETO', le32(0), [1]);
  const vorbis = await strip(t, 'nota.ogg', bytes(oggPage(0, 2, [30], bytes('\x01vorbis', Buffer.alloc(23))),
    oggPage(1, 0, [tags.length, ...lacing], bytes(tags, setup)), oggPage(2, 4, [9], bytes('CONTENIDO'))));
  assert.equal(vorbis.result, 'clean');
  const parts = oggPages(vorbis.out);
  assert.deepEqual(parts.map(page => [page.sequence, page.valid]), [[0, true], [1, true], [2, true], [3, true]]);
  assert.deepEqual([parts[1].body, parts[2].body, parts[3].body], [bytes('\x03vorbis', Buffer.alloc(8), [1]), setup, bytes('CONTENIDO')]);
});

interface ZipPart {
  name: string;
  data: Buffer;
  method: number;
  time: number;
  date: number;
  extra: number;
}

function zip(parts: [string, string][]): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of parts) {
    const data = bytes(text);
    const common = bytes(le16(0), le16(0), le16(0x6d2a), le16(0x5b7e), le32(crc32(data)), le32(data.length), le32(data.length), le16(name.length));
    const header = bytes('PK\x03\x04', le16(20), common, le16(4), name, 'UT\0\0', data);
    central.push(bytes('PK\x01\x02', le16(0x031e), le16(20), common, le16(4), le16(0), le16(0), le16(0), le32(0x81a40000), le32(offset), name, 'UT\0\0'));
    local.push(header);
    offset += header.length;
  }
  const directory = bytes(...central);
  return bytes(...local, directory, 'PK\x05\x06', le16(0), le16(0), le16(parts.length), le16(parts.length),
    le32(directory.length), le32(offset), le16(7), 'SECRETO');
}

function unzip(data: Buffer): ZipPart[] {
  const end = data.lastIndexOf(bytes('PK\x05\x06'));
  assert.equal(data.length, end + 22, 'sin comentario al final');
  const parts: ZipPart[] = [];
  let at = data.readUInt32LE(end + 16);
  for (let i = 0; i < data.readUInt16LE(end + 10); i++) {
    const nameLength = data.readUInt16LE(at + 28);
    const header = data.readUInt32LE(at + 42);
    const method = data.readUInt16LE(at + 10);
    const start = header + 30 + data.readUInt16LE(header + 26) + data.readUInt16LE(header + 28);
    const packed = data.subarray(start, start + data.readUInt32LE(at + 20));
    const plain = method === 8 ? inflateRawSync(packed) : packed;
    assert.equal(crc32(plain), data.readUInt32LE(at + 16));
    assert.equal(plain.length, data.readUInt32LE(at + 24));
    parts.push({
      name: data.toString('utf8', at + 46, at + 46 + nameLength), data: Buffer.from(plain), method,
      time: data.readUInt16LE(at + 12), date: data.readUInt16LE(at + 14),
      extra: data.readUInt16LE(at + 30) + data.readUInt16LE(at + 32) + data.readUInt16LE(header + 28),
    });
    at += 46 + nameLength + data.readUInt16LE(at + 30) + data.readUInt16LE(at + 32);
  }
  return parts;
}

test('Word, Excel y OpenDocument: se vacían las propiedades y las fechas internas, y el documento queda igual', async t => {
  const document: [string, string][] = [
    ['[Content_Types].xml', '<Types/>'], ['_rels/.rels', '<Relationships/>'], ['word/document.xml', '<w:document>CONTENIDO</w:document>'],
    ['docProps/core.xml', '<cp:coreProperties><dc:creator>SECRETO</dc:creator></cp:coreProperties>'],
    ['docProps/app.xml', '<Properties><Company>SECRETO</Company></Properties>'],
    ['docProps/custom.xml', '<Properties><property name="SECRETO"/></Properties>'],
    ['package/services/metadata/core-properties/abc123.psmdcp', '<coreProperties><creator>SECRETO</creator></coreProperties>'],
  ];
  const { result, out } = await strip(t, 'informe.docx', zip(document));
  assert.equal(result, 'clean');
  assert(!has(out, 'SECRETO'));
  const parts = unzip(out);
  assert.deepEqual(parts.map(part => part.name), document.map(([name]) => name));
  assert.deepEqual(parts.slice(0, 3).map(part => part.data.toString()), document.slice(0, 3).map(([, text]) => text));
  for (const part of parts) assert.deepEqual([part.time, part.date, part.extra], [0, 0x21, 0], part.name);
  assert.match(parts[3].data.toString(), /<cp:coreProperties xmlns:cp="[^"]+"[^>]*\/>$/);
  assert.match(parts[4].data.toString(), /<Properties xmlns="[^"]+extended-properties"[^>]*\/>$/);
  assert.match(parts[6].data.toString(), /<cp:coreProperties [^>]*\/>$/);

  const text = await strip(t, 'carta.odt', zip([
    ['mimetype', 'application/vnd.oasis.opendocument.text'], ['META-INF/manifest.xml', '<manifest/>'],
    ['content.xml', 'CONTENIDO'], ['meta.xml', '<office:meta><dc:creator>SECRETO</dc:creator></office:meta>'],
  ]));
  assert.equal(text.result, 'clean');
  const odf = unzip(text.out);
  assert.deepEqual([odf[0].name, odf[0].method, odf[0].data.toString()], ['mimetype', 0, 'application/vnd.oasis.opendocument.text']);
  assert.equal(odf[2].data.toString(), 'CONTENIDO');
  assert.match(odf[3].data.toString(), /<office:meta\/>/);
  assert(!has(text.out, 'SECRETO'));

  // Un ZIP cualquiera no es un documento: se guarda como llega.
  const plain = zip([['notas.txt', 'SECRETO']]);
  assert.deepEqual(await strip(t, 'copia.zip', plain), { result: 'kept', out: plain });
});

function pdf(options: { compressed?: boolean; encrypted?: boolean; hiddenInfo?: boolean } = {}): Buffer {
  const packet = '<x:xmpmeta><dc:creator>SECRETO</dc:creator></x:xmpmeta>';
  const stream = options.compressed ? deflateSync(packet).toString('latin1') : packet;
  const objects = [
    '<< /Type /Catalog /Pages 4 0 R /Metadata 3 0 R >>',
    '<< /Title (SECRETO \\(con\\) (par\xe9ntesis)) /Author <FEFF005300450043> /CreationDate (D:20261130) /Producer 6 0 R /Trapped /False >>',
    '<< /Type /Metadata /Subtype /XML' + (options.compressed ? ' /Filter /FlateDecode' : '') + ' /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream',
    '<< /Type /Pages /Kids [5 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 4 0 R /Contents (CONTENIDO) >>',
    '(SECRETO en un objeto aparte)',
  ];
  let text = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(text.length);
    if (!(options.hiddenInfo && i === 1)) text += (i + 1) + ' 0 obj\n' + body + '\nendobj\n';
  });
  const table = text.length;
  text += 'xref\n0 7\n0000000000 65535 f \n' + offsets.map(offset => String(offset).padStart(10, '0') + ' 00000 n \n').join('');
  text += 'trailer\n<< /Size 7 /Root 1 0 R /Info 2 0 R' + (options.encrypted ? ' /Encrypt 9 0 R' : '') + ' >>\nstartxref\n' + table + '\n%%EOF\n';
  return Buffer.from(text, 'latin1');
}

test('PDF: título, autor, programa, fechas y XMP quedan en blanco sin mover nada de sitio', async t => {
  const original = pdf();
  const { result, out } = await strip(t, 'informe.pdf', original);
  assert.equal(result, 'clean');
  assert.equal(out.length, original.length);
  const text = out.toString('latin1');
  assert(!text.includes('SECRETO') && !text.includes('20261130') && !text.includes('FEFF') && text.includes('(CONTENIDO)'));
  assert.match(text, /\/Title \( +\) \/Author < +> \/CreationDate \( +\) \/Producer 6 0 R \/Trapped \/False/);
  assert.match(text, /6 0 obj\n\( +\)\nendobj/);
  assert.match(text, /stream\n +\nendstream/);
  // La tabla de referencias sigue apuntando a cada objeto.
  [...text.matchAll(/(\d{10}) 00000 n /g)].forEach((entry, i) => assert(text.startsWith((i + 1) + ' 0 obj', Number(entry[1]))));
  // Lo único que cambia son bytes que pasan a ser espacios.
  for (let i = 0; i < out.length; i++) assert(out[i] === original[i] || out[i] === 0x20, 'byte ' + i);

  const packed = await strip(t, 'informe.pdf', pdf({ compressed: true }));
  assert.equal(packed.result, 'clean');
  const body = /stream\n([\s\S]*?)\nendstream/.exec(packed.out.toString('latin1'))![1];
  assert.equal(inflateSync(Buffer.from(body, 'latin1').subarray(0, 8)).length, 0);
  assert(!has(packed.out, 'SECRETO'));

  // Cifrado, o con la información guardada donde no se puede tachar: se avisa de que no está limpio.
  const locked = pdf({ encrypted: true });
  assert.deepEqual(await strip(t, 'informe.pdf', locked), { result: 'kept', out: locked });
  assert.equal((await strip(t, 'informe.pdf', pdf({ hiddenInfo: true }))).result, 'kept');
});

test('lo que no se sabe limpiar se guarda idéntico, y el texto sin más no tiene nada que quitar', async t => {
  const unknown = bytes('MZ', Buffer.alloc(200, 5), 'SECRETO');
  assert.deepEqual(await strip(t, 'programa.exe', unknown), { result: 'kept', out: unknown });
  const note = bytes('CONTENIDO de la nota\n');
  assert.deepEqual(await strip(t, 'nota.txt', note), { result: 'clean', out: note });
  // Un binario con nombre de texto no cuela.
  assert.equal((await strip(t, 'nota.txt', bytes('a\0b'))).result, 'kept');
});

test('de punta a punta: lo que manda el móvil o se sube desde el panel se guarda limpio, el panel lo dice y el interruptor lo apaga', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cloud-metadatos-e2e-'));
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
  const panelHeaders = { 'X-Cloud-Panel': '1', 'Content-Type': 'application/json' };
  const code = await (await fetch(base + '/panel/api/pair-code', {
    method: 'POST', headers: panelHeaders, body: JSON.stringify({ host: '127.0.0.1:' + address.port }),
  })).json() as { code: string };
  const certificate = await generateCertificate('CN=prueba');
  const paired = await (await fetch(base + '/api/v1/pair', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      code: code.code, deviceName: 'Móvil de prueba', platform: 'android',
      clientCert: new X509Certificate(certificate.cert).raw.toString('base64'),
    }),
  })).json() as { token: string };
  const tus = { Authorization: 'Bearer ' + paired.token, 'Tus-Resumable': TUS };

  async function send(name: string, data: Buffer) {
    const created = await fetch(base + '/api/v1/uploads', {
      method: 'POST',
      headers: { ...tus, 'Upload-Length': String(data.length), 'Upload-Metadata': 'filename ' + Buffer.from(name).toString('base64') },
    });
    assert.equal(created.status, 201);
    const location = base + created.headers.get('Location');
    const patch = (offset: number, body: Buffer) => fetch(location, {
      method: 'PATCH', body: new Uint8Array(body), headers: { ...tus, 'Content-Type': 'application/offset+octet-stream', 'Upload-Offset': String(offset) },
    });
    const half = Math.floor(data.length / 2);
    assert.equal((await patch(0, data.subarray(0, half))).status, 204);
    const last = await patch(half, data.subarray(half));
    assert.equal(last.status, 204);
    // Para el móvil la subida mide lo que mandó, aunque el archivo guardado pese menos.
    assert.equal(last.headers.get('Upload-Offset'), String(data.length));
    const again = await patch(data.length, Buffer.alloc(0));
    assert.equal(again.status, 204);
    assert.equal(again.headers.get('Cloud-Final-Name'), last.headers.get('Cloud-Final-Name'));
    return decodeURIComponent(last.headers.get('Cloud-Final-Name')!);
  }
  const listed = async () => ((await (await fetch(base + '/panel/api/files/list?path=')).json()) as {
    entries: { name: string; size: number; deviceName?: string; metadata?: string }[];
  }).entries;

  const photo = bytes([0xff, 0xd8], segment(0xe1, 'Exif\0\0', tiff(6)), segment(0xfe, 'SECRETO'), segment(0xdb, 'tabla'),
    segment(0xda, 'cab'), 'CONTENIDO', [0xff, 0xd9]);
  const clean = bytes([0xff, 0xd8], segment(0xe1, 'Exif\0\0', onlyOrientation(6)), segment(0xdb, 'tabla'), segment(0xda, 'cab'), 'CONTENIDO', [0xff, 0xd9]);
  const unknown = bytes('MZ', Buffer.alloc(64, 1), 'SECRETO');

  assert.equal((await (await fetch(base + '/panel/api/state')).json() as { stripMetadata: boolean }).stripMetadata, true);
  assert.equal(await send('foto.jpg', photo), 'foto.jpg');
  assert.equal(await send('programa.exe', unknown), 'programa.exe');
  assert.deepEqual(await readFile(join(filesDir, 'foto.jpg')), clean);
  assert.deepEqual(await readFile(join(filesDir, 'programa.exe')), unknown);
  assert.deepEqual(await readdir(join(filesDir, '.subiendo')), []);
  assert.deepEqual((await listed()).map(({ name, size, deviceName, metadata }) => [name, size, deviceName, metadata]), [
    ['foto.jpg', clean.length, 'Móvil de prueba', 'clean'], ['programa.exe', unknown.length, 'Móvil de prueba', 'kept'],
  ]);
  // El panel sigue pudiendo bajar lo recibido: el tamaño apuntado es el del archivo ya limpio.
  const receipts = (await (await fetch(base + '/panel/api/state')).json() as { receipts: { id: string; name: string; size: number }[] }).receipts;
  const receipt = receipts.find(entry => entry.name === 'foto.jpg')!;
  assert.equal(receipt.size, clean.length);
  assert.deepEqual(Buffer.from(await (await fetch(base + '/panel/api/receipts/' + receipt.id + '/download')).arrayBuffer()), clean);

  // Lo que se sube desde el explorador del panel pasa por la misma limpieza y queda apuntado como «Navegador».
  const web = (name: string, data: Buffer, path = '') => fetch(base + '/panel/api/files/upload?' + new URLSearchParams({ path, name }), {
    method: 'POST', headers: { 'X-Cloud-Panel': '1' }, body: new Uint8Array(data),
  });
  await mkdir(join(filesDir, 'Viajes'));
  const uploaded = await web('playa.jpg', photo, 'Viajes');
  assert.deepEqual([uploaded.status, await uploaded.json()], [201, { name: 'playa.jpg' }]);
  assert.equal((await web('copia.exe', unknown)).status, 201);
  assert.deepEqual(await readFile(join(filesDir, 'Viajes', 'playa.jpg')), clean);
  assert.deepEqual(await readFile(join(filesDir, 'copia.exe')), unknown);
  assert.deepEqual(await readdir(join(filesDir, '.subiendo')), []);
  const inFolder = ((await (await fetch(base + '/panel/api/files/list?path=Viajes')).json()) as {
    entries: { name: string; size: number; deviceName?: string; metadata?: string }[];
  }).entries;
  assert.deepEqual(inFolder.map(({ name, size, deviceName, metadata }) => [name, size, deviceName, metadata]),
    [['playa.jpg', clean.length, 'Navegador', 'clean']]);
  assert.equal((await listed()).find(entry => entry.name === 'copia.exe')!.metadata, 'kept');

  // Apagado: todo se guarda como llega y ya no se marca nada.
  const off = await fetch(base + '/panel/api/settings', { method: 'PUT', headers: panelHeaders, body: JSON.stringify({ stripMetadata: false }) });
  assert.deepEqual([off.status, await off.json()], [200, { stripMetadata: false }]);
  assert.equal(await send('foto.jpg', photo), 'foto (2).jpg');
  assert.deepEqual(await readFile(join(filesDir, 'foto (2).jpg')), photo);
  assert.equal((await listed()).find(entry => entry.name === 'foto (2).jpg')!.metadata, undefined);
  assert.equal((await web('tal cual.jpg', photo)).status, 201);
  assert.deepEqual(await readFile(join(filesDir, 'tal cual.jpg')), photo);
  assert.deepEqual((await listed()).filter(entry => entry.name === 'tal cual.jpg').map(entry => [entry.deviceName, entry.metadata]), [[undefined, undefined]]);
  // El interruptor no toca las direcciones, ni las direcciones el interruptor, y sin la cabecera del panel no se cambia.
  const addresses = await fetch(base + '/panel/api/settings', { method: 'PUT', headers: panelHeaders, body: JSON.stringify({ addresses: ['casa.example:7799'] }) });
  assert.equal(addresses.status, 200);
  const state = await (await fetch(base + '/panel/api/state')).json() as { stripMetadata: boolean; addresses: string[] };
  assert.deepEqual([state.stripMetadata, state.addresses], [false, ['casa.example:7799']]);
  for (const body of [{ stripMetadata: 'sí' }, { stripMetadata: true, addresses: [] }, {}]) {
    assert.equal((await fetch(base + '/panel/api/settings', { method: 'PUT', headers: panelHeaders, body: JSON.stringify(body) })).status, 400);
  }
  assert.equal((await fetch(base + '/panel/api/settings', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ stripMetadata: true }),
  })).status, 400);
});
