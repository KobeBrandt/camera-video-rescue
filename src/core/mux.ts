import {
  EncodedAudioPacketSource,
  EncodedPacket,
  EncodedVideoPacketSource,
  Mp4OutputFormat,
  Output,
  StreamTarget,
  type StreamTargetChunk,
} from 'mediabunny';
import { BlobReader } from './reader';
import { avcCodecString } from './h264';
import type { Progress } from './scan';
import type { Log } from './log';

export interface VideoConfig {
  avcC: Uint8Array<ArrayBuffer>;
  width: number;
  height: number;
  frameRate: number;
}

export interface AudioConfig {
  asc: Uint8Array<ArrayBuffer>;
  sampleRate: number;
  channels: number;
}

/** One packet to copy from the recovered file into the new MP4, in the order it must be written. */
export interface PacketRef {
  kind: 'video' | 'audio';
  pos: number;
  size: number;
  /** Presentation time in seconds. */
  timestamp: number;
  duration: number;
  key: boolean;
}

export interface MuxStats {
  videoPackets: number;
  audioPackets: number;
  dropped: number;
  duration: number;
}

function aacCodecString(asc: Uint8Array): string {
  const objectType = asc.length ? asc[0] >> 3 : 2;
  return `mp4a.40.${objectType || 2}`;
}

/** Guards mediabunny's ordering rule: no packet may be earlier than what came before the last key frame. */
export class OrderGuard {
  /** Floor that caused the last rejection (for diagnostics). */
  lastFloor = -Infinity;
  private floor = -Infinity;
  private max = -Infinity;
  private started = false;

  accept(p: PacketRef): boolean {
    if (!this.started && !p.key) return false;
    this.started = true;
    if (p.key) this.floor = this.max;
    if (p.timestamp <= this.floor) {
      this.lastFloor = this.floor;
      return false;
    }
    this.max = Math.max(this.max, p.timestamp);
    return true;
  }
}

/**
 * Writes the packets into a new MP4 file streamed to `writable`.
 * Packet data is read from the recovered file one packet at a time, so memory use stays low.
 */
export async function writeMp4(
  reader: BlobReader,
  packets: PacketRef[],
  video: VideoConfig,
  audio: AudioConfig | null,
  writable: WritableStream<StreamTargetChunk>,
  onProgress?: Progress,
  signal?: AbortSignal,
  log?: Log,
): Promise<MuxStats> {
  const output = new Output({
    format: new Mp4OutputFormat({ fastStart: false }),
    target: new StreamTarget(writable, { chunked: true, chunkSize: 16 * 1024 * 1024 }),
  });
  const videoSource = new EncodedVideoPacketSource('avc');
  output.addVideoTrack(videoSource, { frameRate: video.frameRate });
  const audioSource = audio ? new EncodedAudioPacketSource('aac') : null;
  if (audioSource) output.addAudioTrack(audioSource);
  await output.start();

  const stats: MuxStats = { videoPackets: 0, audioPackets: 0, dropped: 0, duration: 0 };
  const videoGuard = new OrderGuard();
  const audioGuard = new OrderGuard();
  try {
    for (let i = 0; i < packets.length; i++) {
      if ((i & 63) === 0) {
        signal?.throwIfAborted();
        onProgress?.(i / packets.length);
      }
      const p = packets[i];
      const isVideo = p.kind === 'video';
      if (!isVideo && !audioSource) continue;
      const guard = isVideo ? videoGuard : audioGuard;
      if (!guard.accept(p)) {
        if (stats.dropped < 10) {
          log?.(`drop: #${i} ${p.kind} key=${p.key} ts=${p.timestamp.toFixed(3)} floor=${guard.lastFloor.toFixed(3)} pos=${p.pos}`);
        }
        stats.dropped++;
        continue;
      }
      const data = await reader.read(p.pos, p.size);
      const packet = new EncodedPacket(data, p.key ? 'key' : 'delta', p.timestamp, p.duration);
      if (isVideo) {
        await videoSource.add(
          packet,
          stats.videoPackets === 0
            ? {
                decoderConfig: {
                  codec: avcCodecString(video.avcC),
                  codedWidth: video.width,
                  codedHeight: video.height,
                  description: video.avcC,
                },
              }
            : undefined,
        );
        stats.videoPackets++;
      } else if (audio && audioSource) {
        await audioSource.add(
          packet,
          stats.audioPackets === 0
            ? {
                decoderConfig: {
                  codec: aacCodecString(audio.asc),
                  sampleRate: audio.sampleRate,
                  numberOfChannels: audio.channels,
                  description: audio.asc,
                },
              }
            : undefined,
        );
        stats.audioPackets++;
      }
      stats.duration = Math.max(stats.duration, p.timestamp + p.duration);
    }
    videoSource.close();
    audioSource?.close();
    await output.finalize();
  } catch (e) {
    await output.cancel().catch(() => {});
    throw e;
  }
  onProgress?.(1);
  return stats;
}
