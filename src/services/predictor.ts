// The predictor (v1): before each match, our chance from the teams' strength (Elo over the match history) and the prices
// (bookmakers, Polymarket, the Telegram channels' market), the verdict — «Вигідний» / «Надійний» / «Пропустити» — with the
// risks that cut a match out, and after the match the result: calibration, ROI by verdict, the sources' weights learned from it.
import { pool } from '../db/client';
import { agreementVsMarket, channelChances, matchChannels } from './tgConsensus';
import { feedMatches } from './tgVerify';
import type { TipsGgMatch } from './matchTypes';
import { aliasResolver } from './matchFeed';
import { generateLogoFallback } from './createMatchesRouter';
import { lookupDota2LocalLogoRank, lookupLocalLogoRank } from './logoStore';
import { bestDecision, bestOf, cleanRisk, liveChance, mapChance, mapPlan, marketsOf, sureness, stakePct, tipMarketKey, type Market, type MapStat, type Prices, type Risk } from './predictorMarkets';
import { dotaPatch } from './archiveFeed';
import { normalizeTeam } from '../utils/matchUtils';

export type Game = 'cs2' | 'dota2';
export type Source = 'market' | 'elo' | 'rank' | 'pm' | 'tg';
export type Verdict = 'value' | 'safe' | 'skip' | 'none';

// ── math ──
const clamp = (p: number) => Math.min(0.99, Math.max(0.01, p));
const logit = (p: number) => Math.log(clamp(p) / (1 - clamp(p)));
const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));

/** The chance a pair of prices gives team 1, the bookmaker's margin taken out. */
export function devig(c1: number | null | undefined, c2: number | null | undefined): number | null {
  if (!c1 || !c2 || c1 <= 1 || c2 <= 1) return null;
  const q1 = 1 / c1, q2 = 1 / c2;
  return q1 / (q1 + q2);
}

/** The sources' chances for team 1 put together (a weighted mean of log-odds); the weights of the sources present are rescaled. */
export function blend(ps: Partial<Record<Source, number | null>>, w: Record<Source, number>): number | null {
  let sw = 0, sx = 0;
  for (const k of Object.keys(w) as Source[]) { const p = ps[k]; if (p == null || !w[k]) continue; sw += w[k]; sx += w[k] * logit(p); }
  return sw ? sigmoid(sx / sw) : null;
}

export const DEFAULT_WEIGHTS: Record<Source, number> = { market: 0.6, elo: 0.2, rank: 0.1, pm: 0.1, tg: 0.1 };

/** The chance from the world ranking (HLTV for CS): rank 5 vs 20 → ≈ 75 %. A first guess the weights correct as results come in. */
export function rankChance(r1: number | null | undefined, r2: number | null | undefined): number | null {
  if (!r1 || !r2 || r1 < 1 || r2 < 1) return null;
  return sigmoid(0.8 * Math.log(r2 / r1));
}

// ── Elo over the history ──
const ELO_START = 1500, ELO_K = 28;
export interface EloRow { game: string; team1: string; team2: string; score1: number; score2: number; at: number; type?: string | null }
export interface EloBook { rating: Map<string, number>; games: Map<string, number> }
/** Ratings from the finished matches, oldest first; a decided series moves them more than a close one (2:0 > 2:1). */
export function buildElo(rows: EloRow[], key: (game: string, name: string) => string): EloBook {
  const rating = new Map<string, number>(), games = new Map<string, number>();
  for (const r of [...rows].sort((a, b) => a.at - b.at)) {
    if (r.score1 === r.score2) continue;
    const a = key(r.game, r.team1), b = key(r.game, r.team2);
    if (!a || !b || a === b) continue;
    const ra = rating.get(a) ?? ELO_START, rb = rating.get(b) ?? ELO_START;
    const ea = 1 / (1 + 10 ** ((rb - ra) / 400)), sa = r.score1 > r.score2 ? 1 : 0;
    const margin = Math.abs(r.score1 - r.score2) / Math.max(1, Math.max(r.score1, r.score2)); // 2:0 → 1, 2:1 → 0.5; a BO1's rounds → the share
    const k = ELO_K * (0.75 + 0.5 * Math.min(1, margin));
    rating.set(a, ra + k * (sa - ea)); rating.set(b, rb - k * (sa - ea));
    games.set(a, (games.get(a) || 0) + 1); games.set(b, (games.get(b) || 0) + 1);
  }
  return { rating, games };
}
export const eloChance = (ra: number, rb: number) => 1 / (1 + 10 ** ((rb - ra) / 400));

// ── the verdict ──
export interface Pick {
  p1: number; elo: number | null; rank: number | null; market: number | null; pm: number | null; tg: number | null;
  verdict: Verdict; side: 1 | 2 | null; edge: number | null; flags: string[];
  /** The price the verdict is about: the bookmakers', or Polymarket's when no bookmaker priced it. */
  price: { c1: number; c2: number; src: 'book' | 'azuro' | 'pm' } | null;
}
export interface PickInput {
  elo: number | null; eloGames: [number, number]; rank1?: number | null; rank2?: number | null;
  coeff1: number | null; coeff2: number | null; open1?: number | null; open2?: number | null;
  pm1?: number | null; pm2?: number | null; az1?: number | null; az2?: number | null; tg1?: number | null; tg2?: number | null; tgChannels?: number;
  /** The good Telegram channels' own chance for team 1 (their picks weighted by their record) — before the channels' prices. */
  tgPicks?: number | null;
  type?: string | null; tier?: string | null;
}
/** Value: our chance makes the price pay (≥ 5 % expected, chance ≥ 40 %). Safe: a 70 %+ chance at a price that is not too low.
 *  («safe» is a fair price, at most ~2 % under our chance — the bookmaker's margin; it is not a profit by itself)
 *  Risks cut a match out: little history, the sources far apart, a bigger move of the price; a BO1 and a low tier are never «safe». */
