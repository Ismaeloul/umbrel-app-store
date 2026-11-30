import { open, unlink } from 'node:fs/promises';
import { cleanFlac, cleanMpeg, cleanOgg, id3Prefix } from './audio.ts';
import { cleanOfficeZip, cleanPdf } from './documents.ts';
import { cleanGif, cleanJpeg, cleanPng, cleanRiff, inMemory } from './images.ts';
import { inPlace, readAt, rewrite, startsWith, Unsupported } from './io.ts';
import { cleanBoxes } from './isobmff.ts';

/**
 * `clean`: the file is of a known kind and what describes it (place, dates, device, author, program) is gone.
 * `kept`: the file is exactly as it arrived, or could only be cleaned in part.
 */
export type Stripped = 'clean' | 'kept';

/** Plain text carries nothing besides what it says. */
const TEXT = /\.(?:txt|md|csv|tsv|json|log|srt|vtt)$/i;
const MPEG_AUDIO = /\.(?:mp3|mp2|aac)$/i;

async function sniff(path: string): Promise<{ head: Buffer; size: number }> {
  const file = await open(path, 'r');
  try {
    const size = (await file.stat()).size;
    return { head: await readAt(file, 0, Math.min(size, 65_536)), size };
  } finally {
    await file.close();
  }
}

/**
 * Removes the metadata of the file at `path`, which nobody else can see yet. The picture, the sound and the text
 * are never decoded or compressed again. `temp` is a name next to it for the formats that need a clean copy.
 */
export async function stripMetadata(path: string, name: string, temp: string): Promise<Stripped> {
  try {
    const { head } = await sniff(path);
    if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
      await rewrite(path, temp, (source, size, out) => inMemory(source, size, out, cleanJpeg));
    } else if (startsWith(head, '\x89PNG\r\n\x1a\n')) {
      await rewrite(path, temp, cleanPng);
    } else if (startsWith(head, 'RIFF') && (startsWith(head, 'WEBP', 8) || startsWith(head, 'WAVE', 8))) {
      await rewrite(path, temp, cleanRiff);
    } else if (startsWith(head, 'GIF8')) {
      await rewrite(path, temp, (source, size, out) => inMemory(source, size, out, cleanGif));
    } else if (['ftyp', 'moov', 'mdat', 'wide'].some(type => startsWith(head, type, 4))) {
      await inPlace(path, cleanBoxes);
    } else if (startsWith(head, 'fLaC')) {
      await rewrite(path, temp, (source, size, out) => cleanFlac(source, size, out, 0));
    } else if (startsWith(head, 'OggS')) {
      await rewrite(path, temp, cleanOgg);
    } else if (startsWith(head, 'ID3') || (MPEG_AUDIO.test(name) && head[0] === 0xff && (head[1] & 0xe0) === 0xe0)) {
      await rewrite(path, temp, async (source, size, out) => {
        const start = await id3Prefix(source, size);
        if (start + 4 <= size && startsWith(await readAt(source, start, 4), 'fLaC')) await cleanFlac(source, size, out, start);
        else await cleanMpeg(source, size, out, start);
      });
    } else if (startsWith(head, 'PK\x03\x04')) {
      await rewrite(path, temp, cleanOfficeZip);
    } else if (head.subarray(0, 1024).includes('%PDF-')) {
      let complete = false;
      await inPlace(path, async (file, size) => { complete = await cleanPdf(file, size); });
      if (!complete) return 'kept';
    } else if (!(TEXT.test(name) && !head.includes(0))) {
      return 'kept';
    }
    return 'clean';
  } catch (error) {
    await unlink(temp).catch(() => {});
    if (!(error instanceof Unsupported)) console.error('No se han podido quitar los metadatos:', error instanceof Error ? error.message : error);
    return 'kept';
  }
}
