/**
 * AAC-LC raw_data_block parser (ISO/IEC 14496-3, 4.4.2) that finds where one raw AAC frame ends.
 *
 * MP4 files store AAC audio as bare frames without headers: only the index knows their sizes.
 * When the index is lost, the only way to split an audio chunk into frames is to parse the
 * bitstream itself (Huffman-decoding every field) until the END element. A frame that parses
 * cleanly to END is also a strong sign that the bytes really are AAC audio.
 */
import { SF_BITS, SF_CODES, SPEC_BITS, SPEC_CODES, SWB_LONG, SWB_SHORT } from './aactables';

export interface AacConfig {
  objectType: number;
  sampleRate: number;
  sampleRateIndex: number;
  channels: number;
}

const RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

/** Parses an AudioSpecificConfig (the esds DecoderSpecificInfo). */
export function parseAsc(asc: Uint8Array): AacConfig {
  const br = new Bits(asc, 0, asc.length);
  let objectType = br.u(5);
  if (objectType === 31) objectType = 32 + br.u(6);
  let sampleRateIndex = br.u(4);
  let sampleRate = RATES[sampleRateIndex] ?? 0;
  if (sampleRateIndex === 15) {
    sampleRate = br.u(24);
    sampleRateIndex = RATES.indexOf(sampleRate);
  }
  const channels = br.u(4);
  return { objectType, sampleRate, sampleRateIndex, channels };
}

/** AudioSpecificConfig for AAC-LC (2 bytes). */
export function buildAsc(sampleRate: number, channels: number): Uint8Array<ArrayBuffer> {
  const idx = Math.max(0, RATES.indexOf(sampleRate));
  return new Uint8Array([(2 << 3) | (idx >> 1), ((idx & 1) << 7) | (channels << 3)]);
}

class Invalid extends Error {}

class Bits {
  pos: number;
  private readonly endBit: number;
  constructor(
    private readonly b: Uint8Array,
    start: number,
    end: number,
  ) {
    this.pos = start * 8;
    this.endBit = end * 8;
  }
  u(n: number): number {
    if (this.pos + n > this.endBit) throw new Invalid('out of data');
    let v = 0;
    for (let i = 0; i < n; i++) {
      v = v * 2 + ((this.b[this.pos >> 3] >> (7 - (this.pos & 7))) & 1);
      this.pos++;
    }
    return v;
  }
  bit(): number {
    if (this.pos >= this.endBit) throw new Invalid('out of data');
    const v = (this.b[this.pos >> 3] >> (7 - (this.pos & 7))) & 1;
    this.pos++;
    return v;
  }
  skip(n: number): void {
    if (this.pos + n > this.endBit) throw new Invalid('out of data');
    this.pos += n;
  }
  align(): void {
    this.pos = (this.pos + 7) & ~7;
    if (this.pos > this.endBit) throw new Invalid('out of data');
  }
}

/** Huffman decoder: per code length, a map from code value to symbol. */
class Huffman {
  private readonly byLen: Array<Map<number, number> | undefined> = [];
  private readonly maxLen: number;
  constructor(codes: number[], bits: number[]) {
    for (let i = 0; i < codes.length; i++) {
      const m = (this.byLen[bits[i]] ??= new Map());
      m.set(codes[i], i);
    }
    this.maxLen = Math.max(...bits);
  }
  decode(br: Bits): number {
    let code = 0;
    for (let len = 1; len <= this.maxLen; len++) {
      code = code * 2 + br.bit();
      const sym = this.byLen[len]?.get(code);
      if (sym !== undefined) return sym;
    }
    throw new Invalid('bad huffman code');
  }
}

const SF_HUFF = new Huffman(SF_CODES, SF_BITS);
const SPEC_HUFF = SPEC_CODES.map((c, i) => new Huffman(c, SPEC_BITS[i]));
/** Per codebook 1..11: [dimension, modulus, unsigned]. */
const BOOK: Array<[number, number, boolean]> = [
  [4, 3, false], [4, 3, false], [4, 3, true], [4, 3, true],
  [2, 9, false], [2, 9, false], [2, 8, true], [2, 8, true],
  [2, 13, true], [2, 13, true], [2, 17, true],
];

const ZERO_HCB = 0;
const ESC_HCB = 11;
const NOISE_HCB = 13;
const EIGHT_SHORT = 2;

interface IcsInfo {
  short: boolean;
  maxSfb: number;
  groupLen: number[];
  swb: number[];
}

