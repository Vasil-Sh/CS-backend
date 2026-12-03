import { decidedScore } from './liquipediaFeed';
/**
 * Our own check of the tips read from Telegram channels: the match is found in our feed / history, the result comes
 * from our scores (series, maps, express legs) — not from the channel's screenshot. Where both exist and differ: a mismatch.
 */
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { pool } from '../db/client';
import { resultFor } from './betHints';
import { normalizeTeam } from '../utils/matchUtils';
import { shortFor } from '../utils/teamAbbrev';
import { ownMark } from './tgPostParser';

type Res = 'Win' | 'Loss';
export interface FeedMatch { id: string; game: 'cs2' | 'dota2'; team1: string; team2: string; start: string; status: string; score1: number | null; score2: number | null; maps?: { score1: number | null; score2: number | null; winner?: 1 | 2 }[]; coeff1?: number | null; coeff2?: number | null; matchPage?: string | null; tournamentPage?: string | null; type?: string | null; tier?: string | null }

/** Today's / tomorrow's / live matches of our feed (the caches the matches screen reads). */
/** Not finished 12 h after its start: the feed lost it — not «live» any more (its result comes from the history). */
const stale = (m: { status?: string; startDate?: string | null }) => m.status !== 'finished' && !!m.startDate && Date.parse(m.startDate) < Date.now() - 12 * 3_600_000;
export function feedMatches(): FeedMatch[] {
  const out: FeedMatch[] = [];
  for (const game of ['cs2', 'dota2'] as const) {
    const f = join(process.cwd(), '.cache', `${game}_matches.json`);
    try {
      if (!existsSync(f)) continue;
      const data = JSON.parse(readFileSync(f, 'utf8')).data as { id: string; nameTeam1: string; nameTeam2: string; startDate?: string | null; date: string; status?: string; score1?: number | null; score2?: number | null; maps?: FeedMatch['maps']; coeff1?: number | null; coeff2?: number | null; matchPage?: string | null; tournamentPage?: string | null; type?: string | null; tier?: string | null }[];
      for (const m of data || []) if (m?.id && m.nameTeam1 && m.nameTeam2) out.push({ id: String(m.id), game, team1: m.nameTeam1, team2: m.nameTeam2, start: m.startDate || `${m.date}T12:00:00Z`, status: stale(m) ? 'stale' : m.status || 'upcoming', score1: m.score1 ?? null, score2: m.score2 ?? null, maps: m.maps, coeff1: m.coeff1 ?? null, coeff2: m.coeff2 ?? null, matchPage: m.matchPage ?? null, tournamentPage: m.tournamentPage ?? null, type: m.type ?? null, tier: m.tier ?? null });
    } catch { /* skipped */ }
  }
  return out;
}

/** Same team in two sources / in a post: one key, or one name short for the other («NAVI» / «Natus Vincere»). */
export function sameName(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false; // a TBD side in the history
  const x = normalizeTeam(a), y = normalizeTeam(b);
  if (!x || !y) return false;
  return x === y || (Math.min(x.length, y.length) >= 4 && (x.includes(y) || y.includes(x))) || shortFor(a, b) || shortFor(b, a);
}
const pairOf = (t1: string, t2: string, m1: string | null, m2: string | null): 0 | 1 | -1 => (sameName(t1, m1) && sameName(t2, m2) ? 1 : sameName(t1, m2) && sameName(t2, m1) ? -1 : 0);

// ── map winners ──
const keyOf = (game: string, date: string, a: string, b: string) => `${game}|${date}|${[normalizeTeam(a), normalizeTeam(b)].join('|')}`;
/** Who won each map (1 = team1, 2 = team2) — from PandaScore games or Liquipedia map scores. */
export async function recordMaps(game: string, date: string, team1: string, team2: string, winners: (1 | 2)[], source: string, scores?: [number, number][]): Promise<void> {
  if (!winners.length || !team1 || !team2) return;
  await pool.query(
    `INSERT INTO match_maps(key, game, date, team1, team2, winners, source, scores) VALUES($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (key) DO UPDATE SET winners = CASE WHEN jsonb_array_length(EXCLUDED.winners) >= jsonb_array_length(match_maps.winners) THEN EXCLUDED.winners ELSE match_maps.winners END,
       scores = COALESCE(EXCLUDED.scores, match_maps.scores), updated_at = now()`,
    [keyOf(game, date, team1, team2), game, date, team1, team2, JSON.stringify(winners), source, scores ? JSON.stringify(scores) : null]).catch(() => {});
}

