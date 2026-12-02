/**
 * Minimal ZIP read/write (no dependency: the Apps npm proxy refuses some packages). Supports what skill uploads and
 * downloads need: stored (0) and deflated (8) entries, no encryption, no ZIP64, no multi-disk archives.
 */
import * as zlib from 'node:zlib';

const { deflateRawSync, inflateRawSync } = zlib;

/** CRC-32 (zlib.crc32 only exists from Node 20.15, and the Apps runtime may be older). */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
export function crc32(data: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export interface ZipEntry {
  path: string;
  data: Buffer;
}

export class ZipError extends Error {}

const EOCD_SIG = 0x06054b50;
const CEN_SIG = 0x02014b50;
const LOC_SIG = 0x04034b50;

export interface ReadLimits {
  maxEntries: number;
  maxTotalBytes: number;
  maxEntryBytes: number;
}

/** Read every file entry (directories are skipped). Throws ZipError on anything unsupported or over the limits. */
export function readZip(buf: Buffer, limits: ReadLimits): ZipEntry[] {
  // End of central directory: last 22 bytes + up to 64 KB comment
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ZipError('Not a zip file (no end-of-central-directory record).');
  const count = buf.readUInt16LE(eocd + 10);
  const cenSize = buf.readUInt32LE(eocd + 12);
  const cenOff = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || cenOff === 0xffffffff) throw new ZipError('ZIP64 archives are not supported.');
  if (cenOff + cenSize > buf.length) throw new ZipError('Corrupt zip (central directory out of range).');
  if (count > limits.maxEntries * 2) throw new ZipError(`Too many entries in the zip (${count}).`);

  const out: ZipEntry[] = [];
  let total = 0;
  let p = cenOff;
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== CEN_SIG) throw new ZipError('Corrupt zip (bad central directory entry).');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28);
    const xlen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const loc = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nlen).toString(flags & 0x800 ? 'utf8' : 'latin1');
    p += 46 + nlen + xlen + clen;
    if (name.endsWith('/')) continue; // directory
    if (flags & 0x1) throw new ZipError(`Encrypted entries are not supported (${name}).`);
    if (method !== 0 && method !== 8) throw new ZipError(`Unsupported compression method ${method} (${name}).`);
    if (usize > limits.maxEntryBytes) throw new ZipError(`${name} is too large (${usize} bytes; limit ${limits.maxEntryBytes}).`);
    total += usize;
    if (total > limits.maxTotalBytes) throw new ZipError(`The zip expands to more than ${limits.maxTotalBytes} bytes.`);
    if (out.length >= limits.maxEntries) throw new ZipError(`Too many files in the zip (limit ${limits.maxEntries}).`);
    if (buf.readUInt32LE(loc) !== LOC_SIG) throw new ZipError(`Corrupt zip (bad local header for ${name}).`);
    const start = loc + 30 + buf.readUInt16LE(loc + 26) + buf.readUInt16LE(loc + 28);
    const raw = buf.subarray(start, start + csize);
    const data = method === 0 ? Buffer.from(raw) : inflateRawSync(raw, { maxOutputLength: limits.maxEntryBytes + 1 });
    if (data.length !== usize) throw new ZipError(`Corrupt zip (size mismatch for ${name}).`);
    if ((crc32(data) >>> 0) !== crc >>> 0) throw new ZipError(`Corrupt zip (checksum mismatch for ${name}).`);
    out.push({ path: name, data });
  }
  return out;
}

/** Write a zip (deflated entries, UTF-8 names, fixed timestamp so the bytes are reproducible). */
export function writeZip(entries: ZipEntry[]): Buffer {
  const locals: Buffer[] = [];
  const cens: Buffer[] = [];
  let off = 0;
  // 1 Jan 2026 00:00 in DOS format
  const dosTime = 0;
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;
  for (const e of entries) {
    const name = Buffer.from(e.path, 'utf8');
    const comp = deflateRawSync(e.data);
    const useStore = comp.length >= e.data.length;
    const body = useStore ? e.data : comp;
    const crc = crc32(e.data) >>> 0;
    const loc = Buffer.alloc(30);
    loc.writeUInt32LE(LOC_SIG, 0);
    loc.writeUInt16LE(20, 4);
    loc.writeUInt16LE(0x800, 6);
    loc.writeUInt16LE(useStore ? 0 : 8, 8);
    loc.writeUInt16LE(dosTime, 10);
    loc.writeUInt16LE(dosDate, 12);
    loc.writeUInt32LE(crc, 14);
    loc.writeUInt32LE(body.length, 18);
    loc.writeUInt32LE(e.data.length, 22);
    loc.writeUInt16LE(name.length, 26);
    loc.writeUInt16LE(0, 28);
    locals.push(loc, name, body);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(CEN_SIG, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x800, 8);
    cen.writeUInt16LE(useStore ? 0 : 8, 10);
    cen.writeUInt16LE(dosTime, 12);
    cen.writeUInt16LE(dosDate, 14);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(body.length, 20);
    cen.writeUInt32LE(e.data.length, 24);
    cen.writeUInt16LE(name.length, 28);
    cen.writeUInt32LE(e.path.endsWith('.sh') ? (0o100755 << 16) >>> 0 : (0o100644 << 16) >>> 0, 38);
    cen.writeUInt32LE(off, 42);
    cens.push(cen, name);
    off += 30 + name.length + body.length;
  }
  const cenBuf = Buffer.concat(cens);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cenBuf.length, 12);
  eocd.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cenBuf, eocd]);
}
