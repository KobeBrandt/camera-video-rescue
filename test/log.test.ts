import { describe, expect, it } from 'vitest';
import { DiagnosticLog, describeError, hex } from '../src/core/log';
import { analyse } from '../src/core/rescue';

describe('diagnostic log', () => {
  it('records analysis facts but never the file name', async () => {
    const log = new DiagnosticLog();
    const file = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])], 'my-holiday-secret.jpg');
    await analyse(file, { log: log.add });
    const text = log.text({ version: 'test' });
    expect(text).toContain('head: ff d8 ff e0');
    expect(text).toContain('plan: needs-reference');
    expect(text).not.toContain('holiday');
  });

  it('formats errors and bytes', () => {
    expect(hex(new Uint8Array([0, 15, 255]))).toBe('00 0f ff');
    expect(describeError(new Error('boom'))).toContain('Error: boom');
  });
});
