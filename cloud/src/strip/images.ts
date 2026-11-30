import type { FileHandle } from 'node:fs/promises';
import { orientationTiff, readAt, startsWith, tiffOrientation, unsupported, type Writer } from './io.ts';

const IN_MEMORY_LIMIT = 64 * 1024 * 1024;

/**
 * JPEG. Keeps what decodes the picture (tables, frames, scans), the colour profile and the orientation. Drops EXIF,
 * XMP, IPTC, comments, thumbnails, every other application segment and whatever follows the end of the image.
 */
export function cleanJpeg(data: Buffer): Buffer[] {
  if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) unsupported();
  let orientation = 1;
  let jfif: Buffer | undefined;
  const kept: Buffer[] = [];
  let p = 2;
  for (;;) {
    if (p + 4 > data.length || data[p] !== 0xff) unsupported();
    const marker = data[p + 1];
    if (marker === 0xff) {
      p++;
      continue;
    }
    if (marker === 0xda) break;
    if (marker === 0xd9) unsupported();
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      kept.push(data.subarray(p, p + 2));
      p += 2;
      continue;
    }
    const length = data.readUInt16BE(p + 2);
    if (length < 2 || p + 2 + length > data.length) unsupported();
    const segment = data.subarray(p, p + 2 + length);
    const body = segment.subarray(4);
    if (marker === 0xe0 && startsWith(body, 'JFIF\0') && length >= 16) {
      // The JFIF header may carry a thumbnail after its 16 bytes.
      jfif = Buffer.from(segment.subarray(0, 18));
      jfif.writeUInt16BE(16, 2);
      jfif[16] = 0;
      jfif[17] = 0;
    } else if (marker === 0xe1 && startsWith(body, 'Exif\0\0')) {
      orientation = tiffOrientation(body.subarray(6)) ?? orientation;
    } else if ((marker === 0xe2 && startsWith(body, 'ICC_PROFILE\0')) || (marker === 0xee && startsWith(body, 'Adobe'))) {
      kept.push(segment);
    } else if (!((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe)) {
      kept.push(segment);
    }
    p += 2 + length;
  }

  const out: Buffer[] = [data.subarray(0, 2)];
  if (jfif) out.push(jfif);
  if (orientation !== 1) {
    const tiff = orientationTiff(orientation);
    const header = Buffer.from([0xff, 0xe1, 0, 0, 0x45, 0x78, 0x69, 0x66, 0, 0]);
    header.writeUInt16BE(2 + 6 + tiff.length, 2);
    out.push(header, tiff);
  }
  out.push(...kept);

  // From the first scan on, bytes are copied as they are, except application segments and comments between scans.
  let copyFrom = p;
  for (;;) {
    // `p` is at a scan header.
    if (p + 4 > data.length) unsupported();
    p += 2 + data.readUInt16BE(p + 2);
    for (;;) {
      const i = data.indexOf(0xff, p);
      if (i < 0 || i + 1 >= data.length) unsupported();
      const next = data[i + 1];
      if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) p = i + 2;
      else if (next === 0xff) p = i + 1;
      else {
        p = i;
        break;
      }
    }
    for (;;) {
      if (p + 2 > data.length) unsupported();
      const marker = data[p + 1];
      if (marker === 0xff) {
        p++;
        continue;
      }
      if (marker === 0xd9) {
        out.push(data.subarray(copyFrom, p + 2));
        return out;
      }
      if (marker === 0xda) break;
      if (p + 4 > data.length) unsupported();
      const length = data.readUInt16BE(p + 2);
      if (length < 2 || p + 2 + length > data.length) unsupported();
      if ((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe) {
        out.push(data.subarray(copyFrom, p));
        copyFrom = p + 2 + length;
      }
      p += 2 + length;
    }
  }
}

/** GIF. Drops comments and application blocks other than the animation loop and the colour profile. */
export function cleanGif(data: Buffer): Buffer[] {
  if (data.length < 14 || !(startsWith(data, 'GIF87a') || startsWith(data, 'GIF89a'))) unsupported();
  const table = (packed: number) => packed & 0x80 ? 3 * 2 ** ((packed & 7) + 1) : 0;
  const out: Buffer[] = [];
  let copyFrom = 0;
  let p = 13 + table(data[10]);
  const blocks = () => {
    for (;;) {
      if (p >= data.length) unsupported();
      const size = data[p];
      p += size + 1;
      if (size === 0) return;
    }
  };
  for (;;) {
    if (p >= data.length) unsupported();
    const kind = data[p];
    if (kind === 0x3b) {
      out.push(data.subarray(copyFrom, p + 1));
      return out;
    }
    if (kind === 0x2c) {
      if (p + 10 > data.length) unsupported();
      p += 10 + table(data[p + 9]) + 1;
      blocks();
    } else if (kind === 0x21) {
      if (p + 3 > data.length) unsupported();
      const start = p;
      const label = data[p + 1];
      const application = label === 0xff && data[p + 2] === 11 ? data.subarray(p + 3, p + 14).toString('latin1') : '';
      p += 2;
      blocks();
      const drop = label === 0xfe ||
        (label === 0xff && !['NETSCAPE2.0', 'ANIMEXTS1.0', 'ICCRGBG1012'].includes(application));
      if (drop) {
        out.push(data.subarray(copyFrom, start));
        copyFrom = p;
      }
    } else {
      unsupported();
    }
  }
}

