import { randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Readable } from 'node:stream';
import type { ConnectionOptions } from 'node:tls';
import { setTimeout as delay } from 'node:timers/promises';
import { ZipFile } from 'yazl';
import { ExplorerFs, pathParts, visibleName } from '../explorer-fs.ts';
import { ZIP_DATE } from '../explorer-media.ts';
import { withCopyNumber } from '../filename.ts';
import { badRequest, checkSameOrigin, HttpError, json, notFound, readJson } from '../http.ts';
import type { Share, StateStore } from '../state.ts';
import { ID_PATTERN } from '../uploads.ts';
import { type Attachment, EXPIRIES, type Expiry, remove, ServiceError, upload } from './privatebin.ts';
import type { TorProxy } from './tor.ts';

export const SHARES_API = '/panel/api/shares';
export const DEFAULT_SERVICE = 'https://privatebin.net/';
/** Bytes of files per link. Encrypted and encoded they grow by about 40 %, and a service takes 10 MiB by default. */
export const LINK_BYTES = 7_000_000;
const LINKS_PER_REQUEST = 5;
const FILES_PER_REQUEST = 200;
const SHARES_KEPT = 200;
const BODY_LIMIT = 128 * 1024;
/** PrivateBin takes one document every ten seconds from each address, and a Tor exit is shared with others. */
const BETWEEN_UPLOADS = 11_000;
const shareRoute = new RegExp('^' + SHARES_API + '/(' + ID_PATTERN + ')$');
const types: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic', avif: 'image/avif',
  mp4: 'video/mp4', mov: 'video/quicktime', mp3: 'audio/mpeg', m4a: 'audio/mp4', ogg: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav',
  flac: 'audio/flac', pdf: 'application/pdf', txt: 'text/plain', zip: 'application/zip',
};

/** A service is an https address without credentials, query or fragment. Its path always ends in a slash. */
export function normalizeService(input: unknown): string {
  const refuse = () => badRequest('Escribe la dirección de un PrivateBin, como https://privatebin.net/.');
  if (typeof input !== 'string' || input.length > 200) throw refuse();
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw refuse();
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || !url.hostname.includes('.')) throw refuse();
  return url.origin + url.pathname.replace(/\/*$/, '/');
}

interface Picked {
  parts: string[];
  /** Name inside the link: the file's own, or its path below the folder that was selected. */
  name: string;
  size: number;
  nested: boolean;
}

export class Shares {
  private readonly fs: ExplorerFs;
  private readonly store: StateStore;
  private readonly proxy: TorProxy | undefined;
  private readonly now: () => number;
  private readonly tls: ConnectionOptions | undefined;
  private readonly pause: (ms: number) => Promise<unknown>;
  private busy = false;

  constructor(filesDir: string, store: StateStore, proxy: TorProxy | undefined, now: () => number, test: {
    tls?: ConnectionOptions;
    pause?: (ms: number) => Promise<unknown>;
  } = {}) {
    this.fs = new ExplorerFs(filesDir);
    this.store = store;
    this.proxy = proxy;
    this.now = now;
    this.tls = test.tls;
    this.pause = test.pause ?? (ms => delay(ms));
  }

  private get service(): string {
    return this.store.current.shareService ?? DEFAULT_SERVICE;
  }

  private requireProxy(): TorProxy {
    if (!this.proxy) throw new HttpError(503, 'share_unavailable', 'Compartir necesita Tor, y este servidor no tiene un proxy de Tor configurado.');
    return this.proxy;
  }

  /** Links that are still alive, newest first. What opens them is not here: the key is never stored. */
  private alive(): Share[] {
    const shares = this.store.current.shares ?? [];
    if (shares.some(share => share.expiresAt <= this.now())) {
      this.store.update(state => { state.shares = (state.shares ?? []).filter(share => share.expiresAt > this.now()); });
    }
    return this.store.current.shares ?? [];
  }

