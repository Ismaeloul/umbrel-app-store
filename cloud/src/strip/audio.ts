import type { FileHandle } from 'node:fs/promises';
import { readAt, startsWith, unsupported, type Writer } from './io.ts';

/** Bytes taken by the ID3v2 tags at the start of a file. */
export async function id3Prefix(source: FileHandle, size: number): Promise<number> {
  let at = 0;
  while (at + 10 <= size) {
    const head = await readAt(source, at, 10);
    if (!startsWith(head, 'ID3') || head[3] === 0xff || head[4] === 0xff || (head[6] | head[7] | head[8] | head[9]) & 0x80) break;
    at += 10 + (head[6] << 21 | head[7] << 14 | head[8] << 7 | head[9]) + (head[5] & 0x10 ? 10 : 0);
  }
  if (at > size) unsupported();
  return at;
}

/** MP3 and AAC streams: the sound frames are kept and the tags before and after them are not. */
export async function cleanMpeg(source: FileHandle, size: number, out: Writer, start: number): Promise<void> {
  if (start + 2 > size) unsupported();
  const sync = await readAt(source, start, 2);
  if (sync[0] !== 0xff || (sync[1] & 0xe0) !== 0xe0) unsupported();
  let end = size;
  for (let changed = true; changed;) {
    changed = false;
    if (end - start >= 128 && startsWith(await readAt(source, end - 128, 3), 'TAG')) {
      end -= 128;
      changed = true;
    }
    if (end - start >= 227 && startsWith(await readAt(source, end - 227, 4), 'TAG+')) {
      end -= 227;
      changed = true;
    }
    if (end - start >= 15) {
      const tail = await readAt(source, end - 15, 15);
      const length = Number(tail.toString('latin1', 0, 6));
      if (startsWith(tail, 'LYRICS200', 6) && Number.isInteger(length) && length + 15 <= end - start) {
        end -= length + 15;
        changed = true;
      }
    }
    if (end - start >= 32) {
      const footer = await readAt(source, end - 32, 32);
      const length = footer.readUInt32LE(12) + (footer.readUInt32LE(20) & 0x80000000 ? 32 : 0);
      if (startsWith(footer, 'APETAGEX') && length >= 32 && length <= end - start) {
        end -= length;
        changed = true;
      }
    }
  }
  await out.copy(source, start, end - start);
}

/** FLAC: the stream description and the seek table stay; comments, pictures and application blocks go. */
export async function cleanFlac(source: FileHandle, size: number, out: Writer, start: number): Promise<void> {
  if (!startsWith(await readAt(source, start, 4), 'fLaC')) unsupported();
  const kept: Buffer[] = [];
  let at = start + 4;
  for (let last = false; !last;) {
    const head = await readAt(source, at, 4);
    const type = head[0] & 0x7f;
    const length = head.readUIntBE(1, 3);
    last = (head[0] & 0x80) !== 0;
    if (at + 4 + length > size || (kept.length === 0 && type !== 0)) unsupported();
    if (type === 0 || type === 3) kept.push(await readAt(source, at, 4 + length));
    at += 4 + length;
  }
  await out.write(Buffer.from('fLaC', 'latin1'));
  kept.forEach((block, i) => { block[0] = (block[0] & 0x7f) | (i === kept.length - 1 ? 0x80 : 0); });
  for (const block of kept) await out.write(block);
  await out.copy(source, at, size - at);
}

