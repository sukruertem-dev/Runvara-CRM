import { crc32, createDeflateRaw, inflateRawSync } from 'node:zlib';

// The ZIP container of XLSX (APPNOTE 6.3), just what an Office file needs: deflated entries written as a stream with
// data descriptors (so a sheet of any size is never held in memory), and a reader for uploaded files.

export type Sink = (chunk: Buffer) => void;

interface Entry { name: Buffer; crc: number; compressed: number; size: number; offset: number; method: number }

const u16 = (n: number): Buffer => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
const u32 = (n: number): Buffer => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
/** A fixed DOS time (1 Jan 2020): the content, not the clock, makes the file. */
const DOS_TIME = u16(0);
const DOS_DATE = u16(((2020 - 1980) << 9) | (1 << 5) | 1);
const FLAG_DESCRIPTOR_UTF8 = 0x0008 | 0x0800;

export class ZipWriter {
  private readonly entries: Entry[] = [];
  private offset = 0;
  private busy = false;

  constructor(private readonly sink: Sink) {}

  private out(b: Buffer): void {
    this.offset += b.length;
    this.sink(b);
  }

  private header(name: Buffer): void {
    this.out(Buffer.concat([u32(0x04034b50), u16(20), u16(FLAG_DESCRIPTOR_UTF8), u16(8), DOS_TIME, DOS_DATE, u32(0), u32(0), u32(0), u16(name.length), u16(0), name]));
  }

  /** A deflated entry fed in pieces; `end()` resolves once its data descriptor is written. */
  stream(path: string): { write: (data: string | Buffer) => Promise<void>; end: () => Promise<void> } {
    if (this.busy) throw new Error('one zip entry at a time');
    this.busy = true;
    const name = Buffer.from(path, 'utf8');
    const offset = this.offset;
    this.header(name);
    let crc = 0;
    let size = 0;
    let compressed = 0;
    const deflate = createDeflateRaw({ level: 6 });
    deflate.on('data', (c: Buffer) => { compressed += c.length; this.out(c); });
    const done = new Promise<void>((resolve, reject) => { deflate.on('end', resolve); deflate.on('error', reject); });
    return {
      write: (data) => {
        const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
        crc = crc32(buf, crc);
        size += buf.length;
        return new Promise((resolve) => { if (deflate.write(buf)) resolve(); else deflate.once('drain', () => { resolve(); }); });
      },
      end: async () => {
        deflate.end();
        await done;
        this.out(Buffer.concat([u32(0x08074b50), u32(crc), u32(compressed), u32(size)]));
        this.entries.push({ name, crc, compressed, size, offset, method: 8 });
        this.busy = false;
      },
    };
  }

  async file(path: string, data: string | Buffer): Promise<void> {
    const s = this.stream(path);
    await s.write(data);
    await s.end();
  }

  /** The central directory; nothing may be added after. */
  finish(): void {
    const start = this.offset;
    for (const e of this.entries) {
      this.out(Buffer.concat([
        u32(0x02014b50), u16(20), u16(20), u16(FLAG_DESCRIPTOR_UTF8), u16(e.method), DOS_TIME, DOS_DATE, u32(e.crc), u32(e.compressed), u32(e.size),
        u16(e.name.length), u16(0), u16(0), u16(0), u16(0), u32(0), u32(e.offset), e.name,
      ]));
    }
    const size = this.offset - start;
    this.out(Buffer.concat([u32(0x06054b50), u16(0), u16(0), u16(this.entries.length), u16(this.entries.length), u32(size), u32(start), u16(0)]));
  }
}

/** The entries of a ZIP file by name (stored or deflated). Throws on anything else: the upload is not an Office file. */
export function readZip(buf: Buffer, maxUncompressed = 200 * 1024 * 1024): Map<string, Buffer> {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('not a zip file');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = new Map<string, Buffer>();
  let total = 0;
  for (let n = 0; n < count; n += 1) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new Error('corrupt zip directory');
    const method = buf.readUInt16LE(p + 10);
    const compressed = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    p += 46 + nameLen + extraLen + commentLen;
    total += size;
    // A zip bomb (a small file claiming gigabytes) is refused before anything is inflated.
    if (total > maxUncompressed) throw new Error('the file unpacks to more than allowed');
    if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) throw new Error('corrupt zip entry');
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + compressed);
    if (method === 0) out.set(name, Buffer.from(data));
    else if (method === 8) {
      const inflated = inflateRawSync(data, { maxOutputLength: Math.max(size, 1) });
      out.set(name, inflated);
    } else throw new Error(`unsupported zip method ${String(method)}`);
  }
  return out;
}
