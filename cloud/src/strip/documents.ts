import type { FileHandle } from 'node:fs/promises';
import { crc32, deflateRawSync, deflateSync } from 'node:zlib';
import { readAt, unsupported, writeAt, type Writer } from './io.ts';

const DIRECTORY_LIMIT = 16 * 1024 * 1024;
// The whole document is held in memory, and the container has 384 MiB.
const PDF_LIMIT = 32 * 1024 * 1024;

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const OFFICE = 'http://schemas.openxmlformats.org/';
/** What replaces each part that only describes the document. The parts stay so that nothing that points at them breaks. */
const OOXML_PARTS = new Map([
  ['docprops/core.xml', XML + '<cp:coreProperties xmlns:cp="' + OFFICE + 'package/2006/metadata/core-properties" ' +
    'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" ' +
    'xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"/>'],
  ['docprops/app.xml', XML + '<Properties xmlns="' + OFFICE + 'officeDocument/2006/extended-properties" ' +
    'xmlns:vt="' + OFFICE + 'officeDocument/2006/docPropsVTypes"/>'],
  ['docprops/custom.xml', XML + '<Properties xmlns="' + OFFICE + 'officeDocument/2006/custom-properties" ' +
    'xmlns:vt="' + OFFICE + 'officeDocument/2006/docPropsVTypes"/>'],
]);
const ODF_PARTS = new Map([
  ['meta.xml', '<?xml version="1.0" encoding="UTF-8"?>\n<office:document-meta ' +
    'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" ' +
    'xmlns:meta="urn:oasis:names:tc:opendocument:xmlns:meta:1.0" ' +
    'xmlns:dc="http://purl.org/dc/elements/1.1/" office:version="1.2"><office:meta/></office:document-meta>'],
]);

interface Entry {
  name: Buffer;
  flags: number;
  method: number;
  crc: number;
  packed: number;
  size: number;
  header: number;
  offset: number;
  data?: Buffer;
}

/**
 * Word, Excel, PowerPoint and OpenDocument files are ZIP archives. Each part is copied as it is, without unpacking
 * it; the parts with the author, dates and program are replaced with empty ones, and the dates the ZIP keeps for
 * each part are reset.
 */
export async function cleanOfficeZip(source: FileHandle, size: number, out: Writer): Promise<void> {
  const tail = await readAt(source, Math.max(0, size - 65_557), Math.min(size, 65_557));
  const end = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
  if (end < 0 || end + 22 > tail.length) unsupported();
  const count = tail.readUInt16LE(end + 10);
  const directorySize = tail.readUInt32LE(end + 12);
  const directoryOffset = tail.readUInt32LE(end + 16);
  if (tail.readUInt16LE(end + 4) !== 0 || tail.readUInt16LE(end + 8) !== count || count === 0xffff ||
      directoryOffset === 0xffffffff || directorySize > DIRECTORY_LIMIT || directoryOffset + directorySize > size) {
    unsupported();
  }
  const directory = await readAt(source, directoryOffset, directorySize);
  const entries: Entry[] = [];
  for (let at = 0, i = 0; i < count; i++) {
    if (at + 46 > directory.length || directory.readUInt32LE(at) !== 0x02014b50) unsupported();
    const nameLength = directory.readUInt16LE(at + 28);
    const entry: Entry = {
      name: directory.subarray(at + 46, at + 46 + nameLength),
      flags: directory.readUInt16LE(at + 8),
      method: directory.readUInt16LE(at + 10),
      crc: directory.readUInt32LE(at + 16),
      packed: directory.readUInt32LE(at + 20),
      size: directory.readUInt32LE(at + 24),
      header: directory.readUInt32LE(at + 42),
      offset: 0,
    };
    // Encrypted parts and archives over 4 GiB are left alone.
    if (entry.flags & 1 || entry.packed === 0xffffffff || entry.size === 0xffffffff || entry.header === 0xffffffff) unsupported();
    entries.push(entry);
    at += 46 + nameLength + directory.readUInt16LE(at + 30) + directory.readUInt16LE(at + 32);
    if (at > directory.length) unsupported();
  }
  const names = new Map(entries.map(entry => [entry.name.toString('utf8').toLowerCase(), entry]));
  let parts: Map<string, string>;
  if (names.has('[content_types].xml')) {
    parts = OOXML_PARTS;
  } else {
    const kind = names.get('mimetype');
    if (!kind || kind.method !== 0 || kind.size > 200 || !names.has('meta-inf/manifest.xml')) unsupported();
    const local = await readAt(source, kind.header, 30);
    const text = await readAt(source, kind.header + 30 + local.readUInt16LE(26) + local.readUInt16LE(28), kind.size);
    if (!text.toString('latin1').startsWith('application/vnd.oasis.opendocument.')) unsupported();
    parts = ODF_PARTS;
  }

  for (const entry of entries) {
    const local = await readAt(source, entry.header, 30);
    if (local.readUInt32LE(0) !== 0x04034b50) unsupported();
    const start = entry.header + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
    if (start + entry.packed > size) unsupported();
    const part = entry.name.toString('utf8').toLowerCase();
    // Some programs keep the core properties under a generated name instead of docProps/core.xml.
    const replacement = parts === OOXML_PARTS && /^package\/services\/metadata\/core-properties\/[^/]+\.psmdcp$/.test(part)
      ? OOXML_PARTS.get('docprops/core.xml')
      : parts.get(part);
    if (replacement !== undefined) {
      const plain = Buffer.from(replacement, 'utf8');
      entry.data = deflateRawSync(plain);
      entry.method = 8;
      entry.crc = crc32(plain);
      entry.packed = entry.data.length;
      entry.size = plain.length;
    }
    entry.offset = out.position;
    await out.write(zipHeader(entry, false));
    if (entry.data) await out.write(entry.data);
    else await out.copy(source, start, entry.packed);
  }
  const start = out.position;
  for (const entry of entries) await out.write(zipHeader(entry, true));
  const tailRecord = Buffer.alloc(22);
  tailRecord.writeUInt32LE(0x06054b50, 0);
  tailRecord.writeUInt16LE(entries.length, 8);
  tailRecord.writeUInt16LE(entries.length, 10);
  tailRecord.writeUInt32LE(out.position - start, 12);
  tailRecord.writeUInt32LE(start, 16);
  if (start > 0xfffffffe) unsupported();
  await out.write(tailRecord);
}

