/** Minimal H.264 (AVC) bitstream helpers: SPS/PPS/slice-header parsing and avcC building. */

export const NAL_SLICE = 1;
export const NAL_IDR = 5;
export const NAL_SEI = 6;
export const NAL_SPS = 7;
export const NAL_PPS = 8;
export const NAL_AUD = 9;

const HIGH_PROFILES = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]);
const KNOWN_PROFILES = new Set([66, 77, 88, ...HIGH_PROFILES]);

/** Removes emulation-prevention bytes (00 00 03 -> 00 00). */
export function toRbsp(nal: Uint8Array, maxLen = nal.length): Uint8Array {
  const n = Math.min(nal.length, maxLen);
  const out = new Uint8Array(n);
  let o = 0;
  let zeros = 0;
  for (let i = 0; i < n; i++) {
    const b = nal[i];
    if (zeros >= 2 && b === 3) {
      zeros = 0;
      continue;
    }
    out[o++] = b;
    zeros = b === 0 ? zeros + 1 : 0;
  }
  return out.subarray(0, o);
}

export class BitReader {
  private pos = 0;
  constructor(private readonly data: Uint8Array) {}

  /** True when the read position is on a byte boundary. */
  get aligned(): boolean {
    return (this.pos & 7) === 0;
  }

  get bitsLeft(): number {
    return this.data.length * 8 - this.pos;
  }

  u(n: number): number {
    let v = 0;
    for (let i = 0; i < n; i++) {
      if (this.pos >= this.data.length * 8) throw new RangeError('bitstream exhausted');
      const bit = (this.data[this.pos >> 3] >> (7 - (this.pos & 7))) & 1;
      v = v * 2 + bit;
      this.pos++;
    }
    return v;
  }

  ue(): number {
    let zeros = 0;
    while (this.u(1) === 0) {
      if (++zeros > 31) throw new RangeError('invalid exp-golomb code');
    }
    return zeros === 0 ? 0 : 2 ** zeros - 1 + this.u(zeros);
  }

  se(): number {
    const k = this.ue();
    return k & 1 ? (k + 1) / 2 : -(k / 2);
  }
}

export interface Sps {
  id: number;
  profileIdc: number;
  constraintFlags: number;
  levelIdc: number;
  chromaFormatIdc: number;
  separateColourPlane: boolean;
  log2MaxFrameNum: number;
  pocType: number;
  log2MaxPocLsb: number;
  deltaPicOrderAlwaysZero: boolean;
  frameMbsOnly: boolean;
  width: number;
  height: number;
  totalMbs: number;
}

export interface Pps {
  id: number;
  spsId: number;
  entropyCodingMode: boolean;
  bottomFieldPicOrderPresent: boolean;
  numSliceGroups: number;
  weightedPred: boolean;
  weightedBipredIdc: number;
  picInitQp: number;
  deblockingFilterControlPresent: boolean;
  redundantPicCntPresent: boolean;
}

function skipScalingList(br: BitReader, size: number): void {
  let last = 8;
  let next = 8;
  for (let j = 0; j < size; j++) {
    if (next !== 0) next = (last + br.se() + 256) % 256;
    last = next === 0 ? last : next;
  }
}