const crcTable = new Uint32Array(256).map((_, i) => {
  let r = i << 24;
  for (let bit = 0; bit < 8; bit++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
  return r >>> 0;
});

function sealPage(page: Buffer): Buffer {
  page.writeUInt32LE(0, 22);
  let crc = 0;
  for (const byte of page) crc = ((crc << 8) ^ crcTable[(crc >>> 24) ^ byte]) >>> 0;
  page.writeUInt32LE(crc, 22);
  return page;
}

interface Page {
  bytes: Buffer;
  flags: number;
  serial: number;
  lacing: Buffer;
  body: Buffer;
}

async function readPage(source: FileHandle, size: number, at: number): Promise<Page> {
  if (at + 27 > size) unsupported();
  const head = await readAt(source, at, 27);
  if (!startsWith(head, 'OggS') || head[4] !== 0) unsupported();
  const lacing = await readAt(source, at + 27, head[26]);
  const total = 27 + lacing.length + lacing.reduce((sum, value) => sum + value, 0);
  if (at + total > size) unsupported();
  const bytes = await readAt(source, at, total);
  return { bytes, flags: head[5], serial: head.readUInt32LE(14), lacing, body: bytes.subarray(27 + lacing.length) };
}

function pagesFor(packet: Buffer, serial: number, firstSequence: number): Buffer[] {
  const lacing: number[] = [];
  for (let left = packet.length; left >= 0; left -= 255) lacing.push(Math.min(left, 255));
  const pages: Buffer[] = [];
  let sent = 0;
  for (let from = 0; from < lacing.length; from += 255) {
    const values = lacing.slice(from, from + 255);
    const length = values.reduce((sum, value) => sum + value, 0);
    const finishes = from + 255 >= lacing.length;
    const page = Buffer.alloc(27 + values.length + length);
    page.write('OggS', 'latin1');
    page[5] = from > 0 ? 1 : 0;
    // A header page has position 0 when a packet ends on it and -1 when none does.
    page.fill(finishes ? 0 : 0xff, 6, 14);
    page.writeUInt32LE(serial, 14);
    page.writeUInt32LE(firstSequence + pages.length, 18);
    page[26] = values.length;
    Buffer.from(values).copy(page, 27);
    packet.copy(page, 27 + values.length, sent, sent + length);
    sent += length;
    pages.push(sealPage(page));
  }
  return pages;
}

/** Ogg with Opus or Vorbis sound: the comment packet is replaced with an empty one. */
export async function cleanOgg(source: FileHandle, size: number, out: Writer): Promise<void> {
  const first = await readPage(source, size, 0);
  if (!(first.flags & 2) || first.lacing.length === 0 || first.lacing.at(-1) === 255) unsupported();
  const opus = startsWith(first.body, 'OpusHead');
  if (!opus && !startsWith(first.body, '\x01vorbis')) unsupported();
  const wanted = opus ? 1 : 2;
  const packets: Buffer[] = [];
  let pending: Buffer[] = [];
  let at = first.bytes.length;
  let oldPages = 0;
  while (packets.length < wanted) {
    const page = await readPage(source, size, at);
    if (page.serial !== first.serial || page.flags & 2) unsupported();
    at += page.bytes.length;
    oldPages++;
    let offset = 0;
    for (const value of page.lacing) {
      // The headers end on a page of their own: sound sharing it would be lost.
      if (packets.length === wanted) unsupported();
      pending.push(page.body.subarray(offset, offset + value));
      offset += value;
      if (value < 255) {
        packets.push(Buffer.concat(pending));
        pending = [];
      }
    }
    if (oldPages > 4096) unsupported();
  }
  if (pending.length > 0 || !startsWith(packets[0], opus ? 'OpusTags' : '\x03vorbis')) unsupported();
  if (!opus && !startsWith(packets[1], '\x05vorbis')) unsupported();

  const empty = opus
    ? Buffer.concat([Buffer.from('OpusTags', 'latin1'), Buffer.alloc(8)])
    : Buffer.concat([Buffer.from('\x03vorbis', 'latin1'), Buffer.alloc(8), Buffer.from([1])]);
  const headers: Buffer[] = [];
  for (const packet of [empty, ...packets.slice(1)]) headers.push(...pagesFor(packet, first.serial, 1 + headers.length));
  await out.write(first.bytes);
  for (const page of headers) await out.write(page);

  const shift = headers.length - oldPages;
  while (at < size) {
    const page = await readPage(source, size, at);
    // A second stream (video, or another song chained after this one) would keep its own comments.
    if (page.serial !== first.serial || page.flags & 2) unsupported();
    at += page.bytes.length;
    if (shift !== 0) {
      page.bytes.writeUInt32LE((page.bytes.readUInt32LE(18) + shift) >>> 0, 18);
      sealPage(page.bytes);
    }
    await out.write(page.bytes);
  }
}
