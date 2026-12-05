import type { StreamTargetChunk } from 'mediabunny';
import { BlobReader } from './reader';
import { bestParamSets, scanFile, type Progress, type ScanResult } from './scan';
import { parseMoov, type MoovInfo, type TrackInfo } from './mp4';
import { findDelta, placeSamples } from './locate';
import { carveFrames, type CarvedFrame, type Gap } from './carve';
import { OrderGuard } from './mux';
import type { Sps, Pps } from './h264';
import { buildAvcC, parseAvcC, parsePps, parseSps } from './h264';
import { hex, type Log } from './log';
import { aacFrameLength, allZero, buildAsc, findAacFrames, parseAsc } from './aac';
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

/** Takes SPS/PPS (and the audio format) from a healthy reference clip from the same camera. */
async function referenceConfig(
  reference: Blob,
  signal?: AbortSignal,
  log?: Log,
): Promise<{ avcC?: Uint8Array<ArrayBuffer>; audio?: AudioConfig }> {
  const r = new BlobReader(reference);
  const scan = await scanFile(r, undefined, signal);
  const moovs = await readMoovs(r, scan.moovPositions);
  log?.(`reference: size=${reference.size} moov=[${scan.moovPositions.join(',')}] usable=${moovs.length}`);
  for (const m of moovs) {
    const v = videoTrack(m.info);
    const a = audioConfig(m.info.tracks.find((t) => t.kind === 'audio'));
    if (a) log?.(`reference audio: ${a.sampleRate}Hz ch=${a.channels} asc=${hex(a.asc)}`);
    if (log) await logReferenceLayout(r, m.info, log);
    if (v?.avcC) return { avcC: v.avcC, audio: a };
  }
  return {};
}

/**
 * Logs how the reference clip's camera lays out its data (what follows what, padding between
 * samples) and whether its AAC frames parse, which tells why audio may not be found when carving.
 */
async function logReferenceLayout(r: BlobReader, info: MoovInfo, log: Log): Promise<void> {
  const all = info.tracks
    .flatMap((t) => t.samples.map((s) => ({ kind: t.kind, offset: s.offset, size: s.size })))
    .sort((a, b) => a.offset - b.offset)
    .slice(0, 2000);
  if (!all.length) return;
  const between = new Map<string, number>();
  const runs: string[] = [];
  let run = 0;
  for (let i = 0; i < all.length; i++) {
    const x = all[i];
    if (i > 0) {
      const prev = all[i - 1];
      const key = `${prev.kind[0]}>${x.kind[0]}:${x.offset - prev.offset - prev.size}`;
      between.set(key, (between.get(key) ?? 0) + 1);
    }
    run++;
    if (i === all.length - 1 || all[i + 1].kind !== x.kind) {
      if (runs.length < 12) runs.push(`${x.kind[0]}${run}`);
      run = 0;
    }
  }
  const top = [...between].sort((a, b) => b[1] - a[1]).slice(0, 8);
  log(`reference layout: runs=${runs.join(' ')} between=${top.map(([k, n]) => `${k}×${n}`).join(' ')}`);

  const audio = info.tracks.find((t) => t.kind === 'audio');
  if (!audio?.asc || !audio.samples.length) return;
  const cfg = parseAsc(audio.asc);
  let ok = 0;
  const tested = audio.samples.slice(0, 200);
  for (const s of tested) {
    const bytes = await r.read(s.offset, s.size);
    if (aacFrameLength(bytes, 0, bytes.length, cfg) === s.size) ok++;
  }
  const first = await r.read(audio.samples[0].offset, Math.min(16, audio.samples[0].size));
  log(`reference aac: ${ok}/${tested.length} frames parse exactly; first=${hex(first, 16)} objectType=${cfg.objectType}`);
}