function zipHeader(entry: Entry, central: boolean): Buffer {
  const header = Buffer.alloc((central ? 46 : 30) + entry.name.length);
  let at = header.writeUInt32LE(central ? 0x02014b50 : 0x04034b50, 0);
  if (central) at = header.writeUInt16LE(20, at);
  at = header.writeUInt16LE(20, at);
  // Bit 11 says the name is UTF-8. Sizes go in the header, so the "sizes come later" bit is dropped.
  at = header.writeUInt16LE(entry.flags & 0x0800, at);
  at = header.writeUInt16LE(entry.method, at);
  at = header.writeUInt16LE(0, at);
  // 1 January 1980, the earliest date the format can hold.
  at = header.writeUInt16LE(0x0021, at);
  at = header.writeUInt32LE(entry.crc, at);
  at = header.writeUInt32LE(entry.packed, at);
  at = header.writeUInt32LE(entry.size, at);
  at = header.writeUInt16LE(entry.name.length, at);
  at = header.writeUInt16LE(0, at);
  if (central) {
    at = header.writeUInt16LE(0, at);
    at = header.writeUInt16LE(0, at);
    at = header.writeUInt16LE(0, at);
    at = header.writeUInt32LE(entry.name.at(-1) === 0x2f ? 0x10 : 0, at);
    at = header.writeUInt32LE(entry.offset, at);
  }
  entry.name.copy(header, at);
  return header;
}

interface Dictionary {
  end: number;
  /** Start and end of the text inside each string, without its delimiters. */
  strings: [number, number][];
}

/** Walks a PDF dictionary that starts at `<<`. Returns nothing if it is not well formed. */
function dictionary(text: string, start: number): Dictionary | undefined {
  const strings: [number, number][] = [];
  const limit = Math.min(text.length, start + 1024 * 1024);
  let depth = 0;
  for (let i = start; i < limit; i++) {
    const char = text[i];
    if (char === '(') {
      const from = i + 1;
      for (let nested = 1; nested > 0;) {
        if (++i >= limit) return;
        if (text[i] === '\\') i++;
        else if (text[i] === '(') nested++;
        else if (text[i] === ')') nested--;
      }
      strings.push([from, i]);
    } else if (char === '<' && text[i + 1] === '<') {
      depth++;
      i++;
    } else if (char === '<') {
      const close = text.indexOf('>', i);
      if (close < 0 || close >= limit) return;
      strings.push([i + 1, close]);
      i = close;
    } else if (char === '>' && text[i + 1] === '>') {
      i++;
      if (--depth === 0) return { end: i + 1, strings };
    } else if (char === '%') {
      const line = text.slice(i, limit).search(/[\r\n]/);
      if (line < 0) return;
      i += line;
    }
  }
}

