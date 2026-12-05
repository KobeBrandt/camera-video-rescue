/** Parser for the parts of an MP4 'moov' box needed to locate every audio/video sample. */

export interface Sample {
  /** Byte offset in the ORIGINAL file (before any damage/shift). */
  offset: number;
  size: number;
  /** Decode time, in track timescale units. */
  dts: number;
  /** Composition (presentation) time, in track timescale units. */
  cts: number;
  duration: number;
  isKey: boolean;
}

export interface TrackInfo {
  kind: 'video' | 'audio';
  codec: string; // sample entry fourcc, e.g. avc1 / mp4a
  timescale: number;
  samples: Sample[];
  width?: number;
  height?: number;
  avcC?: Uint8Array<ArrayBuffer>;
  sampleRate?: number;
  channels?: number;
  /** AudioSpecificConfig taken from esds. */
  asc?: Uint8Array<ArrayBuffer>;
}

export interface MoovInfo {
  tracks: TrackInfo[];
}

interface Box {
  type: string;
  start: number; // payload start
  end: number;
}

class View {
  readonly dv: DataView;
  constructor(readonly b: Uint8Array) {
    this.dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  }
  u8(p: number) {
    return this.b[p];
  }
  u16(p: number) {
    return this.dv.getUint16(p);
  }
  u32(p: number) {
    return this.dv.getUint32(p);
  }
  u64(p: number) {
    return this.dv.getUint32(p) * 2 ** 32 + this.dv.getUint32(p + 4);
  }
  i32(p: number) {
    return this.dv.getInt32(p);
  }
  type(p: number) {
    return String.fromCharCode(this.b[p], this.b[p + 1], this.b[p + 2], this.b[p + 3]);
  }
}

function children(v: View, start: number, end: number): Box[] {
  const out: Box[] = [];
  let p = start;
  while (p + 8 <= end) {
    let size = v.u32(p);
    const type = v.type(p + 4);
    let header = 8;
    if (size === 1) {
      size = v.u64(p + 8);
      header = 16;
    } else if (size === 0) {
      size = end - p;
    }
    if (size < header || p + size > end) break;
    out.push({ type, start: p + header, end: p + size });
    p += size;
  }
  return out;
}

function child(v: View, box: Box | undefined, type: string): Box | undefined {
  if (!box) return undefined;
  return children(v, box.start, box.end).find((c) => c.type === type);
}

function path(v: View, box: Box | undefined, ...types: string[]): Box | undefined {
  let cur = box;
  for (const t of types) cur = child(v, cur, t);
  return cur;
}

/** Reads an MPEG-4 descriptor length (1-4 bytes of 7 bits). */
function descLen(v: View, p: number): [number, number] {
  let len = 0;
  for (let i = 0; i < 4; i++) {
    const b = v.u8(p + i);
    len = (len << 7) | (b & 0x7f);
    if (!(b & 0x80)) return [len, p + i + 1];
  }
  return [len, p + 4];
}

/** Finds the DecoderSpecificInfo (AudioSpecificConfig) inside an esds box. */
function parseEsds(v: View, box: Box): Uint8Array<ArrayBuffer> | undefined {
  let p = box.start + 4; // version + flags
  if (v.u8(p) !== 0x03) return undefined;
  let [, q] = descLen(v, p + 1);
  q += 2; // ES_ID
  const flags = v.u8(q++);
  if (flags & 0x80) q += 2;
  if (flags & 0x40) q += 1 + v.u8(q);
  if (flags & 0x20) q += 2;
  if (v.u8(q) !== 0x04) return undefined;
  [, p] = descLen(v, q + 1);
  p += 13; // objectType, streamType, bufferSize, maxBitrate, avgBitrate
  if (v.u8(p) !== 0x05) return undefined;
  const [len, s] = descLen(v, p + 1);
  return v.b.slice(s, s + len);
}

function parseStsd(v: View, stsd: Box, track: Partial<TrackInfo>): void {
  const entry = children(v, stsd.start + 8, stsd.end)[0];
  if (!entry) return;
  track.codec = entry.type;
  if (track.kind === 'video') {
    // VisualSampleEntry: 6 reserved + 2 dref + 16 predefined/reserved, then width/height
    track.width = v.u16(entry.start + 24);
    track.height = v.u16(entry.start + 26);
    const avcC = children(v, entry.start + 78, entry.end).find((c) => c.type === 'avcC');
    if (avcC) track.avcC = v.b.slice(avcC.start, avcC.end);
  } else {
    // AudioSampleEntry: 6 reserved + 2 dref + 8 reserved, then channels, samplesize, ..., samplerate (16.16)
    const version = v.u16(entry.start + 8);
    track.channels = v.u16(entry.start + 16);
    track.sampleRate = v.u32(entry.start + 24) >>> 16;
    const extra = version === 1 ? 16 : version === 2 ? 36 : 0;
    const kids = children(v, entry.start + 28 + extra, entry.end);
    let esds = kids.find((c) => c.type === 'esds');
    const wave = kids.find((c) => c.type === 'wave');
    if (!esds && wave) esds = children(v, wave.start, wave.end).find((c) => c.type === 'esds');
    if (esds) track.asc = parseEsds(v, esds);
  }
}

