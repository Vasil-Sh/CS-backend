import { describe, it, expect } from 'vitest';
import { parseTournamentMaps } from './liquipediaFeed';

describe('map scores on a tournament page', () => {
  it('reads each bracket match with its popup maps', () => {
    const html = `<div class="brkts-match">
      <div class="brkts-opponent-entry" aria-label="HEROIC"></div><div class="brkts-opponent-entry" aria-label="FaZe Clan"></div>
      <div class="brkts-popup"><div class="brkts-popup-body-game"><div>13</div><div><a title="Mirage">Mirage</a></div><div>9</div></div>
        <div class="brkts-popup-body-game"><div>10</div><div><a title="Nuke">Nuke</a></div><div>13</div></div>
        <div class="brkts-popup-body-game"><div>13</div><div><a title="Ancient">Ancient</a></div><div>7</div></div></div></div>`;
    expect(parseTournamentMaps(html)).toEqual([{ team1: 'HEROIC', team2: 'FaZe Clan', maps: [{ map: 'Mirage', score1: 13, score2: 9 }, { map: 'Nuke', score1: 10, score2: 13 }, { map: 'Ancient', score1: 13, score2: 7 }] }]);
  });
  it('reads the 2026 popup: main score beside the half scores, maps not played yet skipped', () => {
    const row = (a: string, map: string, b: string, ha = '', hb = '') => `<div class="brkts-popup-body-grid-row"><div class="brkts-popup-body-grid-row-detail">
      <div class="brkts-popup-spaced"><div class="brkts-popup-body-detailed-scores-main-score">${a}</div><div class="brkts-popup-body-detailed-scores">${ha}</div></div>
      <div class="brkts-popup-spaced"><a href="/counterstrike/${map}" title="${map}">${map}</a></div>
      <div class="brkts-popup-spaced"><div class="brkts-popup-body-detailed-scores-main-score">${b}</div><div class="brkts-popup-body-detailed-scores">${hb}</div></div></div></div>`;
    const html = `<div class="brkts-matchlist-match"><div class="brkts-matchlist-opponent" aria-label="Aurora Gaming"></div><div class="brkts-matchlist-opponent" aria-label="Ninjas in Pyjamas"></div>
      <div class="brkts-popup">${row('9', 'Mirage', '13', '<span>6</span><span>3</span>', '<span>6</span><span>7</span>')}${row('', 'Dust II', '')}${row('', 'Nuke', '')}</div></div>`;
    expect(parseTournamentMaps(html)).toEqual([{ team1: 'Aurora Gaming', team2: 'Ninjas in Pyjamas', maps: [{ map: 'Mirage', score1: 9, score2: 13 }] }]);
  });
});
