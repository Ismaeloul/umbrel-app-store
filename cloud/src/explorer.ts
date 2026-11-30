import { randomUUID } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { link, lstat, mkdir, open, readdir, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { DAY } from './config.ts';
import { ExplorerFs, fileStats, newName, PARTIALS, pathParts, TRASH, visibleName } from './explorer-fs.ts';
import { previewType, serveFile, serveZip, type ZipEntry } from './explorer-media.ts';
import { withCopyNumber } from './filename.ts';
import { acceptBody, badRequest, checkSameOrigin, HttpError, json, notFound, readJson, uintHeader } from './http.ts';
import { isFsError, type StateStore } from './state.ts';
import { stripMetadata, type Stripped } from './strip/index.ts';
import { ID_PATTERN, type Uploads } from './uploads.ts';

export const FILES_API = '/panel/api/files/';
const TRASH_RETENTION = 30 * DAY;
// Mover y borrar aceptan hasta 256 rutas: con nombres largos no caben en los 16 KiB del resto del panel.
const SELECTION_BODY_LIMIT = 128 * 1024;
const uuid = new RegExp('^' + ID_PATTERN + '$');
// The second name is the clean copy of an upload whose metadata was being removed when the server stopped.
const webPart = new RegExp('^web-' + ID_PATTERN + '\\.part(?:\\.limpio)?$');
const sortNames = new Intl.Collator('es', { numeric: true, sensitivity: 'base' });

// Para buscar: sin mayúsculas ni tildes («cadiz» encuentra «Cádiz»), pero la ñ sigue siendo una letra distinta.
export function searchKey(value: string): string {
  return value.normalize('NFD').replace(/(?<![nN])\u0303|[\u0300-\u0302\u0304-\u036f]/g, '').normalize('NFC').toLocaleLowerCase('es');
}

function queryValue(query: URLSearchParams, key: string, fallback: string): string {
  if (query.getAll(key).length > 1) throw badRequest('Hay parámetros repetidos.');
  return query.get(key) ?? fallback;
}

function selectedPaths(values: unknown): string[][] {
  if (!Array.isArray(values) || !values.length || values.length > 256) throw badRequest('Selecciona archivos o carpetas.');
  const parts = values.map(value => pathParts(value));
  if (parts.some(path => !path.length)) throw badRequest('No se puede seleccionar Home/Cloud.');
  const sorted = parts.sort((left, right) => left.length - right.length);
  const selected: string[][] = [];
  for (const path of sorted) {
    if (!selected.some(ancestor => isWithin(path, ancestor))) selected.push(path);
  }
  return selected;
}

function isWithin(path: string[], ancestor: string[]): boolean {
  return ancestor.length <= path.length && ancestor.every((part, index) =>
    process.platform === 'win32' ? part.toLowerCase() === path[index].toLowerCase() : part === path[index]);
}

async function existing(path: string): Promise<BigIntStats | undefined> {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if (!isFsError(error, 'ENOENT')) throw error;
  }
}

function sameFile(left: BigIntStats | undefined, right: BigIntStats): boolean {
  return left?.dev === right.dev && left.ino === right.ino;
}

async function place(directory: string, name: string, create: (path: string) => Promise<void>): Promise<string> {
  for (let copy = 1; ; copy++) {
    const candidate = withCopyNumber(name, copy);
    try {
      await create(join(directory, candidate));
      return candidate;
    } catch (error) {
      if (!isFsError(error, 'EEXIST')) throw error;
    }
  }
}