/** Round score of map n (team1 of the tip first), from the stored map scores or the feed's; null when unknown. */
async function mapScore(game: string, day: string, t1: string, t2: string, n: number): Promise<[number, number] | null> {
  const rows = (await pool.query<{ team1: string; team2: string; scores: [number, number][] | null; winners: (1 | 2)[] }>(
    `SELECT team1, team2, scores, winners FROM match_maps WHERE date BETWEEN $1::date - 1 AND $1::date + 3 AND scores IS NOT NULL`, [day]).catch(() => ({ rows: [] }))).rows;
  for (const r of rows) {
    const o = pairOf(t1, t2, r.team1, r.team2), sc = r.scores?.[n - 1];
    if (o && sc && r.winners[n - 1]) return o === 1 ? sc : [sc[1], sc[0]];
  }
  for (const m of feedMatches()) {
    const o = pairOf(t1, t2, m.team1, m.team2), sc = m.maps?.[n - 1];
    if (!o || !sc || sc.score1 == null || sc.score2 == null || !winnersFromScores(m.maps!, m.status === 'finished')[n - 1]) continue;
    return o === 1 ? [sc.score1, sc.score2] : [sc.score2, sc.score1];
  }
  return null;
}
/** Map scores as winners: a map counts once one side has won it (13+ with a 2-round lead, or any map before the last one). */
export function winnersFromScores(maps: { score1: number | null; score2: number | null; winner?: 1 | 2 }[], finished: boolean): (1 | 2)[] {
  const out: (1 | 2)[] = [];
  maps.forEach((m, i) => {
    if (m.winner) { out.push(m.winner); return; }
    if (m.score1 == null || m.score2 == null || m.score1 === m.score2) return;
    const last = i === maps.length - 1, hi = Math.max(m.score1, m.score2), lead = Math.abs(m.score1 - m.score2);
    if (!last || finished || (hi >= 13 && lead >= 2)) out.push(m.score1 > m.score2 ? 1 : 2);
  });
  return out;
}
/** Winner of map n of the match (as team1 = 1 of the tip's order), or null. A clean sweep (2:0, 3:0) tells every map. */
async function mapWinner(game: string, day: string, t1: string, t2: string, n: number, series: { s1: number; s2: number } | null): Promise<1 | 2 | null> {
  const rows = (await pool.query<{ team1: string; team2: string; winners: (1 | 2)[] }>(
    `SELECT team1, team2, winners FROM match_maps WHERE date BETWEEN $1::date - 1 AND $1::date + 3`, [day]).catch(() => ({ rows: [] as { team1: string; team2: string; winners: (1 | 2)[] }[] }))).rows;
  for (const r of rows) {
    const o = pairOf(t1, t2, r.team1, r.team2);
    if (!o || !r.winners[n - 1]) continue;
    const w = r.winners[n - 1];
    return o === 1 ? w : w === 1 ? 2 : 1;
  }
  // the map scores our feed holds for the match (Liquipedia's match page)
  for (const m of feedMatches()) {
    if (!m.maps?.length) continue;
    const o = pairOf(t1, t2, m.team1, m.team2);
    if (!o) continue;
    const w = winnersFromScores(m.maps, m.status === 'finished')[n - 1];
    if (w) return o === 1 ? w : w === 1 ? 2 : 1;
  }
  if (series && (series.s1 === 0 || series.s2 === 0) && Math.max(series.s1, series.s2) >= n) return series.s1 > series.s2 ? 1 : 2;
  return null;
}

