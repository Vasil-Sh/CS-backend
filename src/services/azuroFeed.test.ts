import { describe, expect, it } from 'vitest';
import { addAzuro, azGame, matchWinnerOdds, mergeAz, pickFeedPaths, type AzMatch } from './azuroFeed';
import type { TipsGgMatch } from './matchTypes';

describe('azuro', () => {
  it('the game of a sport', () => {
    expect(azGame({ slug: 'cs2', name: 'CS2' })).toBe('cs2');
    expect(azGame({ slug: 'counter-strike', name: 'Counter-Strike' })).toBe('cs2');
    expect(azGame({ slug: 'dota-2', name: 'Dota 2' })).toBe('dota2');
    expect(azGame({ slug: 'league-of-legends', name: 'League of Legends' })).toBeNull();
  });
  it('Match Winner odds from the outcome ids (Azuro dictionaries), other markets ignored', () => {
    const conds = [
      { conditionId: 'a', state: 'Active', outcomes: [{ outcomeId: '7039', odds: '1.9' }, { outcomeId: '7040', odds: '1.8' }, { outcomeId: '1', odds: '3' }] }, // 3 outcomes: skipped
      { conditionId: 'b', state: 'Active', outcomes: [{ outcomeId: '6995', odds: '1.62' }, { outcomeId: '6996', odds: '2.21' }] },
    ];
    expect(matchWinnerOdds(conds)).toEqual([1.62, 2.21]);
    expect(matchWinnerOdds([{ conditionId: 'c', state: 'Stopped', outcomes: [{ outcomeId: '6995', odds: '1.6' }, { outcomeId: '6996', odds: '2.2' }] }])).toBeNull();
  });
  it('closing odds kept; matched onto our matches, swapped teams too', () => {
    const now = Date.parse('2026-11-29T12:00:00Z');
    const m = (c1: number | null): AzMatch => ({ id: 'g1', game: 'cs2', team1: 'G2', team2: 'NAVI', start: '2026-11-29T15:00:00Z', league: 'Major', c1, c2: c1 ? 1.9 : null, close1: null, close2: null, closed: false });
    const merged = mergeAz([], [m(2.0)], now);
    expect(merged[0].close1).toBe(2.0);
    const ours = [{ nameTeam1: 'NAVI', nameTeam2: 'G2', startDate: '2026-11-29T15:30:00Z' } as TipsGgMatch];
    expect(addAzuro(ours, merged, (a, b) => a.toLowerCase() === b.toLowerCase(), 'cs2')).toBe(1);
    expect([ours[0].azCoeff1, ours[0].azCoeff2]).toEqual([1.9, 2.0]);
  });
  it('finds the moved feed paths in the API description', () => {
    expect(pickFeedPaths(['/api/v1/public/bet/orders/ordinar', '/api/v1/public/market-manager/v2/games-by-filters', '/api/v1/public/market-manager/games-by-ids', '/api/v1/public/market-manager/v2/conditions-by-game-ids', '/api/v1/public/market-manager/conditions-state']))
      .toEqual({ games: '/api/v1/public/market-manager/v2/games-by-filters', conds: '/api/v1/public/market-manager/v2/conditions-by-game-ids' });
    expect(pickFeedPaths(['/feed/games', '/feed/games/{id}', '/feed/conditions/by-game-ids'])).toEqual({ games: '/feed/games', conds: '/feed/conditions/by-game-ids' });
  });
});
