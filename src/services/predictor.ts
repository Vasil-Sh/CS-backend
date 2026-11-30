// The predictor (v1): before each match, our chance from the teams' strength (Elo over the match history) and the prices
// (bookmakers, Polymarket, the Telegram channels' market), the verdict — «Вигідний» / «Надійний» / «Пропустити» — with the
// risks that cut a match out, and after the match the result: calibration, ROI by verdict, the sources' weights learned from it.
import { pool } from '../db/client';
import type { TipsGgMatch } from './matchTypes';
import { aliasResolver } from './matchFeed';
import { lookupDota2LocalLogoRank, lookupLocalLogoRank } from './logoStore';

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

export const DEFAULT_WEIGHTS: Record<Source, number> = { market: 0.6, elo: 0.2, rank: 0.1, pm: 0.1, tg: 0.05 };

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
  type?: string | null; tier?: string | null;
}
/** Value: our chance makes the price pay (≥ 5 % expected, chance ≥ 40 %). Safe: a 70 %+ chance at a price that is not too low.
 *  («safe» is a fair price, at most ~2 % under our chance — the bookmaker's margin; it is not a profit by itself)
 *  Risks cut a match out: little history, the sources far apart, a bigger move of the price; a BO1 and a low tier are never «safe». */
export function pick(x: PickInput, w: Record<Source, number> = DEFAULT_WEIGHTS): Pick {
  // the bookmakers' market: the odds feed's, else Azuro's (an on-chain bookmaker)
  const market = devig(x.coeff1, x.coeff2) ?? devig(x.az1, x.az2), pm = devig(x.pm1, x.pm2), tg = (x.tgChannels ?? 0) >= 2 ? devig(x.tg1, x.tg2) : null;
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

async function eloBook() {
  if (elo && Date.now() - elo.at < 60 * 60_000) return elo;
  const res = { cs2: await aliasResolver('cs2'), dota2: await aliasResolver('dota2') };
  const key = (g: string, n: string) => `${g}:${(g === 'dota2' ? res.dota2 : res.cs2)(n)}`;
  const { rows } = await pool.query<{ game: string; team1: string; team2: string; score1: number; score2: number; at: Date; match_type: string | null }>(
    `SELECT game, team1, team2, score1, score2, COALESCE(start_at, date::timestamptz) AS at, match_type FROM matches_history
      WHERE status = 'finished' AND score1 IS NOT NULL AND score2 IS NOT NULL AND score1 <> score2 AND date > CURRENT_DATE - 400`);
  elo = { at: Date.now(), book: buildElo(rows.map((r) => ({ ...r, at: new Date(r.at).getTime(), type: r.match_type })), key), key };
  return elo;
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

const rankOf = (game: Game, name: string): number | null => { try { return (game === 'dota2' ? lookupDota2LocalLogoRank : lookupLocalLogoRank)(name) ?? null; } catch { return null; } };

/** The feed's upcoming matches (≤ 48 h ahead): each one's chance and verdict saved — the last before the start, the first kept. Every 10 min. */
export async function snapshotPredictions(game: Game, list: TipsGgMatch[]): Promise<number> {
  if (Date.now() - lastSnap[game] < 10 * 60_000) return 0;
  lastSnap[game] = Date.now();
  const ahead = list.filter((m) => m.status === 'upcoming' && Date.parse(m.startDate) > Date.now() && Date.parse(m.startDate) < Date.now() + 48 * 3_600_000);
  if (!ahead.length) return 0;
  const { book, key } = await eloBook(), { w } = await currentWeights();
  let n = 0;
  for (const m of ahead) {
    const a = key(game, m.nameTeam1), b = key(game, m.nameTeam2);
    const ra = book.rating.get(a), rb = book.rating.get(b);
    const r = pick({
      elo: ra != null && rb != null ? eloChance(ra, rb) : null, eloGames: [book.games.get(a) || 0, book.games.get(b) || 0], // the world ranking: the feed's, else the local ranking store (HLTV for CS, our own for Dota) — as the app shows it
      rank1: m.positionTeam1 ?? rankOf(game, m.nameTeam1), rank2: m.positionTeam2 ?? rankOf(game, m.nameTeam2),
      coeff1: m.coeff1, coeff2: m.coeff2, open1: m.openCoeff1, open2: m.openCoeff2,
      pm1: m.pmCoeff1, pm2: m.pmCoeff2, az1: m.azCoeff1, az2: m.azCoeff2, tg1: m.tgCoeff1, tg2: m.tgCoeff2, tgChannels: m.tgChannels, type: m.type, tier: m.tier,
    }, w);
    await pool.query(
      `INSERT INTO predictions (match_id, game, team1, team2, start_at, match_type, tier, tournament, p1, first_p1, elo_p1, market_p1, pm_p1, tg_p1, coeff1, coeff2, verdict, side, edge, flags, rank_p1, price_src)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)
       ON CONFLICT (match_id) DO UPDATE SET team1 = EXCLUDED.team1, team2 = EXCLUDED.team2, start_at = EXCLUDED.start_at, match_type = EXCLUDED.match_type, tier = EXCLUDED.tier,
         p1 = EXCLUDED.p1, elo_p1 = EXCLUDED.elo_p1, rank_p1 = EXCLUDED.rank_p1, price_src = EXCLUDED.price_src, market_p1 = EXCLUDED.market_p1, pm_p1 = EXCLUDED.pm_p1, tg_p1 = EXCLUDED.tg_p1, coeff1 = EXCLUDED.coeff1, coeff2 = EXCLUDED.coeff2,
         verdict = EXCLUDED.verdict, side = EXCLUDED.side, edge = EXCLUDED.edge, flags = EXCLUDED.flags, updated_at = now()
       WHERE predictions.start_at > now() AND predictions.winner IS NULL`,
      [m.id, game, m.nameTeam1, m.nameTeam2, new Date(m.startDate), m.type || null, m.tier ?? null, m.tournament || m.stage || null, r.p1.toFixed(4),
        r.elo?.toFixed(4) ?? null, r.market?.toFixed(4) ?? null, r.pm?.toFixed(4) ?? null, r.tg?.toFixed(4) ?? null,
        r.price?.c1 ?? null, r.price?.c2 ?? null, r.verdict, r.side, r.edge?.toFixed(4) ?? null, r.flags, r.rank?.toFixed(4) ?? null, r.price?.src ?? null]);
    n++;
  }
  return n;
}

/** The finished matches' winners from the history (the same match id); a match with no result 3 days after its start is dropped. */
export async function settlePredictions(): Promise<number> {
  const { rowCount } = await pool.query(
    `UPDATE predictions p SET winner = CASE WHEN h.score1 > h.score2 THEN 1 ELSE 2 END, settled_at = now()
       FROM matches_history h WHERE h.match_id = p.match_id AND p.winner IS NULL AND h.status = 'finished' AND h.score1 IS NOT NULL AND h.score2 IS NOT NULL AND h.score1 <> h.score2`);
  await pool.query(`DELETE FROM predictions WHERE winner IS NULL AND start_at < now() - interval '3 days'`);
  return rowCount || 0;
}

// ── the report ──
const num = (v: unknown) => (v == null ? null : Number(v));
export async function predictionsReport() {
  await settlePredictions().catch(() => 0);
  const up = (await pool.query(
    `SELECT match_id, game, team1, team2, start_at, match_type, tier, tournament, p1, first_p1, elo_p1, rank_p1, price_src, market_p1, pm_p1, tg_p1, coeff1, coeff2, verdict, side, edge, flags
       FROM predictions WHERE start_at > now() - interval '3 hours' AND winner IS NULL ORDER BY start_at LIMIT 200`)).rows;
  const done = (await pool.query<{ verdict: string; side: number | null; p1: string; market_p1: string | null; coeff1: string | null; coeff2: string | null; winner: number }>(
    `SELECT verdict, side, p1, market_p1, coeff1, coeff2, winner FROM predictions WHERE winner IS NOT NULL ORDER BY start_at DESC LIMIT 5000`)).rows;
  // calibration: the favourite's chance in buckets — how often the favourite won
  const buckets = [[0.5, 0.6], [0.6, 0.7], [0.7, 0.8], [0.8, 0.9], [0.9, 1.01]].map(([lo, hi]) => ({ lo, hi, n: 0, said: 0, won: 0 }));
  let brier = 0, brierM = 0, nM = 0;
  const byV: Record<string, { n: number; won: number; staked: number; profit: number }> = {};
  for (const r of done) {
    const p1 = Number(r.p1), fav = p1 >= 0.5 ? 1 : 2, pf = Math.max(p1, 1 - p1);
    const b = buckets.find((x) => pf >= x.lo && pf < x.hi);
    if (b) { b.n++; b.said += pf; if (r.winner === fav) b.won++; }
    const y = r.winner === 1 ? 1 : 0;
    brier += (p1 - y) ** 2;
    if (r.market_p1 != null) { brierM += (Number(r.market_p1) - y) ** 2; nM++; }
    if ((r.verdict === 'value' || r.verdict === 'safe') && r.side) {
      const c = Number(r.side === 1 ? r.coeff1 : r.coeff2);
      const v = (byV[r.verdict] ||= { n: 0, won: 0, staked: 0, profit: 0 });
      v.n++; v.staked++;
      if (r.winner === r.side) { v.won++; v.profit += c - 1; } else v.profit -= 1;
    }
  }
  const w = await currentWeights();
  return {
    upcoming: up.map((r) => ({
      matchId: r.match_id, game: r.game, team1: r.team1, team2: r.team2, start: r.start_at, type: r.match_type, tier: r.tier, tournament: r.tournament,
      p1: num(r.p1), firstP1: num(r.first_p1), elo: num(r.elo_p1), rank: num(r.rank_p1), priceSrc: r.price_src, market: num(r.market_p1), pm: num(r.pm_p1), tg: num(r.tg_p1),
      coeff1: num(r.coeff1), coeff2: num(r.coeff2), verdict: r.verdict, side: r.side, edge: num(r.edge), flags: r.flags || [],
    })),
    settled: done.length,
    brier: done.length ? Math.round((brier / done.length) * 1000) / 1000 : null,
    brierMarket: nM ? Math.round((brierM / nM) * 1000) / 1000 : null,
    calibration: buckets.map((b) => ({ from: Math.round(b.lo * 100), to: Math.min(100, Math.round(b.hi * 100)), n: b.n, said: b.n ? Math.round((b.said / b.n) * 100) : null, won: b.n ? Math.round((b.won / b.n) * 100) : null })),
    byVerdict: Object.fromEntries(Object.entries(byV).map(([k, v]) => [k, { n: v.n, won: v.won, winrate: v.n ? Math.round((v.won / v.n) * 100) : null, roi: v.staked ? Math.round((v.profit / v.staked) * 100) : null }])),
    weights: w.w, learned: w.learned,
  };
}
