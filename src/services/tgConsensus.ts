/**
 * Telegram channels about one match: who bet on whom, how good each channel is (ROI, CLV on its settled tips),
 * whether the good ones agree («збіг»), how often such agreement came in, and the channels' chance for the predictor.
 */
import { pool } from '../db/client';
import { sameName } from './tgVerify';

export type Skill = { handle: string; title: string | null; n: number; won: number; roi: number | null; clv: number | null };
/** A channel counts for the chance once it has 20+ settled tips and a positive ROI. */
export const GOOD_MIN = 20;
export const isGood = (s: Skill | undefined) => !!s && s.n >= GOOD_MIN && (s.roi ?? 0) > 0;

let cache: { at: number; m: Map<string, Skill> } = { at: 0, m: new Map() };
/** Every channel's settled tips (ours first, else its own result): ROI at 1 unit a tip, CLV — cached 10 min. */
export async function channelSkills(): Promise<Map<string, Skill>> {
  if (Date.now() - cache.at < 10 * 60_000) return cache.m;
  const { rows } = await pool.query<{ handle: string; title: string | null; n: string; won: string; priced: string; profit: string | null; clv: string | null }>(
    `SELECT p.handle, max(c.title) AS title, count(*) AS n, count(*) FILTER (WHERE COALESCE(p.our_result, p.result) = 'Win') AS won,
            count(*) FILTER (WHERE p.odds > 1) AS priced,
            sum(CASE WHEN p.odds > 1 THEN CASE COALESCE(p.our_result, p.result) WHEN 'Win' THEN (p.odds - 1) * 100 ELSE -100 END END) AS profit,
            avg(p.odds / p.closing_odds - 1) FILTER (WHERE p.closing_odds > 1 AND p.odds > 1) AS clv
       FROM tg_posts p LEFT JOIN tg_channels c ON c.handle = p.handle
      WHERE p.kind = 'bet' AND COALESCE(p.our_result, p.result) IN ('Win', 'Loss') GROUP BY p.handle`).catch(() => ({ rows: [] as never[] }));
  const m = new Map<string, Skill>();
  for (const r of rows) m.set(r.handle, { handle: r.handle, title: r.title, n: Number(r.n), won: Number(r.won), roi: Number(r.priced) ? Math.round(Number(r.profit || 0) / Number(r.priced)) : null, clv: r.clv != null ? Math.round(Number(r.clv) * 1000) / 10 : null });
  cache = { at: Date.now(), m };
  return m;
}

/** A tip's side in the match: 1 / 2 by its pick (a handicap or a map on a team counts for that team), 0 for totals. */
export const sideOf = (pick: string | null, t1: string, t2: string) => (sameName(pick, t1) ? 1 : sameName(pick, t2) ? 2 : 0);

/** The channels' chance for team 1: each good channel's side, as likely as its own win rate (shrunk to 50 % on few tips),
 *  weighted by how many tips it has. Null without a good channel on the match. Pure, for tests. */
export function picksChance(votes: { side: 1 | 2; won: number; n: number }[]): number | null {
  if (!votes.length) return null;
  let sw = 0, sx = 0;
  for (const v of votes) {
    const wr = Math.min(0.75, Math.max(0.5, (v.won + 5) / (v.n + 10)));
    const p1 = v.side === 1 ? wr : 1 - wr, w = Math.min(v.n, 100);
    sw += w; sx += w * p1;
  }
  return sw ? sx / sw : null;
}

/** The good channels' chance for each match (the predictor's «Telegram» source), from their tips of the last 3 days. */
export async function channelChances(ms: { id: string; team1: string; team2: string }[]): Promise<Map<string, { p1: number; n: number }>> {
  const out = new Map<string, { p1: number; n: number }>();
  if (!ms.length) return out;
  const skills = await channelSkills();
  const { rows } = await pool.query<{ handle: string; match_id: string; pick: string | null; market: string; copy: boolean }>(
    `SELECT DISTINCT ON (a.handle, a.match_id) a.handle, a.match_id, a.pick, a.market,
            EXISTS (SELECT 1 FROM tg_posts b WHERE b.match_id = a.match_id AND b.market = a.market AND lower(COALESCE(b.pick, '')) = lower(COALESCE(a.pick, ''))
              AND b.handle <> a.handle AND b.kind = 'bet' AND b.posted_at < a.posted_at - interval '1 minute') AS copy
       FROM tg_posts a WHERE a.kind = 'bet' AND a.match_id = ANY($1) AND a.posted_at > now() - interval '3 days' ORDER BY a.handle, a.match_id, a.posted_at`, [ms.map((m) => m.id)]).catch(() => ({ rows: [] as never[] }));
  for (const m of ms) {
    // the same bet posted later by another channel is a copy: only the first one votes
    const votes = rows.filter((r) => r.match_id === m.id && !r.copy && isGood(skills.get(r.handle))).map((r) => ({ side: sideOf(r.pick, m.team1, m.team2), s: skills.get(r.handle)! }))
      .filter((v): v is { side: 1 | 2; s: Skill } => v.side === 1 || v.side === 2).map((v) => ({ side: v.side, won: v.s.won, n: v.s.n }));
    const p1 = picksChance(votes);
    if (p1 != null) out.set(m.id, { p1, n: votes.length });
  }
  return out;
}