// ── the finished match of a tip ──
interface Hist { match_id: string; team1: string; team2: string; score1: number | null; score2: number | null; date: string; start?: string | null }
async function findFinished(matchId: string | null, team1: string, team2: string, day: string, postedAt?: string | null): Promise<{ h: Hist; flip: boolean } | null> {
  // a meeting that began over 5 h before the post was over before it: the tip is about a later one
  const tooEarly = (r: Hist) => !!postedAt && !!r.start && Date.parse(postedAt) - Date.parse(r.start) > 5 * 3_600_000;
  if (matchId && !matchId.startsWith('tg:')) {
    const r = (await pool.query<Hist>(`SELECT match_id, team1, team2, score1, score2, to_char(date, 'YYYY-MM-DD') AS date, start_at::text AS start FROM matches_history WHERE match_id = $1 AND status = 'finished'`, [matchId])).rows[0];
    if (r && !tooEarly(r)) return { h: r, flip: pairOf(team1, team2, r.team1, r.team2) === -1 };
    if (!r) {
    // the tip's own match is known and not over yet (live, ahead): no other meeting of the same pair settles it —
    // an earlier Liquid — Yandex 2:0 once settled a live bet on today's match
    const fm = feedMatches().find((x) => x.id === matchId);
    if (fm && fm.status !== 'finished') return null;
    // closed by a timeout with a score that cannot end the series (1:0 in a BO3): no result yet
    if (fm?.status === 'finished') return fm.score1 != null && fm.score2 != null && decidedScore(fm.score1, fm.score2, fm.type) ? { h: { match_id: fm.id, team1: fm.team1, team2: fm.team2, score1: fm.score1, score2: fm.score2, date: fm.start.slice(0, 10), start: fm.start }, flip: pairOf(team1, team2, fm.team1, fm.team2) === -1 } : null;
    if ((await pool.query('SELECT 1 FROM matches_history WHERE match_id = $1', [matchId])).rowCount) return null; // in history, not finished
    } // linked to an earlier meeting of the pair: the pair search below finds the later one
  }
  const rows = (await pool.query<Hist>(`SELECT match_id, team1, team2, score1, score2, to_char(date, 'YYYY-MM-DD') AS date, start_at::text AS start FROM matches_history WHERE status = 'finished' AND date BETWEEN $1::date - 1 AND $1::date + 3 ORDER BY date`, [day])).rows;
  for (const r of rows) { const o = pairOf(team1, team2, r.team1, r.team2); if (o && !tooEarly(r)) return { h: r, flip: o === -1 }; }
  // just finished: the feed knows the final score before the history has the match
  for (const m of feedMatches()) {
    if (m.status !== 'finished' || m.score1 == null || m.score2 == null || !decidedScore(m.score1, m.score2, m.type)) continue;
    if (tooEarly({ match_id: m.id, team1: m.team1, team2: m.team2, score1: m.score1, score2: m.score2, date: m.start.slice(0, 10), start: m.start })) continue;
    const o = m.id === matchId ? (pairOf(team1, team2, m.team1, m.team2) || 1) : pairOf(team1, team2, m.team1, m.team2);
    if (o && Math.abs(Date.parse(m.start) - Date.parse(`${day}T12:00:00Z`)) < 4 * 86_400_000) return { h: { match_id: m.id, team1: m.team1, team2: m.team2, score1: m.score1, score2: m.score2, date: m.start.slice(0, 10) }, flip: o === -1 };
  }
  return null;
}

export interface Leg { team1: string; team2: string; market: string; pick: string | null; odds: number | null; matchId?: string | null; result?: Res | null }
/** Our result of one bet (a single or an express leg): null while the match is not over or the market can't be told. */
/** A finished CS2 match with a tip on one map and no map winners yet: its Liquipedia match page is read once (an hour apart at most). */
const mapsAsked = new Map<string, number>();
async function loadMapsOnce(game: string, matchId: string, date: string, t1: string, t2: string): Promise<void> {
  if (Date.now() - (mapsAsked.get(matchId) || 0) < 3_600_000) return;
  mapsAsked.set(matchId, Date.now());
  const m = feedMatches().find((x) => x.id === matchId);
  const g = game === 'dota2' ? 'dota2' : 'cs2';
  // 1) PandaScore: the finished matches around that day, this one by its teams
  try {
    const { pandascorePastAround, psMapWinners } = await import('./pandascoreFeed');
    for (const p of await pandascorePastAround(g, date)) {
      const a = p.opponents?.[0]?.opponent, b = p.opponents?.[1]?.opponent;
      const names = (o?: { name?: string | null; acronym?: string | null }) => [o?.name, o?.acronym].filter(Boolean) as string[];
      const o = names(a).some((x) => sameName(x, t1)) && names(b).some((x) => sameName(x, t2)) ? 1 : names(a).some((x) => sameName(x, t2)) && names(b).some((x) => sameName(x, t1)) ? -1 : 0;
      const w = o ? psMapWinners(p) : [];
      if (w.length) { await recordMaps(g, date, o === 1 ? t1 : t2, o === 1 ? t2 : t1, w, 'pandascore'); note(`${matchId}: PandaScore → карти ${w.join(',')}`); return; }
    }
    note(`${matchId}: PandaScore — матчу з картами немає`);
  } catch (e) { note(`${matchId}: PandaScore — ${(e as Error).message}`); }
  const { fetchMatchMaps, fetchTournamentMaps } = await import('./liquipediaFeed');
  // 2) Liquipedia: the match page
  if (m?.matchPage && g === 'cs2') {
    const maps = await fetchMatchMaps(m.matchPage).catch(() => []);
    const w = winnersFromScores(maps, true);
    if (w.length) { await recordMaps(g, date, m.team1, m.team2, w, 'liquipedia', maps.slice(0, w.length).map((x) => [x.score1 ?? 0, x.score2 ?? 0] as [number, number])); note(`${matchId}: сторінка матчу → карти ${w.join(',')}`); return; }
  }
  // 3) Liquipedia: the tournament page (and its stage pages), the match by its teams
  const tp = m?.tournamentPage;
  if (!tp) { note(`${matchId}: немає сторінки турніру`); return; }
  const list = tourCache.get(tp) && Date.now() - tourCache.get(tp)!.at < 3_600_000 ? tourCache.get(tp)!.list : await fetchTournamentMaps(g, tp).catch(() => []);
  tourCache.set(tp, { at: Date.now(), list });
  for (const x of list) {
    const o = pairOf(t1, t2, x.team1, x.team2);
    if (!o) continue;
    const w = winnersFromScores(x.maps, true);
    if (!w.length) continue;
    await recordMaps(g, date, x.team1, x.team2, w, 'liquipedia', x.maps.slice(0, w.length).map((y) => [y.score1 ?? 0, y.score2 ?? 0] as [number, number]));
    note(`${matchId}: сторінка турніру ${tp} → карти ${w.join(',')}`);
    return;
  }
  note(`${matchId}: сторінка турніру ${tp} — матчу з картами немає (${list.length} матчів з картами)`);
}
const tourCache = new Map<string, { at: number; list: { team1: string; team2: string; maps: { map: string; score1: number | null; score2: number | null }[] }[] }>();

