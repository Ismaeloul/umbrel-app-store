import { open, rename, unlink, type FileHandle } from 'node:fs/promises';

/** The file is of a kind, or has a layout, that cannot be cleaned safely. It is left exactly as it arrived. */
export class Unsupported extends Error {}

export function unsupported(): never {
  throw new Unsupported();
}

export async function readAt(file: FileHandle, position: number, length: number): Promise<Buffer> {
  if (!Number.isSafeInteger(position) || !Number.isSafeInteger(length) || position < 0 || length < 0) unsupported();
  const buffer = Buffer.allocUnsafe(length);
  let done = 0;
  while (done < length) {
    const { bytesRead } = await file.read(buffer, done, length - done, position + done);
    if (bytesRead === 0) unsupported();
    done += bytesRead;
  }
  return buffer;
}

export async function writeAt(file: FileHandle, position: number, bytes: Uint8Array): Promise<void> {
  let done = 0;
  while (done < bytes.length) {
    const { bytesWritten } = await file.write(bytes, done, bytes.length - done, position + done);
    if (bytesWritten === 0) throw new Error('La escritura no ha avanzado.');
    done += bytesWritten;
  }
}

const BLOCK = 1024 * 1024;

export async function fillAt(file: FileHandle, position: number, length: number, value = 0): Promise<void> {
  const block = Buffer.alloc(Math.min(BLOCK, length), value);
  for (let done = 0; done < length; done += block.length) {
    await writeAt(file, position + done, block.subarray(0, Math.min(block.length, length - done)));
  }
}

/** Appends to the clean copy. */
export class Writer {
  position = 0;
  private readonly file: FileHandle;

  constructor(file: FileHandle) {
    this.file = file;
  }

  async write(bytes: Uint8Array): Promise<void> {
    await writeAt(this.file, this.position, bytes);
    this.position += bytes.length;
  }

  async copy(from: FileHandle, position: number, length: number): Promise<void> {
    if (length < 0) unsupported();
    for (let done = 0; done < length;) {
      const block = await readAt(from, position + done, Math.min(BLOCK, length - done));
      await this.write(block);
      done += block.length;
    }
  }

  /** Overwrites bytes already written, for sizes that are only known at the end. */
  async patch(position: number, bytes: Uint8Array): Promise<void> {
    await writeAt(this.file, position, bytes);
  }
}

/** Builds a clean copy next to the file and puts it in its place only when it is complete. */
export async function rewrite(
  path: string, temp: string, build: (source: FileHandle, size: number, out: Writer) => Promise<void>,
): Promise<void> {
  const source = await open(path, 'r');
  try {
    const target = await open(temp, 'wx', 0o644);
    try {
      try {
        await build(source, (await source.stat()).size, new Writer(target));
        await target.sync();
      } finally {
        await target.close();
      }
    } catch (error) {
      await unlink(temp).catch(() => {});
      throw error;
    }
  } finally {
    await source.close();
  }
  await rename(temp, path);
}

/** Edits the file where it is. Only for changes that keep every byte in its place. */
export async function inPlace(path: string, edit: (file: FileHandle, size: number) => Promise<void>): Promise<void> {
  const file = await open(path, 'r+');
  try {
    await edit(file, (await file.stat()).size);
    await file.sync();
  } finally {
    await file.close();
  }
}

export function startsWith(bytes: Uint8Array, text: string, at = 0): boolean {
  if (bytes.length < at + text.length) return false;
  for (let i = 0; i < text.length; i++) if (bytes[at + i] !== text.charCodeAt(i)) return false;
  return true;
}

/** Orientation (1 to 8) from a TIFF block, the one piece of EXIF a picture needs to be shown upright. */
export function tiffOrientation(tiff: Buffer): number | undefined {
  if (tiff.length < 14) return;
  const little = startsWith(tiff, 'II');
  if (!little && !startsWith(tiff, 'MM')) return;
  const u16 = (at: number) => little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at);
  const u32 = (at: number) => little ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at);
  if (u16(2) !== 42) return;
  const ifd = u32(4);
  if (ifd + 2 > tiff.length) return;
  const count = u16(ifd);
  for (let i = 0; i < count; i++) {
    const entry = ifd + 2 + i * 12;
    if (entry + 12 > tiff.length) return;
    if (u16(entry) === 0x0112) {
      const value = u16(entry + 8);
      return u16(entry + 2) === 3 && value >= 1 && value <= 8 ? value : undefined;
    }
  }
}

/** A TIFF block that says nothing but the orientation. */
export function orientationTiff(orientation: number): Buffer {
  return Buffer.from([
    0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08,
    0x00, 0x01,
    0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, orientation, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00,
  ]);
}
