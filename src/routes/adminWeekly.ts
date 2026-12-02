import { Hono } from 'hono';
import { requireAuth, requireAdmin } from '../middleware/auth';
import { pool } from '../db/client';
import { myBetsReport, summary } from '../services/myBets';
import { channelSkills, isGood } from '../services/tgConsensus';

/** «Тижневий звіт»: one week (the last 7 days, or 1–3 weeks before) — my bets, the predictor, the channels, reading the posts. */
const wk = new Hono();
const DAY = 86_400_000;

wk.get('/admin/weekly', requireAuth, requireAdmin, async (c) => {
  const w = Math.min(3, Math.max(0, Number(c.req.query('w')) || 0));
  const to = new Date(Date.now() - w * 7 * DAY), from = new Date(to.getTime() - 7 * DAY);
  const inWeek = (d: string | null) => !!d && Date.parse(d) >= from.getTime() && Date.parse(d) < to.getTime();
  // my bets: those whose match was in the week
  const mine = await myBetsReport((c.get('user') as { username: string }).username);
  const myWeek = mine.bets.filter((b) => inWeek(b.start));
  // the predictor: its recommended bets settled in the week, how often the favourite won, Brier, CLV, the best and worst kind of bet
  const pr = (await pool.query<{ p1: string; winner: number; tip_key: string | null; tip_verdict: string | null; tip_coeff: string | null; close_coeff: string | null; tip_won: boolean | null; match_type: string | null }>(
    `SELECT p1, winner, tip_key, tip_verdict, tip_coeff, close_coeff, tip_won, match_type FROM predictions WHERE winner IS NOT NULL AND start_at >= $1 AND start_at < $2`, [from, to])).rows;
  let fav = 0, brier = 0, clvS = 0, clvN = 0;
  const kinds = new Map<string, { n: number; won: number; profit: number }>();
  const tips = { n: 0, won: 0, profit: 0 };
  const kindOf = (k: string, t: string | null) => (/^BO1$/i.test(String(t || '').trim()) ? 'BO1' : k.startsWith('win') ? 'перемога' : k.startsWith('h+') ? 'фори +1,5' : k.startsWith('m2-0') ? 'рахунок 2:0' : k.startsWith('map1') ? 'карта 1' : 'тотал карт');
  for (const r of pr) {
    const p1 = Number(r.p1);
    if ((p1 >= 0.5 ? 1 : 2) === r.winner) fav++;
    brier += (p1 - (r.winner === 1 ? 1 : 0)) ** 2;
    if (r.tip_key && r.tip_won != null && r.tip_coeff && (r.tip_verdict === 'value' || r.tip_verdict === 'safe')) {
      const c0 = Number(r.tip_coeff), pf = r.tip_won ? c0 - 1 : -1;
      tips.n++; if (r.tip_won) tips.won++; tips.profit += pf;
      const k = kindOf(r.tip_key, r.match_type), x = kinds.get(k) || { n: 0, won: 0, profit: 0 };
      x.n++; if (r.tip_won) x.won++; x.profit += pf; kinds.set(k, x);
      if (r.close_coeff) { clvS += c0 / Number(r.close_coeff) - 1; clvN++; }
    }
  }
  const ks = [...kinds.entries()].filter(([, x]) => x.n >= 2).map(([k, x]) => ({ kind: k, won: x.won, lost: x.n - x.won, roi: Math.round((x.profit / x.n) * 100) })).sort((a, b) => b.roi - a.roi);
  // the channels: their tips of the week (our result first)
  const ch = (await pool.query<{ handle: string; title: string | null; n: string; won: string; priced: string; profit: string | null; clv: string | null }>(
    `SELECT p.handle, max(c.title) AS title, count(*) AS n, count(*) FILTER (WHERE COALESCE(p.our_result, p.result) = 'Win') AS won, count(*) FILTER (WHERE p.odds > 1) AS priced,
            sum(CASE WHEN p.odds > 1 THEN CASE COALESCE(p.our_result, p.result) WHEN 'Win' THEN (p.odds - 1) * 100 ELSE -100 END END) AS profit,
            avg(p.odds / p.closing_odds - 1) FILTER (WHERE p.closing_odds > 1 AND p.odds > 1) AS clv
       FROM tg_posts p LEFT JOIN tg_channels c ON c.handle = p.handle
      WHERE p.kind = 'bet' AND COALESCE(p.our_result, p.result) IN ('Win', 'Loss') AND p.posted_at >= $1 AND p.posted_at < $2 GROUP BY p.handle`, [from, to])).rows;
  const skills = await channelSkills();
  const channels = ch.map((r) => ({ handle: r.handle, title: r.title || r.handle, won: Number(r.won), lost: Number(r.n) - Number(r.won), roi: Number(r.priced) ? Math.round(Number(r.profit || 0) / Number(r.priced)) : null,
    clv: r.clv != null ? Math.round(Number(r.clv) * 1000) / 10 : null, inPredictor: isGood(skills.get(r.handle)) }))
    .filter((x) => x.won + x.lost >= 3).sort((a, b) => (b.roi ?? -999) - (a.roi ?? -999));
  // reading the posts: how many, what the admin checked or fixed, the disagreements with our score
  const rd = (await pool.query<{ posts: string; checked: string; wrong: string; fixed: string; mism: string; mism_open: string }>(
    `SELECT count(*) AS posts, count(*) FILTER (WHERE read_wrong IS NOT NULL) AS checked, count(*) FILTER (WHERE read_wrong IS TRUE) AS wrong,
            count(*) FILTER (WHERE fixed_by IS NOT NULL) AS fixed, count(*) FILTER (WHERE mismatch OR settled_by = 'admin') AS mism, count(*) FILTER (WHERE mismatch) AS mism_open
       FROM tg_posts WHERE posted_at >= $1 AND posted_at < $2`, [from, to])).rows[0];
  const why = (await pool.query<{ reason: string; n: string }>(
    `SELECT reason, count(*) AS n FROM tg_posts WHERE posted_at >= $1 AND posted_at < $2 AND fixed_by IS NOT NULL AND ai_wrong AND reason IS NOT NULL GROUP BY 1 ORDER BY 2 DESC LIMIT 1`, [from, to]).catch(() => ({ rows: [] as never[] }))).rows[0];
  const checked = Number(rd.checked);
  return c.json({
    from: from.toISOString(), to: to.toISOString(),
    mine: { currency: mine.currency, ...summary(myWeek) },
    predictor: { matches: pr.length, favourite: pr.length ? Math.round((fav / pr.length) * 100) : null, brier: pr.length ? Math.round((brier / pr.length) * 1000) / 1000 : null,
      tips: { won: tips.won, lost: tips.n - tips.won, roi: tips.n ? Math.round((tips.profit / tips.n) * 100) : null }, clv: clvN ? Math.round((clvS / clvN) * 1000) / 10 : null, best: ks[0] ?? null, worst: ks.length > 1 ? ks[ks.length - 1] : null },
    channels,
    reading: { posts: Number(rd.posts), checked, right: checked ? Math.round(((checked - Number(rd.wrong)) / checked) * 100) : null, fixed: Number(rd.fixed), topFix: why?.reason ?? null, mismatches: Number(rd.mism), mismatchesOpen: Number(rd.mism_open) },
  });
});

export default wk;