function icsInfo(br: Bits, cfg: AacConfig): IcsInfo {
  if (br.bit() !== 0) throw new Invalid('ics_reserved_bit');
  const windowSequence = br.u(2);
  br.u(1); // window_shape
  if (windowSequence === EIGHT_SHORT) {
    const maxSfb = br.u(4);
    const grouping = br.u(7);
    const groupLen = [1];
    for (let i = 6; i >= 0; i--) {
      if ((grouping >> i) & 1) groupLen[groupLen.length - 1]++;
      else groupLen.push(1);
    }
    const swb = SWB_SHORT[cfg.sampleRateIndex];
    if (maxSfb > swb.length - 1) throw new Invalid('max_sfb');
    return { short: true, maxSfb, groupLen, swb };
  }
  const maxSfb = br.u(6);
  const swb = SWB_LONG[cfg.sampleRateIndex];
  if (maxSfb > swb.length - 1) throw new Invalid('max_sfb');
  if (br.bit()) throw new Invalid('predictor_data_present (not AAC-LC)');
  return { short: false, maxSfb, groupLen: [1], swb };
}

function spectralData(br: Bits, info: IcsInfo, books: number[][]): void {
  for (let g = 0; g < info.groupLen.length; g++) {
    for (let sfb = 0; sfb < info.maxSfb; sfb++) {
      const cb = books[g][sfb];
      if (cb === ZERO_HCB || cb >= NOISE_HCB) continue;
      const [dim, mod, unsigned] = BOOK[cb - 1];
      const huff = SPEC_HUFF[cb - 1];
      const lines = (info.swb[sfb + 1] - info.swb[sfb]) * info.groupLen[g];
      for (let k = 0; k < lines; k += dim) {
        let idx = huff.decode(br);
        if (!unsigned) continue;
        const values: number[] = [];
        for (let d = 0; d < dim; d++) {
          values.unshift(idx % mod);
          idx = Math.floor(idx / mod);
        }
        for (const v of values) if (v !== 0) br.skip(1); // sign bits
        if (cb === ESC_HCB) {
          for (const v of values) {
            if (v !== 16) continue;
            let n = 0;
            while (br.bit() === 1) if (++n > 8) throw new Invalid('escape');
            br.skip(n + 4);
          }
        }
      }
    }
  }
}

function individualChannelStream(br: Bits, cfg: AacConfig, common: IcsInfo | null): void {
  br.u(8); // global_gain
  const info = common ?? icsInfo(br, cfg);

  // section_data
  const sectBits = info.short ? 3 : 5;
  const esc = (1 << sectBits) - 1;
  const books: number[][] = [];
  for (let g = 0; g < info.groupLen.length; g++) {
    const row: number[] = [];
    let k = 0;
    while (k < info.maxSfb) {
      const cb = br.u(4);
      if (cb === 12) throw new Invalid('reserved codebook');
      let len = 0;
      let inc: number;
      do {
        inc = br.u(sectBits);
        len += inc;
      } while (inc === esc);
      if (len === 0 || k + len > info.maxSfb) throw new Invalid('section length');
      for (let i = 0; i < len; i++) row.push(cb);
      k += len;
    }
    books.push(row);
  }

  // scale_factor_data
  let firstNoise = true;
  for (let g = 0; g < info.groupLen.length; g++) {
    for (let sfb = 0; sfb < info.maxSfb; sfb++) {
      const cb = books[g][sfb];
      if (cb === ZERO_HCB) continue;
      if (cb === NOISE_HCB && firstNoise) {
        br.skip(9);
        firstNoise = false;
      } else {
        SF_HUFF.decode(br);
      }
    }
  }

  // pulse_data
  if (br.bit()) {
    if (info.short) throw new Invalid('pulse in short window');
    const n = br.u(2);
    br.u(6);
    br.skip((n + 1) * 9);
  }
  // tns_data
  if (br.bit()) {
    const windows = info.short ? 8 : 1;
    for (let w = 0; w < windows; w++) {
      const nFilt = br.u(info.short ? 1 : 2);
      if (!nFilt) continue;
      const coefRes = br.bit();
      for (let f = 0; f < nFilt; f++) {
        br.u(info.short ? 4 : 6); // length
        const order = br.u(info.short ? 3 : 5);
        if (!order) continue;
        br.u(1); // direction
        const compress = br.bit();
        br.skip(order * (3 + coefRes - compress));
      }
    }
  }
  // gain_control_data (AAC SSR only)
  if (br.bit()) throw new Invalid('gain control (not AAC-LC)');

  spectralData(br, info, books);
}

