import { describe, expect, it } from 'vitest';
import { bookPrices, closingFromHistory, oddsEveryMs, oddsTournaments, pickWinnerMarkets, toMatch, winnerPrices, type RawFixture } from './oddspapiFeed';
import { applySeries, buildSeries } from './opendotaScores';
import { addOdds, sameTeam, teamKey, type OddsMiss } from './matchFeed';

const inHours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
const fixture = (o: Partial<RawFixture> = {}): RawFixture => ({
  fixtureId: 'id1',
  sportId: 17,
  tournamentId: 51216,
  statusId: 0,
  startTime: inHours(5),
  participant1Name: 'NAVI',
  participant2Name: 'FaZe',
  tournamentName: 'IEM Chengdu',
  bookmakerOdds: {
    '1xbet': { markets: { '171': { outcomes: { '171': { players: { '0': { price: 1.9, active: true } } }, '172': { players: { '0': { price: 1.95, active: true } } } } } } },
    pinnacle: { markets: { '171': { outcomes: { '172': { players: { '0': { price: 2.1, active: true } } }, '171': { players: { '0': { price: 1.75, active: true } } } } } } },
  },
  ...o,
});

describe('OddsPapi → match', () => {
  it('takes the winner price from Pinnacle first, team 1 = lower outcome id', () => {
    expect(winnerPrices(fixture(), ['171'])).toEqual({ coeff1: 1.75, coeff2: 2.1 });
  });

  it('skips a bookmaker whose price is inactive', () => {
    const f = fixture();
    f.bookmakerOdds!.pinnacle.markets!['171'].outcomes!['171'].players!['0'].active = false;
    expect(winnerPrices(f, ['171'])).toEqual({ coeff1: 1.9, coeff2: 1.95 });
  });

  it('has no odds when no winner market is present', () => {
    expect(winnerPrices(fixture(), ['999'])).toEqual({ coeff1: null, coeff2: null });
  });

  it('maps the fixture to the tips.gg match shape', () => {
    const m = toMatch(fixture(), ['171'])!;
    expect(m.id).toBe('op-id1');
    expect(m.nameTeam1).toBe('NAVI');
    expect(m.tournament).toBe('IEM Chengdu');
    expect(m.status).toBe('upcoming');
    expect(m.performer).toBe('NAVI');
    expect(m.date).toBe(m.startDate.slice(0, 10));
  });

  it('drops cancelled fixtures and treats long-started ones as finished', () => {
    expect(toMatch(fixture({ statusId: 3 }), ['171'])).toBeNull();
    expect(toMatch(fixture({ startTime: inHours(-1) }), ['171'])!.status).toBe('live');
    expect(toMatch(fixture({ startTime: inHours(-7), statusId: 1 }), ['171'])!.status).toBe('finished');
  });

  it('asks odds only for tournaments playing in the next 36 h, busiest first, at most 10', () => {
    const fx = (id: string, t: number, h: number, statusId = 0) => fixture({ fixtureId: id, tournamentId: t, startTime: inHours(h), statusId });
    const list = [fx('a', 1, 3), fx('b', 2, 5), fx('c', 2, 8), fx('d', 3, 60), fx('e', 4, -5), fx('f', 5, 2, 3)];
    expect(oddsTournaments(list)).toEqual([2, 1]);
    const many = Array.from({ length: 14 }, (_, i) => fx(`m${i}`, 100 + i, 4));
    expect(oddsTournaments(many)).toHaveLength(10);
  });

  it('keeps tier-1/2 tournaments, drops tier-3/4, fills one call with unplaced ones only when short', () => {
    const fx = (id: string, t: number, h: number) => fixture({ fixtureId: id, tournamentId: t, startTime: inHours(h) });
    const list = [fx('a', 1, 3), fx('b', 2, 3), fx('c', 2, 4), fx('d', 3, 3), fx('e', 4, 3), fx('f', 5, 3)];
    const tiers: Record<string, 'S' | 'A' | 'B' | 'C' | 'D' | null> = { a: 'S', b: 'B', c: 'B', d: 'C', e: 'D', f: null };
    // S first, then B; C/D never; one unplaced (5) added as the tier-1/2 ones fill less than one call
    expect(oddsTournaments(list, Date.now(), 10, (f) => tiers[f.fixtureId as string])).toEqual([1, 2, 5]);
  });

  it('finds full-match winner markets by name, not map or handicap ones', () => {
    const rows = [
      { marketId: 171, marketName: 'Winner', sportId: 17 },
      { marketId: 180, marketName: 'Map 1 Winner', sportId: 17 },
      { marketId: 190, marketName: 'Handicap', sportId: 17 },
      { marketId: 101, marketName: '1X2', sportId: 10 },
      { marketId: 160, marketName: 'Winner', sportId: 16 },
    ];
    expect(pickWinnerMarkets(rows)).toEqual(['171', '160']);
  });
});