export const diag: string[] = [];
const note = (x: string) => { diag.push(x); if (diag.length > 30) diag.shift(); };

/** Why a tip is still open — for the admin's check. */
export async function explainTip(r: { match_id: string | null; team1: string; team2: string; market: string; game: string | null; day: string }): Promise<string> {
  const f = await findFinished(r.match_id, r.team1, r.team2, r.day);
  if (!f) return 'матч не завершений або не знайдений у стрічці / історії';
  const fm = feedMatches().find((x) => x.id === f.h.match_id);
  const mm = /^Map (\d)/.exec(r.market);
  if (!mm) return `матч ${f.h.score1}:${f.h.score2} — ринок не розраховується`;
  const w = await mapWinner(r.game || 'cs2', f.h.date, r.team1, r.team2, Number(mm[1]), null);
  return `матч ${f.h.match_id} ${f.h.score1}:${f.h.score2}; сторінка матчу: ${fm?.matchPage || 'немає'}; турнір: ${fm?.tournamentPage || 'немає'}; карти в стрічці: ${fm?.maps?.length ? JSON.stringify(fm.maps) : 'немає'}; переможець карти ${mm[1]}: ${w ?? 'невідомо'}`;
}

/** A live series score that already decides the market: «Total Maps Over 2.5» has won and «Under 2.5» has lost once a third map is certain (1:1 in a BO3). */
export function decidedByLive(market: string, s1: number | null | undefined, s2: number | null | undefined): Res | null {
  const t = /^Total Maps (Over|Under) (\d+\.5)$/i.exec(market);
  if (!t || s1 == null || s2 == null) return null;
  // maps still to come: none past the line yet, but a tied series (1:1 in a BO3, 2:2 in a BO5) always plays one more
  const atLeast = s1 + s2 + (s1 === s2 && s1 > 0 ? 1 : 0);
  if (atLeast <= Number(t[2])) return null;
  return t[1].toLowerCase() === 'over' ? 'Win' : 'Loss';
}
/** Map n of a live series, once the series score counts it as played: the tip's pick won or lost it (null while unknown).
 *  «без ОТ»: past 13 rounds the map went to overtime — lost, whoever won. */
export function mapDoneLive(maps: { score1: number | null; score2: number | null; winner?: 1 | 2 }[] | undefined, n: number, played: number, flip: boolean, noOT: boolean, pick: 1 | 2 | null): Res | null {
  const mp = maps?.[n - 1];
  if (pick && mp?.winner && !noOT) return ((flip ? 3 - mp.winner : mp.winner) === pick ? 'Win' : 'Loss');
  if (!pick || played < n || !mp || mp.score1 == null || mp.score2 == null || mp.score1 === mp.score2) return null;
  const a = flip ? mp.score2 : mp.score1, c = flip ? mp.score1 : mp.score2;
  if (noOT && Math.max(a, c) > 13) return 'Loss';
  return (a > c ? 1 : 2) === pick ? 'Win' : 'Loss';
}
/** Map n's winner from the live series score alone: known while one side has won every map so far (1:0, 2:0, 0:3…). */
export function mapFromSeries(n: number, s1: number, s2: number, pick: 1 | 2): Res | null {
  if (s1 + s2 < n || (s1 > 0 && s2 > 0)) return null;
  return (s1 > 0 ? 1 : 2) === pick ? 'Win' : 'Loss';
}
/** A series handicap already decided by a live score: «+1.5» has won once the team took a map in a BO3 (it cannot lose by 2 any more),
 *  «−1.5» has lost once the other team took one. `mine`/`opp` — maps won so far; the format must be known. */
