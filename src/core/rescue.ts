import type { StreamTargetChunk } from 'mediabunny';
import { BlobReader } from './reader';
import { bestParamSets, scanFile, type Progress, type ScanResult } from './scan';
import { parseMoov, type MoovInfo, type TrackInfo } from './mp4';
import { findDelta, placeSamples } from './locate';
import { carveFrames } from './carve';
import type { Sps, Pps } from './h264';
import { buildAvcC, parseAvcC, parsePps, parseSps } from './h264';
import { hex, type Log } from './log';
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
  /** Fraction of sampled data recognised as video with the chosen settings (index-less mode). */
  coverage?: number;
  /** Problems the user should know about before extracting. */
  warnings: string[];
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
  /** Receives diagnostic messages (no file names, no media content). */
  log?: Log;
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
async function referenceAvcC(reference: Blob, signal?: AbortSignal, log?: Log): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const r = new BlobReader(reference);
  const scan = await scanFile(r, undefined, signal);
  const moovs = await readMoovs(r, scan.moovPositions);
  log?.(`reference: size=${reference.size} moov=[${scan.moovPositions.join(',')}] usable=${moovs.length}`);
  for (const m of moovs) {
    const v = videoTrack(m.info);
    if (v?.avcC) return v.avcC;
  }
  return undefined;
}

/** Below this share of recognised video, the SPS/PPS probably do not belong to this file. */
const MIN_COVERAGE = 0.8;
const SAMPLE = 16 * 1024 * 1024;

/**
 * Carves a few samples of the file with the given settings and returns the share of bytes that
 * was recognised as video. Matching settings give ~95-99% (the rest is audio); settings from a
 * clip recorded differently give much less, because slice headers no longer parse.
 */
