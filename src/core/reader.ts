/**
 * Random-access reader over a Blob/File that keeps a sliding window in memory.
 * Files of several gigabytes are never loaded whole: only the window is.
 */
export class BlobReader {
  private buf: Uint8Array = new Uint8Array(0);
  private start = 0;

  constructor(
    readonly blob: Blob,
    private readonly windowSize = 32 * 1024 * 1024,
  ) {}

  get size(): number {
    return this.blob.size;
  }

  /** Absolute end of the currently loaded window. */
  get windowEnd(): number {
    return this.start + this.buf.length;
  }

  /** True when [pos, pos+len) is inside the current window (synchronous check). */
  has(pos: number, len: number): boolean {
    return pos >= this.start && pos + len <= this.start + this.buf.length;
  }

  /** Loads a window that covers [pos, pos+len). Returns false when the range is outside the file. */
  async ensure(pos: number, len: number): Promise<boolean> {
    if (pos < 0 || len < 0 || pos + len > this.size) return false;
    if (this.has(pos, len)) return true;
    const end = Math.min(this.size, pos + Math.max(len, this.windowSize));
    this.buf = new Uint8Array(await this.blob.slice(pos, end).arrayBuffer());
    this.start = pos;
    return true;
  }

  /** Byte at an absolute position; the caller must have ensured it. */
  u8(pos: number): number {
    return this.buf[pos - this.start];
  }

  /** Big-endian uint32 at an absolute position; the caller must have ensured it. */
  u32(pos: number): number {
    const i = pos - this.start;
    const b = this.buf;
    return b[i] * 0x1000000 + ((b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]);
  }

  /** View (no copy) into the window; the caller must have ensured it. */
  view(pos: number, len: number): Uint8Array {
    const i = pos - this.start;
    return this.buf.subarray(i, i + len);
  }

  /** Copy of the bytes [pos, pos+len). */
  async read(pos: number, len: number): Promise<Uint8Array<ArrayBuffer>> {
    if (len > this.windowSize / 2) {
      return new Uint8Array(await this.blob.slice(pos, pos + len).arrayBuffer());
    }
    if (!(await this.ensure(pos, len))) throw new RangeError(`Read outside file at ${pos}`);
    return this.view(pos, len).slice();
  }
}