async function moveEntry(source: string, stat: BigIntStats, target: string): Promise<void> {
  if (stat.isFile()) {
    await link(source, target);
    let linked: BigIntStats | undefined;
    try {
      linked = await existing(target);
      if (!sameFile(linked, stat) || !sameFile(await existing(source), stat)) throw notFound();
      await unlink(source);
    } catch (error) {
      if (linked && sameFile(await existing(target), linked)) await unlink(target);
      throw error;
    }
    return;
  }
  if (process.platform === 'win32') {
    // Windows rename refuses to replace a directory. Normalize that collision for the suffix loop.
    try {
      await rename(source, target);
    } catch (error) {
      if (isFsError(error, 'EPERM', 'EISDIR', 'ENOTEMPTY', 'EEXIST') && await existing(target)) {
        throw Object.assign(new Error('El destino ya existe.'), { code: 'EEXIST' });
      }
      throw error;
    }
    return;
  }
  // POSIX permits replacing an empty directory. Reserve our own empty slot exclusively first.
  await mkdir(target);
  const slot = await fileStats(target);
  try {
    if (!sameFile(await existing(target), slot)) throw notFound();
    await rename(source, target);
  } catch (error) {
    if (sameFile(await existing(target), slot)) await rmdir(target).catch(() => {});
    throw error;
  }
}

interface Item {
  name: string;
  path: string;
  kind: 'folder' | 'file' | 'link';
  size: number | null;
  modified: number;
  deviceName?: string;
  /** Whether the metadata of a file a phone sent was removed. */
  metadata?: 'clean' | 'kept';
  preview?: string;
}

interface Removed {
  id: string;
  original: string;
  deletedAt: number;
  name: string;
  kind: 'folder' | 'file';
  size: number | null;
  /** A bucket without its record or its content, left by an interrupted deletion. It can only be emptied. */
  damaged?: true;
}

export class Explorer {
  private readonly fs: ExplorerFs;
  private readonly state: StateStore;
  private readonly uploads: Uploads;
  private readonly now: () => number;
  private tail: Promise<void> = Promise.resolve();

  constructor(filesDir: string, state: StateStore, uploads: Uploads, now: () => number) {
    this.fs = new ExplorerFs(filesDir);
    this.state = state;
    this.uploads = uploads;
    this.now = now;
  }

  private serial<T>(run: () => Promise<T>): Promise<T> {
    const next = this.tail.then(run);
    this.tail = next.then(() => {}, () => {});
    return next;
  }

  async cleanupWebPartials(): Promise<void> {
    await this.fs.inDirectory([PARTIALS], async dir => {
      for (const name of await readdir(dir)) {
        if (webPart.test(name) && (await existing(join(dir, name)))?.isFile()) await unlink(join(dir, name));
      }
    });
  }

  private async children(parts: string[]): Promise<{ name: string; stat: BigIntStats }[]> {
    return this.fs.inDirectory(parts, async dir => {
      const result = [];
      for (const name of await readdir(dir)) {
        if (!visibleName(name)) continue;
        const stat = await existing(join(dir, name));
        if (stat && (stat.isFile() || stat.isDirectory() || stat.isSymbolicLink())) result.push({ name, stat });
      }
      return result;
    });
  }

  private async *walk(parts: string[], recursive: boolean, stop: () => boolean): AsyncGenerator<{ parts: string[]; stat: BigIntStats }> {
    for (const { name, stat } of await this.children(parts)) {
      if (stop()) return;
      const next = [...parts, name];
      yield { parts: next, stat };
      if (recursive && stat.isDirectory()) yield* this.walk(next, true, stop);
    }
  }