async function sampleCoverage(file: Blob, sps: Sps, pps: Pps, signal?: AbortSignal): Promise<number> {
  const starts = file.size <= SAMPLE * 3 ? [0] : [0.1, 0.5, 0.9].map((f) => Math.floor(file.size * f));
  let covered = 0;
  let total = 0;
  for (const start of starts) {
    const part = file.slice(start, start + SAMPLE);
    const r = await carveFrames(new BlobReader(part), sps, pps, undefined, signal);
    covered += part.size - r.skippedBytes;
    total += part.size;
  }
  return total ? covered / total : 0;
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
  const log = opts.log ?? (() => {});
  log(`analyse: size=${file.size} frameRate=${opts.frameRate ?? 25} reference=${opts.reference ? opts.reference.size + ' bytes' : 'none'}`);
  log(`head: ${hex(new Uint8Array(await file.slice(0, 32).arrayBuffer()))}`);
  log(`tail: ${hex(new Uint8Array(await file.slice(Math.max(0, file.size - 16)).arrayBuffer()))}`);
  const scan: ScanResult = await scanFile(reader, opts.onProgress, opts.signal);
  const list = (a: number[]) => `[${a.slice(0, 12).join(',')}${a.length > 12 ? `,… (${a.length})` : ''}]`;
  log(`scan: jpeg=${scan.startsWithJpeg} moov=${list(scan.moovPositions)} mdat=${list(scan.mdatPositions)}`);
  log(`scan: in-band sps=${scan.sps.map((x) => `${hex(x.nal, 12)}×${x.count}`).join(' | ') || 'none'}`);
  log(`scan: in-band pps=${scan.pps.map((x) => `${hex(x.nal, 8)}×${x.count}`).join(' | ') || 'none'}`);
  const warnings: string[] = [];
  const base = { fileSize: file.size, startsWithJpeg: scan.startsWithJpeg, notes, warnings };
  if (scan.startsWithJpeg) {
    notes.push('The file starts with a JPEG image (probably the clip’s thumbnail), which is why it opens as a picture.');
  }
  notes.push(`Found ${scan.mdatPositions.length} media-data header(s) and ${scan.moovPositions.length} index (moov) candidate(s).`);

  // 1) Best case: the camera's own index survived somewhere in the file.
  const moovs = (await readMoovs(reader, scan.moovPositions)).sort(
    (a, b) => (videoTrack(b.info)?.samples.length ?? 0) - (videoTrack(a.info)?.samples.length ?? 0),
  );
  log(`moov: ${moovs.length} parsed with a video track`);
  for (const m of moovs) {
    const v = videoTrack(m.info)!;
    for (const t of m.info.tracks) {
      log(
        `moov@${m.pos}: ${t.kind} ${t.codec} samples=${t.samples.length} timescale=${t.timescale}` +
          (t.kind === 'video' ? ` ${t.width}x${t.height} avcC=${t.avcC ? hex(t.avcC, 16) : 'none'}` : ` ${t.sampleRate}Hz ch=${t.channels} asc=${t.asc ? hex(t.asc) : 'none'}`) +
          ` firstOffset=${t.samples[0]?.offset}`,
      );
    }
    const delta = await findDelta(reader, v.samples, scan.mdatPositions, opts.signal);
    log(`moov@${m.pos}: delta=${delta}`);
    if (delta === null) continue;
    const { sps } = parseAvcC(v.avcC!);
    const parsed = parseSps(sps[0]);
    const audioTrack = m.info.tracks.find((t) => t.kind === 'audio');
    const indexedDuration = trackDuration(v);
    notes.push(
      `The camera’s index is intact: ${v.samples.length} video frames (${parsed.width}×${parsed.height}), ` +
        `${audioTrack ? `${audioTrack.samples.length} audio frames` : 'no audio'}, ${formatTime(indexedDuration)}.`,
    );
    log(`plan: index (${formatTime(indexedDuration)})`);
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
  let fromReference = false;
  const inBand = bestParamSets(scan);
  if (inBand) {
    avcC = buildAvcC([inBand.sps], [inBand.pps]);
    notes.push('Video settings (SPS/PPS) were found inside the data.');
  } else if (opts.reference) {
    avcC = await referenceAvcC(opts.reference, opts.signal, log);
    fromReference = !!avcC;
    notes.push(avcC ? 'Video settings (SPS/PPS) were taken from the reference clip.' : 'The reference clip has no readable video settings.');
  }
  if (!avcC) {
    notes.push('Add a healthy video recorded with the same camera and the same resolution / frame rate as a reference clip.');
    log('plan: needs-reference (no SPS/PPS available)');
    return { ...base, plan: 'needs-reference' };
  }
  const { sps } = parseAvcC(avcC);
  const parsed = parseSps(sps[0]);
  log(`plan: carve avcC=${hex(avcC, 24)} sps=${JSON.stringify(parsed)}`);
  const coverage = await sampleCoverage(file, parsed, parsePps(parseAvcC(avcC).pps[0]), opts.signal);
  log(`coverage: ${(coverage * 100).toFixed(1)}% of sampled data recognised as video`);
  if (coverage < MIN_COVERAGE) {
    warnings.push(
      `Only ${Math.round(coverage * 100)}% of the sampled data is recognised as video with these settings, so large parts would be lost. ` +
        (fromReference
          ? 'The reference clip was probably recorded in a different mode: use one from the same camera with the same resolution, frame rate and quality / compression setting.'
          : 'The file may be heavily damaged, or the video settings found inside it are not the right ones.'),
    );
  }
  notes.push(`Video: H.264 ${parsed.width}×${parsed.height}. Without the index the audio cannot be cut into frames, so the result has video only.`);
  return {
    ...base,
    plan: 'carve',
    coverage,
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
  log: Log = () => {},
): Promise<ExtractReport> {
  const reader = new BlobReader(file);
  log(`extract: plan=${analysis.plan} frameRate=${analysis.video?.frameRate}`);
  if (!analysis.video) throw new Error('Nothing to extract: run the analysis first.');

  if (analysis.plan === 'index' && analysis.moov && analysis.delta !== undefined) {
    onStage?.('Locating every frame listed in the index');
    const tracks = await placeSamples(reader, analysis.moov, analysis.delta, (f) => onProgress?.(f * 0.2), signal);
    const missingVideo = tracks.find((t) => t.info.kind === 'video')?.missing ?? 0;
    for (const t of tracks) log(`placed: ${t.info.kind} found=${t.samples.length} missing=${t.missing}`);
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
    log(`mux: ${JSON.stringify(stats)}`);
    return { ...stats, plan: 'index', missingVideo };
  }

  if (analysis.plan === 'carve') {
    const { sps, pps } = parseAvcC(analysis.video.avcC);
    onStage?.('Scanning the raw data for video frames');
    const carved = await carveFrames(reader, parseSps(sps[0]), parsePps(pps[0]), (f) => onProgress?.(f * 0.5), signal);
    let frames = carved.frames;
    log(
      `carve: frames=${frames.length} idr=${frames.filter((f) => f.isIdr).length} intra=${frames.filter((f) => f.isIntra).length} ` +
        `resyncs=${carved.resyncs} skippedBytes=${carved.skippedBytes} first=${frames[0]?.pos} last=${frames.at(-1)?.pos}`,
    );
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
    log(`mux: ${JSON.stringify(stats)}`);
    return { ...stats, plan: 'carve', missingVideo: 0, resyncs: carved.resyncs };
  }

  throw new Error('A reference clip is needed before the video can be extracted.');
}