function buildSamples(v: View, stbl: Box): Sample[] {
  const stsz = child(v, stbl, 'stsz');
  const stsc = child(v, stbl, 'stsc');
  const stco = child(v, stbl, 'stco') ?? child(v, stbl, 'co64');
  const stts = child(v, stbl, 'stts');
  if (!stsz || !stsc || !stco || !stts) return [];
  const ctts = child(v, stbl, 'ctts');
  const stss = child(v, stbl, 'stss');

  const fixedSize = v.u32(stsz.start + 4);
  const count = v.u32(stsz.start + 8);
  const sizes = new Array<number>(count);
  for (let i = 0; i < count; i++) sizes[i] = fixedSize || v.u32(stsz.start + 12 + i * 4);

  const is64 = stco.type === 'co64';
  const chunkCount = v.u32(stco.start + 4);
  const chunkOffset = (i: number) =>
    is64 ? v.u64(stco.start + 8 + i * 8) : v.u32(stco.start + 8 + i * 4);

  const stscCount = v.u32(stsc.start + 4);
  const samples: Sample[] = [];
  let s = 0;
  for (let e = 0; e < stscCount && s < count; e++) {
    const first = v.u32(stsc.start + 8 + e * 12) - 1;
    const perChunk = v.u32(stsc.start + 12 + e * 12);
    const nextFirst = e + 1 < stscCount ? v.u32(stsc.start + 8 + (e + 1) * 12) - 1 : chunkCount;
    for (let c = first; c < nextFirst && s < count; c++) {
      let off = chunkOffset(c);
      for (let k = 0; k < perChunk && s < count; k++, s++) {
        samples.push({ offset: off, size: sizes[s], dts: 0, cts: 0, duration: 0, isKey: !stss });
        off += sizes[s];
      }
    }
  }

  let dts = 0;
  let i = 0;
  const sttsCount = v.u32(stts.start + 4);
  for (let e = 0; e < sttsCount; e++) {
    const n = v.u32(stts.start + 8 + e * 8);
    const delta = v.u32(stts.start + 12 + e * 8);
    for (let k = 0; k < n && i < samples.length; k++, i++) {
      samples[i].dts = dts;
      samples[i].cts = dts;
      samples[i].duration = delta;
      dts += delta;
    }
  }

  if (ctts) {
    const version = v.u8(ctts.start);
    const n = v.u32(ctts.start + 4);
    i = 0;
    for (let e = 0; e < n; e++) {
      const cnt = v.u32(ctts.start + 8 + e * 8);
      const off = version === 0 ? v.u32(ctts.start + 12 + e * 8) : v.i32(ctts.start + 12 + e * 8);
      for (let k = 0; k < cnt && i < samples.length; k++, i++) samples[i].cts = samples[i].dts + off;
    }
  }

  if (stss) {
    const n = v.u32(stss.start + 4);
    for (let e = 0; e < n; e++) {
      const idx = v.u32(stss.start + 8 + e * 4) - 1;
      if (samples[idx]) samples[idx].isKey = true;
    }
  }
  return samples;
}

/** Parses a complete 'moov' box (bytes including its 8-byte header). */
export function parseMoov(bytes: Uint8Array): MoovInfo {
  const v = new View(bytes);
  const moov: Box = { type: 'moov', start: 8, end: bytes.length };
  const tracks: TrackInfo[] = [];
  for (const trak of children(v, moov.start, moov.end).filter((b) => b.type === 'trak')) {
    const mdia = child(v, trak, 'mdia');
    const hdlr = child(v, mdia, 'hdlr');
    const mdhd = child(v, mdia, 'mdhd');
    if (!hdlr || !mdhd) continue;
    const handler = v.type(hdlr.start + 8);
    if (handler !== 'vide' && handler !== 'soun') continue;
    const timescale = v.u8(mdhd.start) === 1 ? v.u32(mdhd.start + 20) : v.u32(mdhd.start + 12);
    const stbl = path(v, mdia, 'minf', 'stbl');
    if (!stbl) continue;
    const track: Partial<TrackInfo> = { kind: handler === 'vide' ? 'video' : 'audio', timescale };
    const stsd = child(v, stbl, 'stsd');
    if (stsd) parseStsd(v, stsd, track);
    track.samples = buildSamples(v, stbl);
    if (track.codec && track.samples.length) tracks.push(track as TrackInfo);
  }
  return { tracks };
}

/** Quick structural check: does this look like the start of a real moov box? */
export function looksLikeMoov(head: Uint8Array): boolean {
  if (head.length < 16) return false;
  const v = new View(head);
  const size = v.u32(0);
  if (size < 100 || size > 256 * 1024 * 1024) return false;
  if (v.type(4) !== 'moov') return false;
  const firstChild = v.type(12);
  return ['mvhd', 'trak', 'udta', 'uuid', 'iods', 'meta'].includes(firstChild);
}
