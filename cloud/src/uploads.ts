import { randomUUID } from 'node:crypto';
import {
  closeSync, constants, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync,
  statfsSync, unlinkSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { DAY, MINUTE, TUS } from './config.ts';
import { encodeFilename, sanitizeFilename, withCopyNumber } from './filename.ts';
import { acceptBody, badRequest, HttpError, notFound, storageError, uintHeader, unauthorized } from './http.ts';
import { type Device, type StateStore, type Upload, isFsError, syncDirectory } from './state.ts';
import { stripMetadata, type Stripped } from './strip/index.ts';

export const UPLOADS_PATH = '/api/v1/uploads';
export const ID_PATTERN = '[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}';
const uploadRoute = new RegExp('^' + UPLOADS_PATH + '/(' + ID_PATTERN + ')$');
const partialPattern = new RegExp('^(' + ID_PATTERN + ')\\.part$');
const cleanCopyPattern = new RegExp('^(' + ID_PATTERN + ')\\.limpio$');
const COMPLETE_RETENTION = DAY;
const PARTIAL_RETENTION = 7 * DAY;
const UNSTARTED_RETENTION = 60 * MINUTE;
const RESERVATION = 60 * MINUTE;
const METADATA_LIMIT = 1024;
const EMPTY_PER_DAY = 100;
const COMPLETED_PER_DEVICE = 200;
const RECEIPTS_LIMIT = 5_000;
const FLOOR_BYTES = 5n * 1024n ** 3n;
const PATCH_LIMIT = 8 * 1024 * 1024;
const PATCH_IDLE_TIMEOUT = 90_000;
const OPEN_LIMIT = 8;
const CREATION_LIMIT = 60;
const JOBS_PER_UPLOAD = 4;
const SINGLE_HEADERS = [
  'tus-resumable', 'upload-length', 'upload-defer-length', 'upload-metadata',
  'upload-offset', 'content-type', 'content-encoding', 'transfer-encoding',
];

function patchTooLarge(): HttpError {
  return new HttpError(413, 'payload_too_large', 'Cada trozo puede tener hasta 8 MiB.');
}

function parseMetadata(raw: string | string[] | undefined): string {
  if (typeof raw !== 'string') throw badRequest('Upload-Metadata debe incluir filename.');
  if (Buffer.byteLength(raw) > METADATA_LIMIT) throw badRequest('Upload-Metadata admite 1 KiB como máximo.');
  const values = new Map<string, Buffer>();
  for (const entry of raw.split(',')) {
    const match = /^([!-+\x2d-~]+)(?: ([A-Za-z0-9+/]*={0,2}))?$/.exec(entry.trim());
    if (!match || values.has(match[1])) throw badRequest('Upload-Metadata no es válido.');
    const value = match[2] ?? '';
    const bytes = Buffer.from(value, 'base64');
    const canonical = bytes.toString('base64');
    if (value !== canonical && value !== canonical.replace(/=+$/, '')) {
      throw badRequest('Upload-Metadata debe contener valores Base64 válidos.');
    }
    values.set(match[1], bytes);
  }
  const filename = values.get('filename');
  if (!filename) throw badRequest('Upload-Metadata debe incluir filename.');
  try {
    return sanitizeFilename(new TextDecoder('utf-8', { fatal: true }).decode(filename));
  } catch {
    throw badRequest('El nombre del archivo debe estar en UTF-8.');
  }
}

/** Space that uploads leave free on a disk of the given size: max(5 GiB, 5 %). */
export function freeFloor(totalBytes: bigint): bigint {
  const share = totalBytes / 20n;
  return share > FLOOR_BYTES ? share : FLOOR_BYTES;
}

function removeFile(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if (!isFsError(error, 'ENOENT')) throw error;
  }
}

function fileStat(path: string) {
  return lstatSync(path, { bigint: true });
}

export class Uploads {
  private readonly filesDir: string;
  private readonly partialDir: string;
  private readonly store: StateStore;
  private readonly now: () => number;
  private readonly diskBytes: () => bigint;
  private readonly floorBytes: () => bigint;
  private readonly locks = new Map<string, { tail: Promise<void>; pending: number }>();
  private readonly creations = new Map<string, { startsAt: number; count: number }>();
  private readonly browserReservations = new Set<{ remaining: bigint }>();

