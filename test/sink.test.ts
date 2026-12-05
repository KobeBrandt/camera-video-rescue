import { describe, expect, it } from 'vitest';
import { memorySink } from '../src/core/sink';

describe('memorySink', () => {
  it('applies positioned writes, including overwrites of earlier data', async () => {
    const sink = memorySink();
    const w = sink.writable.getWriter();
    await w.write({ type: 'write', position: 0, data: new Uint8Array([1, 2, 3, 4]) });
    await w.write({ type: 'write', position: 4, data: new Uint8Array([5, 6, 7, 8]) });
    await w.write({ type: 'write', position: 2, data: new Uint8Array([9, 9, 9]) });
    await w.close();
    const bytes = new Uint8Array(await (await sink.result()).arrayBuffer());
    expect([...bytes]).toEqual([1, 2, 9, 9, 9, 6, 7, 8]);
  });
});
