import { BlobReader } from './reader';
import { isAvccSample, MAX_NAL } from './avcc';
import type { MoovInfo, Sample, TrackInfo } from './mp4';
import { plausibleNal } from './h264';
import type { Progress } from './scan';

export interface PlacedSample extends Sample {
  /** Position of the sample in the RECOVERED file. */
  pos: number;
}

export interface PlacedTrack {
  info: TrackInfo;
  samples: PlacedSample[];
  missing: number;
}

const RESYNC_WINDOW = 64 * 1024 * 1024;

/** Fraction of a spread of video samples that are valid H.264 samples when shifted by `delta`. */
async function scoreDelta(reader: BlobReader, video: Sample[], delta: number): Promise<number> {
  const probes = Math.min(40, video.length);
  let ok = 0;
  for (let i = 0; i < probes; i++) {
    const s = video[Math.floor((i * video.length) / probes)];
    if (await isAvccSample(reader, s.offset + delta, s.size)) ok++;
  }
  return ok / probes;
}

/**
 * Searches [from, to) for a position where `first` (and `second`, at its original distance)
 * are valid H.264 samples. Returns the new delta or null.
 */
async function searchDelta(
  reader: BlobReader,
  first: Sample,
  second: Sample | undefined,
  from: number,
  to: number,
  signal?: AbortSignal,
): Promise<number | null> {
  from = Math.max(0, from);
  to = Math.min(reader.size - 5, to);
  for (let p = from; p < to; p++) {
    if ((p & 0xfffff) === 0) signal?.throwIfAborted();
    if (!reader.has(p, 5)) await reader.ensure(p, Math.min(5, reader.size - p));
    const len = reader.u32(p);
    if (len > MAX_NAL || !plausibleNal(reader.u8(p + 4), len)) continue;
    if (!(await isAvccSample(reader, p, first.size))) continue;
    const delta = p - first.offset;
    if (!second || (await isAvccSample(reader, second.offset + delta, second.size))) return delta;
  }
  return null;
}

/** Finds the shift between the original file (that the moov describes) and the recovered file. */
export async function findDelta(
  reader: BlobReader,
  video: Sample[],
  mdatPositions: number[],
  signal?: AbortSignal,
): Promise<number | null> {
  const minOffset = Math.min(...video.slice(0, 64).map((s) => s.offset));
  const candidates = new Set<number>([0]);
  for (const m of mdatPositions) {
    candidates.add(m + 8 - minOffset);
    candidates.add(m + 16 - minOffset);
  }
  let best: { delta: number; score: number } | null = null;
  for (const d of candidates) {
    const score = await scoreDelta(reader, video, d);
    if (!best || score > best.score) best = { delta: d, score };
  }
  if (best && best.score >= 0.5) return best.delta;

  // Brute force: find where one of the first samples really is.
  for (let k = 0; k < Math.min(8, video.length - 1); k++) {
    const d = await searchDelta(reader, video[k], video[k + 1], 0, Math.min(reader.size, 512 * 1024 * 1024), signal);
    if (d !== null && (await scoreDelta(reader, video, d)) >= 0.3) return d;
  }
  return best && best.score > 0 ? best.delta : null;
}

/**
 * Maps every sample described by the moov to a position in the recovered file.
 * Follows shifts caused by fragmented recovery (inserted/missing clusters) by re-syncing on video samples.
 */
export async function placeSamples(
  reader: BlobReader,
  moov: MoovInfo,
  initialDelta: number,
  onProgress?: Progress,
  signal?: AbortSignal,
): Promise<PlacedTrack[]> {
  const videoTrack = moov.tracks.find((t) => t.kind === 'video');
  const breakpoints: Array<{ offset: number; delta: number }> = [{ offset: -Infinity, delta: initialDelta }];
  const placed: PlacedTrack[] = [];

  if (videoTrack) {
    const vt: PlacedTrack = { info: videoTrack, samples: [], missing: 0 };
    const vs = [...videoTrack.samples].sort((a, b) => a.offset - b.offset);
    let delta = initialDelta;
    let cooldown = 0;
    for (let i = 0; i < vs.length; i++) {
      if ((i & 255) === 0) {
        signal?.throwIfAborted();
        onProgress?.(i / vs.length);
      }
      const s = vs[i];
      if (await isAvccSample(reader, s.offset + delta, s.size)) {
        vt.samples.push({ ...s, pos: s.offset + delta });
        continue;
      }
      const inFile = s.offset + delta + s.size <= reader.size;
      if (inFile && cooldown <= 0) {
        const guess = s.offset + delta;
        const d = await searchDelta(reader, s, vs[i + 1], guess - RESYNC_WINDOW, guess + RESYNC_WINDOW, signal);
        if (d !== null) {
          delta = d;
          breakpoints.push({ offset: s.offset, delta });
          vt.samples.push({ ...s, pos: s.offset + delta });
          continue;
        }
        cooldown = 25;
      }
      cooldown--;
      vt.missing++;
    }
    vt.samples.sort((a, b) => a.dts - b.dts);
    placed.push(vt);
  }

  for (const track of moov.tracks.filter((t) => t.kind === 'audio')) {
    const at: PlacedTrack = { info: track, samples: [], missing: 0 };
    let b = 0;
    const sorted = [...track.samples].sort((x, y) => x.offset - y.offset);
    for (const s of sorted) {
      while (b + 1 < breakpoints.length && breakpoints[b + 1].offset <= s.offset) b++;
      const pos = s.offset + breakpoints[b].delta;
      if (pos >= 0 && pos + s.size <= reader.size) at.samples.push({ ...s, pos });
      else at.missing++;
    }
    at.samples.sort((x, y) => x.dts - y.dts);
    placed.push(at);
  }
  onProgress?.(1);
  return placed;
}
