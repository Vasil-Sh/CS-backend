import { describe, it, expect, vi } from 'vitest';
vi.mock('../db/client', () => ({ pool: { query: vi.fn() } }));
import { agreement, picksChance } from './tgConsensus';

describe('the channels about a match', () => {
  it('no good channel → no chance', () => expect(picksChance([])).toBeNull());
  it('a good channel on team 1 leans to team 1, no further than 75 %', () => {
    const p = picksChance([{ side: 1, won: 60, n: 100 }])!;
    expect(p).toBeGreaterThan(0.5); expect(p).toBeLessThanOrEqual(0.75);
  });
  it('two channels on opposite sides weigh by their tips', () => {
    const p = picksChance([{ side: 1, won: 70, n: 100 }, { side: 2, won: 13, n: 20 }])!;
    expect(p).toBeGreaterThan(0.5);
  });
  it('agreement: 3+ good channels, ⅔ on one side', () => {
    expect(agreement([1, 1, 1])).toEqual({ side: 1, n: 3, of: 3 });
    expect(agreement([2, 2, 2, 1])).toEqual({ side: 2, n: 3, of: 4 });
    expect(agreement([1, 1, 2, 2])).toBeNull();
    expect(agreement([1, 1])).toBeNull();
  });
});