export function handicapLive(line: number, mine: number, opp: number, type: string | null | undefined): Res | null {
  const bo = Number(String(type || '').replace(/\D/g, '')) || 0;
  if (bo < 3 || bo % 2 === 0) return null;
  const need = Math.ceil(bo / 2);
  if (mine >= need || opp >= need) return null; // over: the finished result decides
  const worst = mine - need, best = need - opp;
  if (worst + line > 0) return 'Win';
  if (best + line < 0) return 'Loss';
  return null;
}
/** A map already played in a live CS2 series (the series score counts it): its rounds settle the map's handicap and total. */
export function mapRoundsLive(maps: { score1: number | null; score2: number | null }[] | undefined, n: number, played: number, flip: boolean, market: string, pickSide: 1 | 2 | null): Res | null {
  const mp = maps?.[n - 1];
  if (played < n || !mp || mp.score1 == null || mp.score2 == null || mp.score1 === mp.score2) return null;
  const a = flip ? mp.score2 : mp.score1, c = flip ? mp.score1 : mp.score2;
  const mt = /^Map \d Total (Over|Under) ([\d.]+)$/.exec(market), mh = /^Map \d Handicap ([+-][\d.]+)$/.exec(market);
  if (mt) { const t = a + c, line = Number(mt[2]); return t === line ? null : (mt[1] === 'Over' ? t > line : t < line) ? 'Win' : 'Loss'; }
  if (mh && pickSide) { const v = (pickSide === 1 ? a - c : c - a) + Number(mh[1]); return v === 0 ? null : v > 0 ? 'Win' : 'Loss'; }
  return null;
}

/** The tip's own match is live and its score already decides the market (in the tip's team order). */
function liveDecided(b: { matchId: string | null; team1: string; team2: string; market: string; pick?: string | null }): { res: Res; score: string; matchId: string } | null {
  const m = b.matchId ? feedMatches().find((x) => x.id === b.matchId) : undefined;
  if (!m || m.status !== 'live' || m.score1 == null || m.score2 == null) return null;
  const o = pairOf(b.team1, b.team2, m.team1, m.team2);
  const s1 = o === -1 ? m.score2 : m.score1, s2 = o === -1 ? m.score1 : m.score2;
  let res = decidedByLive(b.market, s1, s2);
  // a map already played (the series score counts it): its winner from the live round scores — CS2 only
  const mw = /^Map (\d) Winner( \(no OT\))?$/.exec(b.market);
  const side = b.pick ? (sameName(b.pick, b.team1) ? 1 : sameName(b.pick, b.team2) ? 2 : null) : null;
  if (!res && mw && b.pick) res = mapDoneLive(m.maps, Number(mw[1]), (s1 ?? 0) + (s2 ?? 0), o === -1, !!mw[2], side);
  // no map scores yet: the series score alone tells it while one side has every map so far (1:0 after map 1, 2:0)
  if (!res && mw && !mw[2] && side) res = mapFromSeries(Number(mw[1]), s1 ?? 0, s2 ?? 0, side);
  const mr = /^Map (\d) (Total|Handicap) /.exec(b.market);
  if (!res && mr && m.game === 'cs2') res = mapRoundsLive(m.maps, Number(mr[1]), (s1 ?? 0) + (s2 ?? 0), o === -1, b.market, side);
  const hc = /^Handicap ([+-]\d+\.5)$/.exec(b.market);
  if (!res && hc && side) res = handicapLive(Number(hc[1]), side === 1 ? s1! : s2!, side === 1 ? s2! : s1!, m.type);
  return res ? { res, score: `${s1}:${s2}`, matchId: m.id } : null;
}

async function betResult(game: string, day: string, b: { matchId: string | null; team1: string; team2: string; market: string; pick: string | null }, postedAt?: string | null): Promise<{ res: Res; score: string; matchId: string } | null> {
  const f = await findFinished(b.matchId, b.team1, b.team2, day, postedAt);
  if (!f) return liveDecided(b); // still live: settled now only when the score already decides it
  // posted more than 5 h after that meeting began: it was over before the tip — the tip is about another meeting of the pair (a rematch later the same day)
  if (postedAt && f.h.start && Date.parse(postedAt) - Date.parse(f.h.start) > 5 * 3_600_000) return null;
  if (!(f.h.score1 || f.h.score2)) return null;
  if (/^Map \d/.test(b.market)) await loadMapsOnce(game, f.h.match_id, f.h.date, f.flip ? f.h.team2 : f.h.team1, f.flip ? f.h.team1 : f.h.team2);
  const s1 = f.flip ? f.h.score2! : f.h.score1!, s2 = f.flip ? f.h.score1! : f.h.score2!;
  const mm = /^Map (\d) Winner( \(no OT\))?$/.exec(b.market);
  const mt = /^Map (\d) Total (Over|Under) ([\d.]+)$/.exec(b.market), mh = /^Map (\d) Handicap ([+-][\d.]+)$/.exec(b.market);
  let res: Res | null;
  if (mt || mh) {
    const sc = await mapScore(game, f.h.date, b.team1, b.team2, Number((mt || mh)![1]));
    if (!sc) res = null;
    else if (mt) { const t = sc[0] + sc[1], line = Number(mt[3]); res = t === line ? null : (mt[2] === 'Over' ? t > line : t < line) ? 'Win' : 'Loss'; }
    else { const mine = b.pick && sameName(b.pick, b.team2) ? sc[1] - sc[0] : sc[0] - sc[1], v = mine + Number(mh![2]); res = v === 0 ? null : v > 0 ? 'Win' : 'Loss'; }
  } else if (mm?.[2] && game !== 'dota2') {
    // «без ОТ»: the map's round score decides — past 13 rounds the map went to overtime and the bet lost, whoever won it
    const sc = await mapScore(game, f.h.date, b.team1, b.team2, Number(mm[1]));
    const w = sc && sc[0] !== sc[1] ? (sc[0] > sc[1] ? 1 : 2) : null;
    res = !sc || w == null || !b.pick ? null : Math.max(sc[0], sc[1]) > 13 ? 'Loss' : (w === 1 ? sameName(b.pick, b.team1) : sameName(b.pick, b.team2)) ? 'Win' : 'Loss';
  } else if (mm) {
    const w = await mapWinner(game, f.h.date, b.team1, b.team2, Number(mm[1]), { s1, s2 });
    res = w == null || !b.pick ? null : (w === 1 ? sameName(b.pick, b.team1) : sameName(b.pick, b.team2)) ? 'Win' : 'Loss';
  } else {
    res = resultFor({ id: '', team1: b.team1, team2: b.team2, selection: b.pick, betType: b.market, game, date: f.h.date }, { team1: b.team1, team2: b.team2, score1: s1, score2: s2, date: f.h.date, game });
  }
  return res ? { res, score: `${s1}:${s2}`, matchId: f.h.match_id } : null;
}

