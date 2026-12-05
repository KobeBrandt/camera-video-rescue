import type { StreamTargetChunk } from 'mediabunny';
import { BlobReader } from './reader';
import { bestParamSets, scanFile, type Progress, type ScanResult } from './scan';
import { parseMoov, type MoovInfo, type TrackInfo } from './mp4';
import { findDelta, placeSamples } from './locate';
import { carveFrames } from './carve';
import { buildAvcC, parseAvcC, parsePps, parseSps } from './h264';
import { writeMp4, type AudioConfig, type MuxStats, type PacketRef, type VideoConfig } from './mux';

export type Plan = 'index' | 'carve' | 'needs-reference';

export interface Analysis {
  plan: Plan;
  fileSize: number;
  startsWithJpeg: boolean;
  /** Human-readable findings, shown in the UI. */
  notes: string[];
  moov?: MoovInfo;
  delta?: number;
  video?: VideoConfig;
  audio?: AudioConfig;
  /** Duration announced by the camera's index (seconds), when it was found. */
  indexedDuration?: number;
}

export interface ExtractReport extends MuxStats {
  plan: Plan;
  missingVideo: number;
  resyncs?: number;
}

const MAX_MOOV = 64 * 1024 * 1024;

export interface AnalyseOptions {
  /** A healthy clip from the same camera (same resolution), used to borrow SPS/PPS when needed. */
  reference?: Blob;
  /** Frame rate used when the camera's index is missing. */
  frameRate?: number;
  onProgress?: Progress;
  signal?: AbortSignal;
}

async function readMoovs(reader: BlobReader, positions: number[]): Promise<Array<{ pos: number; info: MoovInfo }>> {
  const found: Array<{ pos: number; info: MoovInfo }> = [];
  for (const pos of positions) {
    await reader.ensure(pos, 8);
    const size = reader.u32(pos);
    if (size > MAX_MOOV || pos + size > reader.size) continue;
    try {
      const info = parseMoov(await reader.read(pos, size));
      if (info.tracks.some((t) => t.kind === 'video' && t.avcC)) found.push({ pos, info });
    } catch {
      /* damaged or false positive */
    }
  }
  return found;
}

function videoTrack(m: MoovInfo): TrackInfo | undefined {
  return m.tracks.find((t) => t.kind === 'video' && t.avcC);
}

function trackDuration(t: TrackInfo): number {
  const last = t.samples.reduce((a, s) => Math.max(a, s.dts + s.duration), 0);
  return last / t.timescale;
}

function audioConfig(t: TrackInfo | undefined): AudioConfig | undefined {
  if (!t?.asc || t.codec !== 'mp4a') return undefined;
  return { asc: t.asc, sampleRate: t.sampleRate ?? 48000, channels: t.channels ?? 2 };
}

/** Takes SPS/PPS from a healthy reference clip from the same camera. */
async function referenceAvcC(reference: Blob, signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const r = new BlobReader(reference);
  const scan = await scanFile(r, undefined, signal);
  const moovs = await readMoovs(r, scan.moovPositions);
  for (const m of moovs) {
    const v = videoTrack(m.info);
    if (v?.avcC) return v.avcC;
  }
  return undefined;
}

function describeSize(bytes: number): string {
  return bytes > 1e9 ? `${(bytes / 1e9).toFixed(2)} GB` : `${(bytes / 1e6).toFixed(1)} MB`;
}

function formatTime(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = Math.round(seconds % 60);
  return `${m} min ${s.toString().padStart(2, '0')} s`;
}

/** Looks inside the file and decides how the video can be recovered. Reads only; writes nothing. */
export async function analyse(file: Blob, opts: AnalyseOptions = {}): Promise<Analysis> {
  const reader = new BlobReader(file);
  const notes: string[] = [`File size: ${describeSize(file.size)}.`];
  const scan: ScanResult = await scanFile(reader, opts.onProgress, opts.signal);
  const base = { fileSize: file.size, startsWithJpeg: scan.startsWithJpeg, notes };
  if (scan.startsWithJpeg) {
    notes.push('The file starts with a JPEG image (probably the clip’s thumbnail), which is why it opens as a picture.');
  }
  notes.push(`Found ${scan.mdatPositions.length} media-data header(s) and ${scan.moovPositions.length} index (moov) candidate(s).`);

  // 1) Best case: the camera's own index survived somewhere in the file.
  const moovs = (await readMoovs(reader, scan.moovPositions)).sort(
    (a, b) => (videoTrack(b.info)?.samples.length ?? 0) - (videoTrack(a.info)?.samples.length ?? 0),
  );
  for (const m of moovs) {
    const v = videoTrack(m.info)!;
    const delta = await findDelta(reader, v.samples, scan.mdatPositions, opts.signal);
    if (delta === null) continue;
    const { sps } = parseAvcC(v.avcC!);
    const parsed = parseSps(sps[0]);
    const audioTrack = m.info.tracks.find((t) => t.kind === 'audio');
    const indexedDuration = trackDuration(v);
    notes.push(
      `The camera’s index is intact: ${v.samples.length} video frames (${parsed.width}×${parsed.height}), ` +
        `${audioTrack ? `${audioTrack.samples.length} audio frames` : 'no audio'}, ${formatTime(indexedDuration)}.`,
    );
    return {
      ...base,
      plan: 'index',
      moov: m.info,
      delta,
      indexedDuration,
      video: { avcC: v.avcC!, width: parsed.width, height: parsed.height, frameRate: opts.frameRate ?? 25 },
      audio: audioConfig(audioTrack),
    };
  }
  if (moovs.length) notes.push('An index was found but it does not match the data in this file, so it is ignored.');
  else notes.push('No usable index (moov) was found: the video frames will be found by scanning the raw data.');

  // 2) No index: carve the H.264 frames. That needs the stream's SPS/PPS.
  let avcC: Uint8Array<ArrayBuffer> | undefined;
  const inBand = bestParamSets(scan);
  if (inBand) {
    avcC = buildAvcC([inBand.sps], [inBand.pps]);
    notes.push('Video settings (SPS/PPS) were found inside the data.');
  } else if (opts.reference) {
    avcC = await referenceAvcC(opts.reference, opts.signal);
    notes.push(avcC ? 'Video settings (SPS/PPS) were taken from the reference clip.' : 'The reference clip has no readable video settings.');
  }
  if (!avcC) {
    notes.push('Add a healthy video recorded with the same camera and the same resolution / frame rate as a reference clip.');
    return { ...base, plan: 'needs-reference' };
  }
  const { sps } = parseAvcC(avcC);
  const parsed = parseSps(sps[0]);
  notes.push(`Video: H.264 ${parsed.width}×${parsed.height}. Without the index the audio cannot be cut into frames, so the result has video only.`);
  return {
    ...base,
    plan: 'carve',
    video: { avcC, width: parsed.width, height: parsed.height, frameRate: opts.frameRate ?? 25 },
  };
}