  constructor(filesDir: string, store: StateStore, now: () => number, diskBytes?: () => bigint, floorBytes?: () => bigint) {
    this.filesDir = filesDir;
    this.partialDir = join(filesDir, '.subiendo');
    this.store = store;
    this.now = now;
    mkdirSync(this.partialDir, { recursive: true, mode: 0o700 });
    if (!lstatSync(this.partialDir).isDirectory()) throw new Error('.subiendo debe ser un directorio real.');
    this.diskBytes = diskBytes ?? (() => {
      const { bavail, bsize } = statfsSync(filesDir, { bigint: true });
      return bavail * bsize;
    });
    // An injected disk has no floor unless one is injected with it.
    this.floorBytes = floorBytes ?? (diskBytes ? () => 0n : () => {
      const { blocks, bsize } = statfsSync(filesDir, { bigint: true });
      return freeFloor(blocks * bsize);
    });
  }

  /** Bytes a new upload may reserve: what is free, minus the floor that stays free and what is already promised. */
  private fits(length: number, reserved: bigint): boolean {
    return BigInt(length) + reserved + this.floorBytes() <= this.diskBytes();
  }

  /** Whether the metadata of what arrives is removed before it is published. */
  get stripsMetadata(): boolean {
    return this.store.current.stripMetadata !== false;
  }

  /** Notes a file that came through the browser, so that the explorer can tell whether it was cleaned. */
  record(name: string, file: { dev: bigint; ino: bigint; size: bigint }, metadata: Stripped): void {
    this.store.update(state => {
      state.receipts.unshift({
        id: randomUUID(), name, size: Number(file.size), deviceName: 'Navegador', receivedAt: this.now(),
        identity: { dev: String(file.dev), ino: String(file.ino) }, metadata,
      });
      state.receipts.length = Math.min(state.receipts.length, RECEIPTS_LIMIT);
    });
  }

  freeBytes(): number {
    return Number(this.diskBytes());
  }

  reserveBrowser(length: number) {
    const reservation = { remaining: BigInt(length) };
    if (length > 0 && !this.fits(length, this.reservedBytes())) throw storageError();
    this.browserReservations.add(reservation);
    return {
      written: (bytes: number) => { reservation.remaining -= BigInt(bytes); },
      release: () => { this.browserReservations.delete(reservation); },
    };
  }

  /** An upload keeps its space while it is being written or has received bytes within the last hour. */
  private reserves(upload: Upload): boolean {
    return upload.completedAt === undefined &&
      (this.locks.has(upload.id) || this.now() - upload.activityAt < RESERVATION);
  }

  /** Space promised to browser uploads and to the phone uploads that still hold a reservation. */
  private reservedBytes(except?: string): bigint {
    let total = 0n;
    for (const { remaining } of this.browserReservations) total += remaining;
    for (const upload of Object.values(this.store.current.uploads)) {
      if (upload.id !== except && this.reserves(upload)) total += BigInt(upload.length - upload.offset);
    }
    return total;
  }

  private partialPath(id: string): string {
    return join(this.partialDir, id + '.part');
  }

  private async locked<T>(id: string, task: () => T | Promise<T>): Promise<T> {
    const previous = this.locks.get(id);
    if (previous && previous.pending >= JOBS_PER_UPLOAD) {
      throw new HttpError(429, 'rate_limited', 'Hay demasiadas peticiones pendientes para esta subida.', { 'Retry-After': '1' });
    }
    const current = (previous?.tail ?? Promise.resolve()).then(task);
    const tail = current.then(() => {}, () => {});
    this.locks.set(id, { tail, pending: (previous?.pending ?? 0) + 1 });
    try {
      return await current;
    } finally {
      const lock = this.locks.get(id)!;
      if (--lock.pending === 0) this.locks.delete(id);
    }
  }

  private expired(upload: Upload): boolean {
    if (upload.completedAt !== undefined) return this.now() - upload.completedAt >= COMPLETE_RETENTION;
    // A reservation that has received nothing lasts an hour, counted from its creation.
    const retention = upload.offset === 0 && upload.length > 0 ? UNSTARTED_RETENTION : PARTIAL_RETENTION;
    return this.now() - upload.activityAt >= retention;
  }

  sweep(): void {
    const now = this.now();
    for (const [deviceId, window] of this.creations) {
      if (now - window.startsAt >= MINUTE) this.creations.delete(deviceId);
    }
    for (const upload of Object.values(this.store.current.uploads)) {
      if (this.locks.has(upload.id)) continue;
      if (upload.completedAt === undefined && upload.offset === upload.length) {
        this.finish(upload);
      } else if (this.expired(upload)) {
        this.forget(upload.id);
      } else if (upload.completedAt !== undefined) {
        removeFile(this.partialPath(upload.id));
      }
    }
    for (const name of readdirSync(this.partialDir)) {
      const id = partialPattern.exec(name)?.[1];
      if (id && !this.store.current.uploads[id]) removeFile(join(this.partialDir, name));
      // A clean copy that was never put in place: the removal of metadata was interrupted.
      const copyOf = cleanCopyPattern.exec(name)?.[1];
      if (copyOf && !this.locks.has(copyOf)) removeFile(join(this.partialDir, name));
    }
  }