/**
 * Length in bytes of the raw AAC-LC frame that starts at `start`, or -1 when the bytes
 * are not a valid frame. Never reads past `end`.
 */
export function aacFrameLength(data: Uint8Array, start: number, end: number, cfg: AacConfig): number {
  const br = new Bits(data, start, Math.min(end, start + 6144 / 8 * Math.max(1, cfg.channels) + 64));
  try {
    for (let elements = 0; elements < 64; elements++) {
      const id = br.u(3);
      switch (id) {
        case 0: // SCE
        case 3: // LFE
          br.u(4);
          individualChannelStream(br, cfg, null);
          break;
        case 1: {
          // CPE
          br.u(4);
          let common: IcsInfo | null = null;
          if (br.bit()) {
            common = icsInfo(br, cfg);
            const msMask = br.u(2);
            if (msMask === 3) throw new Invalid('ms_mask_present');
            if (msMask === 1) br.skip(common.groupLen.length * common.maxSfb);
          }
          individualChannelStream(br, cfg, common);
          individualChannelStream(br, cfg, common);
          break;
        }
        case 4: {
          // DSE
          br.u(4);
          const align = br.bit();
          let count = br.u(8);
          if (count === 255) count += br.u(8);
          if (align) br.align();
          br.skip(count * 8);
          break;
        }
        case 6: {
          // FIL
          let count = br.u(4);
          if (count === 15) count += br.u(8) - 1;
          br.skip(count * 8);
          break;
        }
        case 7: {
          // END
          br.align();
          const len = br.pos / 8 - start;
          return len > 0 ? len : -1;
        }
        default: // CCE / PCE: not used by cameras
          return -1;
      }
    }
    return -1;
  } catch (e) {
    if (e instanceof Invalid || e instanceof RangeError) return -1;
    throw e;
  }
}

export interface AacFrame {
  pos: number;
  size: number;
}

/** True when every byte in [start, end) is zero (alignment padding). */
export function allZero(data: Uint8Array, start: number, end: number): boolean {
  for (let i = start; i < end; i++) if (data[i] !== 0) return false;
  return true;
}

/** Most zero bytes taken as alignment padding between two frames. */
const MAX_PADDING = 64;

/** Position after the zero bytes at p (at most MAX_PADDING of them), or -1 when more follow. */
function skipPadding(data: Uint8Array, p: number, end: number): number {
  const limit = Math.min(end, p + MAX_PADDING);
  while (p < limit && data[p] === 0) p++;
  return p < end && data[p] === 0 ? -1 : p;
}

/**
 * Finds the AAC frames anywhere in a run of bytes. It does not give up at the first byte that
 * does not parse: it steps over alignment padding (some cameras pad every
 * sample to 8 bytes with zeros) and over other non-audio bytes, and picks up the audio after them.
 *
 * A frame is accepted when it starts the run, directly follows an accepted frame (after
 * padding), or is itself followed (after padding) by the end of the run or another frame, so
 * stray bytes that parse as one frame by chance are not taken for audio. Away from accepted
 * frames, only bytes whose first element matches the channel layout (CPE for stereo, SCE for
 * mono) are tried, which also keeps the search fast.
 */
export function findAacFrames(data: Uint8Array, start: number, end: number, cfg: AacConfig): { frames: AacFrame[]; complete: boolean } {
  const frames: AacFrame[] = [];
  const firstElement = cfg.channels === 2 ? 1 : 0;
  let complete = true;
  let chained = true; // p directly follows the run start or an accepted frame (plus padding)
  let p = start;
  while (p < end) {
    if (chained) {
      const q = skipPadding(data, p, end);
      if (q >= end) break;
      if (q < 0) {
        // more zeros than padding: not part of the audio, search on after them
        complete = false;
        chained = false;
        p += MAX_PADDING;
        continue;
      }
      p = q;
    }
    const len = chained || data[p] >> 5 === firstElement ? aacFrameLength(data, p, end, cfg) : -1;
    if (len > 0) {
      const next = skipPadding(data, p + len, end);
      if (chained || next === end || (next > 0 && aacFrameLength(data, next, end, cfg) > 0)) {
        frames.push({ pos: p, size: len });
        p += len;
        chained = true;
        continue;
      }
    }
    if (chained) complete = false;
    chained = false;
    p++;
  }
  return { frames, complete: frames.length > 0 && complete };
}