  private async list(res: ServerResponse, query: URLSearchParams): Promise<void> {
    const parts = pathParts(queryValue(query, 'path', ''));
    const search = searchKey(queryValue(query, 'q', '').trim());
    const order = queryValue(query, 'sort', 'name');
    const direction = queryValue(query, 'direction', 'asc');
    if (!['name', 'date', 'size'].includes(order) || !['asc', 'desc'].includes(direction)) throw badRequest('Orden no válido.');
    const devices = new Map(this.state.current.receipts.map(receipt =>
      [receipt.identity.dev + ':' + receipt.identity.ino + ':' + receipt.size, receipt]));
    const entries: Item[] = [];
    for await (const item of this.walk(parts, Boolean(search), () => res.destroyed)) {
      const name = item.parts.at(-1)!;
      if (search && !searchKey(name).includes(search)) continue;
      const file = item.stat.isFile();
      const receipt = file ? devices.get(item.stat.dev + ':' + item.stat.ino + ':' + item.stat.size) : undefined;
      entries.push({
        name, path: item.parts.join('/'),
        kind: item.stat.isDirectory() ? 'folder' : file ? 'file' : 'link',
        size: file ? Number(item.stat.size) : null,
        modified: Number(item.stat.mtimeMs),
        deviceName: receipt?.deviceName,
        metadata: receipt?.metadata,
        preview: file ? previewType(name)?.[0] : undefined,
      });
    }
    entries.sort((left, right) => {
      if ((left.kind === 'folder') !== (right.kind === 'folder')) return left.kind === 'folder' ? -1 : 1;
      const result = order === 'date' ? left.modified - right.modified :
        order === 'size' ? (left.size ?? 0) - (right.size ?? 0) : sortNames.compare(left.name, right.name);
      return result * (direction === 'asc' ? 1 : -1) || sortNames.compare(left.path, right.path);
    });
    if (!res.destroyed) json(res, 200, { entries, freeBytes: this.uploads.freeBytes() });
  }

  private async transfer(sources: string[][], destination: string[]): Promise<string[]> {
    for (const source of sources) {
      if (isWithin(destination, source)) throw badRequest('Una carpeta no puede moverse dentro de sí misma.');
      await this.fs.withEntry(source, async () => {});
    }
    return this.fs.inDirectory(destination, async target => {
      const names: string[] = [];
      for (const source of sources) {
        const original = source.at(-1)!;
        if (destination.length === source.length - 1 && isWithin(source, destination)) {
          names.push(original);
          continue;
        }
        names.push(await this.fs.withEntry(source, (path, stat) =>
          place(target, original, candidate => moveEntry(path, stat, candidate))));
      }
      return names;
    });
  }

  private async rename(parts: string[], name: string): Promise<string> {
    return this.fs.withEntry(parts, async (path, stat, parent) => {
      const current = parts.at(-1)!;
      if (current === name) return name;
      // Only the case changes: where the file system ignores case, the new name is this same entry and not a collision.
      if (current.toLowerCase() === name.toLowerCase() && sameFile(await existing(join(parent, name)), stat)) {
        await rename(path, join(parent, name));
        return name;
      }
      return place(parent, name, candidate => moveEntry(path, stat, candidate));
    });
  }

  private async trash(sources: string[][]): Promise<void> {
    for (const source of sources) await this.fs.withEntry(source, async () => {});
    await this.fs.inDirectory([TRASH], async directory => {
      for (const source of sources) {
        const id = randomUUID();
        await mkdir(join(directory, id), { mode: 0o700 });
        try {
          await this.fs.inDirectory([TRASH, id], async bucket => {
            await writeFile(join(bucket, 'item.json'), JSON.stringify({ original: source.join('/'), deletedAt: this.now() }), {
              flag: 'wx', mode: 0o600,
            });
            await this.fs.withEntry(source, async path => { await rename(path, join(bucket, 'entry')); });
          });
        } catch (error) {
          await this.fs.removeInternal([TRASH, id]);
          throw error;
        }
      }
    }, true);
  }

  private async readTrash(id: string): Promise<Removed> {
    if (!uuid.test(id)) throw badRequest('Elemento de papelera no válido.');
    const { handle, stat } = await this.fs.openFile([TRASH, id, 'item.json']);
    let record: { original?: unknown; deletedAt?: unknown };
    try {
      if (stat.size > 16_384n) throw badRequest('Registro de papelera no válido.');
      const parsed = JSON.parse(await handle.readFile({ encoding: 'utf8' }));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw badRequest('Registro de papelera no válido.');
      record = parsed;
    } finally {
      await handle.close();
    }
    const original = pathParts(record.original);
    if (!original.length || typeof record.deletedAt !== 'number' || !Number.isSafeInteger(record.deletedAt)) {
      throw badRequest('Registro de papelera no válido.');
    }
    const deletedAt = record.deletedAt;
    return this.fs.withEntry([TRASH, id, 'entry'], async (_path, info) => ({
      id, original: original.join('/'), deletedAt, name: original.at(-1)!,
      kind: info.isDirectory() ? 'folder' : 'file', size: info.isDirectory() ? null : Number(info.size),
    }));
  }

