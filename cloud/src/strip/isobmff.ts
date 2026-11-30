import type { FileHandle } from 'node:fs/promises';
import { fillAt, readAt, unsupported, writeAt } from './io.ts';

/*
 * MP4, MOV, M4A, 3GP, HEIC and AVIF are all boxes inside boxes. Nothing is moved: a box that only holds metadata is
 * renamed to `free` (which every reader skips) and its content overwritten, so the offsets the video depends on
 * stay where they were.
 */

const MOOV_LIMIT = 128 * 1024 * 1024;
const META_LIMIT = 32 * 1024 * 1024;
const ITEM_LIMIT = 16 * 1024 * 1024;
const IMAGE_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'mif2', 'msf1', 'miaf', 'avif', 'avis']);
const MOVIE_BRANDS = new Set([
  'isom', 'iso2', 'iso3', 'iso4', 'iso5', 'iso6', 'iso7', 'iso8', 'iso9', 'mp41', 'mp42', 'avc1', 'hvc1', 'hev1',
  'av01', 'M4A ', 'M4V ', 'M4B ', 'M4P ', 'qt  ', '3gp4', '3gp5', '3gp6', '3gp7', '3g2a', '3g2b', 'mmp4', 'MSNV',
  'dash', 'f4v ', 'mp71',
]);

interface Box {
  type: string;
  offset: number;
  size: number;
  header: number;
}

/** Reads one box header from a buffer that starts at `base` in the file. */
function boxAt(buffer: Buffer, at: number, end: number): Box {
  if (at + 8 > end) unsupported();
  let size = buffer.readUInt32BE(at);
  let header = 8;
  if (size === 1) {
    if (at + 16 > end) unsupported();
    const large = buffer.readBigUInt64BE(at + 8);
    if (large > BigInt(Number.MAX_SAFE_INTEGER)) unsupported();
    size = Number(large);
    header = 16;
  } else if (size === 0) {
    size = end - at;
  }
  if (size < header || at + size > end) unsupported();
  return { type: buffer.toString('latin1', at + 4, at + 8), offset: at, size, header };
}

function children(buffer: Buffer, start: number, end: number): Box[] {
  const found: Box[] = [];
  for (let at = start; at < end;) {
    const box = boxAt(buffer, at, end);
    found.push(box);
    at += box.size;
  }
  return found;
}

async function topLevel(file: FileHandle, size: number): Promise<Box[]> {
  const found: Box[] = [];
  for (let at = 0; at < size;) {
    if (at + 8 > size) unsupported();
    const head = await readAt(file, at, Math.min(16, size - at));
    let length = head.readUInt32BE(0);
    let header = 8;
    if (length === 1) {
      if (head.length < 16) unsupported();
      const large = head.readBigUInt64BE(8);
      if (large > BigInt(Number.MAX_SAFE_INTEGER)) unsupported();
      length = Number(large);
      header = 16;
    } else if (length === 0) {
      length = size - at;
    }
    if (length < header || at + length > size) unsupported();
    found.push({ type: head.toString('latin1', 4, 8), offset: at, size: length, header });
    at += length;
  }
  return found;
}

function free(buffer: Buffer, box: Box): void {
  buffer.write('free', box.offset + 4, 'latin1');
  buffer.fill(0, box.offset + box.header, box.offset + box.size);
}

/** Creation and modification dates of a movie, track or media header. */
function clearDates(buffer: Buffer, box: Box): void {
  const at = box.offset + box.header;
  const length = buffer[at] === 1 ? 16 : 8;
  if (at + 4 + length > box.offset + box.size) unsupported();
  buffer.fill(0, at + 4, at + 4 + length);
}

function handler(buffer: Buffer, track: Box): string | undefined {
  for (const media of children(buffer, track.offset + track.header, track.offset + track.size)) {
    if (media.type !== 'mdia') continue;
    for (const box of children(buffer, media.offset + media.header, media.offset + media.size)) {
      const at = box.offset + box.header + 8;
      if (box.type === 'hdlr' && at + 4 <= box.offset + box.size) return buffer.toString('latin1', at, at + 4);
    }
  }
}

function cleanMovie(buffer: Buffer, parent: Box, inTrack = false): void {
  for (const box of children(buffer, parent.offset + parent.header, parent.offset + parent.size)) {
    if (['udta', 'meta', 'uuid', 'free', 'skip'].includes(box.type)) free(buffer, box);
    else if (['mvhd', 'tkhd', 'mdhd'].includes(box.type)) clearDates(buffer, box);
    // A timed metadata track (location samples of an action camera, for instance) stops being a track.
    else if (box.type === 'trak' && handler(buffer, box) === 'meta') free(buffer, box);
    else if (box.type === 'trak' || (inTrack && box.type === 'mdia')) cleanMovie(buffer, box, true);
  }
}

interface Extent {
  offset: number;
  length: number;
}

