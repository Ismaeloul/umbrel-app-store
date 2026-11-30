const MAX_BYTES = 200;
const reserved = /^(?:con|conin\$|conout\$|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\s*\.|$)/iu;

export function encodeFilename(name: string): string {
  return encodeURIComponent(name).replace(/[!'()*]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase());
}

function truncateUtf8(value: string, maxBytes: number): string {
  let result = '';
  let bytes = 0;
  for (const character of value) {
    bytes += Buffer.byteLength(character);
    if (bytes > maxBytes) break;
    result += character;
  }
  return result;
}

export function withCopyNumber(name: string, copy: number): string {
  const suffix = copy > 1 ? ' (' + copy + ')' : '';
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : '';
  // Always leave room for at least the first Unicode code point in the stem.
  const fittedExtension = truncateUtf8(extension, MAX_BYTES - Buffer.byteLength(suffix) - 4)
    .replace(/[. ]+$/g, '');
  const fittedStem = truncateUtf8(stem, MAX_BYTES - Buffer.byteLength(suffix + fittedExtension))
    .replace(/[. ]+$/g, '');
  return (fittedStem || 'a') + suffix + fittedExtension;
}

export function isWindowsReserved(name: string): boolean {
  return reserved.test(name);
}

export function sanitizeFilename(original: string): string {
  let name = original.normalize('NFC')
    // Besides control characters, drop the Unicode marks that reorder text and can disguise an extension.
    .replace(/[<>:"/\\|?*\p{Cc}‎‏‪-‮⁦-⁩]/gu, '')
    .replace(/^[.\s]+/u, '')
    .replace(/\.{2,}/g, '.')
    .trim()
    .replace(/[. ]+$/g, '');
  if (!name) name = 'archivo';
  if (reserved.test(name)) name = '_' + name;
  return withCopyNumber(name, 1);
}
