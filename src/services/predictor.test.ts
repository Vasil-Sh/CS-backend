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

import { bestDecision, cleanRisk, mapChance, marketsOf, seriesChance, stakePct, sureness, tipMarketKey } from './predictorMarkets';
import { tipWon } from './predictor';

describe('markets', () => {
  it('series ↔ map chance (BO3)', () => {
    expect(seriesChance(0.5, 3)).toBeCloseTo(0.5);
    expect(seriesChance(0.6, 3)).toBeCloseTo(0.648, 3);
    expect(mapChance(0.648, 3)).toBeCloseTo(0.6, 2);
    expect(mapChance(0.7, 1)).toBeCloseTo(0.7);
  });
  it('every BO3 market adds up', () => {
    const ms = marketsOf(0.56, 'BO3', 'NAVI', 'G2', { win1: { c: 2.1, src: 'book' }, 'h+1.5:2': { c: 1.38, src: 'tg' } });
    const g = (k: string) => ms.find((m) => m.key === k)!;
    expect(g('win1').p + g('win2').p).toBeCloseTo(1, 2);
    expect(g('over2.5').p + g('under2.5').p).toBeCloseTo(1, 2);
    expect(g('m2-0:1').p + g('h+1.5:2').p).toBeCloseTo(1, 2);
    expect(g('win1').edge).toBeCloseTo(0.56 * 2.1 - 1, 2);
    expect(g('h+1.5:2').c).toBe(1.38);
    expect(marketsOf(0.6, 'BO1', 'A', 'B', {}).map((m) => m.key)).toEqual(['win1', 'win2']);
  });
  it('the Telegram tips map onto the markets', () => {
    const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
    expect(tipMarketKey('Handicap +1.5', 'g2', 'NAVI', 'G2', same)).toBe('h+1.5:2');
    expect(tipMarketKey('Total Maps Under 2.5', '', 'NAVI', 'G2', same)).toBe('under2.5');
    expect(tipMarketKey('Map 2 Winner', 'NAVI', 'NAVI', 'G2', same)).toBeNull();
  });
  it('the best decision: the biggest edge; a handicap can beat the win', () => {
    const ms = marketsOf(0.47, 'BO3', 'Spirit', 'Tundra', { win1: { c: 2.0, src: 'b' }, win2: { c: 1.8, src: 'b' }, 'h+1.5:1': { c: 1.55, src: 'tg' } });
    const d = bestDecision(ms, { conf: 4, bo1: false, lowTier: false, hard: false, movedAgainst: () => false, risk: cleanRisk({}) })!;
    expect(d.verdict).toBe('value'); expect(d.market.key).toBe('h+1.5:1');
    const low = bestDecision(ms, { conf: 2, bo1: false, lowTier: false, hard: false, movedAgainst: () => false, risk: cleanRisk({}) })!;
    expect(low.verdict).toBe('skip'); expect(low.why[0]).toMatch(/довіра/);
    expect(bestDecision(marketsOf(0.5, 'BO3', 'A', 'B', {}), { conf: 5, bo1: false, lowTier: false, hard: false, movedAgainst: () => false, risk: cleanRisk({}) })!.verdict).toBe('none');
  });
  it('stake: a quarter of Kelly, capped', () => {
    expect(stakePct(0.56, 2.1, cleanRisk({}))).toBeCloseTo(3, 1); // full Kelly ≈ 16 % → ¼ = 4 % → the 3 % cap
    expect(stakePct(0.4, 2.0, cleanRisk({}))).toBe(0);
    expect(stakePct(0.55, 2.0, cleanRisk({ maxPct: 10 }))).toBeCloseTo(2.5, 1);
  });
  it('sureness: more sources that agree → narrower, more trust', () => {
    const a = sureness([0.55, 0.56, 0.57, 0.55], 30, false), b = sureness([0.6], 2, true);
    expect(a.range).toBeLessThan(b.range); expect(a.conf).toBeGreaterThan(b.conf);
  });
  it('the recommended bet settled from the series score', () => {
    expect(tipWon('h+1.5:2', 2, 1, null)).toBe(true);
    expect(tipWon('m2-0:1', 2, 1, null)).toBe(false);
    expect(tipWon('under2.5', 0, 2, null)).toBe(true);
    expect(tipWon('map1:1', 2, 1, null)).toBeNull();
    expect(tipWon('map1:1', 2, 1, 1)).toBe(true);
  });
});