/** Camera default when no reference clip tells otherwise: AAC-LC, 48 kHz, stereo. */
const DEFAULT_AUDIO: AudioConfig = { asc: buildAsc(48000, 2), sampleRate: 48000, channels: 2 };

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
  let audio: AudioConfig | undefined;
  const inBand = bestParamSets(scan);
  if (inBand) {
    avcC = buildAvcC([inBand.sps], [inBand.pps]);
    notes.push('Video settings (SPS/PPS) were found inside the data.');
  } else if (opts.reference) {
    const ref = await referenceConfig(opts.reference, opts.signal, log);
    avcC = ref.avcC;
    audio = ref.audio;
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
  audio ??= DEFAULT_AUDIO;
  notes.push(
    `Video: H.264 ${parsed.width}×${parsed.height}. Audio: AAC ${audio.sampleRate / 1000} kHz, ${audio.channels} ch` +
      `${fromReference ? ' (from the reference clip)' : ' (assumed)'}; the audio frames will be found by parsing the AAC data between the video frames.`,
  );
  return {
    ...base,
    plan: 'carve',
    coverage,
    audio,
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
      log,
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
    const all = carved.frames;
    const hasIdr = all.some((f) => f.isIdr);
    const isKey = (f: CarvedFrame) => (hasIdr ? f.isIdr : f.isIntra);
    const first = all.findIndex(isKey);
    frames = first < 0 ? [] : all.slice(first);
    if (!frames.length) throw new Error('No decodable video frames were found in this file.');
    const fps = analysis.video.frameRate;
    const bFrames = frames.filter((f) => f.sliceType % 5 === 1).length;
    log(`gop: B-frames=${bFrames} first frames: ${frames.slice(0, 30).map(describeFrame).join(' ')}`);

    // display order = sorted picture order count, unless that breaks the key-frame rule
    let timestamps = pocTimestamps(frames, fps);
    const violations = countViolations(frames.map((f, i) => ({ ts: timestamps[i], key: isKey(f) })));
    log(`order: poc-based violations=${violations}`);
    if (violations > 0 && bFrames === 0) {
      log('order: no B-frames, so using decode order as display order');
      timestamps = frames.map((_, i) => i / fps);
    }
    const videoPackets: Array<PacketRef & { dts: number }> = frames.map((f, i) => ({
      kind: 'video',
      pos: f.pos,
      size: f.size,
      timestamp: timestamps[i],
      duration: 1 / fps,
      key: isKey(f),
      dts: i / fps,
    }));

    onStage?.('Finding the audio frames');
    const audioPackets = analysis.audio
      ? await carveAudio(reader, carved.gaps, first, analysis.audio, fps, log, (f) => onProgress?.(0.5 + f * 0.1), signal)
      : [];
    const packets = [...videoPackets, ...audioPackets].sort((a, b) => a.dts - b.dts);

    onStage?.('Writing the MP4 file');
    const stats = await writeMp4(
      reader,
      packets,
      analysis.video,
      audioPackets.length ? analysis.audio! : null,
      writable,
      (f) => onProgress?.(0.6 + f * 0.4),
      signal,
      log,
    );
    log(`mux: ${JSON.stringify(stats)}`);
    return { ...stats, plan: 'carve', missingVideo: 0, resyncs: carved.resyncs };
  }

  throw new Error('A reference clip is needed before the video can be extracted.');
}

function describeFrame(f: CarvedFrame): string {
  const type = 'PBIPI'[f.sliceType % 5] ?? '?';
  return `${f.isIdr ? 'IDR' : type}${f.isRef ? '' : '(n)'}:fn${f.frameNum}/poc${f.pocLsb}`;
}

/** Presentation times from picture order count: frames are shown sorted by `order`. */
function pocTimestamps(frames: CarvedFrame[], fps: number): number[] {
  const idx = frames.map((_, i) => i).sort((a, b) => frames[a].order - frames[b].order);
  const ts = new Array<number>(frames.length);
  idx.forEach((frameIndex, rank) => (ts[frameIndex] = rank / fps));
  return ts;
}

