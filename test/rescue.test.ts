/**
 * End-to-end test on synthetic "recovered" files. Needs ffmpeg/ffprobe on PATH (skipped otherwise).
 * A healthy 1080p25 H.264 + AAC clip is generated, then damaged the way SD-card recovery damages it:
 * a JPEG thumbnail in front, the ftyp header lost, sometimes the index (moov) lost, junk clusters inserted.
 */
import { describe, expect, it, beforeAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StreamTargetChunk } from 'mediabunny';
import { analyse, extract } from '../src/core/rescue';
import { parseMoov } from '../src/core/mp4';

const hasFfmpeg = (() => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

const dir = mkdtempSync(join(tmpdir(), 'cvr-'));
let clip: Buffer;
let reference: Buffer;
let thumb: Buffer;
let mdatStart = 0;
let moovStart = 0;

function ffmpeg(args: string[]) {
  execFileSync('ffmpeg', ['-v', 'error', '-y', ...args]);
}

function boxes(buf: Buffer): Map<string, number> {
  const m = new Map<string, number>();
  for (let p = 0; p < buf.length; ) {
    const size = buf.readUInt32BE(p);
    m.set(buf.toString('latin1', p + 4, p + 8), p);
    p += size;
  }
  return m;
}

function memoryWritable() {
  let out = Buffer.alloc(0);
  const writable = new WritableStream<StreamTargetChunk>({
    write(chunk) {
      const end = chunk.position + chunk.data.length;
      if (end > out.length) out = Buffer.concat([out, Buffer.alloc(end - out.length)]);
      out.set(chunk.data, chunk.position);
    },
  });
  return { writable, result: () => out };
}

function probe(file: string) {
  const json = execFileSync('ffprobe', ['-v', 'error', '-count_packets', '-show_streams', '-show_format', '-of', 'json', file]);
  return JSON.parse(json.toString());
}

function decodeErrors(file: string): string {
  return execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'null', '-'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

async function run(name: string, damaged: Buffer, ref?: Buffer) {
  const file = new Blob([new Uint8Array(damaged)]);
  const analysis = await analyse(file, { reference: ref ? new Blob([new Uint8Array(ref)]) : undefined });
  const sink = memoryWritable();
  const report = await extract(file, analysis, sink.writable);
  const out = join(dir, `${name}.mp4`);
  writeFileSync(out, sink.result());
  return { analysis, report, out, info: probe(out) };
}

describe.skipIf(!hasFfmpeg)('recovering video from a damaged camera file', () => {
  beforeAll(() => {
    const c = join(dir, 'clip.mp4');
    const r = join(dir, 'ref.mp4');
    const t = join(dir, 'thumb.jpg');
    const common = ['-c:v', 'libx264', '-preset', 'ultrafast', '-bf', '2', '-g', '25', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '256k', '-ac', '2'];
    ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '12', ...common, c]);
    ffmpeg(['-f', 'lavfi', '-i', 'testsrc=size=1920x1080:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000', '-t', '2', ...common, r]);
    ffmpeg(['-f', 'lavfi', '-i', 'testsrc=size=160x120', '-frames:v', '1', t]);
    clip = readFileSync(c);
    reference = readFileSync(r);
    thumb = readFileSync(t);
    const b = boxes(clip);
    mdatStart = b.get('mdat')!;
    moovStart = b.get('moov')!;
    expect(moovStart).toBeGreaterThan(mdatStart);
  });

  it('uses the surviving index when ftyp is lost and a JPEG is in front', async () => {
    const damaged = Buffer.concat([thumb, clip.subarray(mdatStart)]);
    const { analysis, report, out, info } = await run('index', damaged);
    expect(analysis.plan).toBe('index');
    expect(report.videoPackets).toBe(300);
    expect(report.audioPackets).toBeGreaterThan(500);
    expect(info.streams.map((s: { codec_name: string }) => s.codec_name).sort()).toEqual(['aac', 'h264']);
    expect(Number(info.format.duration)).toBeCloseTo(12, 0);
    expect(decodeErrors(out)).toBe('');
  });

  it('follows a shift caused by an inserted junk cluster', async () => {
    const cut = mdatStart + 8 + 7_000_000;
    const junk = Buffer.alloc(32768, 0x5a);
    const damaged = Buffer.concat([thumb, clip.subarray(mdatStart, cut), junk, clip.subarray(cut)]);
    const { analysis, report } = await run('index-junk', damaged);
    expect(analysis.plan).toBe('index');
    expect(report.videoPackets).toBeGreaterThanOrEqual(298);
  });

  it('asks for a reference clip when the index and SPS/PPS are both missing', async () => {
    const damaged = Buffer.concat([thumb, clip.subarray(mdatStart + 8, moovStart)]);
    const analysis = await analyse(new Blob([new Uint8Array(damaged)]));
    expect(analysis.plan).toBe('needs-reference');
  });

  it('carves the H.264 frames when the index is missing, using a reference clip', async () => {
    const damaged = Buffer.concat([thumb, clip.subarray(mdatStart + 8, moovStart)]);
    const { analysis, report, out, info } = await run('carve', damaged, reference);
    expect(analysis.plan).toBe('carve');
    expect(analysis.warnings).toEqual([]);
    expect(report.videoPackets).toBe(300);
    // the audio frames between the video frames are found by parsing the AAC bitstream
    expect(report.audioPackets).toBe(564);
    const video = info.streams.find((x: { codec_type: string }) => x.codec_type === 'video');
    expect(video.width).toBe(1920);
    expect(video.height).toBe(1080);
    expect(info.streams.find((x: { codec_type: string }) => x.codec_type === 'audio').codec_name).toBe('aac');
    expect(decodeErrors(out)).toBe('');
    expect(Number(info.format.duration)).toBeCloseTo(12, 0);
    expect(decodeErrors(out)).toBe('');
  });

  /**
   * Rebuilds the raw media data the way many cameras write it: one second of video frames,
   * then the audio of that second. No index, no headers: just what is left after recovery.
   */
  function cameraLayout(src: Buffer, align = 1): Buffer {
    const b = boxes(src);
    const moov = src.subarray(b.get('moov')!);
    const info = parseMoov(moov.subarray(0, moov.readUInt32BE(0)));
    const v = info.tracks.find((t) => t.kind === 'video')!;
    const a = info.tracks.find((t) => t.kind === 'audio')!;
    const parts: Buffer[] = [];
    let length = 0;
    const push = (b: Buffer) => {
      parts.push(b);
      length += b.length;
      const pad = (align - (length % align)) % align;
      if (pad) {
        parts.push(Buffer.alloc(pad));
        length += pad;
      }
    };
    const vs = [...v.samples].sort((x, y) => x.dts - y.dts);
    const as = [...a.samples].sort((x, y) => x.dts - y.dts);
    let ai = 0;
    for (let i = 0; i < vs.length; i += 25) {
      const group = vs.slice(i, i + 25);
      for (const s of group) push(src.subarray(s.offset, s.offset + s.size));
      const until = (i + 25) / 25;
      while (ai < as.length && as[ai].dts / a.timescale < until) {
        push(src.subarray(as[ai].offset, as[ai].offset + as[ai].size));
        ai++;
      }
    }
    return Buffer.concat(parts);
  }

  it('carves CABAC / High profile video with B-frames in camera-style 1 s chunks, with damage', async () => {
    const c = join(dir, 'high.mp4');
    ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=300:sample_rate=48000', '-t', '10',
      '-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'high', '-bf', '3', '-g', '12', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '256k', '-ac', '2', c]);
    const r = join(dir, 'high-ref.mp4');
    ffmpeg(['-f', 'lavfi', '-i', 'testsrc=size=1920x1080:rate=25', '-t', '1',
      '-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'high', '-bf', '3', '-g', '12', '-pix_fmt', 'yuv420p', r]);
    const src = readFileSync(c);
    const raw = cameraLayout(src);
    const srcMoov = src.subarray(boxes(src).get('moov')!);
    const audioFrames = parseMoov(srcMoov.subarray(0, srcMoov.readUInt32BE(0))).tracks.find((t) => t.kind === 'audio')!.samples.length;
    // junk cluster in the middle and a truncated tail, as after a fragmented recovery
    const cut = Math.floor(raw.length / 2);
    const damaged = Buffer.concat([thumb, raw.subarray(0, cut), Buffer.alloc(65536, 0xa7), raw.subarray(cut, raw.length - 200_000)]);
    const { analysis, report, out, info } = await run('carve-high', damaged, readFileSync(r));
    expect(analysis.plan).toBe('carve');
    expect(analysis.warnings).toEqual([]);
    // at most the frame cut by the junk and the truncated last frames are lost
    expect(report.videoPackets).toBeGreaterThanOrEqual(240);
    // 1 s camera-style chunks: all audio comes back except at most the two damaged 1 s chunks
    // (junk inserted in the middle, truncated tail); one second is ~47 AAC frames at 48 kHz
    expect(report.audioPackets).toBeGreaterThanOrEqual(audioFrames - 2 * 47);
    expect(report.audioPackets).toBeLessThanOrEqual(audioFrames);
    expect(report.dropped).toBe(0);
    // audio and video start together (camera-style chunks must not shift the sound)
    const start = (type: string) =>
      Number(info.streams.find((x: { codec_type: string }) => x.codec_type === type).start_time);
    expect(Math.abs(start('audio') - start('video'))).toBeLessThan(0.1);
    expect(Number(info.format.duration)).toBeGreaterThan(9.5);
    void out;
  });

  it('finds the audio when the camera pads every sample to 8 bytes with zeros', async () => {
    const c = join(dir, 'padded.mp4');
    ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=300:sample_rate=48000', '-t', '4',
      '-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'high', '-bf', '3', '-g', '12', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '256k', '-ac', '2', c]);
    const src = readFileSync(c);
    const srcMoov = src.subarray(boxes(src).get('moov')!);
    const audioFrames = parseMoov(srcMoov.subarray(0, srcMoov.readUInt32BE(0))).tracks.find((t) => t.kind === 'audio')!.samples.length;
    const raw = cameraLayout(src, 8);
    const { report, out } = await run('padded', Buffer.concat([thumb, raw]), src);
    expect(report.audioPackets).toBeGreaterThanOrEqual(audioFrames - 2);
    expect(report.audioPackets).toBeLessThanOrEqual(audioFrames);
    expect(decodeErrors(out)).toBe('');
  });

  it('needs no reference clip when SPS/PPS are repeated inside the stream', async () => {
    const c = join(dir, 'inband.mp4');
    ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=25', '-t', '4',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-x264-params', 'repeat-headers=1', '-g', '25', '-pix_fmt', 'yuv420p', c]);
    const raw = cameraLayout2(readFileSync(c));
    const { analysis, report, out } = await run('inband', Buffer.concat([thumb, raw]));
    expect(analysis.plan).toBe('carve');
    expect(analysis.warnings).toEqual([]);
    expect(report.videoPackets).toBe(100);
    expect(decodeErrors(out)).toBe('');
  });

  /** Video-only variant of cameraLayout. */
  function cameraLayout2(src: Buffer): Buffer {
    const b = boxes(src);
    const moov = src.subarray(b.get('moov')!);
    const v = parseMoov(moov.subarray(0, moov.readUInt32BE(0))).tracks.find((t) => t.kind === 'video')!;
    return Buffer.concat([...v.samples].sort((x, y) => x.dts - y.dts).map((s) => src.subarray(s.offset, s.offset + s.size)));
  }

  it('warns when the reference clip was recorded with different settings', async () => {
    const c = join(dir, 'high2.mp4');
    ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=25', '-t', '6',
      '-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'high', '-g', '12', '-pix_fmt', 'yuv420p', c]);
    const damaged = Buffer.concat([thumb, cameraLayout2(readFileSync(c))]);
    // `reference` is Main profile / CAVLC: its SPS/PPS do not fit this High profile / CABAC stream
    const bad = await analyse(new Blob([new Uint8Array(damaged)]), { reference: new Blob([new Uint8Array(reference)]) });
    expect(bad.plan).toBe('carve');
    expect(bad.coverage).toBeLessThan(0.8);
    expect(bad.warnings.join(' ')).toContain('reference clip was probably recorded in a different mode');
  });
});