  private async pick(paths: string[][]): Promise<Picked[]> {
    const picked: Picked[] = [];
    const used = new Set<string>();
    const add = (file: Picked) => {
      if (picked.push(file) > FILES_PER_REQUEST) throw badRequest('Son demasiados archivos para compartirlos de una vez: como mucho, ' + FILES_PER_REQUEST + '.');
    };
    const walk = async (parts: string[], name: string): Promise<void> => {
      const names = await this.fs.inDirectory(parts, directory => readdir(directory));
      for (const child of names.sort()) {
        if (!visibleName(child)) continue;
        // Links and special files are not followed, as everywhere else in the explorer.
        const stat = await this.fs.withEntry([...parts, child], async (_path, info) => info).catch(() => undefined);
        if (stat?.isDirectory()) await walk([...parts, child], name + '/' + child);
        else if (stat?.isFile()) add({ parts: [...parts, child], name: name + '/' + child, size: Number(stat.size), nested: true });
      }
    };
    for (const parts of paths) {
      const stat = await this.fs.withEntry(parts, async (_path, info) => info);
      const original = parts.at(-1)!;
      let name = original;
      for (let copy = 2; used.has(name.toLowerCase()); copy++) name = withCopyNumber(original, copy);
      used.add(name.toLowerCase());
      if (stat.isDirectory()) await walk(parts, name);
      else add({ parts, name, size: Number(stat.size), nested: false });
    }
    return picked;
  }

  private async read(file: Picked): Promise<Buffer> {
    const { handle, stat } = await this.fs.openFile(file.parts);
    try {
      if (Number(stat.size) !== file.size) throw new HttpError(409, 'conflict', 'Un archivo ha cambiado mientras se preparaba el enlace.');
      return await handle.readFile();
    } finally {
      await handle.close();
    }
  }

  /** One file goes as it is. Several, or anything inside a folder, go in a ZIP whose entries carry no dates. */
  private async attachment(files: Picked[], zipName: string): Promise<Attachment> {
    if (files.length === 1 && !files[0].nested) {
      const extension = /\.([a-z0-9]+)$/i.exec(files[0].name)?.[1].toLowerCase() ?? '';
      return { name: files[0].name, type: types[extension] ?? 'application/octet-stream', data: await this.read(files[0]) };
    }
    const zip = new ZipFile();
    const output = zip.outputStream as Readable;
    const chunks: Buffer[] = [];
    const done = new Promise<Buffer>((resolve, reject) => {
      output.on('data', (chunk: Buffer) => chunks.push(chunk));
      output.once('end', () => resolve(Buffer.concat(chunks)));
      output.once('error', reject);
      zip.once('error', reject);
    });
    for (const file of files) zip.addBuffer(await this.read(file), file.name, ZIP_DATE);
    zip.end();
    return { name: zipName, type: 'application/zip', data: await done };
  }

  private async create(paths: string[][], expire: Expiry, burn: boolean) {
    const proxy = this.requireProxy();
    const files = await this.pick(paths);
    if (files.length === 0) throw badRequest('No hay ningún archivo que compartir en lo seleccionado.');
    const large = files.filter(file => file.size > LINK_BYTES);
    if (large.length > 0) {
      throw new HttpError(413, 'too_large', (large.length === 1 ? '«' + large[0].name + '» pesa' : large.length + ' archivos pesan') +
        ' más de lo que cabe en un enlace (' + LINK_BYTES / 1_000_000 + ' MB).');
    }
    // Files are packed in the order they were selected, starting a new link when the next one does not fit.
    const groups: Picked[][] = [];
    let room = 0;
    for (const file of files) {
      if (groups.length === 0 || file.size > room) {
        groups.push([]);
        room = LINK_BYTES;
      }
      groups.at(-1)!.push(file);
      room -= file.size;
    }
    if (groups.length > LINKS_PER_REQUEST) {
      throw new HttpError(413, 'too_large', 'Lo seleccionado ocuparía ' + groups.length + ' enlaces. Comparte menos de una vez: como mucho, ' + LINKS_PER_REQUEST + '.');
    }
    const service = new URL(this.service);
    const created: (Share & { link: string })[] = [];
    try {
      for (const [index, group] of groups.entries()) {
        if (index > 0) await this.pause(BETWEEN_UPLOADS);
        const file = await this.attachment(group, groups.length === 1 ? 'Cloud.zip' : 'Cloud ' + (index + 1) + ' de ' + groups.length + '.zip');
        const stored = await upload(proxy, service, file, expire, burn, this.tls).catch(async error => {
          // Someone else on the same Tor exit may have just used the service: one more try, a little later.
          if (!(error instanceof ServiceError) || !/wait/i.test(error.message)) throw error;
          await this.pause(BETWEEN_UPLOADS);
          return upload(proxy, service, file, expire, burn, this.tls);
        });
        const share: Share = {
          id: randomUUID(), names: group.slice(0, 5).map(entry => entry.name), count: group.length, size: file.data.length,
          service: service.href, pasteId: stored.id, deleteToken: stored.deleteToken,
          createdAt: this.now(), expiresAt: this.now() + EXPIRIES[expire], burn,
        };
        this.store.update(state => { state.shares = [share, ...(state.shares ?? [])].slice(0, SHARES_KEPT); });
        created.push({ ...share, link: stored.link });
      }
    } catch (error) {
      // Half a batch is of no use, and without its link, which is not kept, nobody could open what did go up.
      for (const share of created) {
        await remove(proxy, service, share.pasteId, share.deleteToken, this.tls).catch(() => {});
        this.store.update(state => { state.shares = (state.shares ?? []).filter(entry => entry.id !== share.id); });
      }
      if (error instanceof HttpError) throw error;
      throw new HttpError(502, 'share_failed', error instanceof Error ? error.message : 'No se ha podido crear el enlace.');
    }
    return created.map(({ id, link, names, count, size, expiresAt }) => ({ id, link, names, count, size, expiresAt, burn }));
  }