/** How many packets the MP4 writer would have to drop with these timestamps. */
function countViolations(list: Array<{ ts: number; key: boolean }>): number {
  const guard = new OrderGuard();
  let n = 0;
  for (const p of list) {
    if (!guard.accept({ kind: 'video', pos: 0, size: 0, timestamp: p.ts, duration: 0, key: p.key })) n++;
  }
  return n;
}

/**
 * Splits the non-video gaps into AAC frames. Gaps are tiny (the audio of one or a few video
 * frames), so each is read and parsed on its own. Audio time follows the frame count and is
 * pulled forward to the video's decode time when audio was lost in damaged areas.
 */
async function carveAudio(
  reader: BlobReader,
  gaps: Gap[],
  firstFrame: number,
  audio: AudioConfig,
  fps: number,
  log: Log,
  onProgress?: Progress,
  signal?: AbortSignal,
): Promise<Array<PacketRef & { dts: number }>> {
  const cfg = parseAsc(audio.asc);
  const frameDuration = 1024 / cfg.sampleRate;
  const out: Array<PacketRef & { dts: number }> = [];
  const MAX_GAP = 4 * 1024 * 1024;
  let complete = 0;
  let partial = 0;
  let padding = 0;
  let gapBytes = 0;
  let audioBytes = 0;
  let realigned = 0;
  const failures: Array<{ start: number; size: number; head: Uint8Array }> = [];
  let time = -1;
  // Each gap follows a run of video frames; its audio covers (roughly) the same time span,
  // so it is anchored at the first frame of that run. Cameras interleave per frame or per second.
  const runStart = gaps.map((_, k) => (k === 0 ? 0 : gaps[k - 1].nextFrame));
  const usable = gaps
    .map((g, k) => ({ ...g, runStart: Math.max(runStart[k], firstFrame) }))
    .filter((g) => g.nextFrame > firstFrame && g.end - g.start <= MAX_GAP);
  for (let i = 0; i < usable.length; i++) {
    if ((i & 255) === 0) {
      signal?.throwIfAborted();
      onProgress?.(i / usable.length);
    }
    const g = usable[i];
    const bytes = await reader.read(g.start, g.end - g.start);
    gapBytes += bytes.length;
    const { frames, complete: whole } = findAacFrames(bytes, 0, bytes.length, cfg);
    if (!frames.length) {
      if (allZero(bytes, 0, bytes.length)) padding++;
      else failures.push({ start: g.start, size: bytes.length, head: bytes.slice(0, 32) });
      continue;
    }
    if (whole) complete++;
    else partial++;
    const videoTime = (g.runStart - firstFrame) / fps;
    if (time < 0) time = videoTime;
    else if (time < videoTime - 0.1) {
      time = videoTime;
      realigned++;
    }
    for (const f of frames) {
      out.push({ kind: 'audio', pos: g.start + f.pos, size: f.size, timestamp: time, duration: frameDuration, key: true, dts: time });
      audioBytes += f.size;
      time += frameDuration;
    }
  }
  log(
    `audio: gaps=${usable.length} complete=${complete} partial=${partial} padding=${padding} failed=${failures.length} frames=${out.length} ` +
      `duration=${(out.length * frameDuration).toFixed(1)}s realigned=${realigned} gapBytes=${gapBytes} audioBytes=${audioBytes}`,
  );
  const sizes = usable.map((g) => g.end - g.start).sort((a, b) => a - b);
  const pct = (q: number) => sizes[Math.min(sizes.length - 1, Math.floor(q * sizes.length))] ?? 0;
  log(`audio: gap sizes p50=${pct(0.5)} p90=${pct(0.9)} p99=${pct(0.99)} max=${sizes.at(-1) ?? 0} over1KB=${sizes.filter((x) => x > 1024).length}`);
  // the largest unparsed gaps say the most about what the camera stores between the frames
  for (const f of failures.sort((a, b) => b.size - a.size).slice(0, 5)) {
    log(`audio: unparsed gap ${f.start}+${f.size}: ${hex(f.head, 32)}`);
  }
  onProgress?.(1);
  return out;
}