  private async trashEntries(): Promise<Removed[]> {
    let ids: string[];
    try {
      ids = await this.fs.inDirectory([TRASH], dir => readdir(dir));
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return [];
      throw error;
    }
    const entries: Removed[] = [];
    for (const id of ids.filter(name => uuid.test(name))) {
      try {
        entries.push(await this.readTrash(id));
      } catch (error) {
        if (!(error instanceof HttpError && [400, 404].includes(error.status)) && !(error instanceof SyntaxError)) throw error;
        const bucket = await this.fs.inDirectory([TRASH], dir => existing(join(dir, id)));
        if (bucket) {
          entries.push({
            id, original: '', deletedAt: Math.floor(Number(bucket.mtimeMs)), name: 'Elemento dañado', kind: 'file', size: null,
            damaged: true,
          });
        }
      }
    }
    return entries.sort((a, b) => b.deletedAt - a.deletedAt);
  }

  private async restore(ids: unknown): Promise<string[]> {
    if (!Array.isArray(ids) || !ids.length || ids.length > 256 || ids.some(id => typeof id !== 'string' || !uuid.test(id))) {
      throw badRequest('Selecciona elementos de la papelera.');
    }
    const entries = await Promise.all([...new Set<string>(ids)].map(id => this.readTrash(id)));
    const names: string[] = [];
    for (const entry of entries.sort((a, b) => a.original.split('/').length - b.original.split('/').length)) {
      const parent = pathParts(entry.original).slice(0, -1);
      names.push(await this.fs.inDirectory(parent, directory =>
        this.fs.withEntry([TRASH, entry.id, 'entry'], (path, stat) =>
          place(directory, entry.name, target => moveEntry(path, stat, target))), true));
      await this.fs.removeInternal([TRASH, entry.id]);
    }
    return names;
  }

  async purge(all = false): Promise<void> {
    await this.serial(async () => {
      for (const record of await this.trashEntries()) {
        if (all || this.now() - record.deletedAt >= TRASH_RETENTION) await this.fs.removeInternal([TRASH, record.id]);
      }
    });
  }

  private async upload(req: IncomingMessage, res: ServerResponse, query: URLSearchParams): Promise<void> {
    const parts = pathParts(queryValue(query, 'path', ''));
    const name = newName(queryValue(query, 'name', ''));
    const length = uintHeader(req.headers['content-length'], 'Content-Length');
    await this.fs.inDirectory(parts, async () => {});
    const reservation = this.uploads.reserveBrowser(length);
    try {
      await this.fs.inDirectory([PARTIALS], async dir => {
        const temp = join(dir, 'web-' + randomUUID() + '.part');
        const handle = await open(temp, 'wx', 0o644);
        const idle = setTimeout(() => req.destroy(), 90_000).unref();
        try {
          let received = 0;
          let written: BigIntStats;
          try {
            acceptBody(req, res);
            for await (const chunk of req.iterator({ destroyOnReturn: false })) {
              idle.refresh();
              received += chunk.length;
              if (received > length) throw badRequest('El archivo supera la longitud indicada.');
              await handle.writeFile(chunk);
              reservation.written(chunk.length);
            }
            if (received !== length || !req.complete) throw badRequest('El archivo está incompleto.');
            await handle.sync();
            written = await handle.stat({ bigint: true });
          } finally {
            clearTimeout(idle);
            await handle.close();
          }
          // Like what the phones send: cleaned while it is still out of sight, before it gets its name.
          let stripped: Stripped | undefined;
          if (length > 0 && this.uploads.stripsMetadata) {
            stripped = await stripMetadata(temp, name, temp + '.limpio');
            written = await lstat(temp, { bigint: true });
          }
          const final = await this.serial(() => this.fs.inDirectory(parts, target => place(target, name, async candidate => {
            if (!sameFile(await existing(temp), written)) throw notFound();
            await link(temp, candidate);
            if (!sameFile(await existing(candidate), written)) {
              await unlink(candidate);
              throw notFound();
            }
          })));
          if (stripped) this.uploads.record(final, written, stripped);
          if (!res.destroyed) json(res, 201, { name: final });
        } finally {
          try {
            await unlink(temp);
          } catch (error) {
            if (!isFsError(error, 'ENOENT')) throw error;
          }
        }
      });
    } finally {
      reservation.release();
    }
  }