  private async revoke(id: string): Promise<void> {
    const share = this.alive().find(entry => entry.id === id);
    if (!share) throw notFound();
    try {
      await remove(this.requireProxy(), new URL(share.service), share.pasteId, share.deleteToken, this.tls);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      // A single-use link that was opened, or one the service already dropped, is gone: that is what was wanted.
      if (!(error instanceof ServiceError) || !/exist|expired|deleted/i.test(error.message)) {
        throw new HttpError(502, 'share_failed', error instanceof Error ? error.message : 'No se ha podido cancelar el enlace.');
      }
    }
    this.store.update(state => { state.shares = (state.shares ?? []).filter(entry => entry.id !== id); });
  }

  async handle(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    if (req.method === 'GET' && path === SHARES_API) {
      json(res, 200, {
        enabled: Boolean(this.proxy), service: this.service, linkBytes: LINK_BYTES,
        shares: this.alive().map(({ id, names, count, size, service, createdAt, expiresAt, burn }) => ({
          id, names, count, size, host: new URL(service).host, createdAt, expiresAt, burn,
        })),
      });
      return;
    }
    if (req.headersDistinct['x-cloud-panel']?.length !== 1 || req.headers['x-cloud-panel'] !== '1') throw badRequest('Falta la cabecera del panel.');
    checkSameOrigin(req);
    const id = shareRoute.exec(path)?.[1];
    if (req.method === 'DELETE' && id) {
      await this.revoke(id);
      res.writeHead(204).end();
      return;
    }
    if (req.method === 'PUT' && path === SHARES_API + '/service') {
      const service = normalizeService((await readJson(req, res)).service);
      this.store.update(state => { state.shareService = service; });
      json(res, 200, { service });
      return;
    }
    if (req.method !== 'POST' || path !== SHARES_API) throw notFound();
    const body = await readJson(req, res, BODY_LIMIT);
    if (!Array.isArray(body.paths) || body.paths.length === 0 || body.paths.length > 256) throw badRequest('Selecciona entre 1 y 256 elementos.');
    const paths = body.paths.map((entry: unknown) => pathParts(entry));
    if (paths.some((parts: string[]) => parts.length === 0)) throw badRequest('Selecciona un archivo o carpeta.');
    if (typeof body.expire !== 'string' || !Object.hasOwn(EXPIRIES, body.expire) || typeof body.burn !== 'boolean') {
      throw badRequest('Indica cuánto dura el enlace y si es de un solo uso.');
    }
    // One at a time: the service limits how often it can be used, and each upload holds its files in memory.
    if (this.busy) throw new HttpError(429, 'rate_limited', 'Ya se está preparando otro enlace. Espera a que termine.');
    this.busy = true;
    try {
      json(res, 201, { links: await this.create(paths, body.expire as Expiry, body.burn) });
    } finally {
      this.busy = false;
    }
  }
}
