/**
 * «Мої ставки»: the admin's own bets, apart from the predictor's advice — the bank (the risk settings' bank + what the bets brought),
 * ROI, CLV (the bet's odds against the last price before the start), and the bets the predictor advised against the others.
 * A bet is one of the match's markets the predictor priced (win1, h+1.5:2, over2.5…); it is settled by the series score like the advice.
 */
import { pool } from '../db/client';
import { getRisk, tipWon } from './predictor';
import type { Market } from './predictorMarkets';

export interface Leg { matchId: string; game: string; team1: string; team2: string; start: string | null; key: string; label: string; odds: number; closeOdds: number | null; result: 'Win' | 'Loss' | null }
export interface MyBet { id: number; matchId: string; game: string; team1: string; team2: string; start: string | null; key: string; label: string; odds: number; stake: number; currency: string; advised: boolean; closeOdds: number | null; result: 'Win' | 'Loss' | null; legs?: Leg[] | null }

const row = (r: Record<string, unknown>): MyBet => ({ id: Number(r.id), matchId: String(r.match_id), game: String(r.game), team1: String(r.team1), team2: String(r.team2), start: r.start_at ? new Date(String(r.start_at)).toISOString() : null,
  key: String(r.market_key), label: String(r.label), odds: Number(r.odds), stake: Number(r.stake), currency: String(r.currency), advised: !!r.advised, closeOdds: r.close_odds != null ? Number(r.close_odds) : null, result: (r.result as MyBet['result']) ?? null, legs: (r.legs as Leg[] | null) ?? null });

/** The admin's own bank and its currency (each admin / owner keeps theirs); the risk settings' bank until set. */
export async function getMyBank(who: string): Promise<{ bank: number; currency: 'UAH' | 'USD' }> {
  const r = (await pool.query<{ value: string }>(`SELECT value FROM app_settings WHERE key = $1`, [`my_bank:${who}`]).catch(() => ({ rows: [] as never[] }))).rows[0];
  try { if (r) { const j = JSON.parse(r.value) as { bank?: number; currency?: string }; if (Number(j.bank) >= 0) return { bank: Number(j.bank), currency: j.currency === 'USD' ? 'USD' : 'UAH' }; } } catch { /* the default */ }
  const risk = await getRisk();
  return { bank: risk.bank, currency: risk.currency === 'USD' ? 'USD' : 'UAH' };
}
export async function setMyBank(who: string, b: { bank: number; currency: string }): Promise<{ bank: number; currency: 'UAH' | 'USD' }> {
  if (!(Number(b.bank) >= 0 && Number(b.bank) < 1e10)) throw new Error('Банк має бути числом від 0');
  const v = { bank: Math.round(Number(b.bank) * 100) / 100, currency: b.currency === 'USD' ? 'USD' as const : 'UAH' as const };
  await pool.query(`INSERT INTO app_settings(key, value) VALUES($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [`my_bank:${who}`, JSON.stringify(v)]);
  return v;
}

type Pred = { match_id: string; game: string; team1: string; team2: string; start_at: string; markets: Market[] | null; best: Market | null; verdict: string };
async function legOf(l: { matchId: string; key: string; odds: number }): Promise<{ p: Pred; m: Market }> {
  const p = (await pool.query<Pred>('SELECT match_id, game, team1, team2, start_at, markets, best, verdict FROM predictions WHERE match_id = $1', [l.matchId])).rows[0];
  if (!p) throw new Error('Матчу немає в предикторі');
  const m = (p.markets || []).find((x) => x.key === l.key);
  if (!m) throw new Error(`Такої ставки на матч ${p.team1} — ${p.team2} немає`);
  if (!(l.odds > 1 && l.odds < 100)) throw new Error('Кф має бути від 1,01');
  return { p, m };
}

/** A new bet: one event (ординар) or 2–10 events of different matches in one bet (експрес — the odds multiply, every event must come in).
 *  «advised» — the predictor's «Вигідний» / «Надійний» bet (an express — when every event is). */
export async function addMyBet(b: { matchId?: string; key?: string; odds?: number; stake: number; legs?: { matchId: string; key: string; odds: number }[] }, who: string): Promise<MyBet> {
  if (!(b.stake > 0 && b.stake < 1e9)) throw new Error('Сума має бути більшою за 0');
  const { currency } = await getMyBank(who);
  const adv = (p: Pred, m: Market) => !!p.best && p.best.key === m.key && (p.verdict === 'value' || p.verdict === 'safe');
  if (b.legs && b.legs.length) {
    if (b.legs.length < 2 || b.legs.length > 10) throw new Error('В експресі від 2 до 10 подій');
    if (new Set(b.legs.map((l) => l.matchId)).size !== b.legs.length) throw new Error('В експресі кожен матч лише раз');
    const legs = await Promise.all(b.legs.map(async (l) => ({ l, ...(await legOf(l)) })));
    const odds = Math.round(legs.reduce((x, y) => x * y.l.odds, 1) * 1000) / 1000;
    const first = legs.map((x) => x.p.start_at).sort()[0];
    const keep: Leg[] = legs.map(({ l, p, m }) => ({ matchId: p.match_id, game: p.game, team1: p.team1, team2: p.team2, start: p.start_at ? new Date(p.start_at).toISOString() : null, key: m.key, label: m.label, odds: l.odds, closeOdds: m.c ?? null, result: null }));
    const r = (await pool.query(
      `INSERT INTO my_bets(match_id, game, team1, team2, start_at, market_key, label, odds, stake, currency, advised, close_odds, created_by, legs)
       VALUES('express', $1, $2, $3, $4, 'express', $5, $6, $7, $8, $9, $10, $11, $12) RETURNING *`,
      [legs[0].p.game, `Експрес · ${legs.length} ${legs.length < 5 ? 'події' : 'подій'}`, keep.map((x) => `${x.team1} — ${x.team2}`).join(', ').slice(0, 200), first, keep.map((x) => x.label).join(' + ').slice(0, 200),
        odds, Math.round(b.stake * 100) / 100, currency, legs.every((x) => adv(x.p, x.m)), keep.every((x) => x.closeOdds) ? Math.round(keep.reduce((x, y) => x * y.closeOdds!, 1) * 1000) / 1000 : null, who, JSON.stringify(keep)])).rows[0];
    return row(r);
  }
  const { p, m } = await legOf({ matchId: String(b.matchId), key: String(b.key), odds: Number(b.odds) });
  const r = (await pool.query(
    `INSERT INTO my_bets(match_id, game, team1, team2, start_at, market_key, label, odds, stake, currency, advised, close_odds, created_by)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
    [p.match_id, p.game, p.team1, p.team2, p.start_at, m.key, m.label, Math.round(Number(b.odds) * 1000) / 1000, Math.round(b.stake * 100) / 100, currency, adv(p, m), m.c ?? null, who])).rows[0];
  return row(r);
}
export async function deleteMyBet(id: number, who: string): Promise<boolean> {
  return ((await pool.query('DELETE FROM my_bets WHERE id = $1 AND created_by = $2', [id, who])).rowCount || 0) > 0;
}

