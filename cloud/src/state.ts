import { randomUUID } from 'node:crypto';
import {
  closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type { Stripped } from './strip/index.ts';

export interface Device {
  id: string;
  name: string;
  tokenHash: string;
  clientCertSha256?: string;
  createdAt: number;
  lastUsedAt: number;
  /** Empty uploads created in the current 24-hour window. */
  emptyUploads?: { startsAt: number; count: number };
}

export interface PairCode {
  /** Hash of the code inside the QR. It is only valid together with a proof. */
  hash: string;
  /** Hash of the code shown on screen. It is only valid without a proof. */
  manualHash: string;
  /** What the QR listed as `h`, returned to the phone that pairs with it. */
  addresses: string[];
  expiresAt: number;
  /** QR secret, base64url. It never travels over the network. */
  k: string;
  failures: number;
  /** Set by the fifth failure: the code stays here until it expires so the panel can say why it stopped working. */
  burned?: true;
}

export interface Upload {
  id: string;
  deviceId: string;
  deviceName: string;
  name: string;
  length: number;
  offset: number;
  activityAt: number;
  pendingName?: string;
  finalName?: string;
  completedAt?: number;
  /** Set once the whole file is here and its metadata is being, or has been, removed. Its size may no longer be `length`. */
  strip?: 'pending' | Stripped;
}

export interface Receipt {
  id: string;
  name: string;
  size: number;
  deviceName: string;
  receivedAt: number;
  identity: { dev: string; ino: string };
  /** Absent for files received while the removal of metadata was off, or before it existed. */
  metadata?: Stripped;
}

/** A link made in the panel. It can be cancelled with what is here, but not opened: the key is never kept. */
export interface Share {
  id: string;
  /** The first few names, to recognise the link in the list. */
  names: string[];
  count: number;
  size: number;
  service: string;
  pasteId: string;
  deleteToken: string;
  createdAt: number;
  expiresAt: number;
  burn: boolean;
}

interface State {
  schema: 1;
  devices: Device[];
  code: PairCode | null;
  addresses: string[];
  /** Remove the metadata of what the phones send. On unless it is false. */
  stripMetadata?: boolean;
  /** The PrivateBin that links are uploaded to. Absent: the default one. */
  shareService?: string;
  shares?: Share[];
  uploads: Record<string, Upload>;
  receipts: Receipt[];
}

export function isFsError(error: unknown, ...codes: string[]): boolean {
  return error instanceof Error && 'code' in error && codes.includes(String(error.code));
}

export function syncDirectory(path: string): void {
  // Windows does not expose directory handles through Node's fs.open.
  if (process.platform === 'win32') return;
  const fd = openSync(path, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export class StateStore {
  private state: State = {
    schema: 1, devices: [], code: null, addresses: [], uploads: {}, receipts: [],
  };
  private readonly path: string;

  constructor(privateDir: string) {
    mkdirSync(privateDir, { recursive: true, mode: 0o700 });
    this.path = join(privateDir, 'state.json');
    try {
      const loaded: State = JSON.parse(readFileSync(this.path, 'utf8'));
      if (loaded.schema !== 1) throw new Error('Versión de estado desconocida.');
      // Up to 1.3 each upload kept its raw Upload-Metadata header, and a code had neither secret nor counter.
      for (const upload of Object.values(loaded.uploads)) delete (upload as { metadata?: string }).metadata;
      if (loaded.code && (typeof loaded.code.k !== 'string' || typeof loaded.code.manualHash !== 'string')) loaded.code = null;
      this.state = loaded;
    } catch (error) {
      if (!isFsError(error, 'ENOENT')) throw error;
    }
  }

  get current(): Readonly<State> {
    return this.state;
  }

  update<T>(edit: (state: State) => T): T {
    const next = structuredClone(this.state);
    const result = edit(next);
    const temp = this.path + '.' + randomUUID() + '.tmp';
    try {
      const fd = openSync(temp, 'wx', 0o600);
      try {
        writeFileSync(fd, JSON.stringify(next));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temp, this.path);
    } finally {
      rmSync(temp, { force: true });
    }
    this.state = next;
    syncDirectory(dirname(this.path));
    return result;
  }
}