/** Parses an SPS NAL unit (including its 1-byte NAL header). */
export function parseSps(nal: Uint8Array): Sps {
  const br = new BitReader(toRbsp(nal.subarray(1), 512));
  const profileIdc = br.u(8);
  const constraintFlags = br.u(8);
  const levelIdc = br.u(8);
  const id = br.ue();
  let chromaFormatIdc = 1;
  let separateColourPlane = false;
  if (HIGH_PROFILES.has(profileIdc)) {
    chromaFormatIdc = br.ue();
    if (chromaFormatIdc === 3) separateColourPlane = br.u(1) === 1;
    br.ue(); // bit_depth_luma_minus8
    br.ue(); // bit_depth_chroma_minus8
    br.u(1); // qpprime_y_zero_transform_bypass_flag
    if (br.u(1)) {
      const lists = chromaFormatIdc !== 3 ? 8 : 12;
      for (let i = 0; i < lists; i++) if (br.u(1)) skipScalingList(br, i < 6 ? 16 : 64);
    }
  }
  const log2MaxFrameNum = br.ue() + 4;
  const pocType = br.ue();
  let log2MaxPocLsb = 0;
  let deltaPicOrderAlwaysZero = false;
  if (pocType === 0) {
    log2MaxPocLsb = br.ue() + 4;
  } else if (pocType === 1) {
    deltaPicOrderAlwaysZero = br.u(1) === 1;
    br.se();
    br.se();
    const n = br.ue();
    for (let i = 0; i < n; i++) br.se();
  }
  br.ue(); // max_num_ref_frames
  br.u(1); // gaps_in_frame_num_value_allowed_flag
  const widthMbs = br.ue() + 1;
  const heightMapUnits = br.ue() + 1;
  const frameMbsOnly = br.u(1) === 1;
  if (!frameMbsOnly) br.u(1);
  br.u(1); // direct_8x8_inference_flag
  let crop = [0, 0, 0, 0];
  if (br.u(1)) crop = [br.ue(), br.ue(), br.ue(), br.ue()];
  const heightMbs = (frameMbsOnly ? 1 : 2) * heightMapUnits;
  const subW = chromaFormatIdc === 1 || chromaFormatIdc === 2 ? 2 : 1;
  const subH = chromaFormatIdc === 1 ? 2 : 1;
  const cropUnitX = chromaFormatIdc === 0 || separateColourPlane ? 1 : subW;
  const cropUnitY = (chromaFormatIdc === 0 || separateColourPlane ? 1 : subH) * (frameMbsOnly ? 1 : 2);
  return {
    id,
    profileIdc,
    constraintFlags,
    levelIdc,
    chromaFormatIdc,
    separateColourPlane,
    log2MaxFrameNum,
    pocType,
    log2MaxPocLsb,
    deltaPicOrderAlwaysZero,
    frameMbsOnly,
    width: widthMbs * 16 - cropUnitX * (crop[0] + crop[1]),
    height: heightMbs * 16 - cropUnitY * (crop[2] + crop[3]),
    totalMbs: widthMbs * heightMbs,
  };
}

/** Parses the fields of a PPS NAL unit (including its 1-byte NAL header) that slice headers depend on. */
export function parsePps(nal: Uint8Array): Pps {
  const br = new BitReader(toRbsp(nal.subarray(1), 256));
  const id = br.ue();
  const spsId = br.ue();
  const entropyCodingMode = br.u(1) === 1;
  const bottomFieldPicOrderPresent = br.u(1) === 1;
  const numSliceGroups = br.ue() + 1;
  const base = { id, spsId, entropyCodingMode, bottomFieldPicOrderPresent, numSliceGroups };
  if (numSliceGroups > 1) {
    // slice groups (FMO) are not used by cameras; keep the defaults
    return { ...base, weightedPred: false, weightedBipredIdc: 0, picInitQp: 26, deblockingFilterControlPresent: false, redundantPicCntPresent: false };
  }
  br.ue(); // num_ref_idx_l0_default_active_minus1
  br.ue(); // num_ref_idx_l1_default_active_minus1
  const weightedPred = br.u(1) === 1;
  const weightedBipredIdc = br.u(2);
  const picInitQp = 26 + br.se();
  br.se(); // pic_init_qs_minus26
  br.se(); // chroma_qp_index_offset
  const deblockingFilterControlPresent = br.u(1) === 1;
  br.u(1); // constrained_intra_pred_flag
  const redundantPicCntPresent = br.u(1) === 1;
  return { ...base, weightedPred, weightedBipredIdc, picInitQp, deblockingFilterControlPresent, redundantPicCntPresent };
}