/** In a still image the EXIF and XMP blocks are items of the `meta` box. Their bytes are blanked where they lie. */
function metadataExtents(meta: Buffer, base: number): { exif: Extent[][]; xml: Extent[][] } {
  const root = boxAt(meta, 0, meta.length);
  const boxes = children(meta, root.header + 4, meta.length);
  const result = { exif: [] as Extent[][], xml: [] as Extent[][] };
  const kinds = new Map<number, 'exif' | 'xml'>();
  const info = boxes.find(box => box.type === 'iinf');
  if (!info) return result;
  const infoStart = info.offset + info.header;
  const wideCount = meta[infoStart] !== 0;
  for (const entry of children(meta, infoStart + (wideCount ? 8 : 6), info.offset + info.size)) {
    if (entry.type !== 'infe') continue;
    const at = entry.offset + entry.header;
    const version = meta[at];
    if (version < 2) continue;
    const id = version === 2 ? meta.readUInt16BE(at + 4) : meta.readUInt32BE(at + 4);
    const typeAt = at + (version === 2 ? 8 : 10);
    const type = meta.toString('latin1', typeAt, typeAt + 4);
    if (type === 'Exif') kinds.set(id, 'exif');
    else if (type === 'mime') {
      const text = meta.toString('latin1', typeAt + 4, entry.offset + entry.size).toLowerCase();
      if (text.includes('xml')) kinds.set(id, 'xml');
    }
  }
  if (kinds.size === 0) return result;

  const locations = boxes.find(box => box.type === 'iloc');
  if (!locations) unsupported();
  const data = boxes.find(box => box.type === 'idat');
  let at = locations.offset + locations.header;
  const end = locations.offset + locations.size;
  const version = meta[at];
  if (version > 2) unsupported();
  const offsetSize = meta[at + 4] >> 4;
  const lengthSize = meta[at + 4] & 15;
  const baseSize = meta[at + 5] >> 4;
  const indexSize = version > 0 ? meta[at + 5] & 15 : 0;
  at += 6;
  const number = (bytes: number): number => {
    if (![0, 4, 8].includes(bytes) || at + bytes > end) unsupported();
    const value = bytes === 0 ? 0 : bytes === 4 ? meta.readUInt32BE(at) : Number(meta.readBigUInt64BE(at));
    at += bytes;
    if (!Number.isSafeInteger(value)) unsupported();
    return value;
  };
  const short = (): number => {
    if (at + 2 > end) unsupported();
    at += 2;
    return meta.readUInt16BE(at - 2);
  };
  const count = version < 2 ? short() : number(4);
  for (let i = 0; i < count; i++) {
    const id = version < 2 ? short() : number(4);
    const method = version > 0 ? short() & 15 : 0;
    const reference = short();
    const baseOffset = number(baseSize);
    const extentCount = short();
    const extents: Extent[] = [];
    for (let j = 0; j < extentCount; j++) {
      number(indexSize);
      const offset = number(offsetSize);
      const length = number(lengthSize);
      extents.push({ offset: baseOffset + offset, length });
    }
    const kind = kinds.get(id);
    if (!kind) continue;
    if (reference !== 0 || method > 1 || extents.some(extent => extent.length === 0)) unsupported();
    if (method === 1) {
      if (!data) unsupported();
      const start = base + data.offset + data.header;
      const room = data.size - data.header;
      for (const extent of extents) {
        if (extent.offset + extent.length > room) unsupported();
        extent.offset += start;
      }
    }
    result[kind].push(extents);
    kinds.delete(id);
  }
  if (kinds.size > 0) unsupported();
  return result;
}

/** An EXIF item with no entries: four bytes of offset and an empty TIFF directory. */
const EMPTY_EXIF = Buffer.from([0, 0, 0, 0, 0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 0, 0, 0, 0, 0]);

async function blankItems(file: FileHandle, size: number, items: Extent[][], exif: boolean): Promise<void> {
  for (const extents of items) {
    const total = extents.reduce((sum, extent) => sum + extent.length, 0);
    if (total > ITEM_LIMIT || extents.some(extent => extent.offset + extent.length > size)) unsupported();
    const blank = Buffer.alloc(total, exif ? 0 : 0x20);
    if (exif && total >= EMPTY_EXIF.length) EMPTY_EXIF.copy(blank);
    let done = 0;
    for (const extent of extents) {
      await writeAt(file, extent.offset, blank.subarray(done, done + extent.length));
      done += extent.length;
    }
  }
}

export async function cleanBoxes(file: FileHandle, size: number): Promise<void> {
  const boxes = await topLevel(file, size);
  const types = boxes.map(box => box.type);
  const brands = new Set<string>();
  const ftyp = boxes.find(box => box.type === 'ftyp');
  if (ftyp) {
    if (ftyp.size > 4096) unsupported();
    const content = await readAt(file, ftyp.offset + ftyp.header, ftyp.size - ftyp.header);
    for (let at = 0; at + 4 <= content.length; at += 4) if (at !== 4) brands.add(content.toString('latin1', at, at + 4));
  }
  const image = [...brands].some(brand => IMAGE_BRANDS.has(brand));
  const movie = types.includes('moov') && (!ftyp || image || [...brands].some(brand => MOVIE_BRANDS.has(brand)));
  if (!movie && !(image && types.includes('meta'))) unsupported();

  // Everything is read and checked before the first byte is changed.
  const movies: { box: Box; buffer: Buffer }[] = [];
  let items: { exif: Extent[][]; xml: Extent[][] } | undefined;
  for (const box of boxes) {
    if (box.type === 'moov') {
      if (box.size > MOOV_LIMIT) unsupported();
      const buffer = await readAt(file, box.offset, box.size);
      cleanMovie(buffer, boxAt(buffer, 0, buffer.length));
      movies.push({ box, buffer });
    } else if (box.type === 'meta' && image) {
      if (box.size > META_LIMIT) unsupported();
      items = metadataExtents(await readAt(file, box.offset, box.size), box.offset);
    }
  }

  for (const { box, buffer } of movies) await writeAt(file, box.offset, buffer);
  if (items) {
    await blankItems(file, size, items.exif, true);
    await blankItems(file, size, items.xml, false);
  }
  for (const box of boxes) {
    const metadata = ['uuid', 'udta', 'free', 'skip'].includes(box.type) || (box.type === 'meta' && !image);
    if (!metadata) continue;
    await writeAt(file, box.offset + 4, Buffer.from('free', 'latin1'));
    await fillAt(file, box.offset + box.header, box.size - box.header);
  }
}