describe('OddsPapi odds → our matches', () => {
  it('knows the same team under both sources\' spellings, not different teams', () => {
    expect(sameTeam('Lynn Vision Gaming', 'Lynn Vision')).toBe(true);
    expect(sameTeam('Team Spirit', 'Spirit')).toBe(true);
    expect(sameTeam('9z Team', '9z Esports')).toBe(true);
    expect(sameTeam('HEROIC', 'Heroic')).toBe(true);
    expect(sameTeam('Natus Vincere', 'Natus Vincere Esport')).toBe(true);
    expect(sameTeam('NAVI', 'FaZe')).toBe(false);
    expect(sameTeam('MOUZ', 'MOUZ NXT')).toBe(false);
  });

  it('prices a Dota 2 match from the winner market 161 even when /markets resolved only CS2', () => {
    const op = toMatch(fixture({ sportId: 16, participant1Name: 'Team Spirit', participant2Name: 'Tundra', bookmakerOdds: { pinnacle: { markets: { '161': { outcomes: { '161': { players: { '0': { price: 1.6 } } }, '162': { players: { '0': { price: 2.3 } } } } } } } } }), ['171', '161'])!;
    const ours = { ...op, id: 'lp-1', coeff1: null, coeff2: null, performer: null, nameTeam1: 'Tundra Esports', nameTeam2: 'Spirit' };
    expect(addOdds([ours], [op])).toBe(1);
    expect(ours).toMatchObject({ coeff1: 2.3, coeff2: 1.6, performer: 'Spirit' });
  });
});

describe('OddsPapi budget and unmatched teams', () => {
  const H = 3_600_000;
  it('spends what is left of the month: often near its end, rarely at its start, never past 3 h / 12 h', () => {
    const nov23 = Date.UTC(2026, 10, 23, 21, 0), nov2 = Date.UTC(2026, 10, 2, 0, 0);
    expect(oddsEveryMs(218, 2, nov23)).toBe(3 * H); // 7 days, plenty left → every 3 h
    const start = oddsEveryMs(230, 2, nov2) / H; // 28 days → ~5 h
    expect(start).toBeGreaterThan(4); expect(start).toBeLessThan(7);
    expect(oddsEveryMs(230, 10, nov2)).toBeGreaterThan(oddsEveryMs(230, 2, nov2)); // 2 calls a refresh → half as often
    expect(oddsEveryMs(70, 2, nov2)).toBe(12 * H); // little left → the slowest rate
    expect(oddsEveryMs(5, 2, nov2)).toBe(24 * H); // reserve only → once a day
  });

  it('uses admin aliases, and lists priced OddsPapi matches it could not place with our likely match', () => {
    const at = new Date(Date.now() + 5 * H).toISOString();
    const op = (a: string, b: string, c1: number | null = 1.5, c2: number | null = 2.5) => ({ ...toMatch(fixture({ participant1Name: a, participant2Name: b }), ['171'])!, coeff1: c1, coeff2: c2, startDate: at });
    const ours = (a: string, b: string) => ({ ...op(a, b), id: `lp-${a}`, coeff1: null, coeff2: null });
    const base = [ours('Natus Vincere', 'FaZe Clan'), ours('Vitality', 'MOUZ')];
    const odds = [op('NAVI', 'FaZe'), op('Team Vitality', 'MOUZ'), op('Nobody', 'Else'), op('G2', 'Spirit', null, null)];
    const miss: OddsMiss[] = [];
    expect(addOdds(base, odds, teamKey, miss)).toBe(1); // only Vitality — MOUZ
    expect(miss.map((x) => [x.odds.team1, x.ours?.team1 ?? null])).toEqual([['NAVI', 'Natus Vincere'], ['Nobody', null]]);
    const alias = new Map([[teamKey('NAVI'), teamKey('Natus Vincere')]]);
    const resolve = (n: string) => alias.get(teamKey(n)) || teamKey(n);
    expect(sameTeam('NAVI', 'Natus Vincere', resolve)).toBe(true);
    const again = [ours('Natus Vincere', 'FaZe Clan')];
    expect(addOdds(again, [op('NAVI', 'FaZe')], resolve)).toBe(1);
  });
});