/** One tip posted twice (a share card and the bookmaker's slip, a repost): the same team at the same odds within two days.
 *  The later post becomes «Результат» (its slip shows the result) or «Повтор»; a result it shows goes to the first one. */
export async function dedupeTips(): Promise<number> {
  const { rows } = await pool.query<{ handle: string; post_id: number; posted_at: string; pick: string | null; odds: string | null; slip: string | null; result: string | null; stake: string | null; currency: string | null; payout: string | null; team1: string | null; team2: string | null; match_id: string | null; market: string | null; slip_id: string | null }>(
    `SELECT handle, post_id, posted_at, pick, odds, slip, result, stake, currency, payout, team1, team2, match_id, market, slip_id FROM tg_posts
      WHERE kind = 'bet' AND fixed_by IS NULL AND pick IS NOT NULL AND pick <> '' AND odds IS NOT NULL AND posted_at > now() - interval '120 days' ORDER BY handle, post_id`);
  let n = 0;
  const kept: typeof rows = [];
  for (const r of rows) {
    const sameMatch = (k: typeof r) => !!k.team1 && !!k.team2 && !!r.team1 && !!r.team2 && pairOf(k.team1, k.team2, r.team1, r.team2) !== 0;
    const first = kept.find((k) => k.handle === r.handle && (k.slip_id && r.slip_id ? k.slip_id === r.slip_id : true) && Math.abs(Number(k.odds) - Number(r.odds)) < 0.015
      // the same pick — or the same match and market (a slip read with the other team picked, as on a small bookmaker screenshot)
      && (sameName(k.pick!, r.pick!) || (sameMatch(k) && k.market === r.market))
      && Date.parse(r.posted_at) - Date.parse(k.posted_at) < 2 * 86_400_000
      // and the same match, when both slips name it (two different matches of one team at the same odds are two tips)
      && (k.match_id === r.match_id || !k.team1 || !k.team2 || !r.team1 || !r.team2 || pairOf(k.team1, k.team2, r.team1, r.team2) !== 0));
    if (!first) { kept.push(r); continue; }
    const final = r.slip === 'won' || r.slip === 'lost' || r.slip === 'cashout' || r.slip === 'void';
    await pool.query(`UPDATE tg_posts SET kind = 'other', reason = $3 WHERE handle = $1 AND post_id = $2`, [r.handle, r.post_id, final ? 'Результат' : 'Повтор']);
    if (final && !first.result) {
      const res = r.slip === 'won' ? 'Win' : r.slip === 'lost' ? 'Loss' : 'Void';
      await pool.query(`UPDATE tg_posts SET result = $3, settled_by = 'slip', stake = COALESCE(stake, $4), currency = COALESCE(currency, $5), payout = COALESCE(payout, $6) WHERE handle = $1 AND post_id = $2`,
        [first.handle, first.post_id, res, r.stake, r.currency, r.payout]);
      first.result = res;
    }
    n++;
  }
  return n;
}

