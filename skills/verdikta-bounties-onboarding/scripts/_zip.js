// A ZIP archive of stored (uncompressed) files, written with no dependency: what a direct creation or submission
// pins. Names are plain file names, or one under submission/ (a hunter's work files); never "..", a leading dot or a
// deeper folder. The entries are in the order given. Arbiters and the site read it as any other ZIP. readZip is the
// reader a direct submission checks a bounty's evaluation package with.
import { inflateRawSync } from 'node:zlib';
const TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
export function crc32(bytes) {
  let c = 0xffffffff;
  for (const b of bytes) c = TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
/** @param {{ name: string, bytes: Buffer }[]} files @returns {Buffer} */
export function storedZip(files) {
  if (!Array.isArray(files) || !files.length) throw new Error('An archive needs at least one file');
  const seen = new Set(), locals = [], central = [];
  let offset = 0;
  for (const { name, bytes } of files) {
    const base = typeof name === 'string' && name.startsWith('submission/') ? name.slice('submission/'.length) : name;
    if (typeof name !== 'string' || !/^[A-Za-z0-9._ -]{1,200}$/.test(base) || base.startsWith('.') || seen.has(name.toLowerCase())) throw new Error(`Archive file name not allowed or repeated: ${JSON.stringify(name)}`);
    if (!Buffer.isBuffer(bytes) || bytes.length > 0xfffffffe) throw new Error(`Archive file ${name} is not bytes, or too large`);
    seen.add(name.toLowerCase());
    const n = Buffer.from(name, 'utf8'), crc = crc32(bytes);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10); local.writeUInt16LE(0x21, 12);          // a fixed date (1980-01-01): the same files give the same archive
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(bytes.length, 18); local.writeUInt32LE(bytes.length, 22); local.writeUInt16LE(n.length, 26);
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(20, 6); head.writeUInt16LE(0x0800, 8); head.writeUInt16LE(0, 10);
    head.writeUInt16LE(0, 12); head.writeUInt16LE(0x21, 14);
    head.writeUInt32LE(crc, 16); head.writeUInt32LE(bytes.length, 20); head.writeUInt32LE(bytes.length, 24); head.writeUInt16LE(n.length, 28);
    head.writeUInt32LE(offset, 42);
    locals.push(local, n, bytes); central.push(head, n);
    offset += 30 + n.length + bytes.length;
  }
  const dir = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, end]);
}

/**
 * The files of a ZIP, by name, read from its central directory: stored or deflated entries only, within bounds
 * (`maxEntries`, `maxBytes` in all once inflated). Throws on anything else; never writes a file.
 * @returns {Map<string, Buffer>}
 */
export function readZip(buf, { maxEntries = 64, maxBytes = 8 * 1024 * 1024 } = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new Error('not a ZIP archive');
  let end = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) if (buf.readUInt32LE(i) === 0x06054b50) { end = i; break; }
  if (end < 0) throw new Error('not a ZIP archive');
  const count = buf.readUInt16LE(end + 10);
  if (count > maxEntries) throw new Error(`the archive has ${count} entries, over the ${maxEntries} read here`);
  const out = new Map();
  let at = buf.readUInt32LE(end + 16), total = 0;
  for (let i = 0; i < count; i++) {
    if (at + 46 > buf.length || buf.readUInt32LE(at) !== 0x02014b50) throw new Error('the archive\'s directory is damaged');
    const method = buf.readUInt16LE(at + 10), packed = buf.readUInt32LE(at + 20), size = buf.readUInt32LE(at + 24);
    const n = buf.readUInt16LE(at + 28), extra = buf.readUInt16LE(at + 30), comment = buf.readUInt16LE(at + 32), local = buf.readUInt32LE(at + 42);
    const name = buf.subarray(at + 46, at + 46 + n).toString('utf8');
    at += 46 + n + extra + comment;
    if (name.endsWith('/')) continue;
    total += size;
    if (total > maxBytes) throw new Error(`the archive unpacks to more than ${maxBytes} bytes`);
    if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) throw new Error('the archive is damaged');
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    if (start + packed > buf.length) throw new Error('the archive is cut short');
    const raw = buf.subarray(start, start + packed);
    let data;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) data = inflateRawSync(raw, { maxOutputLength: Math.max(1, size) });
    else throw new Error(`the archive uses a compression (${method}) not read here`);
    if (data.length !== size || crc32(data) !== buf.readUInt32LE(at - 46 - n - extra - comment + 16)) throw new Error(`the archive's file ${name} does not match its checksum`);
    out.set(name, data);
  }
  return out;
}