function indexPackets(tracks: Awaited<ReturnType<typeof placeSamples>>): PacketRef[] {
  const v = tracks.find((t) => t.info.kind === 'video');
  const a = tracks.find((t) => t.info.kind === 'audio');
  const vBase = v?.info.samples.length ? Math.min(...v.info.samples.slice(0, 64).map((s) => s.cts)) / v.info.timescale : 0;
  const aBase = a?.info.samples.length ? a.info.samples[0].dts / a.info.timescale : vBase;
  const base = Math.min(vBase, aBase);
  const list: Array<PacketRef & { dts: number }> = [];
  for (const t of [v, a]) {
    if (!t) continue;
    const ts = t.info.timescale;
    for (const s of t.samples) {
      list.push({
        kind: t.info.kind,
        pos: s.pos,
        size: s.size,
        timestamp: s.cts / ts - base,
        duration: s.duration / ts,
        key: s.isKey,
        dts: s.dts / ts,
      });
    }
  }
  // interleave by decode time; stable sort keeps each track in decode order
  return list.sort((x, y) => x.dts - y.dts);
}

/** Writes the recovered MP4 into `writable`. */
export async function extract(
  file: Blob,
  analysis: Analysis,
  writable: WritableStream<StreamTargetChunk>,
  onProgress?: Progress,
  signal?: AbortSignal,
  onStage?: (stage: string) => void,
): Promise<ExtractReport> {
  const reader = new BlobReader(file);
  if (!analysis.video) throw new Error('Nothing to extract: run the analysis first.');

  if (analysis.plan === 'index' && analysis.moov && analysis.delta !== undefined) {
    onStage?.('Locating every frame listed in the index');
    const tracks = await placeSamples(reader, analysis.moov, analysis.delta, (f) => onProgress?.(f * 0.2), signal);
    const missingVideo = tracks.find((t) => t.info.kind === 'video')?.missing ?? 0;
    onStage?.('Writing the MP4 file');
    const stats = await writeMp4(
      reader,
      indexPackets(tracks),
      analysis.video,
      analysis.audio ?? null,
      writable,
      (f) => onProgress?.(0.2 + f * 0.8),
      signal,
    );
    return { ...stats, plan: 'index', missingVideo };
  }

  if (analysis.plan === 'carve') {
    const { sps, pps } = parseAvcC(analysis.video.avcC);
    onStage?.('Scanning the raw data for video frames');
    const carved = await carveFrames(reader, parseSps(sps[0]), parsePps(pps[0]), (f) => onProgress?.(f * 0.5), signal);
    let frames = carved.frames;
    const hasIdr = frames.some((f) => f.isIdr);
    const isKey = (f: (typeof frames)[number]) => (hasIdr ? f.isIdr : f.isIntra);
    const first = frames.findIndex(isKey);
    frames = first < 0 ? [] : frames.slice(first);
    if (!frames.length) throw new Error('No decodable video frames were found in this file.');
    // display order = sorted picture order count
    const rank = new Map<number, number>();
    [...frames].sort((a, b) => a.order - b.order).forEach((f, i) => rank.set(f.pos, i));
    const fps = analysis.video.frameRate;
    const packets: PacketRef[] = frames.map((f) => ({
      kind: 'video',
      pos: f.pos,
      size: f.size,
      timestamp: rank.get(f.pos)! / fps,
      duration: 1 / fps,
      key: isKey(f),
    }));
    onStage?.('Writing the MP4 file');
    const stats = await writeMp4(reader, packets, analysis.video, null, writable, (f) => onProgress?.(0.5 + f * 0.5), signal);
    return { ...stats, plan: 'carve', missingVideo: 0, resyncs: carved.resyncs };
  }

  throw new Error('A reference clip is needed before the video can be extracted.');
}
