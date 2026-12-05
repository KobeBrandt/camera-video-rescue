import { BlobReader } from './reader';
import { plausibleNal } from './h264';

/** Max size of one NAL unit we accept (a 1080p intra frame is well below this). */
export const MAX_NAL = 8 * 1024 * 1024;

/**
 * Checks that [pos, pos+size) is a chain of 4-byte length-prefixed NAL units that ends exactly
 * at pos+size, which is how a video sample is stored inside an MP4 'mdat'.
 */
export async function isAvccSample(reader: BlobReader, pos: number, size: number): Promise<boolean> {
  if (size < 6 || pos < 0 || pos + size > reader.size) return false;
  const end = pos + size;
  let p = pos;
  let hasVcl = false;
  while (p < end) {
    if (!(await reader.ensure(p, 5))) return false;
    const len = reader.u32(p);
    const header = reader.u8(p + 4);
    if (len > MAX_NAL || p + 4 + len > end || !plausibleNal(header, len)) return false;
    const type = header & 31;
    if (type === 1 || type === 5) hasVcl = true;
    p += 4 + len;
  }
  return hasVcl && p === end;
}
