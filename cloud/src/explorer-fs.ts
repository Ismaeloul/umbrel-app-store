import { constants, realpathSync, type BigIntStats } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rmdir, unlink, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { isWindowsReserved, sanitizeFilename } from './filename.ts';
import { badRequest, notFound } from './http.ts';
import { isFsError } from './state.ts';

export const TRASH = '.papelera';
export const PARTIALS = '.subiendo';

function reserved(part: string): boolean {
  const clean = part.replace(/[. ]+$/, '').toLowerCase();
  return clean === PARTIALS || clean === TRASH || isWindowsReserved(clean);
}

// Windows forbids these in a name and gives some a meaning of their own (drives, streams, wildcards). On Linux
// they are ordinary characters, so entries that already carry them stay reachable there. New names never get them.
const windowsOnly = /[:<>|"*?]/;

/**
 * Whether an existing entry may be addressed. None of the accepted characters can separate or climb a path.
 * A name such as `50%2f.pdf` is literal text: paths reach this point decoded exactly once and are never decoded again.
 */
export function visibleName(part: string, platform: string = process.platform): boolean {
  return part.length > 0 && part !== '.' && part !== '..' && !reserved(part) &&
    !/[\\/\p{Cc}]|[. ]$/u.test(part) && !(platform === 'win32' && windowsOnly.test(part));
}

export function pathParts(value: unknown, platform: string = process.platform): string[] {
  if (typeof value !== 'string' || Buffer.byteLength(value) > 4_096) throw badRequest('Indica una ruta válida.');
  if (value === '') return [];
  const parts = value.split('/');
  if (parts.length > 128 || parts.some(part => !visibleName(part, platform))) throw badRequest('La ruta no está permitida.');
  return parts;
}

export function newName(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || ['.', '..'].includes(value.trim()) ||
      /[\\/:\p{Cc}]/u.test(value) || reserved(value.trim())) {
    throw badRequest('Indica un nombre permitido.');
  }
  const name = sanitizeFilename(value);
  if (!visibleName(name)) throw badRequest('El nombre no está permitido.');
  return name;
}

interface Directory {
  path: string;
  physical: string;
  handle?: FileHandle;
}

const useDescriptors = process.platform === 'linux';
const dirFlags = constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0);
const fileFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

function samePath(left: string, right: string): boolean {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

export async function fileStats(path: string): Promise<BigIntStats> {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if (isFsError(error, 'ENOENT', 'ENOTDIR')) throw notFound();
    throw error;
  }
}

export class ExplorerFs {
  readonly root: string;

  constructor(root: string) {
    this.root = realpathSync.native(root);
  }

  async inDirectory<T>(parts: string[], task: (directory: string) => Promise<T>, createMissing = false): Promise<T> {
    let directory = await this.openDirectory(this.root, this.root);
    try {
      for (const part of parts) {
        const path = join(directory.path, part);
        const physical = join(directory.physical, part);
        if (createMissing) {
          try {
            await mkdir(path);
          } catch (error) {
            if (!isFsError(error, 'EEXIST')) throw error;
          }
        }
        const next = await this.openDirectory(path, physical);
        await directory.handle?.close();
        directory = next;
      }
      return await task(directory.path);
    } finally {
      await directory.handle?.close();
    }
  }

  private async openDirectory(path: string, physical: string): Promise<Directory> {
    if (!(await fileStats(path)).isDirectory()) throw badRequest('La ruta no es una carpeta accesible.');
    let handle: FileHandle | undefined;
    try {
      handle = useDescriptors ? await open(path, dirFlags) : undefined;
      const anchored = handle ? '/proc/self/fd/' + handle.fd : path;
      if (!samePath(await realpath(anchored), physical)) throw badRequest('La ruta no está permitida.');
      return { path: anchored, physical, handle };
    } catch (error) {
      await handle?.close();
      if (isFsError(error, 'ELOOP', 'ENOTDIR')) throw badRequest('La ruta no es una carpeta accesible.');
      throw error;
    }
  }

  async withEntry<T>(parts: string[], task: (path: string, stat: BigIntStats, parent: string) => Promise<T>): Promise<T> {
    if (!parts.length) throw badRequest('Selecciona un archivo o carpeta.');
    const name = parts.at(-1)!;
    return this.inDirectory(parts.slice(0, -1), async parent => {
      const path = join(parent, name);
      const stat = await fileStats(path);
      if (!stat.isFile() && !stat.isDirectory()) throw badRequest('Los enlaces y archivos especiales no se pueden abrir.');
      if (!samePath(await realpath(path), join(this.root, ...parts))) throw badRequest('La ruta no está permitida.');
      return task(path, stat, parent);
    });
  }

  async openFile(parts: string[]): Promise<{ handle: FileHandle; stat: BigIntStats }> {
    return this.withEntry(parts, async (path, before) => {
      if (!before.isFile()) throw badRequest('Selecciona un archivo.');
      let handle: FileHandle | undefined;
      try {
        handle = await open(path, fileFlags);
        const stat = await handle.stat({ bigint: true });
        if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino) throw notFound();
        return { handle, stat };
      } catch (error) {
        await handle?.close();
        if (isFsError(error, 'ELOOP')) throw badRequest('Los enlaces no se pueden abrir.');
        throw error;
      }
    });
  }

  async removeInternal(parts: string[]): Promise<void> {
    await this.inDirectory(parts.slice(0, -1), async parent => {
      const path = join(parent, parts.at(-1)!);
      let stat: BigIntStats;
      try {
        stat = await lstat(path, { bigint: true });
      } catch (error) {
        if (isFsError(error, 'ENOENT')) return;
        throw error;
      }
      if (!stat.isDirectory()) {
        await unlink(path);
        return;
      }
      await this.inDirectory(parts, async directory => {
        for (const name of await readdir(directory)) await this.removeInternal([...parts, name]);
      });
      await rmdir(path);
    });
  }
}