export interface SliceHeader {
  firstMb: number;
  sliceType: number;
  ppsId: number;
  frameNum: number;
  pocLsb: number;
  isIdr: boolean;
  isRef: boolean;
}

/** True when the slice is an I (or SI) slice. */
export function isIntraSlice(sliceType: number): boolean {
  const t = sliceType % 5;
  return t === 2 || t === 4;
}

/** Reads first_mb_in_slice only; works without SPS/PPS. Returns -1 when unreadable. */
export function readFirstMb(nal: Uint8Array): number {
  try {
    return new BitReader(toRbsp(nal.subarray(1), 16)).ue();
  } catch {
    return -1;
  }
}

/**
 * Parses and validates an H.264 slice header (7.3.3) up to the deblocking parameters.
 * Returns null when any field is out of range, which rejects random bytes that only look like a NAL unit.
 */
export function parseSliceHeader(
  nal: Uint8Array,
  spsById: Map<number, Sps>,
  ppsById: Map<number, Pps>,
): SliceHeader | null {
  try {
    const nalType = nal[0] & 31;
    const isRef = ((nal[0] >> 5) & 3) !== 0;
    const br = new BitReader(toRbsp(nal.subarray(1), 96));
    const firstMb = br.ue();
    const sliceType = br.ue();
    const ppsId = br.ue();
    if (sliceType > 9 || ppsId > 255) return null;
    const pps = ppsById.get(ppsId);
    const sps = pps ? spsById.get(pps.spsId) : undefined;
    if (!pps || !sps) return null;
    if (firstMb >= sps.totalMbs) return null;
    if (sps.separateColourPlane) br.u(2);
    const frameNum = br.u(sps.log2MaxFrameNum);
    let fieldPic = false;
    if (!sps.frameMbsOnly) {
      fieldPic = br.u(1) === 1;
      if (fieldPic) br.u(1);
    }
    const isIdr = nalType === NAL_IDR;
    if (isIdr && frameNum !== 0) return null;
    if (isIdr) br.ue(); // idr_pic_id
    let pocLsb = 0;
    if (sps.pocType === 0) {
      pocLsb = br.u(sps.log2MaxPocLsb);
      if (pps.bottomFieldPicOrderPresent && !fieldPic) br.se();
    } else if (sps.pocType === 1 && !sps.deltaPicOrderAlwaysZero) {
      br.se();
      if (pps.bottomFieldPicOrderPresent && !fieldPic) br.se();
    }
    const header: SliceHeader = { firstMb, sliceType, ppsId, frameNum, pocLsb, isIdr, isRef };
    if (pps.numSliceGroups > 1) return header;

    const t = sliceType % 5; // 0 P, 1 B, 2 I, 3 SP, 4 SI
    if (isIdr && t !== 2 && t !== 4) return null;
    if (pps.redundantPicCntPresent) br.ue();
    if (t === 1) br.u(1); // direct_spatial_mv_pred_flag
    if (t === 0 || t === 1 || t === 3) {
      if (br.u(1)) {
        if (br.ue() > 31) return null;
        if (t === 1 && br.ue() > 31) return null;
      }
    }
    // ref_pic_list_modification
    for (let list = 0; list < (t === 1 ? 2 : t === 2 || t === 4 ? 0 : 1); list++) {
      if (!br.u(1)) continue;
      for (let n = 0; ; n++) {
        const idc = br.ue();
        if (idc === 3) break;
        if (idc > 5 || n > 32) return null;
        br.ue();
      }
    }
    if ((pps.weightedPred && (t === 0 || t === 3)) || (pps.weightedBipredIdc === 1 && t === 1)) return header;
    // dec_ref_pic_marking
    if (isRef) {
      if (isIdr) {
        br.u(2);
      } else if (br.u(1)) {
        for (let n = 0; ; n++) {
          const op = br.ue();
          if (op === 0) break;
          if (op > 6 || n > 64) return null;
          if (op === 1 || op === 3) br.ue();
          if (op === 2) br.ue();
          if (op === 3 || op === 6) br.ue();
          if (op === 4) br.ue();
        }
      }
    }
    if (pps.entropyCodingMode && t !== 2 && t !== 4 && br.ue() > 2) return null;
    const qp = pps.picInitQp + br.se();
    if (qp < 0 || qp > 51) return null;
    if (t === 3 || t === 4) return header;
    if (pps.deblockingFilterControlPresent) {
      const idc = br.ue();
      if (idc > 2) return null;
      if (idc !== 1) {
        const alpha = br.se();
        const beta = br.se();
        if (Math.abs(alpha) > 6 || Math.abs(beta) > 6) return null;
      }
    }
    // CABAC slice data starts byte-aligned, padded with cabac_alignment_one_bit (all ones)
    if (pps.entropyCodingMode) {
      while (!br.aligned) if (br.u(1) !== 1) return null;
    }
    return header;
  } catch {
    return null;
  }
}

