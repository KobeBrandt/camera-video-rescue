import type { StreamTargetChunk } from 'mediabunny';

/** Where the recovered MP4 is written. */
export interface OutputSink {
  writable: WritableStream<StreamTargetChunk>;
  /** Call after the MP4 is finalized: returns the finished file. */
  result(): Promise<Blob>;
  /** True when the file is written straight to disk (File System Access API). */
  onDisk: boolean;
}

interface SaveFilePickerWindow {
  showSaveFilePicker?: (options: {
    suggestedName?: string;
    types?: Array<{ description: string; accept: Record<string, string[]> }>;
  }) => Promise<FileSystemFileHandle>;
}

/**
 * Writes straight to a file on disk chosen by the user (Chrome, Edge, Opera).
 * Must be called from a click handler. Returns null when the browser does not support it.
 */
export async function pickDiskSink(suggestedName: string): Promise<OutputSink | null> {
  const w = window as unknown as SaveFilePickerWindow;
  if (typeof w.showSaveFilePicker !== 'function') return null;
  const handle = await w.showSaveFilePicker({
    suggestedName,
    types: [{ description: 'MP4 video', accept: { 'video/mp4': ['.mp4'] } }],
  });
  const fileStream = await handle.createWritable();
  return {
    writable: fileStream as unknown as WritableStream<StreamTargetChunk>,
    result: () => handle.getFile(),
    onDisk: true,
  };
}

interface Segment {
  pos: number;
  blob: Blob;
}

/**
 * Keeps the output as a list of Blob pieces (browsers can page large Blobs to disk),
 * applying the positioned writes of the MP4 muxer. Used when there is no file picker (Firefox, Safari).
 */
export function memorySink(): OutputSink {
  let segments: Segment[] = [];
  const write = (chunk: StreamTargetChunk) => {
    const start = chunk.position;
    const end = start + chunk.data.byteLength;
    const next: Segment[] = [];
    for (const s of segments) {
      const sEnd = s.pos + s.blob.size;
      if (sEnd <= start || s.pos >= end) {
        next.push(s);
        continue;
      }
      if (s.pos < start) next.push({ pos: s.pos, blob: s.blob.slice(0, start - s.pos) });
      if (sEnd > end) next.push({ pos: end, blob: s.blob.slice(end - s.pos) });
    }
    next.push({ pos: start, blob: new Blob([chunk.data]) });
    segments = next.sort((a, b) => a.pos - b.pos);
  };
  return {
    writable: new WritableStream<StreamTargetChunk>({ write }),
    result: async () => new Blob(segments.map((s) => s.blob), { type: 'video/mp4' }),
    onDisk: false,
  };
}