function objects(text: string, number: string, generation: string): number[] {
  const found: number[] = [];
  const pattern = new RegExp('(?:^|[\\s\\0])' + number + '\\s+' + generation + '\\s+obj(?![A-Za-z0-9])\\s*', 'g');
  for (let match; (match = pattern.exec(text));) found.push(match.index + match[0].length);
  return found;
}

/**
 * PDF. Nothing is moved, so the document keeps working as it did: the texts of the information dictionary (title,
 * author, program, dates) and the XMP packets are overwritten with blanks of the same length.
 *
 * Returns false when part of the metadata is stored in a way that cannot be blanked in place.
 */
export async function cleanPdf(file: FileHandle, size: number): Promise<boolean> {
  if (size > PDF_LIMIT) unsupported();
  const text = (await readAt(file, 0, size)).toString('latin1');
  if (!text.slice(0, 1024).includes('%PDF-') || /\/Encrypt\s*(?:\d+\s+\d+\s+R|<<)/.test(text)) unsupported();
  const blanks: [number, number, Buffer?][] = [];
  let complete = true;

  const pending = [...text.matchAll(/\/Info\s+(\d+)\s+(\d+)\s+R/g)].map(match => match[1] + ' ' + match[2]);
  const seen = new Set<string>();
  const information = new Set(pending);
  while (pending.length > 0) {
    const reference = pending.pop()!;
    if (seen.has(reference)) continue;
    seen.add(reference);
    const [number, generation] = reference.split(' ');
    const starts = objects(text, number, generation);
    // An object that is nowhere in plain sight is packed inside a compressed stream.
    if (starts.length === 0) complete = false;
    for (const start of starts) {
      if (text.startsWith('<<', start)) {
        const parsed = dictionary(text, start);
        if (!parsed) {
          complete = false;
          continue;
        }
        if (!information.has(reference)) continue;
        for (const [from, to] of parsed.strings) blanks.push([from, to]);
        // A value may be kept in an object of its own.
        for (const match of text.slice(start, parsed.end).matchAll(/(\d+)\s+(\d+)\s+R(?![A-Za-z0-9])/g)) {
          pending.push(match[1] + ' ' + match[2]);
        }
      } else if (text[start] === '(') {
        const value = literal(text, start);
        if (value) blanks.push(value);
        else complete = false;
      } else if (text[start] === '<') {
        blanks.push([start + 1, text.indexOf('>', start)]);
      }
    }
  }

  const packet = /(\d+)\s+(\d+)\s+obj\s*<</g;
  const emptyDeflate = deflateSync(Buffer.alloc(0));
  for (let match; (match = packet.exec(text));) {
    const start = match.index + match[0].length - 2;
    const parsed = dictionary(text, start);
    if (!parsed) continue;
    packet.lastIndex = parsed.end;
    const body = text.slice(start, parsed.end);
    if (!/\/Type\s*\/Metadata(?![A-Za-z0-9])/.test(body) || !/\/Subtype\s*\/XML(?![A-Za-z0-9])/.test(body)) continue;
    const opening = /^\s*stream(\r\n|\n|\r)/.exec(text.slice(parsed.end, parsed.end + 64));
    if (!opening) {
      complete = false;
      continue;
    }
    const from = parsed.end + opening[0].length;
    let to = text.indexOf('endstream', from);
    if (to < 0) {
      complete = false;
      continue;
    }
    if (text[to - 1] === '\n') to--;
    if (text[to - 1] === '\r') to--;
    if (!/\/Filter(?![A-Za-z0-9])/.test(body)) blanks.push([from, to]);
    // A compressed packet becomes the compression of nothing, and what is left over is zeroed.
    else if (/\/Filter\s*(?:\[\s*)?\/FlateDecode\s*(?:\]\s*)?(?:\/|>>)/.test(body) && to - from >= emptyDeflate.length) {
      blanks.push([from, to, emptyDeflate]);
    } else complete = false;
  }

  for (const [from, to, prefix] of blanks) {
    if (to <= from) continue;
    const blank = Buffer.alloc(to - from, prefix ? 0 : 0x20);
    prefix?.copy(blank);
    await writeAt(file, from, blank);
  }
  return complete;
}

function literal(text: string, start: number): [number, number] | undefined {
  let i = start;
  for (let nested = 1; nested > 0;) {
    if (++i >= text.length) return;
    if (text[i] === '\\') i++;
    else if (text[i] === '(') nested++;
    else if (text[i] === ')') nested--;
  }
  return [start + 1, i];
}