export function pick(x: PickInput, w: Record<Source, number> = DEFAULT_WEIGHTS): Pick {
  // the bookmakers' market: the odds feed's, else Azuro's (an on-chain bookmaker)
  const market = devig(x.coeff1, x.coeff2) ?? devig(x.az1, x.az2), pm = devig(x.pm1, x.pm2), tg = x.tgPicks ?? ((x.tgChannels ?? 0) >= 2 ? devig(x.tg1, x.tg2) : null);
  const elo = Math.min(...x.eloGames) >= 5 ? x.elo : null, rank = rankChance(x.rank1, x.rank2);
  const p1 = blend({ market, elo, rank, pm, tg }, w) ?? 0.5;
  const flags: string[] = [];
  if (Math.min(...x.eloGames) < 8 && rank == null) flags.push('мало історії');
  const srcs = [market, elo, rank, pm, tg].filter((v): v is number => v != null);
  if (srcs.length >= 2 && Math.max(...srcs) - Math.min(...srcs) > 0.25) flags.push('джерела розходяться'); // that far apart is mostly a data error (a wrong team, a stale price)
  const open = devig(x.open1, x.open2);
  if (open != null && market != null && Math.abs(open - market) > 0.1) flags.push('кф сильно рухався');
  const bo1 = /^bo1$/i.test(String(x.type || '').trim());
  if (bo1) flags.push('BO1');
  const low = x.tier === 'C' || x.tier === 'D';
  if (low) flags.push('низький тір');
  const price = x.coeff1 && x.coeff2 && x.coeff1 > 1 && x.coeff2 > 1 ? { c1: x.coeff1, c2: x.coeff2, src: 'book' as const }
    : x.az1 && x.az2 && x.az1 > 1 && x.az2 > 1 ? { c1: x.az1, c2: x.az2, src: 'azuro' as const }
    : x.pm1 && x.pm2 && x.pm1 > 1 && x.pm2 > 1 ? { c1: x.pm1, c2: x.pm2, src: 'pm' as const } : null;
  const out = { p1, elo, rank, market, pm, tg, price, flags };
  if (!price) return { ...out, verdict: 'none', side: null, edge: null };
  if (price.src === 'pm') flags.push('ціна Polymarket');
  if (price.src === 'azuro') flags.push('ціна Azuro');
  // a price is only judged against a chance that is not that same price: Polymarket's alone tells nothing about Polymarket
  if (srcs.length < 2) return { ...out, verdict: 'skip', side: null, edge: null };
  const e1 = p1 * price.c1 - 1, e2 = (1 - p1) * price.c2 - 1;
  const side: 1 | 2 = e1 >= e2 ? 1 : 2, edge = side === 1 ? e1 : e2, ps = side === 1 ? p1 : 1 - p1;
  const fav: 1 | 2 = p1 >= 0.5 ? 1 : 2, pf = fav === 1 ? p1 : 1 - p1, ef = fav === 1 ? e1 : e2;
  const hard = flags.includes('мало історії') || flags.includes('джерела розходяться');
  if (!hard && edge >= 0.05 && ps >= 0.4) return { ...out, verdict: 'value', side, edge };
  if (!hard && !bo1 && !low && !flags.includes('кф сильно рухався') && pf >= 0.7 && ef >= -0.02) return { ...out, verdict: 'safe', side: fav, edge: ef };
  return { ...out, verdict: 'skip', side, edge };
}

// ── the weights, learned from the settled matches ──
/** With 100+ settled matches, the weights that would have given the lowest log-loss (a coarse grid) — the sources that were right weigh more. */
export function learnWeights(rows: { winner: 1 | 2; market: number | null; elo: number | null; rank: number | null; pm: number | null; tg: number | null }[]): Record<Source, number> | null {
  if (rows.length < 100) return null;
  const grid = [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8];
  let best: { w: Record<Source, number>; loss: number } | null = null;
  for (const m of grid) for (const e of grid) for (const k of [0, 0.1, 0.2, 0.3]) for (const p of [0, 0.1, 0.2, 0.3]) for (const t of [0, 0.05, 0.1, 0.2]) {
    if (!m && !e && !k) continue;
    const w = { market: m, elo: e, rank: k, pm: p, tg: t };
    let loss = 0, n = 0;
    for (const r of rows) {
      const q = blend({ market: r.market, elo: r.elo, rank: r.rank, pm: r.pm, tg: r.tg }, w);
      if (q == null) continue;
      loss -= Math.log(clamp(r.winner === 1 ? q : 1 - q)); n++;
    }
    if (n < rows.length * 0.8) continue; // a set of weights that leaves most matches without a chance is no answer
    if (!best || loss / n < best.loss) best = { w, loss: loss / n };
  }
  return best?.w ?? null;
}

// ── state ──
let elo: { at: number; book: EloBook; key: (g: string, n: string) => string } | null = null;
let weights: { at: number; w: Record<Source, number>; learned: boolean } = { at: 0, w: DEFAULT_WEIGHTS, learned: false };
const lastSnap: Record<Game, number> = { cs2: 0, dota2: 0 };