/** Open bets: the price is followed until the start (the last one is the closing price); after the match, the result from the series score. */
export async function settleMyBets(): Promise<number> {
  await pool.query(`UPDATE my_bets b SET close_odds = (SELECT (m->>'c')::numeric FROM predictions p, jsonb_array_elements(p.markets) m WHERE p.match_id = b.match_id AND m->>'key' = b.market_key AND (m->>'c') IS NOT NULL LIMIT 1)
      WHERE b.result IS NULL AND b.legs IS NULL AND b.start_at > now()`).catch(() => {});
  const open = (await pool.query<{ id: number; market_key: string; score1: number | null; score2: number | null; maps: { score1: number | null; score2: number | null }[] | null }>(
    `SELECT b.id, b.market_key, h.score1, h.score2, h.maps FROM my_bets b JOIN matches_history h ON h.match_id = b.match_id
      WHERE b.result IS NULL AND b.legs IS NULL AND h.status = 'finished' AND h.score1 IS NOT NULL AND h.score2 IS NOT NULL`).catch(() => ({ rows: [] as never[] }))).rows;
  let n = 0;
  // an express: each event by its match's score (its price followed until its start); lost once one event lost, won when all came in
  const ex = (await pool.query<{ id: number; legs: Leg[] }>(`SELECT id, legs FROM my_bets WHERE result IS NULL AND legs IS NOT NULL`).catch(() => ({ rows: [] as never[] }))).rows;
  for (const e of ex) {
    let changed = false;
    for (const l of e.legs) {
      if (l.result) continue;
      if (l.start && Date.parse(l.start) > Date.now()) {
        const c = (await pool.query<{ c: string | null }>(`SELECT (m->>'c') AS c FROM predictions p, jsonb_array_elements(p.markets) m WHERE p.match_id = $1 AND m->>'key' = $2 LIMIT 1`, [l.matchId, l.key]).catch(() => ({ rows: [] as never[] }))).rows[0];
        if (c?.c && Number(c.c) !== l.closeOdds) { l.closeOdds = Number(c.c); changed = true; }
        continue;
      }
      const h = (await pool.query<{ score1: number | null; score2: number | null; maps: { score1: number | null; score2: number | null }[] | null }>(
        `SELECT score1, score2, maps FROM matches_history WHERE match_id = $1 AND status = 'finished'`, [l.matchId]).catch(() => ({ rows: [] as never[] }))).rows[0];
      if (!h || h.score1 == null || h.score2 == null) continue;
      const m1 = h.maps?.[0], map1 = m1 && m1.score1 != null && m1.score2 != null && m1.score1 !== m1.score2 ? (m1.score1 > m1.score2 ? 1 : 2) : null;
      const won = tipWon(l.key, h.score1, h.score2, map1);
      if (won == null) continue;
      l.result = won ? 'Win' : 'Loss'; changed = true;
    }
    const res = e.legs.some((l) => l.result === 'Loss') ? 'Loss' : e.legs.every((l) => l.result === 'Win') ? 'Win' : null;
    const close = e.legs.every((l) => l.closeOdds) ? Math.round(e.legs.reduce((x, l) => x * l.closeOdds!, 1) * 1000) / 1000 : null;
    if (changed || res) { await pool.query(`UPDATE my_bets SET legs = $2, result = $3, settled_at = CASE WHEN $3::text IS NULL THEN NULL ELSE now() END, close_odds = COALESCE($4, close_odds) WHERE id = $1`, [e.id, JSON.stringify(e.legs), res, close]); if (res) n++; }
  }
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
export async function myBetsReport(who: string) {
  await settleMyBets().catch(() => 0);
  const my = await getMyBank(who);
  const bets = (await pool.query(`SELECT * FROM my_bets WHERE created_by = $1 ORDER BY COALESCE(start_at, created_at) DESC LIMIT 500`, [who])).rows.map(row);
  const all = summary(bets);
  return { bets, start: my.bank, currency: my.currency, bank: Math.round((my.bank + all.profit) * 100) / 100, all, advised: summary(bets.filter((b) => b.advised)), own: summary(bets.filter((b) => !b.advised)) };
}
