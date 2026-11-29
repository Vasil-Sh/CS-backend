import { describe, expect, it } from 'vitest';
import { blend, buildElo, devig, eloChance, learnWeights, pick } from './predictor';

const key = (g: string, n: string) => `${g}:${n.toLowerCase()}`;

describe('predictor math', () => {
  it('devig takes the margin out', () => {
    expect(devig(1.9, 1.9)).toBeCloseTo(0.5);
    expect(devig(1.25, 3.8)!).toBeCloseTo(0.7525, 3);
    expect(devig(null, 2)).toBeNull();
  });
  it('blend: one source → itself; missing sources are skipped', () => {
    expect(blend({ market: 0.7 }, { market: 0.6, elo: 0.25, rank: 0, pm: 0.1, tg: 0.05 })!).toBeCloseTo(0.7, 5);
    expect(blend({}, { market: 1, elo: 0, rank: 0, pm: 0, tg: 0 })).toBeNull();
    const b = blend({ market: 0.6, elo: 0.8 }, { market: 0.5, elo: 0.5, rank: 0, pm: 0, tg: 0 })!;
    expect(b).toBeGreaterThan(0.6); expect(b).toBeLessThan(0.8);
  });
  it('Elo: the team that keeps winning rates higher', () => {
    const rows = Array.from({ length: 10 }, (_, i) => ({ game: 'cs2', team1: 'NAVI', team2: 'B8', score1: 2, score2: 0, at: i }));
    const b = buildElo(rows, key);
    expect(b.rating.get('cs2:navi')!).toBeGreaterThan(b.rating.get('cs2:b8')!);
    expect(eloChance(b.rating.get('cs2:navi')!, b.rating.get('cs2:b8')!)).toBeGreaterThan(0.75);
    expect(b.games.get('cs2:navi')).toBe(10);
  });
});

describe('pick', () => {
  const base = { eloGames: [20, 20] as [number, number], type: 'BO3', tier: 'S' };
  it('80/20 at a price that is too low is not safe — and not value', () => {
    const r = pick({ ...base, elo: 0.8, coeff1: 1.12, coeff2: 6.5 });
    expect(r.verdict).toBe('skip');
  });
  it('a 50/50 match where our chance beats the price is value', () => {
    const r = pick({ ...base, elo: 0.62, coeff1: 2.1, coeff2: 1.75 }, { market: 0.5, elo: 0.5, rank: 0, pm: 0, tg: 0 });
    expect(r.verdict).toBe('value'); expect(r.side).toBe(1); expect(r.edge!).toBeGreaterThan(0.05);
  });
  it('a clear favourite at a fair price is safe; BO1 never is', () => {
    expect(pick({ ...base, elo: 0.8, coeff1: 1.33, coeff2: 3.4 }).verdict).toBe('safe');
    expect(pick({ ...base, type: 'BO1', elo: 0.8, coeff1: 1.3, coeff2: 3.6 }).verdict).not.toBe('safe');
  });
  it('risks: little history and sources far apart cut it out', () => {
    const r = pick({ ...base, eloGames: [3, 30], elo: 0.62, coeff1: 2.1, coeff2: 1.75 });
    expect(r.flags).toContain('мало історії'); expect(r.verdict).toBe('skip');
    const d = pick({ ...base, elo: 0.85, coeff1: 2.3, coeff2: 1.6 });
    expect(d.flags).toContain('джерела розходяться'); expect(d.verdict).toBe('skip');
  });
  it('no prices → no verdict; Polymarket stands in for a missing bookmaker, flagged', () => {
    expect(pick({ ...base, elo: 0.7, coeff1: null, coeff2: null }).verdict).toBe('none');
    const r = pick({ ...base, elo: 0.7, rank1: 3, rank2: 25, coeff1: null, coeff2: null, pm1: 1.6, pm2: 2.5 });
    expect(r.price?.src).toBe('pm'); expect(r.flags).toContain('ціна Polymarket');
  });
  it('rank alone counts as history', () => {
    const r = pick({ ...base, eloGames: [0, 0], elo: null, rank1: 5, rank2: 20, coeff1: 1.6, coeff2: 2.3 });
    expect(r.flags).not.toContain('мало історії'); expect(r.rank!).toBeGreaterThan(0.7);
  });
});

describe('learnWeights', () => {
  it('under 100 settled → none; a source that is always right weighs more', () => {
    expect(learnWeights([])).toBeNull();
    const rows = Array.from({ length: 200 }, (_, i) => {
      const winner = (i % 3 === 0 ? 2 : 1) as 1 | 2;
      return { winner, market: 0.5, elo: winner === 1 ? 0.75 : 0.3, rank: null, pm: null, tg: null };
    });
    const w = learnWeights(rows)!;
    expect(w.elo).toBeGreaterThan(w.market);
  });
});