/** A finished series from either history: our feed's archive (matches_history) and the long one (match_archive: OpenDota, Liquipedia). */
export interface HistRow { game: string; team1: string; team2: string; score1: number; score2: number; at: number; type: string | null; tournament: string | null; maps: { map: string | null; s1: number | null; s2: number | null }[] }
/** Both histories of the last `days` days; a series in both (the same pair a day apart) is taken once, from our feed's. */
export function mergeHistories(feed: HistRow[], archive: HistRow[]): HistRow[] {
  const k = (r: HistRow, d: number) => { const p = [normalizeTeam(r.team1), normalizeTeam(r.team2)].sort().join('|'); return `${r.game}|${p}|${Math.floor(r.at / 86_400_000) + d}`; };
  const seen = new Set(feed.map((r) => k(r, 0)));
  return [...feed, ...archive.filter((r) => !seen.has(k(r, 0)) && !seen.has(k(r, -1)) && !seen.has(k(r, 1)))];
}
export async function histRows(game: Game | null, days: number): Promise<HistRow[]> {
  const g = game ? 'AND game = $2' : '', args = game ? [days, game] : [days];
  const feed = (await pool.query<{ game: string; team1: string; team2: string; score1: number; score2: number; at: Date; match_type: string | null; tournament: string | null; maps: { map: string; score1: number | null; score2: number | null }[] | null }>(
    `SELECT game, team1, team2, score1, score2, COALESCE(start_at, date::timestamptz) AS at, match_type, tournament, maps FROM matches_history
      WHERE status = 'finished' AND score1 IS NOT NULL AND score2 IS NOT NULL AND score1 <> score2 AND date > CURRENT_DATE - $1::int ${g}`, args).catch(() => ({ rows: [] as never[] }))).rows
    .map((r) => ({ game: r.game, team1: r.team1, team2: r.team2, score1: r.score1, score2: r.score2, at: new Date(r.at).getTime(), type: r.match_type, tournament: r.tournament, maps: (r.maps || []).map((m) => ({ map: m.map, s1: m.score1, s2: m.score2 })) }));
  const arch = (await pool.query<{ game: string; team1: string; team2: string; score1: number; score2: number; start_at: Date; match_type: string | null; tournament: string | null; maps: { map: string | null; s1: number | null; s2: number | null; w: 1 | 2 }[] | null }>(
    `SELECT game, team1, team2, score1, score2, start_at, match_type, tournament, maps FROM match_archive WHERE score1 <> score2 AND start_at > now() - make_interval(days => $1::int) ${g}`, args).catch(() => ({ rows: [] as never[] }))).rows
    .map((r) => ({ game: r.game, team1: r.team1, team2: r.team2, score1: r.score1, score2: r.score2, at: new Date(r.start_at).getTime(), type: r.match_type, tournament: r.tournament, maps: (r.maps || []).map((m) => ({ map: m.map, s1: m.s1 ?? (m.w === 1 ? 1 : 0), s2: m.s2 ?? (m.w === 2 ? 1 : 0) })) }));
  return mergeHistories(feed, arch);
}

async function eloBook() {
  if (elo && Date.now() - elo.at < 60 * 60_000) return elo;
  const res = { cs2: await aliasResolver('cs2'), dota2: await aliasResolver('dota2') };
  const key = (g: string, n: string) => `${g}:${(g === 'dota2' ? res.dota2 : res.cs2)(n)}`;
  // 2 years: our feed's archive and the long history (OpenDota for Dota, Liquipedia for CS2)
  const rows = await histRows(null, 730);
  elo = { at: Date.now(), book: buildElo(rows.map((r) => ({ game: r.game, team1: r.team1, team2: r.team2, score1: r.score1, score2: r.score2, at: r.at, type: r.type })), key), key };
  return elo;
}

// ── what the match is played under: each team's maps (3 months), a roster change (30 days), the last game, a new Dota patch ──
export interface Context { maps: Map<string, Map<string, MapStat>>; pool: string[]; changed: Map<string, string>; lastAt: Map<string, number>; patchAt: number | null; patch: string | null }
const ctxCache: Partial<Record<Game, { at: number; c: Context }>> = {};
async function context(game: Game, resolve: (n: string) => string): Promise<Context> {
  const hit = ctxCache[game];
  if (hit && Date.now() - hit.at < 30 * 60_000) return hit.c;
  const rows = await histRows(game, 90);
  const maps = new Map<string, Map<string, MapStat>>(), plays = new Map<string, number>(), lastAt = new Map<string, number>();
  for (const h of rows) {
    const k1 = resolve(h.team1), k2 = resolve(h.team2);
    for (const k of [k1, k2]) lastAt.set(k, Math.max(lastAt.get(k) || 0, h.at));
    if (game !== 'cs2') continue;
    for (const m of h.maps) {
      if (!m.map || m.s1 == null || m.s2 == null || m.s1 === m.s2) continue;
      plays.set(m.map, (plays.get(m.map) || 0) + 1);
      for (const [k, won] of [[k1, m.s1 > m.s2], [k2, m.s2 > m.s1]] as const) {
        const t = maps.get(k) || new Map<string, MapStat>(), st = t.get(m.map) || { n: 0, w: 0 };
        st.n++; if (won) st.w++; t.set(m.map, st); maps.set(k, t);
      }
    }
  }
  // the active pool: the 7 maps played most these 3 months
  const pool7 = [...plays.entries()].sort((a, b) => b[1] - a[1]).slice(0, 7).map(([m]) => m);
  const changed = new Map<string, string>();
  const tr = (await pool.query<{ date: string; from_team: string | null; to_team: string | null; role: string | null }>(
    `SELECT date::text, from_team, to_team, role FROM team_transfers WHERE game = $1 AND date > CURRENT_DATE - 30 AND date <= CURRENT_DATE ORDER BY date DESC`, [game]).catch(() => ({ rows: [] as never[] }))).rows;
  for (const t of tr) for (const team of [t.from_team, t.to_team]) if (team && !changed.has(resolve(team)) && !/coach/.test(t.role || '')) changed.set(resolve(team), t.role === 'stand-in' ? 'стендін' : 'зміна складу');
  const p = game === 'dota2' ? await dotaPatch() : { name: null, date: null };
  const c: Context = { maps, pool: pool7, changed, lastAt, patchAt: p.date, patch: p.name };
  ctxCache[game] = { at: Date.now(), c };
  return c;
}
/** How the context moves the inputs: a roster change or a fresh patch halves what old form says (Elo toward 50 %) and costs one point of trust;
 *  a team that played the day before loses 2 points of chance; a qualifier or an online cup costs one point of trust. */
