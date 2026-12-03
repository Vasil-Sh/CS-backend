import { describe, it, expect } from 'vitest';
import { winnersFromScores, sameName, placedLive, mapFromSeries } from './tgVerify';
import { psMapWinners } from './pandascoreFeed';
import { abbreviations } from '../utils/teamAbbrev';

describe('our own check of the tips', () => {
  it('map winners from map scores: a map counts once it is won', () => {
    expect(winnersFromScores([{ score1: 13, score2: 7 }, { score1: 9, score2: 13 }, { score1: 6, score2: 4 }], false)).toEqual([1, 2]);
    expect(winnersFromScores([{ score1: 13, score2: 7 }, { score1: 16, score2: 14 }], true)).toEqual([1, 1]);
  });
  it('map winners from PandaScore games', () => {
    expect(psMapWinners({ id: 1, opponents: [{ opponent: { id: 10 } }, { opponent: { id: 20 } }], games: [{ position: 2, status: 'finished', winner: { id: 10 } }, { position: 1, status: 'finished', winner: { id: 20 } }, { position: 3, status: 'running', winner: null }] })).toEqual([2, 1]);
  });
  it('team names written short or in full are one team', () => {
    expect(sameName('NAVI', 'Natus Vincere')).toBe(true);
    expect(sameName('Team Liquid', 'Liquid')).toBe(true);
    expect(sameName('MOUZ', 'G2')).toBe(false);
    expect(abbreviations('Ninjas in Pyjamas')).toContain('nip');
    expect(abbreviations('Natus Vincere')).toContain('navi');
  });
  it('a tip posted after the start is live', () => {
    const feed = [{ id: 'm1', game: 'cs2' as const, team1: 'A', team2: 'B', start: '2026-11-26T10:00:00Z', status: 'live', score1: 1, score2: 0 }];
    expect(placedLive('m1', '2026-11-26T10:30:00Z', feed)).toBe(true);
    expect(placedLive('m1', '2026-11-26T09:30:00Z', feed)).toBe(false);
  });
});

describe('a live score that already decides the market', () => {
  it('1:1 in a BO3: maps total over 2.5 has won, under 2.5 has lost; 1:0 decides nothing', async () => {
    const { decidedByLive } = await import('./tgVerify');
    expect(decidedByLive('Total Maps Under 2.5', 1, 1)).toBe('Loss');
    expect(decidedByLive('Total Maps Over 2.5', 1, 1)).toBe('Win');
    expect(decidedByLive('Total Maps Under 2.5', 1, 0)).toBeNull();
    expect(decidedByLive('Match Winner', 1, 1)).toBeNull();
  });
});

describe('a map already played in a live series', () => {
  it('map 2 to Astralis 13:9 at 1:1 settles «Карта 2 · Astralis» as won; map 3 still on decides nothing', async () => {
    const { mapDoneLive } = await import('./tgVerify');
    const maps = [{ score1: 7, score2: 13 }, { score1: 13, score2: 9 }, { score1: 4, score2: 3 }];
    expect(mapDoneLive(maps, 2, 2, false, false, 1)).toBe('Win');
    expect(mapDoneLive(maps, 1, 2, false, false, 1)).toBe('Loss');
    expect(mapDoneLive(maps, 3, 2, false, false, 1)).toBeNull();
    expect(mapDoneLive([{ score1: 16, score2: 14 }], 1, 1, false, true, 1)).toBe('Loss'); // без ОТ
    expect(mapDoneLive(maps, 2, 2, true, false, 1)).toBe('Loss'); // the feed lists the teams the other way round
  });
});

describe('live: series handicap and a played map\'s rounds', () => {
  it('BO3 at 1:1: «+1.5» has won, «−1.5» has lost; 1:0 decides «−1.5» for the other side only; BO unknown decides nothing', async () => {
    const { handicapLive } = await import('./tgVerify');
    expect(handicapLive(1.5, 1, 1, 'BO3')).toBe('Win');
    expect(handicapLive(-1.5, 1, 1, 'BO3')).toBe('Loss');
    expect(handicapLive(1.5, 1, 0, 'BO3')).toBe('Win');
    expect(handicapLive(-1.5, 0, 1, 'BO3')).toBe('Loss');
    expect(handicapLive(-1.5, 1, 0, 'BO3')).toBeNull();
    expect(handicapLive(1.5, 1, 1, null)).toBeNull();
    expect(handicapLive(1.5, 1, 1, 'BO5')).toBeNull();
  });
  it('map 2 played 13:9: «PV +3.5 на карті 2» settles by rounds; the total too', async () => {
    const { mapRoundsLive } = await import('./tgVerify');
    const maps = [{ score1: 7, score2: 13 }, { score1: 13, score2: 9 }];
    expect(mapRoundsLive(maps, 2, 2, false, 'Map 2 Handicap +3.5', 2)).toBe('Loss'); // −4 + 3.5
    expect(mapRoundsLive(maps, 2, 2, false, 'Map 2 Handicap +4.5', 2)).toBe('Win');
    expect(mapRoundsLive(maps, 2, 2, false, 'Map 2 Total Over 21.5', null)).toBe('Win');
    expect(mapRoundsLive(maps, 3, 2, false, 'Map 3 Total Over 21.5', null)).toBeNull();
  });
});

import { marksHabit } from './tgVerify';
describe('how a channel marks its tips', () => {
  const rows = (wonMarked: number, won: number, lostWin: number, lostLoss: number, lost: number) => [
    ...Array.from({ length: won }, (_, i) => ({ mark: i < wonMarked ? 'Win' as const : null, ours: 'Win' as const })),
    ...Array.from({ length: lost }, (_, i) => ({ mark: i < lostWin ? 'Win' as const : i < lostWin + lostLoss ? 'Loss' as const : null, ours: 'Loss' as const })),
  ];
  it('✔️ only on won tips → wins', () => expect(marksHabit(rows(8, 9, 0, 0, 5))).toBe('wins'));
  it('✅ and ❌ → both', () => expect(marksHabit(rows(8, 9, 0, 4, 5))).toBe('both'));
  it('✅ on every post (decoration) → nothing', () => expect(marksHabit(rows(9, 9, 5, 0, 5))).toBeNull());
  it('too few tips → nothing', () => expect(marksHabit(rows(3, 3, 0, 0, 2))).toBeNull());
});

describe('map winner from the live series score alone', () => {
  it('1:0 after map 1 — the leader took it', () => {
    expect(mapFromSeries(1, 0, 1, 2)).toBe('Win');
    expect(mapFromSeries(1, 0, 1, 1)).toBe('Loss');
  });
  it('2:0 tells map 2 too; 1:1 tells nothing; a map not played yet is unknown', () => {
    expect(mapFromSeries(2, 2, 0, 1)).toBe('Win');
    expect(mapFromSeries(1, 1, 1, 1)).toBeNull();
    expect(mapFromSeries(2, 1, 0, 1)).toBeNull();
    expect(mapFromSeries(1, 0, 0, 1)).toBeNull();
  });
});