/** Every tip not checked yet: our result, the score; the channel's result where it gave none; a mismatch where it differs. */
export async function verifyTips(): Promise<number> {
  await dedupeTips().catch((e) => console.warn('[tg] dedupe:', (e as Error).message));
  // a result we set while the tip's own match is still live or ahead came from another meeting of the pair: undone, checked again at the end
  const open = feedMatches().filter((m) => m.status !== 'finished').map((m) => m.id);
  if (open.length) {
    const early = await pool.query<{ handle: string; post_id: number; match_id: string; market: string; team1: string; team2: string; pick: string | null; our_result: string }>(
      `SELECT handle, post_id, match_id, market, team1, team2, pick, our_result FROM tg_posts WHERE kind = 'bet' AND our_result IS NOT NULL AND match_id = ANY($1::text[]) AND posted_at > now() - interval '3 days'`, [open]);
    for (const r of early.rows) {
      if (liveDecided({ matchId: r.match_id, team1: r.team1, team2: r.team2, market: r.market, pick: r.pick })?.res === r.our_result) continue; // decided by its own live score: kept
      await pool.query(`UPDATE tg_posts SET our_result = NULL, score = NULL, mismatch = false, result = CASE WHEN settled_by = 'ours' THEN NULL ELSE result END,
          settled_by = CASE WHEN settled_by = 'ours' THEN NULL ELSE settled_by END WHERE handle = $1 AND post_id = $2`, [r.handle, r.post_id]);
    }
  }
  // a result we set from a meeting that began over 5 h before the post (an earlier game of the pair the same day): undone
  await pool.query(`UPDATE tg_posts p SET our_result = NULL, score = NULL, mismatch = false, result = CASE WHEN p.settled_by = 'ours' THEN NULL ELSE p.result END,
      settled_by = CASE WHEN p.settled_by = 'ours' THEN NULL ELSE p.settled_by END
    FROM matches_history h WHERE h.match_id = p.match_id AND p.kind = 'bet' AND p.our_result IS NOT NULL AND p.posted_at > now() - interval '3 days'
      AND h.start_at IS NOT NULL AND p.posted_at - h.start_at > interval '5 hours'`).catch((e) => console.warn('[tg] early undo:', (e as Error).message));
  const { rows } = await pool.query<{ handle: string; post_id: number; match_id: string | null; market: string; pick: string | null; team1: string; team2: string; game: string | null; day: string; posted: string; result: string | null; legs: Leg[] | null }>(
    `SELECT handle, post_id, match_id, market, pick, team1, team2, game, to_char(posted_at AT TIME ZONE 'Europe/Kyiv', 'YYYY-MM-DD') AS day, posted_at::text AS posted, result, legs FROM tg_posts
      WHERE kind = 'bet' AND our_result IS NULL AND posted_at > now() - interval '120 days' AND (team1 IS NOT NULL OR legs IS NOT NULL) ORDER BY posted_at LIMIT 400`);
  let n = 0;
  for (const r of rows) {
    try { n += await verifyOne(r); } catch (e) { verifyErrors.push(`${r.handle}/${r.post_id}: ${(e as Error).message}`); if (verifyErrors.length > 20) verifyErrors.shift(); }
  }
  await learnMarks().catch((e) => console.warn('[tg] learn marks:', (e as Error).message));
  // the tournament's tier of the tips that have none: the feed's, else the predictor's, else the history's
  const tiered = feedMatches().filter((m) => m.tier);
  if (tiered.length) await pool.query(`UPDATE tg_posts p SET tier = f.tier FROM unnest($1::text[], $2::text[]) AS f(id, tier) WHERE p.match_id = f.id AND p.tier IS NULL`,
    [tiered.map((m) => m.id), tiered.map((m) => String(m.tier).slice(0, 2))]).catch(() => {});
  await pool.query(`UPDATE tg_posts p SET tier = COALESCE((SELECT pr.tier FROM predictions pr WHERE pr.match_id = p.match_id), (SELECT h.tier FROM matches_history h WHERE h.match_id = p.match_id))
      WHERE p.kind = 'bet' AND p.tier IS NULL AND p.match_id IS NOT NULL AND p.posted_at > now() - interval '120 days'`).catch((e) => console.warn('[tg] tier:', (e as Error).message));
  // a channel that marks only its won tips (✔️): a tip still unmarked 10 h after the post, with no result of ours, lost
  await pool.query(`UPDATE tg_posts p SET result = 'Loss', settled_by = 'mark' FROM tg_channels c
      WHERE c.handle = p.handle AND c.rules->>'marks' = 'wins' AND p.kind = 'bet' AND p.result IS NULL AND p.fixed_by IS NULL
        AND p.posted_at < now() - interval '10 hours' AND p.posted_at > now() - interval '4 days'`).catch((e) => console.warn('[tg] marks:', (e as Error).message));
  return n;
}
/** How a channel marks its tips, learned from its tips we settled ourselves (last 30 days), once an hour:
 *  ✔️ on most won tips and on almost no lost one → 'wins' (an unmarked tip is lost); ✅ / ❌ on most of both → 'both'.
 *  A channel the admin set by hand ('none' or a value) is left alone once set. */