export function contextEffect(o: { elo: number | null; changed1?: string; changed2?: string; freshPatch: boolean; tired1: boolean; tired2: boolean; qualifier: boolean; team1: string; team2: string }) {
  const flags: string[] = [];
  let shrink = 1, trust = 0, shift = 0;
  if (o.changed1) { flags.push(`${o.team1}: ${o.changed1}`); shrink *= 0.5; trust--; }
  if (o.changed2) { flags.push(`${o.team2}: ${o.changed2}`); shrink *= o.changed1 ? 1 : 0.5; trust -= o.changed1 ? 0 : 1; }
  if (o.freshPatch) { flags.push('новий патч'); shrink *= 0.7; trust--; }
  if (o.tired1 && !o.tired2) { flags.push(`${o.team1} грали вчора`); shift -= 0.02; }
  if (o.tired2 && !o.tired1) { flags.push(`${o.team2} грали вчора`); shift += 0.02; }
  if (o.qualifier) { flags.push('відбір / онлайн'); trust--; }
  return { elo: o.elo == null ? null : 0.5 + (o.elo - 0.5) * shrink, flags, trust: Math.max(-2, trust), shift };
}

async function currentWeights() {
  if (Date.now() - weights.at < 6 * 60 * 60_000) return weights;
  const { rows } = await pool.query<{ winner: number; market_p1: string | null; elo_p1: string | null; rank_p1: string | null; pm_p1: string | null; tg_p1: string | null }>(
    'SELECT winner, market_p1, elo_p1, rank_p1, pm_p1, tg_p1 FROM predictions WHERE winner IS NOT NULL ORDER BY start_at DESC LIMIT 2000').catch(() => ({ rows: [] }));
  const n = (v: string | null) => (v == null ? null : Number(v));
  const w = learnWeights(rows.map((r) => ({ winner: r.winner as 1 | 2, market: n(r.market_p1), elo: n(r.elo_p1), rank: n(r.rank_p1), pm: n(r.pm_p1), tg: n(r.tg_p1) })));
  weights = { at: Date.now(), w: w ?? DEFAULT_WEIGHTS, learned: !!w };
  return weights;
}