/** «Збіг»: 3+ good channels and at least ⅔ of them on one side. */
export function agreement(votes: (1 | 2)[]): { side: 1 | 2; n: number; of: number } | null {
  if (votes.length < 3) return null;
  const a = votes.filter((v) => v === 1).length, b = votes.length - a, side = a >= b ? 1 : 2, n = Math.max(a, b);
  return n >= 3 && n / votes.length >= 2 / 3 ? { side, n, of: votes.length } : null;
}

/** How often an agreement came in (last 120 days): matches where good channels agreed, and how many their side won (by our result of their tips). */
let rateCache: { at: number; v: { n: number; won: number } } = { at: 0, v: { n: 0, won: 0 } };
export async function agreementRate(): Promise<{ n: number; won: number }> {
  if (Date.now() - rateCache.at < 60 * 60_000) return rateCache.v;
  const skills = await channelSkills();
  const { rows } = await pool.query<{ handle: string; match_id: string; team1: string; team2: string; pick: string | null; res: string | null; market: string }>(
    `SELECT DISTINCT ON (handle, match_id) handle, match_id, team1, team2, pick, COALESCE(our_result, result) AS res, market FROM tg_posts
      WHERE kind = 'bet' AND market = 'Match Winner' AND match_id NOT LIKE 'tg:%' AND posted_at > now() - interval '120 days' ORDER BY handle, match_id, posted_at`).catch(() => ({ rows: [] as never[] }));
  const by = new Map<string, typeof rows>();
  for (const r of rows) if (isGood(skills.get(r.handle))) (by.get(r.match_id) || by.set(r.match_id, []).get(r.match_id)!).push(r);
  let n = 0, won = 0;
  for (const list of by.values()) {
    const votes = list.map((r) => sideOf(r.pick, r.team1, r.team2)).filter((s): s is 1 | 2 => s === 1 || s === 2);
    const ag = agreement(votes);
    if (!ag) continue;
    const r = list.find((x) => sideOf(x.pick, x.team1, x.team2) === ag.side && (x.res === 'Win' || x.res === 'Loss'));
    if (!r) continue;
    n++; if (r.res === 'Win') won++;
  }
  rateCache = { at: Date.now(), v: { n, won } };
  return rateCache.v;
}

/** The channels' tips on one match for its card: each channel's bet, its ROI and CLV, and the agreement of the good ones. */
export async function matchChannels(matchId: string, team1: string, team2: string) {
  const skills = await channelSkills();
  const { rows } = await pool.query<{ handle: string; title: string | null; post_id: number; posted_at: string; market: string; pick: string | null; odds: number | null }>(
    `SELECT DISTINCT ON (p.handle) p.handle, c.title, p.post_id, p.posted_at, p.market, p.pick, p.odds::float AS odds FROM tg_posts p LEFT JOIN tg_channels c ON c.handle = p.handle
      WHERE p.kind = 'bet' AND p.match_id = $1 ORDER BY p.handle, p.posted_at`, [matchId]).catch(() => ({ rows: [] as never[] }));
  const list = rows.map((r) => {
    const s = skills.get(r.handle);
    return { handle: r.handle, title: r.title || r.handle, postId: r.post_id, at: r.posted_at, market: r.market, pick: r.pick, odds: r.odds, side: sideOf(r.pick, team1, team2),
      roi: s?.roi ?? null, clv: s?.clv ?? null, n: s?.n ?? 0, good: isGood(s) };
  }).sort((a, b) => Number(b.good) - Number(a.good) || (b.roi ?? -999) - (a.roi ?? -999));
  const ag = agreement(list.filter((x) => x.good && x.side).map((x) => x.side as 1 | 2));
  return { channels: list, agreement: ag ? { ...ag, rate: await agreementRate() } : null };
}

