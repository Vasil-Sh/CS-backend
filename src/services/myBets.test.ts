import { describe, it, expect, vi } from 'vitest';
vi.mock('../db/client', () => ({ pool: { query: vi.fn() } }));
import { summary, type MyBet } from './myBets';

const b = (odds: number, stake: number, result: MyBet['result'], closeOdds: number | null = null): MyBet => ({ id: 1, matchId: 'm', game: 'cs2', team1: 'A', team2: 'B', start: '2026-01-01T00:00:00Z', key: 'win1', label: 'x', odds, stake, currency: 'UAH', advised: false, closeOdds, result });
describe('my bets', () => {
  it('profit, ROI, CLV, won / lost / open', () => {
    const s = summary([b(2, 100, 'Win', 1.8), b(1.5, 200, 'Loss', 1.5), b(3, 50, null)]);
    expect([s.won, s.lost, s.open, s.profit, s.staked, s.roi]).toEqual([1, 1, 1, -100, 300, -33.3]);
    expect(s.clv).toBeCloseTo(5.6, 1);
  });
});
