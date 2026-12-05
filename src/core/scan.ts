import { BlobReader } from './reader';
import { looksLikeMoov } from './mp4';
import { NAL_PPS, NAL_SPS, parsePps, parseSps, plausibleSps } from './h264';

export interface ScanResult {
  /** Absolute positions of plausible 'moov' boxes (position of the size field). */
  moovPositions: number[];
  /** Absolute positions of 'mdat' box headers (position of the size field). */
  mdatPositions: number[];
  /** Absolute position of a JPEG start (FF D8 FF) at the beginning of the file, if any. */
  startsWithJpeg: boolean;
  /** Distinct in-band SPS / PPS NAL units found in the data, with how often each was seen. */
  sps: ParamSet[];
  pps: ParamSet[];
}

export interface ParamSet {
  nal: Uint8Array<ArrayBuffer>;
  count: number;
}

export type Progress = (fraction: number, message?: string) => void;

const CHUNK = 32 * 1024 * 1024;
const OVERLAP = 1024;

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function addUnique(list: ParamSet[], nal: Uint8Array<ArrayBuffer>, max = 64): void {
  const found = list.find((x) => sameBytes(x.nal, nal));
  if (found) found.count++;
  else if (list.length < max) list.push({ nal, count: 1 });
}

/** The most frequently seen parameter sets: real ones repeat, random look-alikes do not. */
export function bestParamSets(scan: ScanResult): { sps: Uint8Array<ArrayBuffer>; pps: Uint8Array<ArrayBuffer> } | null {
  const spsSorted = [...scan.sps].sort((a, b) => b.count - a.count);
  for (const s of spsSorted) {
    const spsId = parseSps(s.nal).id;
    const pps = scan.pps
      .filter((p) => parsePps(p.nal).spsId === spsId)
      .sort((a, b) => b.count - a.count)[0];
    if (pps) return { sps: s.nal, pps: pps.nal };
  }
  return null;
}

function u32(b: Uint8Array, i: number): number {
  return b[i] * 0x1000000 + ((b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]);
}

/** Looks for an SPS or PPS stored as a 4-byte length-prefixed NAL ending right at `h` (the NAL header). */
function tryParamSet(b: Uint8Array, h: number, out: ScanResult): void {
  if (h < 4) return;
  const len = u32(b, h - 4);
  if (len < 2 || len > 256 || h + len > b.length) return;
  const nal = b.slice(h, h + len);
  const type = nal[0] & 31;
  try {
    if (type === NAL_SPS && plausibleSps(nal)) {
      const sps = parseSps(nal);
      if (sps.width >= 64 && sps.width <= 8192 && sps.height >= 64 && sps.height <= 8192) addUnique(out.sps, nal);
    } else if (type === NAL_PPS) {
      const pps = parsePps(nal);
      if (pps.id < 256 && pps.spsId < 32) addUnique(out.pps, nal);
    }
  } catch {
    /* not a parameter set */
  }
}

function scanWindow(b: Uint8Array, base: number, out: ScanResult): void {
  // 'moov' / 'mdat' box types
  for (let i = b.indexOf(0x6d, 4); i !== -1 && i + 12 <= b.length; i = b.indexOf(0x6d, i + 1)) {
    const t1 = b[i + 1];
    const t2 = b[i + 2];
    const t3 = b[i + 3];
    if (t1 === 0x6f && t2 === 0x6f && t3 === 0x76) {
      if (looksLikeMoov(b.subarray(i - 4, i + 16))) out.moovPositions.push(base + i - 4);
    } else if (t1 === 0x64 && t2 === 0x61 && t3 === 0x74) {
      out.mdatPositions.push(base + i - 4);
    }
  }
  // In-band SPS (0x67/0x47/0x27) and PPS (0x68/0x48/0x28) with a 4-byte length prefix 00 00 00 xx
  {
    for (let i = b.indexOf(0, 0); i !== -1 && i + 6 <= b.length; i = b.indexOf(0, i + 1)) {
      if (b[i + 1] !== 0 || b[i + 2] !== 0) continue;
      const h = b[i + 4];
      if (h === 0x67 || h === 0x47 || h === 0x27 || h === 0x68 || h === 0x48 || h === 0x28) tryParamSet(b, i + 4, out);
      i += 2;
    }
  }
}

/** One linear pass over the file looking for MP4 structures and H.264 parameter sets. */
export async function scanFile(reader: BlobReader, onProgress?: Progress, signal?: AbortSignal): Promise<ScanResult> {
  const out: ScanResult = { moovPositions: [], mdatPositions: [], startsWithJpeg: false, sps: [], pps: [] };
  const size = reader.size;
  if (size >= 3) {
    const head = new Uint8Array(await reader.blob.slice(0, 3).arrayBuffer());
    out.startsWithJpeg = head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
  }
  for (let pos = 0; pos < size; pos += CHUNK) {
    signal?.throwIfAborted();
    const start = Math.max(0, pos - OVERLAP);
    const end = Math.min(size, pos + CHUNK);
    const b = new Uint8Array(await reader.blob.slice(start, end).arrayBuffer());
    const before = { moov: out.moovPositions.length, mdat: out.mdatPositions.length };
    scanWindow(b, start, out);
    // drop duplicates produced by the overlap
    out.moovPositions = dedupe(out.moovPositions, before.moov);
    out.mdatPositions = dedupe(out.mdatPositions, before.mdat);
    onProgress?.(end / size);
  }
  return out;
}

function dedupe(list: number[], from: number): number[] {
  const seen = new Set(list.slice(0, from));
  return list.filter((x, i) => i < from || !seen.has(x) && (seen.add(x), true));
}
