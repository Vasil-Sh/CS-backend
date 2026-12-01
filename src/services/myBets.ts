/**
 * «Мої ставки»: the admin's own bets, apart from the predictor's advice — the bank (the risk settings' bank + what the bets brought),
 * ROI, CLV (the bet's odds against the last price before the start), and the bets the predictor advised against the others.
 * A bet is one of the match's markets the predictor priced (win1, h+1.5:2, over2.5…); it is settled by the series score like the advice.
 */
import { pool } from '../db/client';
import { getRisk, tipWon } from './predictor';
import type { Market } from './predictorMarkets';

export interface MyBet { id: number; matchId: string; game: string; team1: string; team2: string; start: string | null; key: string; label: string; odds: number; stake: number; currency: string; advised: boolean; closeOdds: number | null; result: 'Win' | 'Loss' | null }

const row = (r: Record<string, unknown>): MyBet => ({ id: Number(r.id), matchId: String(r.match_id), game: String(r.game), team1: String(r.team1), team2: String(r.team2), start: r.start_at ? new Date(String(r.start_at)).toISOString() : null,
  key: String(r.market_key), label: String(r.label), odds: Number(r.odds), stake: Number(r.stake), currency: String(r.currency), advised: !!r.advised, closeOdds: r.close_odds != null ? Number(r.close_odds) : null, result: (r.result as MyBet['result']) ?? null });

/** A new bet on a match the predictor has: the market must be one of the match's; «advised» — the predictor's «Вигідний» / «Надійний» bet. */
export async function addMyBet(b: { matchId: string; key: string; odds: number; stake: number }, who: string): Promise<MyBet> {
  const p = (await pool.query<{ match_id: string; game: string; team1: string; team2: string; start_at: string; markets: Market[] | null; best: Market | null; verdict: string }>(
    'SELECT match_id, game, team1, team2, start_at, markets, best, verdict FROM predictions WHERE match_id = $1', [b.matchId])).rows[0];
  if (!p) throw new Error('Матчу немає в предикторі');
  const m = (p.markets || []).find((x) => x.key === b.key);
  if (!m) throw new Error('Такої ставки на цей матч немає');
  if (!(b.odds > 1 && b.odds < 100)) throw new Error('Кф має бути від 1,01');
  if (!(b.stake > 0 && b.stake < 1e9)) throw new Error('Сума має бути більшою за 0');
  const risk = await getRisk();
  const advised = !!p.best && p.best.key === m.key && (p.verdict === 'value' || p.verdict === 'safe');
  const r = (await pool.query(
    `INSERT INTO my_bets(match_id, game, team1, team2, start_at, market_key, label, odds, stake, currency, advised, close_odds, created_by)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
    [p.match_id, p.game, p.team1, p.team2, p.start_at, m.key, m.label, Math.round(b.odds * 1000) / 1000, Math.round(b.stake * 100) / 100, risk.currency || 'UAH', advised, m.c ?? null, who])).rows[0];
  return row(r);
}
export async function deleteMyBet(id: number): Promise<boolean> {
  return ((await pool.query('DELETE FROM my_bets WHERE id = $1', [id])).rowCount || 0) > 0;
}

/** Open bets: the price is followed until the start (the last one is the closing price); after the match, the result from the series score. */
export async function settleMyBets(): Promise<number> {
  await pool.query(`UPDATE my_bets b SET close_odds = (SELECT (m->>'c')::numeric FROM predictions p, jsonb_array_elements(p.markets) m WHERE p.match_id = b.match_id AND m->>'key' = b.market_key AND (m->>'c') IS NOT NULL LIMIT 1)
      WHERE b.result IS NULL AND b.start_at > now()`).catch(() => {});
  const open = (await pool.query<{ id: number; market_key: string; score1: number | null; score2: number | null; maps: { score1: number | null; score2: number | null }[] | null }>(
    `SELECT b.id, b.market_key, h.score1, h.score2, h.maps FROM my_bets b JOIN matches_history h ON h.match_id = b.match_id
      WHERE b.result IS NULL AND h.status = 'finished' AND h.score1 IS NOT NULL AND h.score2 IS NOT NULL`).catch(() => ({ rows: [] as never[] }))).rows;
  let n = 0;
  for (const r of open) {
    const m1 = r.maps?.[0], map1 = m1 && m1.score1 != null && m1.score2 != null && m1.score1 !== m1.score2 ? (m1.score1 > m1.score2 ? 1 : 2) : null;
    const won = tipWon(r.market_key, r.score1, r.score2, map1);
    if (won == null) continue;
    await pool.query(`UPDATE my_bets SET result = $2, settled_at = now() WHERE id = $1`, [r.id, won ? 'Win' : 'Loss']);
    n++;
  }
  return n;
}

/** The sums over a list: profit, staked, ROI, CLV, won / lost. */
export function summary(bets: MyBet[]) {
  const done = bets.filter((b) => b.result);
  const profit = done.reduce((x, b) => x + (b.result === 'Win' ? b.stake * (b.odds - 1) : -b.stake), 0), staked = done.reduce((x, b) => x + b.stake, 0);
  const cl = bets.filter((b) => b.closeOdds && b.closeOdds > 1 && b.start && Date.parse(b.start) < Date.now());
  return {
    n: bets.length, won: done.filter((b) => b.result === 'Win').length, lost: done.filter((b) => b.result === 'Loss').length,
    open: bets.filter((b) => !b.result).length, openStake: bets.filter((b) => !b.result).reduce((x, b) => x + b.stake, 0),
    profit: Math.round(profit * 100) / 100, staked, roi: staked ? Math.round((profit / staked) * 1000) / 10 : null,
    clv: cl.length ? Math.round((cl.reduce((x, b) => x + (b.odds / b.closeOdds! - 1), 0) / cl.length) * 1000) / 10 : null, clvN: cl.length,
  };
}

/** «Мої»: every bet, the bank, ROI, CLV — and the advised ones against the others. */
export async function myBetsReport(since?: Date) {
  await settleMyBets().catch(() => 0);
  const risk = await getRisk();
  const bets = (await pool.query(`SELECT * FROM my_bets WHERE ($1::timestamptz IS NULL OR created_at >= $1) ORDER BY COALESCE(start_at, created_at) DESC LIMIT 500`, [since ?? null])).rows.map(row);
  const all = summary(bets);
  return { bets, start: risk.bank, currency: risk.currency || 'UAH', bank: Math.round((risk.bank + all.profit) * 100) / 100, all, advised: summary(bets.filter((b) => b.advised)), own: summary(bets.filter((b) => !b.advised)) };
}