// ── the admin's risk limits (app_settings «predictor_risk») ──
let riskCache: { at: number; r: Risk } | null = null;
export async function getRisk(): Promise<Risk> {
  if (riskCache && Date.now() - riskCache.at < 60_000) return riskCache.r;
  const v = (await pool.query<{ value: string }>(`SELECT value FROM app_settings WHERE key = 'predictor_risk'`).catch(() => ({ rows: [] as { value: string }[] }))).rows[0]?.value;
  let raw: Partial<Risk> | null = null; try { raw = v ? JSON.parse(v) : null; } catch { /* a broken value → the defaults */ }
  riskCache = { at: Date.now(), r: cleanRisk(raw) };
  return riskCache.r;
}
export async function setRisk(x: Partial<Risk>): Promise<Risk> {
  const r = cleanRisk({ ...(await getRisk()), ...x });
  await pool.query(`INSERT INTO app_settings(key, value) VALUES('predictor_risk', $1) ON CONFLICT(key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [JSON.stringify(r)]);
  riskCache = { at: Date.now(), r };
  lastSnap.cs2 = 0; lastSnap.dota2 = 0; // the verdicts follow the new limits at the next snapshot
  return r;
}

/** The Telegram channels' prices for the matches' other bets (handicaps, totals, map 1): the median of their tips' odds (last 3 days). */
async function tgPrices(game: Game, ms: TipsGgMatch[]): Promise<Map<string, Prices>> {
  const out = new Map<string, Prices>();
  if (!ms.length) return out;
  const rows = (await pool.query<{ match_id: string; market: string; pick: string | null; odds: string }>(
    `SELECT match_id, market, pick, odds FROM tg_posts WHERE kind = 'bet' AND odds IS NOT NULL AND odds > 1 AND match_id = ANY($1) AND posted_at > now() - interval '3 days'`,
    [ms.map((m) => m.id)]).catch(() => ({ rows: [] as { match_id: string; market: string; pick: string | null; odds: string }[] }))).rows;
  if (!rows.length) return out;
  const resolve = await aliasResolver(game), same = (a: string, b: string) => !!a && !!b && resolve(a) === resolve(b);
  const byKey = new Map<string, number[]>();
  for (const r of rows) {
    const m = ms.find((x) => x.id === r.match_id);
    const k = m && tipMarketKey(r.market, r.pick || '', m.nameTeam1, m.nameTeam2, same);
    if (!k) continue;
    byKey.set(`${r.match_id}|${k}`, [...(byKey.get(`${r.match_id}|${k}`) || []), Number(r.odds)]);
  }
  for (const [mk, xs] of byKey) {
    const [id, k] = mk.split('|');
    const v = [...xs].sort((a, b) => a - b), med = v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2;
    const p = out.get(id) || {};
    p[k] = { c: Math.round(med * 100) / 100, src: `Telegram · ${v.length}` };
    out.set(id, p);
  }
  return out;
}

const rankOf = (game: Game, name: string): number | null => { try { return (game === 'dota2' ? lookupDota2LocalLogoRank : lookupLocalLogoRank)(name) ?? null; } catch { return null; } };

/** The feed's upcoming matches (≤ 48 h ahead): each one's chance and verdict saved — the last before the start, the first kept. Every 10 min. */
export async function snapshotPredictions(game: Game, list: TipsGgMatch[]): Promise<number> {
  if (Date.now() - lastSnap[game] < 10 * 60_000) return 0;
  lastSnap[game] = Date.now();
  const ahead = list.filter((m) => m.status === 'upcoming' && Date.parse(m.startDate) > Date.now() && Date.parse(m.startDate) < Date.now() + 48 * 3_600_000);
  if (!ahead.length) return 0;
  const { book, key } = await eloBook(), { w } = await currentWeights(), risk = await getRisk(), tgp = await tgPrices(game, ahead), tgc = await channelChances(ahead.map((m) => ({ id: m.id, team1: m.nameTeam1, team2: m.nameTeam2 })));
  const resolve = await aliasResolver(game), ctx = await context(game, resolve);
  let n = 0;
  for (const m of ahead) {
    const a = key(game, m.nameTeam1), b = key(game, m.nameTeam2);
    const ra = book.rating.get(a), rb = book.rating.get(b);
    const k1 = resolve(m.nameTeam1), k2 = resolve(m.nameTeam2), start = Date.parse(m.startDate);
    const tiredOf = (k: string) => { const t = ctx.lastAt.get(k); return !!t && t < start && start - t < 24 * 3_600_000; };
    const ce = contextEffect({ elo: ra != null && rb != null ? eloChance(ra, rb) : null, changed1: ctx.changed.get(k1), changed2: ctx.changed.get(k2),
      freshPatch: !!ctx.patchAt && start - ctx.patchAt < 14 * 86_400_000 && start > ctx.patchAt, tired1: tiredOf(k1), tired2: tiredOf(k2),
      qualifier: /qualif|відбір|\bopen\b|online/i.test(`${m.tournament || ''} ${m.stage || ''}`), team1: m.nameTeam1, team2: m.nameTeam2 });
    const r = pick({
      elo: ce.elo, eloGames: [book.games.get(a) || 0, book.games.get(b) || 0], // the world ranking: the feed's, else the local ranking store (HLTV for CS, our own for Dota) — as the app shows it
      rank1: m.positionTeam1 ?? rankOf(game, m.nameTeam1), rank2: m.positionTeam2 ?? rankOf(game, m.nameTeam2),
      coeff1: m.coeff1, coeff2: m.coeff2, open1: m.openCoeff1, open2: m.openCoeff2,
      pm1: m.pmCoeff1, pm2: m.pmCoeff2, az1: m.azCoeff1, az2: m.azCoeff2, tg1: m.tgCoeff1, tg2: m.tgCoeff2, tgChannels: m.tgChannels, tgPicks: tgc.get(m.id)?.p1 ?? null, type: m.type, tier: m.tier,
    }, w);
    if (ce.shift) r.p1 = Math.min(0.97, Math.max(0.03, r.p1 + ce.shift));
    r.flags.push(...ce.flags);
    // CS2: the likely veto from both teams' maps; its first map's own chance goes into «на карті 1»
    const plan = game === 'cs2' && ctx.pool.length >= 5 ? mapPlan(ctx.pool, ctx.maps.get(k1) || new Map(), ctx.maps.get(k2) || new Map(), bestOf(m.type)) : null;
    const m1 = plan?.likely[0] ? plan.rows.find((x) => x.map === plan.likely[0]) : null;
    // every bet on the match, the best one under the admin's limits; how sure; the stake
    const prices: Prices = { ...(tgp.get(m.id) || {}) };
    if (r.price) { prices.win1 = { c: r.price.c1, src: r.price.src }; prices.win2 = { c: r.price.c2, src: r.price.src }; }
    const ms = marketsOf(r.p1, m.type, m.nameTeam1, m.nameTeam2, prices, m1 && m1.p != null && m1.a.n + m1.b.n >= 4 ? { map: m1.map, p: m1.p } : null);
    const minGames = Math.min(book.games.get(a) || 0, book.games.get(b) || 0), bo1 = bestOf(m.type) === 1;
    const sure0 = sureness([r.market, r.elo, r.rank, r.pm, r.tg].filter((v): v is number => v != null), r.rank != null ? Math.max(minGames, 8) : minGames, bo1);
    const sure = { ...sure0, conf: Math.max(1, sure0.conf + ce.trust) };
    const opens: Record<string, number | null | undefined> = { win1: m.openCoeff1, win2: m.openCoeff2 };
    const dec = bestDecision(ms, {
      conf: sure.conf, bo1, lowTier: m.tier === 'C' || m.tier === 'D', hard: r.flags.includes('мало історії') || r.flags.includes('джерела розходяться'), risk,
      // the price on our side went up 8 %+ since it opened: the market is moving away from us
      movedAgainst: (x: Market) => { const o = opens[x.key]; return !!(o && x.c && x.c > o * 1.08); },
    });
    const best = dec?.market ?? null, verdict = dec?.verdict ?? r.verdict;
    const stake = best && best.c && (verdict === 'value' || verdict === 'safe') ? stakePct(best.p, best.c, risk) : null;
    const flags = [...new Set([...r.flags, ...(dec?.why || [])])];
    await pool.query(
      `INSERT INTO predictions (match_id, game, team1, team2, start_at, match_type, tier, tournament, p1, first_p1, elo_p1, market_p1, pm_p1, tg_p1, coeff1, coeff2, verdict, side, edge, flags, rank_p1, price_src,
         markets, best, conf, p_range, stake_pct, open1, open2, tip_key, tip_label, tip_verdict, tip_coeff, tip_p, tip_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$14,$15,$27::varchar,$28,$29,$30,$31,CASE WHEN $27::varchar IS NULL THEN NULL ELSE now() END)
       ON CONFLICT (match_id) DO UPDATE SET team1 = EXCLUDED.team1, team2 = EXCLUDED.team2, start_at = EXCLUDED.start_at, match_type = EXCLUDED.match_type, tier = EXCLUDED.tier,
         p1 = EXCLUDED.p1, elo_p1 = EXCLUDED.elo_p1, rank_p1 = EXCLUDED.rank_p1, price_src = EXCLUDED.price_src, market_p1 = EXCLUDED.market_p1, pm_p1 = EXCLUDED.pm_p1, tg_p1 = EXCLUDED.tg_p1, coeff1 = EXCLUDED.coeff1, coeff2 = EXCLUDED.coeff2,
         verdict = EXCLUDED.verdict, side = EXCLUDED.side, edge = EXCLUDED.edge, flags = EXCLUDED.flags, updated_at = now(),
         markets = EXCLUDED.markets, best = EXCLUDED.best, conf = EXCLUDED.conf, p_range = EXCLUDED.p_range, stake_pct = EXCLUDED.stake_pct,
         open1 = COALESCE(predictions.open1, EXCLUDED.open1), open2 = COALESCE(predictions.open2, EXCLUDED.open2),
         -- the first recommendation is kept (its price is what CLV compares with the last one before the start)
         tip_key = COALESCE(predictions.tip_key, EXCLUDED.tip_key), tip_label = COALESCE(predictions.tip_label, EXCLUDED.tip_label), tip_verdict = COALESCE(predictions.tip_verdict, EXCLUDED.tip_verdict),
         tip_coeff = COALESCE(predictions.tip_coeff, EXCLUDED.tip_coeff), tip_p = COALESCE(predictions.tip_p, EXCLUDED.tip_p), tip_at = COALESCE(predictions.tip_at, EXCLUDED.tip_at),
         close_coeff = COALESCE((SELECT (x->>'c')::numeric FROM jsonb_array_elements(EXCLUDED.markets) x WHERE x->>'key' = COALESCE(predictions.tip_key, EXCLUDED.tip_key) AND x->>'c' IS NOT NULL LIMIT 1), predictions.close_coeff)
       WHERE predictions.start_at > now() AND predictions.winner IS NULL`,
      [m.id, game, m.nameTeam1, m.nameTeam2, new Date(m.startDate), m.type || null, m.tier ?? null, m.tournament || m.stage || null, r.p1.toFixed(4),
        r.elo?.toFixed(4) ?? null, r.market?.toFixed(4) ?? null, r.pm?.toFixed(4) ?? null, r.tg?.toFixed(4) ?? null,
        r.price?.c1 ?? null, r.price?.c2 ?? null, verdict, best?.pick ?? r.side, (best?.edge ?? r.edge)?.toFixed(4) ?? null, flags, r.rank?.toFixed(4) ?? null, r.price?.src ?? null,
        JSON.stringify(ms), best ? JSON.stringify(best) : null, sure.conf, sure.range, stake,
        ...(best?.c && (verdict === 'value' || verdict === 'safe') ? [best.key, best.label, verdict, best.c, best.p.toFixed(4)] : [null, null, null, null, null])]);
    n++;
  }
  return n;
}

/** Did the bet win, from the series score (and map 1's winner)? null — cannot tell. */
export function tipWon(key: string, s1: number | null, s2: number | null, map1: 1 | 2 | null): boolean | null {
  if (s1 == null || s2 == null || s1 === s2) return null;
  const w = s1 > s2 ? 1 : 2, maps = s1 + s2;
  switch (key) {
    case 'win1': return w === 1;
    case 'win2': return w === 2;
    case 'm2-0:1': return s1 >= 2 && s2 === 0;
    case 'm2-0:2': return s2 >= 2 && s1 === 0;
    case 'h+1.5:1': return s1 >= 1 || w === 1;
    case 'h+1.5:2': return s2 >= 1 || w === 2;
    case 'over2.5': return maps >= 3;
    case 'under2.5': return maps <= 2;
    case 'map1:1': return map1 == null ? null : map1 === 1;
    case 'map1:2': return map1 == null ? null : map1 === 2;
    default: return null;
  }
}

/** The finished matches' winners from the history (the same match id); a match with no result 3 days after its start is dropped. */
export async function settlePredictions(): Promise<number> {
  const { rowCount } = await pool.query(
    `UPDATE predictions p SET winner = CASE WHEN h.score1 > h.score2 THEN 1 ELSE 2 END, score1 = h.score1, score2 = h.score2, settled_at = now()
       FROM matches_history h WHERE h.match_id = p.match_id AND p.winner IS NULL AND h.status = 'finished' AND h.score1 IS NOT NULL AND h.score2 IS NOT NULL AND h.score1 <> h.score2`);
  await pool.query(`DELETE FROM predictions WHERE winner IS NULL AND start_at < now() - interval '3 days'`);
  // the recommended bet: won or not, from the series score (map 1 — from the history's maps when there are)
  const open = (await pool.query<{ match_id: string; tip_key: string; score1: number | null; score2: number | null; maps: { score1: number | null; score2: number | null }[] | null }>(
    `SELECT p.match_id, p.tip_key, p.score1, p.score2, h.maps FROM predictions p LEFT JOIN matches_history h ON h.match_id = p.match_id
      WHERE p.winner IS NOT NULL AND p.tip_key IS NOT NULL AND p.tip_won IS NULL`).catch(() => ({ rows: [] as never[] }))).rows;
  for (const r of open) {
    const m1 = r.maps?.[0], map1 = m1 && m1.score1 != null && m1.score2 != null && m1.score1 !== m1.score2 ? (m1.score1 > m1.score2 ? 1 : 2) : null;
    const won = tipWon(r.tip_key, r.score1, r.score2, map1);
    if (won != null) await pool.query('UPDATE predictions SET tip_won = $2 WHERE match_id = $1', [r.match_id, won]);
  }
  return rowCount || 0;
}

// ── the report ──
const num = (v: unknown) => (v == null ? null : Number(v));
/** The team's logo as the app shows it (an admin's upload, the local stores, tips.gg) — a path on this server. */
const logoOf = (name: string, game: string): string | null => { try { return generateLogoFallback(name, game === 'dota2' ? 'dota2' : 'cs2'); } catch { return null; } };
export async function predictionsReport() {
  await settlePredictions().catch(() => 0);
  const risk = await getRisk();
  const up = (await pool.query(
    `SELECT match_id, game, team1, team2, start_at, match_type, tier, tournament, p1, first_p1, elo_p1, rank_p1, price_src, market_p1, pm_p1, tg_p1, coeff1, coeff2, verdict, side, edge, flags,
            markets, best, conf, p_range, stake_pct, open1, open2, tip_key, tip_coeff, close_coeff
       FROM predictions WHERE start_at > now() - interval '3 hours' AND winner IS NULL ORDER BY start_at LIMIT 300`)).rows;
  const done = (await pool.query<{ match_id: string; team1: string; team2: string; start_at: Date; verdict: string; side: number | null; p1: string; market_p1: string | null; coeff1: string | null; coeff2: string | null; winner: number;
    tip_key: string | null; tip_label: string | null; tip_verdict: string | null; tip_coeff: string | null; close_coeff: string | null; tip_won: boolean | null }>(
    `SELECT match_id, team1, team2, start_at, verdict, side, p1, market_p1, coeff1, coeff2, winner, tip_key, tip_label, tip_verdict, tip_coeff, close_coeff, tip_won
       FROM predictions WHERE winner IS NOT NULL ORDER BY start_at DESC LIMIT 5000`)).rows;
  // calibration: the favourite's chance in buckets — how often the favourite won
  const buckets = [[0.5, 0.6], [0.6, 0.7], [0.7, 0.8], [0.8, 0.9], [0.9, 1.01]].map(([lo, hi]) => ({ lo, hi, n: 0, said: 0, won: 0 }));
  let brier = 0, brierM = 0, nM = 0;
  const byV: Record<string, { n: number; won: number; profit: number }> = {};
  const clv = { n: 0, better: 0, sum: 0 }, misses = { unlucky: 0, wrong: 0 };
  for (const r of done) {
    const p1 = Number(r.p1), fav = p1 >= 0.5 ? 1 : 2, pf = Math.max(p1, 1 - p1);
    const b = buckets.find((x) => pf >= x.lo && pf < x.hi);
    if (b) { b.n++; b.said += pf; if (r.winner === fav) b.won++; }
    const y = r.winner === 1 ? 1 : 0;
    brier += (p1 - y) ** 2;
    if (r.market_p1 != null) { brierM += (Number(r.market_p1) - y) ** 2; nM++; }
    // the recommended bet (the first «Вигідний» / «Надійний» and its price): ROI, CLV, the misses
    if (r.tip_key && r.tip_coeff && r.tip_won != null && r.tip_verdict) {
      const c = Number(r.tip_coeff), v = (byV[r.tip_verdict] ||= { n: 0, won: 0, profit: 0 });
      v.n++; if (r.tip_won) { v.won++; v.profit += c - 1; } else v.profit -= 1;
      if (r.close_coeff) {
        const d = c / Number(r.close_coeff) - 1;
        clv.n++; clv.sum += d; if (d > 0) clv.better++;
        if (!r.tip_won) { if (d >= 0) misses.unlucky++; else misses.wrong++; }
      }
    }
  }
  // «ставок на день»: the best N «Вигідний» of each day by the edge; the rest are skipped as over the limit
  const dayOf = (d: Date) => new Date(d).toLocaleDateString('en-CA', { timeZone: 'Europe/Kyiv' });
  const keep = new Set<string>();
  const byDay = new Map<string, typeof up>();
  for (const r of up) if (r.verdict === 'value') byDay.set(dayOf(r.start_at), [...(byDay.get(dayOf(r.start_at)) || []), r]);
  for (const list of byDay.values()) list.sort((a, b) => Number(b.edge) - Number(a.edge)).slice(0, risk.perDay).forEach((r) => keep.add(r.match_id));
  const last = done.filter((r) => r.tip_key && r.tip_won != null).slice(0, 10).map((r) => ({
    matchId: r.match_id, team1: r.team1, team2: r.team2, start: r.start_at, label: r.tip_label, verdict: r.tip_verdict, coeff: num(r.tip_coeff), close: num(r.close_coeff), won: r.tip_won,
  }));
  const w = await currentWeights();
  // a match being played: its maps' score and the chance now (the map chance from our pre-match one, the maps left to win)
  const feed = new Map(feedMatches().map((m) => [m.id, m]));
  const liveOf = (r: { match_id: string; p1: string; match_type: string | null }) => {
    const f = feed.get(r.match_id);
    if (!f || f.status !== 'live' || f.score1 == null || f.score2 == null) return null;
    const n = bestOf(r.match_type), need = Math.ceil(n / 2), q = mapChance(Number(r.p1), n);
    return { score1: f.score1, score2: f.score2, map: f.score1 + f.score2 + 1, p1: n <= 2 ? Number(r.p1) : Math.round(liveChance(q, need - f.score1, need - f.score2) * 1000) / 1000 };
  };
  const tgVsMarket = await agreementVsMarket().catch(() => null);
  let bT = 0, bM = 0, nT = 0;
  for (const r of (await pool.query<{ tg_p1: string; market_p1: string; winner: number }>(`SELECT tg_p1, market_p1, winner FROM predictions WHERE winner IS NOT NULL AND tg_p1 IS NOT NULL AND market_p1 IS NOT NULL`).catch(() => ({ rows: [] as never[] }))).rows) {
    const y = r.winner === 1 ? 1 : 0; bT += (Number(r.tg_p1) - y) ** 2; bM += (Number(r.market_p1) - y) ** 2; nT++;
  }
  return {
    upcoming: up.map((r) => {
      const over = r.verdict === 'value' && !keep.has(r.match_id);
      return {
        live: liveOf(r),
        matchId: r.match_id, game: r.game, team1: r.team1, team2: r.team2, start: r.start_at, type: r.match_type, tier: r.tier, tournament: r.tournament,
        logo1: logoOf(r.team1, r.game), logo2: logoOf(r.team2, r.game),
        p1: num(r.p1), firstP1: num(r.first_p1), elo: num(r.elo_p1), rank: num(r.rank_p1), priceSrc: r.price_src, market: num(r.market_p1), pm: num(r.pm_p1), tg: num(r.tg_p1),
        coeff1: num(r.coeff1), coeff2: num(r.coeff2), open1: num(r.open1), open2: num(r.open2), verdict: over ? 'skip' : r.verdict, side: r.side, edge: num(r.edge),
        flags: [...(r.flags || []), ...(over ? ['поза лімітом дня'] : [])],
        markets: (r.markets || []) as Market[], best: (r.best || null) as Market | null, conf: r.conf, range: num(r.p_range), stakePct: num(r.stake_pct),
        stake: r.stake_pct != null ? Math.round((risk.bank * Number(r.stake_pct)) / 100) : null, tipCoeff: num(r.tip_coeff), closeCoeff: num(r.close_coeff),
      };
    }),
    settled: done.length,
    brier: done.length ? Math.round((brier / done.length) * 1000) / 1000 : null,
    brierMarket: nM ? Math.round((brierM / nM) * 1000) / 1000 : null,
    calibration: buckets.map((b) => ({ from: Math.round(b.lo * 100), to: Math.min(100, Math.round(b.hi * 100)), n: b.n, said: b.n ? Math.round((b.said / b.n) * 100) : null, won: b.n ? Math.round((b.won / b.n) * 100) : null })),
    byVerdict: Object.fromEntries(Object.entries(byV).map(([k, v]) => [k, { n: v.n, won: v.won, winrate: v.n ? Math.round((v.won / v.n) * 100) : null, roi: v.n ? Math.round((v.profit / v.n) * 100) : null }])),
    clv: clv.n ? { n: clv.n, better: Math.round((clv.better / clv.n) * 100), avg: Math.round((clv.sum / clv.n) * 1000) / 10 } : null,
    misses, last, risk,
    weights: w.w, learned: w.learned,
    // the Telegram channels as a source: their agreement against the market, their chance's Brier against the market's (same matches)
    channels: { agreement: tgVsMarket, brier: nT ? { n: nT, tg: Math.round((bT / nT) * 1000) / 1000, market: Math.round((bM / nT) * 1000) / 1000 } : null, weight: w.w.tg },
  };
}

/** One match for the sheet: the row, how its teams did on each map (the history's maps, 90 days), who played the day before. */
export async function predictionDetail(id: string) {
  const r = (await pool.query(`SELECT * FROM predictions WHERE match_id = $1`, [id])).rows[0];
  if (!r) return null;
  const game = r.game as Game, resolve = await aliasResolver(game), k1 = resolve(r.team1), k2 = resolve(r.team2);
  // both histories: our feed's and the long one (OpenDota / Liquipedia), 3 months
  const hist = await histRows(game, 90);
  const form: Record<string, ('W' | 'L')[]> = { a: [], b: [] };
  const lastAt: Record<string, number> = {};
  for (const h of [...hist].sort((x, y) => y.at - x.at)) {
    const s1 = resolve(h.team1), s2 = resolve(h.team2);
    for (const [who, key] of [['a', k1], ['b', k2]] as const) {
      const side = s1 === key ? 1 : s2 === key ? 2 : 0;
      if (!side) continue;
      if (!lastAt[who]) lastAt[who] = h.at;
      if (form[who].length < 5 && h.score1 !== h.score2) form[who].push((side === 1) === (h.score1 > h.score2) ? 'W' : 'L');
    }
  }
  const start = Date.parse(String(r.start_at));
  const ctx = await context(game, resolve);
  const plan = game === 'cs2' && ctx.pool.length >= 3 ? mapPlan(ctx.pool, ctx.maps.get(k1) || new Map(), ctx.maps.get(k2) || new Map(), bestOf(r.match_type)) : null;
  const pctOf = (st: MapStat) => (st.n ? Math.round((st.w / st.n) * 100) : null);
  return {
    matchId: r.match_id,
    maps: (plan?.rows || []).filter((x) => x.a.n + x.b.n > 0 || x.tag)
      .map((x) => ({ map: x.map, a: pctOf(x.a), aN: x.a.n, b: pctOf(x.b), bN: x.b.n, tag: x.tag ? x.tag.replace(/ A$/, ` ${r.team1}`).replace(/ B$/, ` ${r.team2}`) : null, p: x.p })),
    likely: plan?.likely || [],
    form,
    // played within a day before the start
    tired: { a: !!lastAt.a && start - lastAt.a < 24 * 3_600_000 && start > lastAt.a, b: !!lastAt.b && start - lastAt.b < 24 * 3_600_000 && start > lastAt.b },
    roster: { a: ctx.changed.get(k1) ?? null, b: ctx.changed.get(k2) ?? null },
    patch: game === 'dota2' && ctx.patch ? { name: ctx.patch, fresh: !!ctx.patchAt && start - ctx.patchAt < 14 * 86_400_000 } : null,
    // the Telegram channels' tips on the match and whether the good ones agree
    tg: await matchChannels(r.match_id, r.team1, r.team2).catch(() => null),
  };
}