/** «Збіг каналів проти ринку»: settled matches where the good channels agreed — how often their side won, and what the market gave that side (the predictor's market chance). */
export async function agreementVsMarket(): Promise<{ n: number; won: number; market: number | null } | null> {
  const skills = await channelSkills();
  const { rows } = await pool.query<{ handle: string; match_id: string; team1: string; team2: string; pick: string | null; winner: number; market_p1: string | null }>(
    `SELECT DISTINCT ON (t.handle, t.match_id) t.handle, t.match_id, t.team1, t.team2, t.pick, p.winner, p.market_p1 FROM tg_posts t JOIN predictions p ON p.match_id = t.match_id
      WHERE t.kind = 'bet' AND p.winner IS NOT NULL AND t.posted_at < p.start_at + interval '30 minutes' ORDER BY t.handle, t.match_id, t.posted_at`).catch(() => ({ rows: [] as never[] }));
  const by = new Map<string, typeof rows>();
  for (const r of rows) if (isGood(skills.get(r.handle))) (by.get(r.match_id) || by.set(r.match_id, []).get(r.match_id)!).push(r);
  let n = 0, won = 0, mSum = 0, mN = 0;
  for (const list of by.values()) {
    const ag = agreement(list.map((r) => sideOf(r.pick, r.team1, r.team2)).filter((s): s is 1 | 2 => s === 1 || s === 2));
    if (!ag) continue;
    n++; if (list[0].winner === ag.side) won++;
    if (list[0].market_p1 != null) { const m = Number(list[0].market_p1); mSum += ag.side === 1 ? m : 1 - m; mN++; }
  }
  return n ? { n, won, market: mN ? Math.round((mSum / mN) * 100) / 100 : null } : null;
}

/** «Хто в кого копіює»: pairs of channels where one posts the same bet (match, market, side) later than the other (1 min – 2 days),
 *  3+ times: how many, how much later on average, what share of the copier's tips. The «sources» — channels copied, never copying. */
export async function copyEdges() {
  const { rows } = await pool.query<{ copier: string; src: string; n: string; mins: string; total: string; ct: string | null; st: string | null }>(
    `SELECT a.handle AS copier, b.handle AS src, count(DISTINCT a.post_id) AS n, avg(extract(epoch FROM a.posted_at - b.posted_at) / 60) AS mins,
            (SELECT count(*) FROM tg_posts t WHERE t.handle = a.handle AND t.kind = 'bet') AS total, max(ca.title) AS ct, max(cb.title) AS st
       FROM tg_posts a JOIN tg_posts b ON b.match_id = a.match_id AND b.market = a.market AND lower(COALESCE(b.pick, '')) = lower(COALESCE(a.pick, '')) AND b.handle <> a.handle
        AND b.kind = 'bet' AND b.posted_at < a.posted_at - interval '1 minute' AND b.posted_at > a.posted_at - interval '2 days'
       LEFT JOIN tg_channels ca ON ca.handle = a.handle LEFT JOIN tg_channels cb ON cb.handle = b.handle
      WHERE a.kind = 'bet' AND a.match_id NOT LIKE 'tg:express%' GROUP BY a.handle, b.handle HAVING count(DISTINCT a.post_id) >= 3 ORDER BY n DESC`).catch(() => ({ rows: [] as never[] }));
  const edges = rows.map((r) => ({ copier: r.copier, copierTitle: r.ct || r.copier, src: r.src, srcTitle: r.st || r.src, n: Number(r.n), mins: Math.round(Number(r.mins)), share: Number(r.total) ? Math.round((Number(r.n) / Number(r.total)) * 100) : 0 }));
  const copiers = new Set(edges.map((e) => e.copier));
  const sources = [...new Set(edges.map((e) => e.src))].filter((h) => !copiers.has(h)).map((h) => ({ handle: h, title: edges.find((e) => e.src === h)!.srcTitle, for: new Set(edges.filter((e) => e.src === h).map((e) => e.copier)).size }));
  return { edges, sources, copiers: [...copiers].map((h) => ({ handle: h, title: edges.find((e) => e.copier === h)!.copierTitle })) };
}