  private forget(id: string): void {
    this.store.update(state => { delete state.uploads[id]; });
    removeFile(this.partialPath(id));
  }

  /** Revoking a device drops its uploads. One that is fully received is left for the sweep to publish. */
  forgetDevice(deviceId: string): void {
    const ids = Object.values(this.store.current.uploads)
      .filter(upload => upload.deviceId === deviceId && (upload.completedAt !== undefined || upload.offset < upload.length))
      .map(upload => upload.id);
    if (ids.length === 0) return;
    this.store.update(state => { for (const id of ids) delete state.uploads[id]; });
    for (const id of ids) {
      try {
        removeFile(this.partialPath(id));
      } catch {
        // A partial that is being written stays until the next sweep, which removes files without state.
      }
    }
  }

  private ownedUpload(id: string, device: Device): Upload {
    const upload = this.store.current.uploads[id];
    if (!upload || upload.deviceId !== device.id) throw notFound();
    if (upload.completedAt === undefined && upload.offset === upload.length) return this.finish(upload);
    if (this.expired(upload)) {
      this.forget(id);
      throw notFound();
    }
    return upload;
  }

  private create(req: IncomingMessage, res: ServerResponse, device: Device): void {
    if (Number(req.headers['content-length']) > 0 || req.headers['transfer-encoding']) {
      throw badRequest('La creación de una subida no admite un cuerpo.');
    }
    if (req.headers['upload-defer-length'] !== undefined) {
      throw badRequest('Indica Upload-Length al crear la subida.');
    }
    const length = uintHeader(req.headers['upload-length'], 'Upload-Length');
    const name = parseMetadata(req.headers['upload-metadata']);
    const now = this.now();
    const previousWindow = this.creations.get(device.id);
    const window = previousWindow && now - previousWindow.startsAt < MINUTE
      ? previousWindow
      : { startsAt: now, count: 0 };
    if (window.count >= CREATION_LIMIT) {
      const retryAfter = Math.ceil((window.startsAt + MINUTE - now) / 1000);
      throw new HttpError(429, 'rate_limited', 'Has creado demasiadas subidas. Espera un momento.', {
        'Retry-After': String(retryAfter),
      });
    }
    const reserved = this.reservedBytes();
    let openCount = 0;
    for (const upload of Object.values(this.store.current.uploads)) {
      if (upload.completedAt !== undefined || this.expired(upload) && !this.locks.has(upload.id)) continue;
      if (upload.deviceId === device.id) openCount++;
    }
    if (length > 0 && openCount >= OPEN_LIMIT) {
      throw new HttpError(429, 'rate_limited', 'El dispositivo tiene ocho subidas abiertas. Completa o cancela una.');
    }
    if (length > 0 && !this.fits(length, reserved)) throw storageError();
    const emptyWindow = device.emptyUploads && now - device.emptyUploads.startsAt < DAY && now >= device.emptyUploads.startsAt
      ? device.emptyUploads
      : { startsAt: now, count: 0 };
    if (length === 0 && emptyWindow.count >= EMPTY_PER_DAY) {
      const retryAfter = Math.ceil((emptyWindow.startsAt + DAY - now) / 1000);
      throw new HttpError(429, 'rate_limited', 'Has enviado demasiados archivos vacíos hoy.', {
        'Retry-After': String(retryAfter),
      });
    }
    const id = randomUUID();
    const partial = this.partialPath(id);
    const fd = openSync(partial, 'wx', 0o644);
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    syncDirectory(this.partialDir);
    const upload: Upload = {
      id, deviceId: device.id, deviceName: device.name, name, length, offset: 0, activityAt: this.now(),
    };
    this.store.update(state => {
      state.uploads[id] = upload;
      if (length === 0) {
        const owner = state.devices.find(entry => entry.id === device.id);
        if (owner) owner.emptyUploads = { startsAt: emptyWindow.startsAt, count: emptyWindow.count + 1 };
      }
    });
    window.count++;
    this.creations.set(device.id, window);
    // tus requires an empty upload to complete in its creation request.
    if (length === 0) this.setFinalHeader(res, this.finish(upload));
    res.writeHead(201, { Location: UPLOADS_PATH + '/' + id }).end();
  }

