/**
 * Diagnostic log the user can copy and send when a recovery fails.
 * It records only technical facts (sizes, offsets, codec parameters, counts, errors):
 * never the file name and never video or audio content.
 */
export type Log = (message: string) => void;

export class DiagnosticLog {
  private readonly lines: string[] = [];
  private readonly started = Date.now();

  /** Bound logger to pass around. */
  readonly add: Log = (message: string) => {
    const t = ((Date.now() - this.started) / 1000).toFixed(2).padStart(7);
    this.lines.push(`[${t}s] ${message}`);
  };

  clear(): void {
    this.lines.length = 0;
  }

  get length(): number {
    return this.lines.length;
  }

  /** The full report with an environment header. */
  text(header: Record<string, string>): string {
    const head = Object.entries(header).map(([k, v]) => `${k}: ${v}`);
    return ['=== Camera Video Rescue diagnostic log ===', ...head, '', ...this.lines, '=== end ==='].join('\n');
  }
}

/** Hex dump of the first bytes, e.g. to recognise the file layout (JPEG / MP4 headers). */
export function hex(bytes: Uint8Array, max = 32): string {
  return Array.from(bytes.subarray(0, max), (b) => b.toString(16).padStart(2, '0')).join(' ');
}

/** Error message plus the first stack frames. */
export function describeError(e: unknown): string {
  if (e instanceof Error) {
    const stack = (e.stack ?? '').split('\n').slice(0, 6).join('\n    ');
    return `${e.name}: ${e.message}${stack ? `\n    ${stack}` : ''}`;
  }
  return String(e);
}
