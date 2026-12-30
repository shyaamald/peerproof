import { gunzipSync, gzipSync } from 'node:zlib';

const BLOCK_SIZE = 512;

function readNullTerminatedAscii(buf: Uint8Array, start: number, end: number): string {
  let stop = end;
  for (let i = start; i < end; i++) {
    if (buf[i] === 0) {
      stop = i;
      break;
    }
  }
  return Buffer.from(buf.subarray(start, stop)).toString('utf8').trim();
}

function readOctal(buf: Uint8Array, start: number, end: number): number {
  const raw = readNullTerminatedAscii(buf, start, end);
  if (!raw) return 0;
  const parsed = Number.parseInt(raw, 8);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function isZeroBlock(buf: Uint8Array, offset: number): boolean {
  const end = Math.min(offset + BLOCK_SIZE, buf.length);
  for (let i = offset; i < end; i++) {
    if (buf[i] !== 0) return false;
  }
  return true;
}

function parsePaxPath(data: Uint8Array): string | null {
  const text = Buffer.from(data).toString('utf8');
  let i = 0;
  while (i < text.length) {
    const spaceIdx = text.indexOf(' ', i);
    if (spaceIdx === -1) break;
    const lenStr = text.slice(i, spaceIdx);
    const len = Number.parseInt(lenStr, 10);
    if (!Number.isFinite(len) || len <= 0) break;
    const record = text.slice(spaceIdx + 1, i + len).replace(/\n$/, '');
    const eqIdx = record.indexOf('=');
    if (eqIdx !== -1) {
      const key = record.slice(0, eqIdx);
      const value = record.slice(eqIdx + 1);
      if (key === 'path' && value) return value;
    }
    i += len;
  }
  return null;
}

function normalizeTarPath(rawPath: string): string | null {
  let p = rawPath.replace(/\\/g, '/').trim();
  while (p.startsWith('./')) p = p.slice(2);
  while (p.startsWith('/')) p = p.slice(1);
  if (!p) return null;

  // Reject path traversal
  const parts = p.split('/').filter((seg) => seg.length > 0 && seg !== '.');
  if (parts.some((seg) => seg === '..')) return null;

  // npm tarballs wrap contents in a single top-level directory (usually `package/`)
  if (parts.length > 1) {
    parts.shift();
  } else {
    return null;
  }

  return parts.join('/');
}

/**
 * Strictly in-memory parser for `.tgz` / `.tar.gz` archives.
 * Never writes anything to disk.
 */
export function extractTarGzFiles(
  tgzBytes: Uint8Array,
  filter?: (relPath: string) => boolean,
): Map<string, Uint8Array> {
  const tar = gunzipSync(tgzBytes);
  const files = new Map<string, Uint8Array>();

  let offset = 0;
  let gnuLongName: string | null = null;
  let paxPath: string | null = null;

  while (offset + BLOCK_SIZE <= tar.length) {
    if (isZeroBlock(tar, offset)) {
      break;
    }

    const name = readNullTerminatedAscii(tar, offset, offset + 100);
    const size = readOctal(tar, offset + 124, offset + 136);
    const typeFlagByte = tar[offset + 156];
    const typeFlag = typeFlagByte === 0 ? '0' : String.fromCharCode(typeFlagByte);
    const magic = readNullTerminatedAscii(tar, offset + 257, offset + 263);
    const prefix = magic.startsWith('ustar')
      ? readNullTerminatedAscii(tar, offset + 345, offset + 500)
      : '';

    offset += BLOCK_SIZE;
    const dataEnd = Math.min(offset + size, tar.length);
    const data = tar.subarray(offset, dataEnd);
    const paddedSize = Math.ceil(size / BLOCK_SIZE) * BLOCK_SIZE;
    offset += paddedSize;

    if (typeFlag === 'L') {
      gnuLongName = Buffer.from(data).toString('utf8').replace(/\0+$/, '');
      continue;
    }

    if (typeFlag === 'x' || typeFlag === 'g') {
      const parsed = parsePaxPath(data);
      if (parsed && typeFlag === 'x') {
        paxPath = parsed;
      }
      continue;
    }

    const rawPath = paxPath ?? gnuLongName ?? (prefix ? `${prefix}/${name}` : name);
    paxPath = null;
    gnuLongName = null;

    if (typeFlag !== '0') {
      continue;
    }

    const normalized = normalizeTarPath(rawPath);
    if (!normalized) continue;
    if (filter && !filter(normalized)) continue;

    // Copy subarray so caller does not retain the full decompressed tarball buffer
    files.set(normalized, new Uint8Array(data));
  }

  return files;
}

function writeString(buf: Uint8Array, offset: number, length: number, value: string): void {
  const bytes = Buffer.from(value, 'utf8');
  buf.set(bytes.subarray(0, length), offset);
}

function writeOctal(buf: Uint8Array, offset: number, length: number, value: number): void {
  const str = value.toString(8).padStart(length - 1, '0') + '\0';
  writeString(buf, offset, length, str);
}

/**
 * Pure in-memory creator for USTAR `.tgz` archives with a `package/` root prefix.
 * Useful for generating offline fixtures and unit tests.
 */
export function createTarGz(files: Record<string, string | Uint8Array>): Uint8Array {
  const chunks: Uint8Array[] = [];

  for (const rawKey of Object.keys(files).sort()) {
    const contentRaw = files[rawKey];
    const content = typeof contentRaw === 'string' ? Buffer.from(contentRaw, 'utf8') : contentRaw;
    const cleanKey = rawKey.replace(/\\/g, '/').replace(/^\.?\//, '');
    const fullPath = cleanKey.startsWith('package/') ? cleanKey : `package/${cleanKey}`;

    const header = new Uint8Array(BLOCK_SIZE);
    if (Buffer.byteLength(fullPath, 'utf8') <= 100) {
      writeString(header, 0, 100, fullPath);
    } else {
      const slashIdx = fullPath.lastIndexOf('/');
      const prefix = slashIdx > 0 ? fullPath.slice(0, slashIdx) : '';
      const name = slashIdx > 0 ? fullPath.slice(slashIdx + 1) : fullPath;
      if (Buffer.byteLength(name, 'utf8') > 100 || Buffer.byteLength(prefix, 'utf8') > 155) {
        throw new Error(`Tar entry path too long for USTAR header: ${fullPath}`);
      }
      writeString(header, 0, 100, name);
      writeString(header, 345, 155, prefix);
    }

    writeOctal(header, 100, 8, 0o644); // mode
    writeOctal(header, 108, 8, 0); // uid
    writeOctal(header, 116, 8, 0); // gid
    writeOctal(header, 124, 12, content.length); // size
    writeOctal(header, 136, 12, 0); // mtime (deterministic)
    header.fill(0x20, 148, 156); // checksum placeholder (spaces)
    header[156] = '0'.charCodeAt(0); // regular file
    writeString(header, 257, 6, 'ustar\0');
    writeString(header, 263, 2, '00');

    let checksum = 0;
    for (let i = 0; i < BLOCK_SIZE; i++) checksum += header[i];
    const checksumStr = checksum.toString(8).padStart(6, '0') + '\0 ';
    writeString(header, 148, 8, checksumStr);

    chunks.push(header);
    chunks.push(content);
    const remainder = content.length % BLOCK_SIZE;
    if (remainder !== 0) {
      chunks.push(new Uint8Array(BLOCK_SIZE - remainder));
    }
  }

  // Two zero blocks mark end-of-archive
  chunks.push(new Uint8Array(BLOCK_SIZE * 2));

  const totalLength = chunks.reduce((acc, c) => acc + c.length, 0);
  const tar = new Uint8Array(totalLength);
  let pos = 0;
  for (const chunk of chunks) {
    tar.set(chunk, pos);
    pos += chunk.length;
  }

  return new Uint8Array(gzipSync(tar));
}