  private async zip(res: ServerResponse, paths: string[][]): Promise<void> {
    const entries: ZipEntry[] = [];
    const used = new Set<string>();
    const add = (parts: string[], name: string, stat: BigIntStats) => {
      if (stat.isSymbolicLink()) return;
      entries.push({ parts, name, folder: stat.isDirectory(), size: Number(stat.size), modified: Number(stat.mtimeMs), dev: stat.dev, ino: stat.ino });
    };
    for (const parts of paths) {
      if (res.destroyed) return;
      const stat = await this.fs.withEntry(parts, async (_path, info) => info);
      const original = parts.at(-1)!;
      let name = original;
      for (let copy = 2; used.has(name.toLowerCase()); copy++) name = withCopyNumber(original, copy);
      used.add(name.toLowerCase());
      add(parts, name, stat);
      if (stat.isDirectory()) {
        for await (const child of this.walk(parts, true, () => res.destroyed)) {
          add(child.parts, name + '/' + child.parts.slice(parts.length).join('/'), child.stat);
        }
      }
    }
    if (!res.destroyed) await serveZip(this.fs, res, entries);
  }

  async handle(req: IncomingMessage, res: ServerResponse, route: string): Promise<void> {
    const target = req.url ?? '';
    const question = target.indexOf('?');
    const query = new URLSearchParams(question === -1 ? '' : target.slice(question + 1));
    if (req.method === 'GET' && route === 'list') return this.list(res, query);
    if (req.method === 'GET' && route === 'trash') {
      json(res, 200, { entries: await this.serial(() => this.trashEntries()) });
      return;
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && (route === 'preview' || route === 'download')) {
      return serveFile(this.fs, req, res, pathParts(queryValue(query, 'path', '')), route === 'preview');
    }
    if (req.method === 'GET' && route === 'zip') return this.zip(res, selectedPaths(query.getAll('path')));
    if (req.method !== 'POST' || !['upload', 'folder', 'rename', 'move', 'trash', 'restore', 'empty'].includes(route)) throw notFound();
    if (req.headersDistinct['x-cloud-panel']?.length !== 1 || req.headers['x-cloud-panel'] !== '1') {
      throw badRequest('Falta la cabecera del panel.');
    }
    checkSameOrigin(req);
    if (route === 'upload') return this.upload(req, res, query);
    if (route === 'empty') {
      await this.purge(true);
      res.writeHead(204).end();
      return;
    }
    const body = await readJson(req, res, route === 'move' || route === 'trash' ? SELECTION_BODY_LIMIT : undefined);
    if (route === 'folder') {
      const parent = pathParts(body.path);
      const name = newName(body.name);
      const final = await this.serial(() => this.fs.inDirectory(parent, target => place(target, name, path => mkdir(path).then(() => {}))));
      json(res, 201, { name: final });
      return;
    }
    if (route === 'rename') {
      const parts = pathParts(body.path);
      const name = newName(body.name);
      json(res, 200, { name: await this.serial(() => this.rename(parts, name)) });
      return;
    }
    if (route === 'move') {
      const paths = selectedPaths(body.paths);
      const destination = pathParts(body.destination);
      json(res, 200, { names: await this.serial(() => this.transfer(paths, destination)) });
      return;
    }
    if (route === 'trash') {
      const paths = selectedPaths(body.paths);
      await this.serial(() => this.trash(paths));
      res.writeHead(204).end();
      return;
    }
    json(res, 200, { names: await this.serial(() => this.restore(body.ids)) });
  }
}
