import { BlobReader } from './reader';
import { MAX_NAL } from './avcc';
import {
  isIntraSlice,
  NAL_AUD,
  NAL_IDR,
  NAL_PPS,
  NAL_SEI,
  NAL_SLICE,
  NAL_SPS,
  parseSliceHeader,
  plausibleNal,
  plausibleSps,
  type Pps,
  type SliceHeader,
  type Sps,
} from './h264';
import type { Progress } from './scan';

/** One video frame (H.264 access unit) found in the raw data. */
export interface CarvedFrame {
  pos: number;
  size: number;
  isIdr: boolean;
  isIntra: boolean;
  /** Absolute picture order: frames are shown sorted by this value. */
  order: number;
  sliceType: number;
  frameNum: number;
  pocLsb: number;
  isRef: boolean;
}

/** Bytes between two video frames (or after the last one): usually an audio chunk. */
export interface Gap {
  start: number;
  end: number;
  /** Index (in `frames`) of the video frame right after the gap; frames.length for the tail. */
  nextFrame: number;
}

export interface CarveResult {
  frames: CarvedFrame[];
  /** Number of times the scanner lost and re-found the video stream (audio chunks, damage). */
  resyncs: number;
  /** Bytes that were not part of any video frame (audio, JPEG, headers, damage). */
  skippedBytes: number;
  /** Non-video runs between frames, in file order (where the audio is). */
  gaps: Gap[];
}

/** A possible frame: an access unit that seems to start at `pos`. */
interface Node {
  pos: number;
  end: number;
  slice: SliceHeader;
  score: number;
  /** Bytes covered by the chain ending here: breaks ties in favour of the real, larger frame. */
  bytes: number;
  prev: number; // index of the chosen predecessor, -1 = none
}

/** Score cost of a break in the frame_num sequence (lost frames or damage). */
const BREAK_PENALTY = 4;

/**
 * Collects every H.264 access unit stored in MP4 style (4-byte big-endian length before each
 * NAL unit) and skips everything in between (audio chunks, JPEG thumbnail, box headers, damage).
 *
 * 1. Every byte position that could start a frame is tested: the NAL chain must lead to a
 *    slice whose header is fully valid (all ranges, CABAC alignment) and starts a picture.
 *    Audio or slice data can still pass this by chance.
 * 2. Among all those candidates, the longest chain of non-overlapping frames with a consistent
 *    frame_num sequence is chosen (dynamic programming). frame_num increases by one after
 *    every reference frame and resets at IDR frames, so random look-alikes cannot form a chain,
 *    and a fake frame that swallows real frames always loses against those real frames.
 */