/** Basic sanity check on a NAL header byte + length, without any parameter sets. */
export function plausibleNal(header: number, len: number): boolean {
  if (header & 0x80) return false;
  const type = header & 31;
  const ref = (header >> 5) & 3;
  switch (type) {
    case NAL_SLICE:
      return len >= 4;
    case NAL_IDR:
      return ref !== 0 && len >= 4;
    case NAL_SEI:
      return ref === 0 && len >= 2 && len < 65536;
    case NAL_SPS:
      return ref !== 0 && len >= 4 && len < 512;
    case NAL_PPS:
      return ref !== 0 && len >= 2 && len < 512;
    case NAL_AUD:
      return ref === 0 && len === 2;
    case 12: // filler data
      return ref === 0;
    default:
      return false;
  }
}

export function plausibleSps(nal: Uint8Array): boolean {
  return nal.length >= 4 && KNOWN_PROFILES.has(nal[1]);
}

/** Builds an AVCDecoderConfigurationRecord (the payload of an avcC box). */
export function buildAvcC(spsList: Uint8Array[], ppsList: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const sps0 = spsList[0];
  const parts: number[] = [1, sps0[1], sps0[2], sps0[3], 0xff, 0xe0 | spsList.length];
  for (const s of spsList) parts.push(s.length >> 8, s.length & 0xff, ...s);
  parts.push(ppsList.length);
  for (const p of ppsList) parts.push(p.length >> 8, p.length & 0xff, ...p);
  const profile = sps0[1];
  if (HIGH_PROFILES.has(profile)) {
    const sps = parseSps(sps0);
    // chroma_format, bit depths (8-bit assumed: camera footage), no SPS extensions
    parts.push(0xfc | (sps.chromaFormatIdc & 3), 0xf8, 0xf8, 0);
  }
  return new Uint8Array(parts);
}

/** Extracts SPS and PPS NAL units from an avcC payload. */
export function parseAvcC(avcC: Uint8Array): { sps: Uint8Array[]; pps: Uint8Array[]; nalLengthSize: number } {
  const nalLengthSize = (avcC[4] & 3) + 1;
  let p = 5;
  const sps: Uint8Array[] = [];
  const pps: Uint8Array[] = [];
  const numSps = avcC[p++] & 31;
  for (let i = 0; i < numSps; i++) {
    const len = (avcC[p] << 8) | avcC[p + 1];
    sps.push(avcC.subarray(p + 2, p + 2 + len));
    p += 2 + len;
  }
  const numPps = avcC[p++];
  for (let i = 0; i < numPps; i++) {
    const len = (avcC[p] << 8) | avcC[p + 1];
    pps.push(avcC.subarray(p + 2, p + 2 + len));
    p += 2 + len;
  }
  return { sps, pps, nalLengthSize };
}

/** RFC 6381 codec string, e.g. avc1.640028. */
export function avcCodecString(avcC: Uint8Array): string {
  const hex = (n: number) => n.toString(16).padStart(2, '0');
  return `avc1.${hex(avcC[1])}${hex(avcC[2])}${hex(avcC[3])}`;
}
