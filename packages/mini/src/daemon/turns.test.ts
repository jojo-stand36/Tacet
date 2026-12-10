import { describe, expect, it } from 'vitest';
import { addCache, cacheFields, type TurnUsage } from './turns.js';

describe('addCache (#355, #371)', () => {
  it('sums the cache split over turns, the 1-hour writes within the writes', () => {
    const usage: TurnUsage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
    addCache(usage, { cacheReadTokens: 10, cacheWriteTokens: 6, cacheWrite1hTokens: 4 });
    // A turn that does not split its writes adds none to the 1-hour count.
    addCache(usage, { cacheWriteTokens: 5 });
    // A malformed report: more 1-hour writes than writes. Never more than the writes.
    addCache(usage, { cacheWriteTokens: 2, cacheWrite1hTokens: 9 });
    // A 1-hour count without writes is no write.
    addCache(usage, { cacheWrite1hTokens: 3 });
    expect(cacheFields(usage)).toEqual({
      cacheReadTokens: 10,
      cacheWriteTokens: 13,
      cacheWrite1hTokens: 6,
    });
  });

  it('reports no 1-hour count when no turn split its writes', () => {
    const usage: TurnUsage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
    addCache(usage, { cacheWriteTokens: 5 });
    expect(cacheFields(usage)).toEqual({ cacheWriteTokens: 5 });
  });
});
