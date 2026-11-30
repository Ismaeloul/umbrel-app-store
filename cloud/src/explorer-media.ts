import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { ZipFile } from 'yazl';
import type { Readable } from 'node:stream';
import type { ExplorerFs } from './explorer-fs.ts';
import { encodeFilename } from './filename.ts';
import { HttpError } from './http.ts';

const types: Record<string, readonly [string, string]> = {
  avif: ['image', 'image/avif'], bmp: ['image', 'image/bmp'], gif: ['image', 'image/gif'],
  jpg: ['image', 'image/jpeg'], jpeg: ['image', 'image/jpeg'], png: ['image', 'image/png'], webp: ['image', 'image/webp'],
  aac: ['audio', 'audio/aac'], flac: ['audio', 'audio/flac'], m4a: ['audio', 'audio/mp4'], mp3: ['audio', 'audio/mpeg'],
  ogg: ['audio', 'audio/ogg'], opus: ['audio', 'audio/ogg'], wav: ['audio', 'audio/wav'],
  m4v: ['video', 'video/mp4'], mov: ['video', 'video/quicktime'], mp4: ['video', 'video/mp4'], webm: ['video', 'video/webm'],
  pdf: ['pdf', 'application/pdf'],
};
const textTypes = new Set(['txt', 'md', 'csv', 'tsv', 'json', 'log', 'xml', 'yaml', 'yml', 'ini']);

export function previewType(name: string): readonly [string, string] | undefined {
  const extension = extname(name).slice(1).toLowerCase();
  if (Object.hasOwn(types, extension)) return types[extension];
  return textTypes.has(extension) ? ['text', 'text/plain; charset=utf-8'] : undefined;
}

const restricted = "default-src 'none'; script-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";

function rangeOf(header: string, size: number): { start: number; end: number } {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (match && size > 0 && (match[1] || match[2])) {
    const last = Number(match[2]);
    const start = match[1] ? Number(match[1]) : Math.max(0, size - last);
    const end = match[1] && match[2] ? Math.min(size - 1, last) : size - 1;
    if (Number.isSafeInteger(start) && Number.isSafeInteger(last) && start <= end) return { start, end };
  }
  throw new HttpError(416, 'invalid_range', 'El intervalo no está disponible.', { 'Content-Range': 'bytes */' + size });
}

export async function serveFile(fs: ExplorerFs, req: IncomingMessage, res: ServerResponse, parts: string[], preview: boolean): Promise<void> {
  const { handle, stat } = await fs.openFile(parts);
  try {
    const name = parts.at(-1)!;
    const type = previewType(name);
    if (preview && !type) throw new HttpError(415, 'preview_unavailable', 'Este archivo se puede descargar.');
    const size = Number(stat.size);
    if (!Number.isSafeInteger(size)) throw new HttpError(413, 'payload_too_large', 'El archivo es demasiado grande.');
    const range = req.headers.range ? rangeOf(req.headers.range, size) : undefined;
    res.writeHead(range ? 206 : 200, {
      'Content-Type': preview ? type![1] : 'application/octet-stream',
      'Content-Disposition': (preview ? 'inline' : 'attachment') + "; filename*=UTF-8''" + encodeFilename(name),
      'Content-Security-Policy': restricted + (preview && type?.[0] === 'pdf' ? '' : '; sandbox'),
      'X-Content-Type-Options': 'nosniff',
      'Accept-Ranges': 'bytes',
      'Content-Length': range ? range.end - range.start + 1 : size,
      ...(range ? { 'Content-Range': 'bytes ' + range.start + '-' + range.end + '/' + size } : {}),
    });
    if (req.method === 'HEAD' || size === 0) res.end();
    else await pipeline(handle.createReadStream(range), res);
  } finally {
    await handle.close();
  }
}

export interface ZipEntry {
  parts: string[];
  name: string;
  folder: boolean;
  size: number;
  modified: number;
  dev: bigint;
  ino: bigint;
}

/**
 * Every entry of a ZIP gets the same date, the earliest the format can hold, written in the old local-time field
 * only: the real one would say when each file reached this server, and the modern field, in which time zone it is.
 */
export const ZIP_DATE = { mtime: new Date(1980, 0, 1), forceDosTimestamp: true };

export async function serveZip(fs: ExplorerFs, res: ServerResponse, entries: ZipEntry[]): Promise<void> {
  const zip = new ZipFile();
  const output = zip.outputStream as Readable;
  let active: Readable | undefined;
  zip.on('error', error => output.destroy(error));
  res.once('close', () => active?.destroy());
  for (const entry of entries) {
    if (entry.folder) {
      zip.addEmptyDirectory(entry.name + '/', ZIP_DATE);
      continue;
    }
    zip.addReadStreamLazy(entry.name, { ...ZIP_DATE, size: entry.size }, callback => {
      void (async () => {
        const { handle, stat } = await fs.openFile(entry.parts);
        if (res.destroyed || stat.dev !== entry.dev || stat.ino !== entry.ino || Number(stat.size) !== entry.size) {
          await handle.close();
          throw new Error('El archivo cambió mientras se preparaba el ZIP.');
        }
        const stream = handle.createReadStream();
        active = stream;
        stream.once('close', () => { if (active === stream) active = undefined; });
        callback(null, stream);
      })().catch(error => { output.destroy(error); });
    });
  }
  res.writeHead(200, {
    'Content-Type': 'application/zip',
    'Content-Disposition': 'attachment; filename="Cloud.zip"',
    'Content-Security-Policy': restricted + '; sandbox',
    'X-Content-Type-Options': 'nosniff',
  });
  const transfer = pipeline(output, res);
  zip.end();
  await transfer;
}