export async function carveFrames(
  reader: BlobReader,
  sps: Sps,
  pps: Pps,
  onProgress?: Progress,
  signal?: AbortSignal,
): Promise<CarveResult> {
  const spsMap = new Map([[sps.id, sps]]);
  const ppsMap = new Map([[pps.id, pps]]);
  const maxFrameNum = 2 ** sps.log2MaxFrameNum;
  const size = reader.size;

  const readNal = async (p: number, len: number) => {
    await reader.ensure(p + 4, Math.min(len, 128));
    return reader.view(p + 4, Math.min(len, 128));
  };

  const sliceAt = async (p: number, len: number): Promise<SliceHeader | null> =>
    parseSliceHeader(await readNal(p, len), spsMap, ppsMap);

  /** Basic check of the NAL that starts at p, without parameter sets. Returns its length or -1. */
  const basicNal = async (p: number): Promise<number> => {
    if (!(await reader.ensure(p, 5))) return -1;
    const len = reader.u32(p);
    if (len > MAX_NAL || p + 4 + len > size || !plausibleNal(reader.u8(p + 4), len)) return -1;
    return len;
  };

  /** Reads the NAL chain at p up to the first slice, which must start a picture; returns the frame. */
  const probe = async (p: number): Promise<{ slice: SliceHeader; end: number } | null> => {
    let q = p;
    for (let n = 0; n < 8; n++) {
      const len = await basicNal(q);
      if (len < 0) return null;
      const type = reader.u8(q + 4) & 31;
      if (type === NAL_SLICE || type === NAL_IDR) {
        const slice = await sliceAt(q, len);
        if (!slice || slice.firstMb !== 0) return null;
        q += 4 + len;
        // further slices of the same picture
        for (;;) {
          const l2 = await basicNal(q);
          if (l2 < 0) break;
          const t2 = reader.u8(q + 4) & 31;
          if (t2 !== NAL_SLICE && t2 !== NAL_IDR) break;
          const sh = await sliceAt(q, l2);
          if (!sh || sh.firstMb === 0 || sh.frameNum !== slice.frameNum) break;
          q += 4 + l2;
        }
        return { slice, end: q };
      }
      if (type === NAL_SPS && !plausibleSps(await readNal(q, len))) return null;
      if (type !== NAL_SEI && type !== NAL_PPS && type !== NAL_AUD && type !== NAL_SPS) return null;
      q += 4 + len;
    }
    return null;
  };

  /** frame_num the frame after `s` must carry. */
  const nextFrameNum = (s: SliceHeader) => (s.isRef ? (s.frameNum + 1) % maxFrameNum : s.frameNum);

  // ---- pass 1: candidates + dynamic programming, in file order ----
  const nodes: Node[] = [];
  const pending: number[] = []; // node indices not yet usable as predecessors, kept sorted by end
  const bestByNextFn = new Map<number, number>(); // expected frame_num -> best node index
  let bestOverall = -1;

  const better = (a: number, b: number | undefined) =>
    b === undefined || b < 0 || nodes[a].score > nodes[b].score || (nodes[a].score === nodes[b].score && nodes[a].bytes > nodes[b].bytes);

  const activateUpTo = (pos: number) => {
    while (pending.length && nodes[pending[0]].end <= pos) {
      const i = pending.shift()!;
      const n = nodes[i];
      const key = nextFrameNum(n.slice);
      const cur = bestByNextFn.get(key);
      if (better(i, cur)) bestByNextFn.set(key, i);
      if (better(i, bestOverall)) bestOverall = i;
    }
  };

  const insertPending = (i: number) => {
    const end = nodes[i].end;
    let lo = 0;
    let hi = pending.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (nodes[pending[mid]].end <= end) lo = mid + 1;
      else hi = mid;
    }
    pending.splice(lo, 0, i);
  };

  let p = 0;
  let nextReport = 0;
  while (p + 5 <= size) {
    await reader.ensure(p, Math.min(size - p, 1024 * 1024));
    const limit = Math.min(reader.windowEnd, size) - 5;
    let found = -1;
    for (; p <= limit; p++) {
      if (reader.u8(p) !== 0) continue; // a NAL length below 8 MiB starts with a zero byte
      const len = reader.u32(p);
      if (len <= MAX_NAL && p + 4 + len <= size && plausibleNal(reader.u8(p + 4), len)) {
        found = p;
        break;
      }
    }
    if (p >= nextReport) {
      signal?.throwIfAborted();
      onProgress?.((p / size) * 0.98);
      nextReport = p + 8 * 1024 * 1024;
    }
    if (found < 0) continue;
    p = found + 1;
    const frame = await probe(found);
    if (!frame) continue;

    activateUpTo(found);
    const sh = frame.slice;
    const own = frame.end - found;
    let score = sh.isIdr ? 1 : 1 - BREAK_PENALTY; // a stream should start at an IDR
    let bytes = own;
    let prev = -1;
    const linked = bestByNextFn.get(sh.frameNum);
    if (linked !== undefined) {
      score = nodes[linked].score + 1;
      bytes = nodes[linked].bytes + own;
      prev = linked;
    }
    if (bestOverall >= 0) {
      // IDR frames start a new sequence for free; any other frame after a break pays a penalty
      const viaBreak = nodes[bestOverall].score + 1 - (sh.isIdr ? 0 : BREAK_PENALTY);
      const viaBytes = nodes[bestOverall].bytes + own;
      if (viaBreak > score || (viaBreak === score && viaBytes > bytes)) {
        score = viaBreak;
        bytes = viaBytes;
        prev = bestOverall;
      }
    }
    nodes.push({ pos: found, end: frame.end, slice: sh, score, bytes, prev });
    insertPending(nodes.length - 1);
  }

  // ---- pass 2: walk back the best chain ----
  activateUpTo(Infinity);
  const chain: Node[] = [];
  for (let i = bestOverall; i >= 0; i = nodes[i].prev) chain.push(nodes[i]);
  chain.reverse();

  // ---- picture order count (H.264 8.2.1) to get display order ----
  const maxPocLsb = 2 ** sps.log2MaxPocLsb;
  let prevPocMsb = 0;
  let prevPocLsb = 0;
  let pocBase = 0;
  let maxOrder = -2;
  const frames: CarvedFrame[] = [];
  let resyncs = 0;
  let covered = 0;
  chain.forEach((n, i) => {
    const sh = n.slice;
    if (sh.isIdr) {
      prevPocMsb = 0;
      prevPocLsb = 0;
      pocBase = maxOrder + 2;
    }
    let poc = i * 2; // poc types 1/2: output order == decode order
    if (sps.pocType === 0) {
      let msb = prevPocMsb;
      if (sh.pocLsb < prevPocLsb && prevPocLsb - sh.pocLsb >= maxPocLsb / 2) msb += maxPocLsb;
      else if (sh.pocLsb > prevPocLsb && sh.pocLsb - prevPocLsb > maxPocLsb / 2) msb -= maxPocLsb;
      poc = msb + sh.pocLsb;
      if (sh.isRef) {
        prevPocMsb = msb;
        prevPocLsb = sh.pocLsb;
      }
    }
    const order = pocBase + poc;
    maxOrder = Math.max(maxOrder, order);
    if (i > 0 && chain[i - 1].end !== n.pos) resyncs++;
    covered += n.end - n.pos;
    frames.push({
      pos: n.pos,
      size: n.end - n.pos,
      isIdr: sh.isIdr,
      isIntra: isIntraSlice(sh.sliceType),
      order,
      sliceType: sh.sliceType,
      frameNum: sh.frameNum,
      pocLsb: sh.pocLsb,
      isRef: sh.isRef,
    });
  });
  const gaps: Gap[] = [];
  frames.forEach((f, i) => {
    const prevEnd = i === 0 ? 0 : frames[i - 1].pos + frames[i - 1].size;
    if (f.pos > prevEnd) gaps.push({ start: prevEnd, end: f.pos, nextFrame: i });
  });
  const last = frames.at(-1);
  if (last && last.pos + last.size < size) gaps.push({ start: last.pos + last.size, end: size, nextFrame: frames.length });
  onProgress?.(1);
  return { frames, resyncs, skippedBytes: size - covered, gaps };
}