describe('the long history and the context', () => {
  it('a series in both histories (a day apart) is taken once, from our feed', async () => {
    const { mergeHistories } = await import('./predictor');
    const day = Date.UTC(2026, 10, 20);
    const row = (t1: string, t2: string, at: number) => ({ game: 'cs2', team1: t1, team2: t2, score1: 2, score2: 1, at, type: 'BO3', tournament: null, maps: [] });
    const out = mergeHistories([row('Natus Vincere', 'G2', day)], [row('G2 Esports', 'Natus Vincere', day + 86_400_000), row('FaZe', 'MOUZ', day)]);
    expect(out.map((r) => r.team1)).toEqual(['Natus Vincere', 'FaZe']);
  });
  it('a roster change and a fresh patch pull Elo toward 50 % and cost trust; playing yesterday costs 2 points', async () => {
    const { contextEffect } = await import('./predictor');
    const e = contextEffect({ elo: 0.7, changed1: 'стендін', freshPatch: true, tired1: false, tired2: true, qualifier: false, team1: 'Spirit', team2: 'Tundra' });
    expect(e.elo).toBeCloseTo(0.5 + 0.2 * 0.5 * 0.7, 5);
    expect(e.trust).toBe(-2);
    expect(e.shift).toBeCloseTo(0.02, 5);
    expect(e.flags).toEqual(['Spirit: стендін', 'новий патч', 'Tundra грали вчора']);
    expect(contextEffect({ elo: 0.6, freshPatch: false, tired1: false, tired2: false, qualifier: false, team1: 'a', team2: 'b' })).toEqual({ elo: 0.6, flags: [], trust: 0, shift: 0 });
  });
});

describe('maps: the likely veto', () => {
  it('BO3: each bans its least played map, picks its best, the last one left decides', async () => {
    const { mapPlan, marketsOf } = await import('./predictorMarkets');
    const pool = ['Mirage', 'Inferno', 'Nuke', 'Ancient', 'Anubis', 'Dust2', 'Train'];
    const st = (o: Record<string, [number, number]>) => new Map(Object.entries(o).map(([k, [n, w]]) => [k, { n, w }]));
    const a = st({ Mirage: [14, 10], Inferno: [8, 4], Ancient: [6, 4], Anubis: [5, 3], Dust2: [4, 2], Train: [3, 1] }); // never Nuke
    const b = st({ Inferno: [11, 8], Nuke: [8, 5], Ancient: [6, 3], Mirage: [5, 2], Dust2: [3, 1], Train: [2, 1] }); // never Anubis
    const plan = mapPlan(pool, a, b, 3);
    const tag = (m: string) => plan.rows.find((r) => r.map === m)?.tag;
    expect(tag('Nuke')).toBe('бан A');
    expect(tag('Anubis')).toBe('бан B');
    expect(tag('Mirage')).toBe('пік A');
    expect(tag('Inferno')).toBe('пік B');
    expect(plan.likely).toHaveLength(3);
    expect(plan.likely.slice(0, 2)).toEqual(['Mirage', 'Inferno']);
    expect(tag(plan.likely[2])).toBe('вирішальна');
    // A is stronger on Mirage: the chance there is above 50 %, and «на карті 1» moves toward it
    const mir = plan.rows.find((r) => r.map === 'Mirage')!;
    expect(mir.p!).toBeGreaterThan(0.6);
    const plain = marketsOf(0.5, 'BO3', 'A', 'B', {}).find((m) => m.key === 'map1:1')!.p;
    const withMap = marketsOf(0.5, 'BO3', 'A', 'B', {}, { map: 'Mirage', p: mir.p! }).find((m) => m.key === 'map1:1')!;
    expect(withMap.p).toBeGreaterThan(plain);
    expect(withMap.sub).toBe('карта 1 · ймовірно Mirage');
  });
});

import { liveChance, seriesChance } from './predictorMarkets';
describe('the chance while the series is played', () => {
  it('before the first map it is the series chance', () => expect(liveChance(0.6, 2, 2)).toBeCloseTo(seriesChance(0.6, 3), 6));
  it('1:0 in a BO3 at 50 % a map → 75 %', () => expect(liveChance(0.5, 1, 2)).toBeCloseTo(0.75, 6));
  it('0:1 in a BO3 at 50 % → 25 %; won / lost series', () => {
    expect(liveChance(0.5, 2, 1)).toBeCloseTo(0.25, 6);
    expect(liveChance(0.5, 0, 1)).toBe(1); expect(liveChance(0.5, 1, 0)).toBe(0);
  });
});
