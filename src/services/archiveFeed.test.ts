import { describe, it, expect } from 'vitest';
import { odSeries, endDateOf, parseTierPage, parseTournamentArchive, parseTransfers, type OdGame } from './archiveFeed';

const g = (id: number, series: number, rad: [number, string], dire: [number, string], radWin: boolean, t: number, type = 1): OdGame =>
  ({ match_id: id, start_time: t, radiant_team_id: rad[0], radiant_name: rad[1], dire_team_id: dire[0], dire_name: dire[1], leagueid: 7, league_name: 'DreamLeague', series_id: series, series_type: type, radiant_win: radWin });

describe('OpenDota games → series', () => {
  it('groups the games of a series, the lower team id first whatever the side, counts the maps', () => {
    const spirit: [number, string] = [100, 'Team Spirit'], tundra: [number, string] = [200, 'Tundra Esports'];
    const rows = odSeries([g(3, 9, tundra, spirit, true, 3000), g(1, 9, spirit, tundra, true, 1000), g(2, 9, tundra, spirit, false, 2000)], () => 'S');
    expect(rows).toHaveLength(1);
    const r = rows[0];
    expect([r.team1, r.team2]).toEqual(['Team Spirit', 'Tundra Esports']);
    expect(r.maps.map((m) => m.w)).toEqual([1, 1, 2]); // game 1 Spirit (radiant) won, game 2 dire = Spirit won, game 3 radiant = Tundra won
    expect([r.score1, r.score2]).toEqual([2, 1]);
    expect(r.matchType).toBe('BO3');
    expect(r.tier).toBe('S');
    expect(r.startAt.getTime()).toBe(1_000_000);
  });
  it('skips games without both teams', () => {
    expect(odSeries([{ ...g(1, 0, [1, 'A'], [2, 'B'], true, 10), dire_team_id: null }])).toEqual([]);
  });
});

describe('Liquipedia dates and tier pages', () => {
  it('reads the end of a date range', () => {
    expect(endDateOf('Nov 18 - 30, 2026')).toBe(Date.UTC(2026, 10, 30));
    expect(endDateOf('Dec 28, 2025 - Jan 4, 2026')).toBe(Date.UTC(2026, 0, 4));
    expect(endDateOf('Nov 30, 2026')).toBe(Date.UTC(2026, 10, 30));
    expect(endDateOf('2026-11-18')).toBe(Date.UTC(2026, 10, 18));
    expect(endDateOf('TBA')).toBeNull();
  });
  it('takes each tournament with its page and end date', () => {
    const html = `<div class="gridTable">
      <div class="gridRow"><div class="gridCell Tier Header">S-Tier</div><div class="gridCell Tournament Header"><span class="league-icon"><a href="/counterstrike/BLAST"><img/></a></span><a href="/counterstrike/BLAST/Premier/2026/World_Final" title="BLAST Premier World Final 2026">World Final</a></div><div class="gridCell EventDetails Date Header">Dec 10 - 14, 2026</div></div>
      <div class="gridRow"><div class="gridCell Tournament Header"><a href="/counterstrike/PGL/2026/Singapore" title="PGL Major Singapore 2026">PGL Singapore</a></div><div class="gridCell EventDetails Date Header">Nov 18 - 30, 2026</div></div>
    </div>`;
    const t = parseTierPage(html, 'S');
    expect(t.map((x) => x.page)).toEqual(['BLAST/Premier/2026/World_Final', 'PGL/2026/Singapore']);
    expect(t[1].end).toBe(Date.UTC(2026, 10, 30));
    expect(t[0].name).toBe('BLAST Premier World Final 2026');
  });
});

describe('a tournament page → matches with maps', () => {
  it('reads both teams, the start, and each played map with its rounds', () => {
    const html = `<div class="brkts-match"><div class="brkts-opponent-entry" aria-label="Natus Vincere"></div><div class="brkts-opponent-entry" aria-label="G2 Esports"></div>
      <div class="brkts-popup"><span class="timer-object" data-timestamp="1764500000"></span>
        <div class="brkts-popup-body-game"><div>13</div><a title="Mirage">Mirage</a><div>9</div></div>
        <div class="brkts-popup-body-game"><div>10</div><a title="Dust II">Dust II</a><div>13</div></div>
        <div class="brkts-popup-body-game"><div>16</div><a title="Ancient">Ancient</a><div>14</div></div>
      </div></div>`;
    const [m] = parseTournamentArchive(html);
    expect([m.team1, m.team2]).toEqual(['Natus Vincere', 'G2 Esports']);
    expect(m.at).toBe(1764500000 * 1000);
    expect(m.maps.map((x) => [x.map, x.s1, x.s2, x.w])).toEqual([['Mirage', 13, 9, 1], ['Dust2', 10, 13, 2], ['Ancient', 16, 14, 1]]);
  });
});

describe('Portal:Transfers', () => {
  it('reads the date, the player and both teams; a stand-in is marked', () => {
    const html = `<div class="divTable"><div class="divRow"><div class="divCell Date">2026-11-28</div><div class="divCell Name"><a>s1mple</a></div>
      <div class="divCell Team OldTeam"><span data-highlightingclass="Natus Vincere"></span></div><div class="divCell Team NewTeam"><span data-highlightingclass="FaZe Clan"></span> (Stand-in)</div></div>
      <div class="divRow"><div class="divCell Date">2026-11-20</div><div class="divCell Name">Yatoro</div><div class="divCell Team OldTeam"><a title="Team Spirit">Spirit</a></div><div class="divCell Team NewTeam"></div></div></div>`;
    const t = parseTransfers(html);
    expect(t).toEqual([
      { date: '2026-11-28', player: 's1mple', from: 'Natus Vincere', to: 'FaZe Clan', role: 'stand-in' },
      { date: '2026-11-20', player: 'Yatoro', from: 'Team Spirit', to: null, role: null },
    ]);
  });
});