describe('OddsPapi: several bookmakers and the closing line', () => {
  const two = (a: number, b: number) => ({ markets: { '171': { outcomes: { '171': { players: { '0': { price: a } } }, '172': { players: { '0': { price: b } } } } } } });
  it('keeps Pinnacle as the line and finds the best price per side across books', () => {
    const f = fixture({ bookmakerOdds: { pinnacle: two(1.8, 2.0), ggbet: two(1.85, 1.95), '1xbet': two(1.78, 2.12) } });
    expect(bookPrices(f, ['171'])).toHaveLength(3);
    expect(toMatch(f, ['171'])).toMatchObject({ coeff1: 1.8, coeff2: 2, bestCoeff1: 1.85, bestBook1: 'ggbet', bestCoeff2: 2.12, bestBook2: '1xbet' });
  });
  it('shows the closing line only once the match has started', () => {
    const later = fixture({ startTime: new Date(Date.now() + 3_600_000).toISOString() });
    const begun = fixture({ startTime: new Date(Date.now() - 3_600_000).toISOString() });
    expect(toMatch(later, ['171'], undefined, { closing: { c1: 1.7, c2: 2.2 } })?.closeCoeff1).toBeNull();
    expect(toMatch(begun, ['171'], undefined, { closing: { c1: 1.7, c2: 2.2 } })).toMatchObject({ closeCoeff1: 1.7, closeCoeff2: 2.2 });
  });
});

describe('OddsPapi historical odds → exact closing line', () => {
  it('takes the last price before the start for each side', () => {
    const e = (at: string, price: number) => ({ createdAt: at, price, active: true });
    const json = { fixtureId: 'id1', bookmakers: { pinnacle: { markets: { '171': { outcomes: {
      '171': { players: { '0': [e('2026-11-24T08:00:00Z', 1.9), e('2026-11-24T09:55:00Z', 1.82), e('2026-11-24T10:30:00Z', 1.2)] } },
      '172': { players: { '0': [e('2026-11-24T08:00:00Z', 1.95), e('2026-11-24T09:58:00Z', 2.04)] } },
    } } } } } };
    expect(closingFromHistory(json, '2026-11-24T10:00:00Z', ['171'])).toEqual({ c1: 1.82, c2: 2.04 });
    expect(closingFromHistory({ bookmakers: {} }, '2026-11-24T10:00:00Z', ['171'])).toBeNull();
  });
});

describe('OpenDota series scores', () => {
  const t0 = Math.floor(Date.now() / 1000) - 3600;
  const games = [
    { match_id: 1, start_time: t0, radiant_name: 'Team Spirit', dire_name: 'Tundra Esports', series_id: 9, series_type: 1, radiant_win: true },
    { match_id: 2, start_time: t0 + 2400, radiant_name: 'Tundra Esports', dire_name: 'Team Spirit', series_id: 9, series_type: 1, radiant_win: true },
  ];

  it('counts wins per team across sides and knows a BO3 at 1:1 is still on', () => {
    const [s] = buildSeries(games, [{ team_name_radiant: 'Team Spirit', team_name_dire: 'Tundra Esports' }]);
    expect(s).toMatchObject({ team1: 'Team Spirit', score1: 1, score2: 1, type: 'BO3', finished: false, live: true });
  });

  it('finishes a BO3 at 2 wins and puts the score on the scheduled match in its order', () => {
    const done = buildSeries([...games, { match_id: 3, start_time: t0 + 4800, radiant_name: 'Team Spirit', dire_name: 'Tundra Esports', series_id: 9, series_type: 1, radiant_win: false }], []);
    expect(done[0]).toMatchObject({ score1: 1, score2: 2, finished: true });
    const m = toMatch(fixture({ sportId: 16, participant1Name: 'Tundra Esports', participant2Name: 'Team Spirit', startTime: new Date(t0 * 1000).toISOString() }), [])!;
    expect(applySeries([m], done)).toBe(1);
    expect(m).toMatchObject({ score1: 2, score2: 1, status: 'finished', type: 'BO3' });
  });

  it('ends a BO2 after both games, even at 1:1', () => {
    const bo2 = games.map((g) => ({ ...g, series_type: 3 }));
    expect(buildSeries(bo2, [])[0]).toMatchObject({ type: 'BO2', score1: 1, score2: 1, finished: true });
  });
});