export async function inMemory(source: FileHandle, size: number, out: Writer, clean: (data: Buffer) => Buffer[]): Promise<void> {
  if (size > IN_MEMORY_LIMIT) unsupported();
  for (const piece of clean(await readAt(source, 0, size))) await out.write(piece);
}

const PNG_KEPT = new Set([
  'IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'cHRM', 'gAMA', 'iCCP', 'sBIT', 'sRGB', 'cICP', 'mDCV', 'cLLI',
  'bKGD', 'hIST', 'pHYs', 'sPLT', 'acTL', 'fcTL', 'fdAT',
]);

/** PNG. Keeps the chunks that draw the picture; text, dates, EXIF and private chunks go. */
export async function cleanPng(source: FileHandle, size: number, out: Writer): Promise<void> {
  await out.copy(source, 0, 8);
  let p = 8;
  for (;;) {
    const header = await readAt(source, p, 8);
    const total = header.readUInt32BE(0) + 12;
    const type = header.toString('latin1', 4, 8);
    if (p + total > size) unsupported();
    if (PNG_KEPT.has(type)) await out.copy(source, p, total);
    p += total;
    if (type === 'IEND') return;
  }
}

const WEBP_KEPT = new Set(['VP8 ', 'VP8L', 'VP8X', 'ALPH', 'ANIM', 'ANMF', 'ICCP']);
const WAV_KEPT = new Set(['fmt ', 'fact', 'data', 'PEAK', 'cue ', 'smpl', 'inst']);

/** WebP and WAV share the RIFF container: the chunks that are not picture or sound are left out. */
export async function cleanRiff(source: FileHandle, size: number, out: Writer): Promise<void> {
  const header = await readAt(source, 0, 12);
  const form = header.toString('latin1', 8, 12);
  const kept = form === 'WEBP' ? WEBP_KEPT : form === 'WAVE' ? WAV_KEPT : unsupported();
  const end = header.readUInt32LE(4) + 8;
  if (!startsWith(header, 'RIFF') || end > size) unsupported();
  await out.write(header);
  let orientation = 1;
  let extended = false;
  let flags = 0;
  let flagsAt = 0;
  for (let p = 12; p + 8 <= end;) {
    const chunk = await readAt(source, p, 8);
    const type = chunk.toString('latin1', 0, 4);
    const length = chunk.readUInt32LE(4);
    const total = 8 + length + (length & 1);
    if (p + 8 + length > end) unsupported();
    if (form === 'WEBP' && type === 'VP8X') {
      if (length < 10) unsupported();
      extended = true;
      const body = await readAt(source, p, 8 + length);
      // EXIF and XMP flags off. The EXIF flag comes back below if the orientation has to be kept.
      body[8] &= ~0x0c;
      flags = body[8];
      flagsAt = out.position + 8;
      await out.write(body);
      if (length & 1) await out.write(Buffer.alloc(1));
    } else if (form === 'WEBP' && type === 'EXIF' && length <= 16 * 1024 * 1024) {
      const body = await readAt(source, p + 8, length);
      orientation = tiffOrientation(startsWith(body, 'Exif\0\0') ? body.subarray(6) : body) ?? orientation;
    } else if (kept.has(type)) {
      await out.copy(source, p, Math.min(total, end - p));
      if (p + total > end && (length & 1)) await out.write(Buffer.alloc(1));
    }
    p += total;
  }
  if (extended && orientation !== 1) {
    const tiff = orientationTiff(orientation);
    const chunk = Buffer.alloc(8);
    chunk.write('EXIF', 'latin1');
    chunk.writeUInt32LE(tiff.length, 4);
    await out.write(chunk);
    await out.write(tiff);
    await out.patch(flagsAt, Buffer.from([flags | 0x08]));
  }
  const riffSize = Buffer.alloc(4);
  riffSize.writeUInt32LE(out.position - 8);
  await out.patch(4, riffSize);
}