let marksAt = 0;
export function marksHabit(rows: { mark: 'Win' | 'Loss' | null; ours: 'Win' | 'Loss' }[]): 'wins' | 'both' | null {
  const won = rows.filter((r) => r.ours === 'Win'), lost = rows.filter((r) => r.ours === 'Loss');
  if (won.length < 5 || lost.length < 3) return null;
  const wonMarked = won.filter((r) => r.mark === 'Win').length / won.length;
  const lostWin = lost.filter((r) => r.mark === 'Win').length / lost.length, lostLoss = lost.filter((r) => r.mark === 'Loss').length / lost.length;
  if (wonMarked >= 0.7 && lostWin <= 0.1 && lostLoss >= 0.6) return 'both';
  if (wonMarked >= 0.7 && lostWin <= 0.1 && lostLoss < 0.2) return 'wins';
  return null;
}
async function learnMarks(): Promise<void> {
  if (Date.now() - marksAt < 3_600_000) return;
  marksAt = Date.now();
  const { rows } = await pool.query<{ handle: string; text: string; our_result: 'Win' | 'Loss' }>(
    `SELECT p.handle, p.text, p.our_result FROM tg_posts p JOIN tg_channels c ON c.handle = p.handle
      WHERE p.kind = 'bet' AND p.our_result IN ('Win', 'Loss') AND p.posted_at > now() - interval '30 days' AND c.rules->>'marks' IS NULL`);
  const by = new Map<string, { mark: 'Win' | 'Loss' | null; ours: 'Win' | 'Loss' }[]>();
  for (const r of rows) (by.get(r.handle) || by.set(r.handle, []).get(r.handle)!).push({ mark: ownMark(r.text), ours: r.our_result });
  for (const [h, list] of by) {
    const habit = marksHabit(list);
    if (habit) await pool.query(`UPDATE tg_channels SET rules = COALESCE(rules, '{}'::jsonb) || jsonb_build_object('marks', $2::text) WHERE handle = $1 AND rules->>'marks' IS NULL`, [h, habit]);
  }
}

/** The last errors of the check (the admin's «Перевірити зараз» shows them). */
export const verifyErrors: string[] = [];

async function verifyOne(r: { handle: string; post_id: number; match_id: string | null; market: string; pick: string | null; team1: string; team2: string; game: string | null; day: string; posted?: string; result: string | null; legs: Leg[] | null }): Promise<number> {
  {
    const game = r.game === 'dota2' ? 'dota2' : 'cs2';
    let ours: Res | null = null, score: string | null = null, realId: string | null = null;
    if (r.market === 'Express' && r.legs?.length) {
      const legs = [...r.legs];
      for (const l of legs) if (!l.result) { const x = await betResult(game, r.day, { matchId: l.matchId ?? null, team1: l.team1, team2: l.team2, market: l.market, pick: l.pick }, r.posted); if (x) l.result = x.res; }
      ours = legs.some((l) => l.result === 'Loss') ? 'Loss' : legs.every((l) => l.result === 'Win') ? 'Win' : null;
      await pool.query('UPDATE tg_posts SET legs = $3 WHERE handle = $1 AND post_id = $2', [r.handle, r.post_id, JSON.stringify(legs)]);
    } else if (r.team1 && r.team2) {
      const x = await betResult(game, r.day, { matchId: r.match_id, team1: r.team1, team2: r.team2, market: r.market, pick: r.pick }, r.posted);
      if (x) { ours = x.res; score = x.score; realId = x.matchId; }
    }
    if (!ours) return 0;
    const mismatch = (r.result === 'Win' || r.result === 'Loss') && r.result !== ours;
    await pool.query(
      `UPDATE tg_posts SET our_result = $3::text, score = COALESCE($4::text, score), mismatch = $5::boolean,
          result = CASE WHEN result IS NULL AND (fixed_by IS NULL OR settled_by IS NULL) THEN $3::text ELSE result END,
          settled_by = CASE WHEN settled_by = 'admin' THEN settled_by WHEN result IS NULL THEN 'ours' ELSE COALESCE(settled_by, 'slip') END,
          match_id = CASE WHEN match_id LIKE 'tg:%' AND $6::text IS NOT NULL THEN $6::text ELSE match_id END
        WHERE handle = $1 AND post_id = $2`,
      [r.handle, r.post_id, ours, score, mismatch, realId]);
    return 1;
  }
}

/** A tip placed after its match started (only known for matches of our feed). */
export function placedLive(matchId: string | null | undefined, postedAt: string, feed: FeedMatch[]): boolean {
  const m = matchId ? feed.find((x) => x.id === matchId) : undefined;
  return !!m && Date.parse(postedAt) > Date.parse(m.start) + 5 * 60_000;
}