  private finish(upload: Upload): Upload {
    const partial = this.partialPath(upload.id);
    const source = fileStat(partial);
    // Removing metadata changes the size, so from then on the state no longer says what it must be.
    if (!source.isFile() || (upload.strip === undefined && source.size !== BigInt(upload.length))) {
      throw new Error('El tamaño del archivo parcial no coincide con el estado.');
    }
    let copy = 1;
    let name = upload.pendingName ?? upload.name;
    for (;;) {
      const destination = join(this.filesDir, name);
      const pending = this.store.current.uploads[upload.id].pendingName;
      let existing;
      try {
        existing = fileStat(destination);
      } catch (error) {
        if (!isFsError(error, 'ENOENT')) throw error;
      }
      if (existing) {
        if (name === pending && existing.isFile() && existing.dev === source.dev && existing.ino === source.ino) break;
        name = withCopyNumber(upload.name, ++copy);
        continue;
      }
      if (pending !== name) this.store.update(state => { state.uploads[upload.id].pendingName = name; });
      try {
        // A link publishes the completed inode atomically and fails if the name exists.
        linkSync(partial, destination);
        break;
      } catch (error) {
        if (!isFsError(error, 'EEXIST')) throw error;
      }
    }
    syncDirectory(this.filesDir);
    const completedAt = this.now();
    const completed = this.store.update(state => {
      const entry = state.uploads[upload.id];
      delete entry.pendingName;
      entry.finalName = name;
      entry.completedAt = completedAt;
      state.receipts.unshift({
        id: entry.id, name, size: Number(source.size), deviceName: entry.deviceName, receivedAt: completedAt,
        identity: { dev: String(source.dev), ino: String(source.ino) },
        // An interrupted removal counts as not done.
        ...(entry.strip ? { metadata: entry.strip === 'clean' ? 'clean' as const : 'kept' as const } : {}),
      });
      state.receipts.length = Math.min(state.receipts.length, RECEIPTS_LIMIT);
      // Keep only the newest confirmations of this device, so they cannot pile up in the state for 24 hours.
      const confirmed = Object.values(state.uploads)
        .filter(other => other.deviceId === entry.deviceId && other.completedAt !== undefined)
        .sort((left, right) => right.completedAt! - left.completedAt!);
      for (const old of confirmed.slice(COMPLETED_PER_DEVICE)) {
        if (old.id !== entry.id) delete state.uploads[old.id];
      }
      return entry;
    });
    removeFile(partial);
    return completed;
  }

  private setFinalHeader(res: ServerResponse, upload: Upload): void {
    if (upload.finalName !== undefined) res.setHeader('Cloud-Final-Name', encodeFilename(upload.finalName));
  }

  private async patch(req: IncomingMessage, res: ServerResponse, upload: Upload): Promise<void> {
    const offset = uintHeader(req.headers['upload-offset'], 'Upload-Offset');
    if (offset !== upload.offset) throw new HttpError(409, 'offset_mismatch', 'El desplazamiento no coincide.');
    if (req.headers['content-type']?.toLowerCase() !== 'application/offset+octet-stream') {
      throw new HttpError(415, 'unsupported_media_type', 'Usa application/offset+octet-stream.');
    }
    if (req.headers['content-encoding'] && req.headers['content-encoding'].toLowerCase() !== 'identity') {
      throw new HttpError(415, 'unsupported_media_type', 'El trozo debe enviarse sin codificación adicional.');
    }
    const declared = Number(req.headers['content-length']);
    if (declared > PATCH_LIMIT) throw patchTooLarge();
    const remaining = upload.length - offset;
    if (declared > remaining) throw badRequest('El trozo excede Upload-Length.');
    if (upload.completedAt !== undefined) {
      if (req.headers['transfer-encoding']) throw badRequest('La subida ya está completa.');
      this.setFinalHeader(res, upload);
      res.writeHead(204, { 'Upload-Offset': offset }).end();
      return;
    }
    // An upload idle for over an hour gave up its reservation: it resumes only if its remainder still fits.
    if (declared !== 0 && this.now() - upload.activityAt >= RESERVATION && !this.fits(remaining, this.reservedBytes(upload.id))) {
      throw storageError();
    }
    const file = await open(this.partialPath(upload.id), constants.O_RDWR | (constants.O_NOFOLLOW ?? 0));
    let position = offset;
    let requestFailed = false;
    const idle = setTimeout(() => req.destroy(), PATCH_IDLE_TIMEOUT).unref();
    try {
      const stats = await file.stat();
      if (!stats.isFile() || stats.size < offset) throw new Error('Faltan bytes en el archivo parcial.');
      if (stats.size > offset) await file.truncate(offset);
      try {
        acceptBody(req, res);
        for await (const chunk of req.iterator({ destroyOnReturn: false })) {
          idle.refresh();
          const bytes = chunk as Buffer;
          if (bytes.length > PATCH_LIMIT - (position - offset)) throw patchTooLarge();
          if (bytes.length > upload.length - position) throw badRequest('El trozo excede Upload-Length.');
          let written = 0;
          while (written < bytes.length) {
            const { bytesWritten } = await file.write(bytes, written, bytes.length - written, position);
            if (bytesWritten === 0) throw new Error('La escritura no ha avanzado.');
            written += bytesWritten;
            position += bytesWritten;
          }
        }
      } catch (error) {
        if (!req.aborted || !isFsError(error, 'ECONNRESET', 'ABORT_ERR', 'ERR_STREAM_PREMATURE_CLOSE')) {
          await file.truncate(offset);
          throw error;
        }
        requestFailed = true;
      }
      await file.sync();
    } finally {
      clearTimeout(idle);
      await file.close();
    }
    const next = this.store.update(state => {
      if (!state.devices.some(device => device.id === upload.deviceId)) throw unauthorized();
      const entry = state.uploads[upload.id];
      // A PATCH that brings no bytes does not renew the reservation.
      if (position > entry.offset) entry.activityAt = this.now();
      entry.offset = position;
      return entry;
    });
    let ready = next;
    if (position === upload.length && upload.length > 0 && this.stripsMetadata) {
      // The file is complete and still out of sight in `.subiendo`: it is cleaned before it gets its name.
      this.store.update(state => { state.uploads[upload.id].strip = 'pending'; });
      const stripped = await stripMetadata(this.partialPath(upload.id), upload.name, join(this.partialDir, upload.id + '.limpio'));
      ready = this.store.update(state => {
        const entry = state.uploads[upload.id];
        entry.strip = stripped;
        return entry;
      });
    }
    const result = position === upload.length ? this.finish(ready) : next;
    if (!requestFailed && !res.destroyed) {
      this.setFinalHeader(res, result);
      res.writeHead(204, { 'Upload-Offset': position }).end();
    }
  }

  async handle(req: IncomingMessage, res: ServerResponse, path: string, device: Device): Promise<void> {
    const id = uploadRoute.exec(path)?.[1];
    if (path !== UPLOADS_PATH && !id) throw notFound();
    if (id && this.store.current.uploads[id]?.deviceId !== device.id) throw notFound();
    if (SINGLE_HEADERS.some(name => (req.headersDistinct[name]?.length ?? 0) > 1)) {
      throw badRequest('La petición contiene cabeceras de subida duplicadas.');
    }
    if (req.headers['transfer-encoding'] && req.headers['transfer-encoding'].toLowerCase() !== 'chunked') {
      throw badRequest('La codificación de transferencia no se admite.');
    }
    if (req.method === 'OPTIONS') {
      if (id) await this.locked(id, () => this.ownedUpload(id, device));
      res.writeHead(204, { 'Tus-Version': TUS, 'Tus-Extension': 'creation,termination' }).end();
      return;
    }
    if (req.headers['tus-resumable'] !== TUS) {
      throw new HttpError(412, 'unsupported_version', 'Usa Tus-Resumable: ' + TUS, { 'Tus-Version': TUS });
    }
    if (path === UPLOADS_PATH && req.method === 'POST') {
      this.create(req, res, device);
      return;
    }
    if (!id) throw notFound();
    await this.locked(id, async () => {
      if (res.destroyed) return;
      if (!this.store.current.devices.some(entry => entry.id === device.id)) throw unauthorized();
      const upload = this.ownedUpload(id, device);
      switch (req.method) {
        case 'HEAD':
          // Asking renews nothing: only received bytes count as activity, for the reservation and for the expiry.
          this.setFinalHeader(res, upload);
          res.writeHead(200, {
            'Upload-Offset': upload.offset, 'Upload-Length': upload.length,
            'Upload-Metadata': 'filename ' + Buffer.from(upload.name).toString('base64'),
          }).end();
          break;
        case 'PATCH':
          await this.patch(req, res, upload);
          break;
        case 'DELETE':
          this.forget(id);
          res.writeHead(204).end();
          break;
        default:
          throw notFound();
      }
    });
  }
}
