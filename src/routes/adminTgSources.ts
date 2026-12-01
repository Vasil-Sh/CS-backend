import { Hono } from 'hono';
import { requireAuth, requireAdmin } from '../middleware/auth';
import { pool } from '../db/client';
import { normalizeTeam } from '../utils/matchUtils';
import { doubtRun, rereadDoubtful, tme, rereadPost, moneyFromOcr, fillSortedMoney, collectArchive, collectChannel, fetchChannelPage, rereadChannel, firstRead, progress, previewChannel, publicHandle, saved, settleTgTips, tgCandidates, tgCycle, tgNextAt } from '../services/tgSources';
import { isNight } from '../services/nightMode';
import { ocrStats } from '../services/tgOcr';
import { aiEnabled, aiQuota, aiStats, batchStats, readersInfo } from '../services/tgAi';
import { accountEnabled, accountMedia, accountStats, inviteHash, joinInvite, mediaLink, mediaSig, privateHandle } from '../services/tgAccount';
import { toUsd } from '../services/fxRates';
import { chaseOf, honestyOf, stakeRiskOf } from '../services/tgHonesty';
import { goldenRun, lastGolden, learnFromFix, runGolden } from '../services/tgLearn';
import { diag, explainTip, feedMatches, sameName, verifyErrors, verifyTips } from '../services/tgVerify';
import type { AiTip } from '../services/tgAi';
import { channelSkills, copyEdges, GOOD_MIN, isGood } from '../services/tgConsensus';
import type { TgCandidate } from '../services/tgPostParser';

/** «Telegram-джерела» in the admin: channels we read, their posts, the queue of posts we did not understand. */
const tg = new Hono();
const DAY = 86_400_000;

function audit(actor: { userId: number; username: string }, action: string, target: string, details: Record<string, unknown>): void {
  void pool.query(`INSERT INTO admin_audit_log(actor_id, actor_name, action, target, details, status) VALUES($1,$2,$3,$4,$5,'success')`,
    [actor.userId, actor.username, action, target, JSON.stringify(details)]).catch(() => {});
}
const kyivDay = (t: number) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Kyiv' }).format(new Date(t));

/** GET /api/admin/tg-sources — channels with their week, totals, invites users added (not readable yet). */
/** The admin is about to sort a post: did its reader get it wrong? (a post the admin already called wrong stays wrong) */
async function markRead(handle: string, postId: number, admin: { kind: 'bet' | 'other'; reason?: string | null; matchId?: string; market?: string; pick?: string | null; odds?: number | null }, who: string): Promise<void> {
  const o = (await pool.query<{ kind: string; reason: string | null; match_id: string | null; market: string | null; pick: string | null; odds: number | null }>(
    'SELECT kind, reason, match_id, market, pick, odds::float AS odds FROM tg_posts WHERE handle = $1 AND post_id = $2', [handle, postId])).rows[0];
  if (!o) return;
  const wrong = admin.kind === 'other' ? o.kind !== 'other'
    : o.kind !== 'bet' || o.match_id !== admin.matchId || o.market !== admin.market || normalizeTeam(o.pick || '') !== normalizeTeam(admin.pick || '')
      || (admin.odds != null && o.odds != null && Math.abs(admin.odds - o.odds) > 0.015);
  await pool.query(`UPDATE tg_posts SET read_wrong = CASE WHEN read_wrong THEN true ELSE $3 END, checked_by = $4, checked_at = now() WHERE handle = $1 AND post_id = $2`, [handle, postId, wrong, who]);
}

/** How right the readers were in the last 7 days: posts read, the ones the admin corrected or found wrong, the ones not read at all. */
const READ_LABEL: Record<string, string> = { slip: 'OCR квитка', caption: 'Підпис і OCR', template: 'Шаблон каналу', rules: 'Правила: не прогноз', ocr: 'OCR і правила', cache: 'Той самий скрін', ai: 'ШІ' };
async function readAccuracy() {
  const { rows } = await pool.query<{ by: string; posts: number; wrong: number; missed: number; checked: number; checked_ok: number }>(
    `SELECT CASE WHEN read_by = 'ai' THEN COALESCE(ai_by, 'ai') ELSE read_by END AS by, count(*)::int AS posts,
            count(*) FILTER (WHERE read_wrong IS TRUE)::int AS wrong,
            count(*) FILTER (WHERE kind = 'unknown' AND fixed_by IS NULL AND read_wrong IS NOT TRUE)::int AS missed,
            count(*) FILTER (WHERE read_wrong IS NOT NULL)::int AS checked, count(*) FILTER (WHERE read_wrong IS FALSE)::int AS checked_ok
       FROM tg_posts WHERE read_by IS NOT NULL AND part_of IS NULL AND posted_at > now() - interval '7 days' GROUP BY 1 ORDER BY 2 DESC`);
  const names = new Map(readersInfo().map((r) => [r.id, r.label] as [string, string]));
  const sum = (k: 'posts' | 'wrong' | 'missed' | 'checked' | 'checked_ok') => rows.reduce((x, r) => x + r[k], 0);
  const pct = (posts: number, bad: number) => (posts ? Math.round(((posts - bad) / posts) * 100) : null);
  return {
    posts: sum('posts'), wrong: sum('wrong'), missed: sum('missed'), checked: sum('checked'), checkedOk: sum('checked_ok'),
    percent: pct(sum('posts'), sum('wrong') + sum('missed')), checkedPercent: pct(sum('checked'), sum('checked') - sum('checked_ok')),
    readers: rows.map((r) => ({ id: r.by, label: names.get(r.by) || READ_LABEL[r.by] || r.by, posts: r.posts, wrong: r.wrong, missed: r.missed, checked: r.checked, percent: pct(r.posts, r.wrong + r.missed) })),
  };
}

tg.get('/admin/tg-sources', requireAuth, requireAdmin, async (c) => {
  const [chs, posts, groups, all, again, money, byDay, skill, copies] = await Promise.all([
    pool.query(`SELECT handle, title, subscribers, game, is_test AS "isTest", paused, added_by AS "addedBy", last_post_at AS "lastPostAt", checked_at AS "checkedAt", error, created_at AS "createdAt", auto_paused AS "autoPaused", fails, profile, invite FROM tg_channels ORDER BY created_at`),
    pool.query<{ handle: string; posted_at: string; kind: string; result: string | null; odds: string | null }>(
      `SELECT handle, posted_at, kind, result, odds FROM tg_posts WHERE posted_at > now() - interval '30 days'`),
    pool.query<{ name: string; link: string; status: string; username: string | null }>(
      `SELECT g.name, g.link, g.moderation_status AS status, u.username FROM telegram_groups g LEFT JOIN users u ON u.id = g.user_id WHERE g.link <> ''`),
    // all time: what the channel posted and how its tips went (a tip = 100 on the odds; repeats are not counted)
    pool.query<{ handle: string; total: string; tips: string; unknown: string; other: string; repeats: string; won: string; lost: string; pending: string; profit: string | null; priced: string; first_at: string | null;
      o_won: string; o_lost: string; o_profit: string | null; o_priced: string; confirmed: string; mismatches: string; ours_only: string; live: string; live_won: string; live_lost: string; deleted: string; edited: string; deleted_lost: string; odds_high: string; w_won: string; w_lost: string; w_profit: string | null; w_priced: string }>(
      `SELECT handle, count(*) FILTER (WHERE part_of IS NULL) AS total, count(*) FILTER (WHERE kind = 'bet') AS tips, count(*) FILTER (WHERE kind = 'unknown') AS unknown,
              count(*) FILTER (WHERE kind = 'other' AND reason IS DISTINCT FROM 'Повтор' AND reason IS DISTINCT FROM 'Результат') AS other, count(*) FILTER (WHERE reason IN ('Повтор', 'Результат')) AS repeats,
              count(*) FILTER (WHERE kind = 'bet' AND result = 'Win') AS won, count(*) FILTER (WHERE kind = 'bet' AND result = 'Loss') AS lost,
              count(*) FILTER (WHERE kind = 'bet' AND result IS NULL) AS pending,
              sum(CASE WHEN kind = 'bet' AND result = 'Win' AND odds IS NOT NULL THEN (odds - 1) * 100 WHEN kind = 'bet' AND result = 'Loss' AND odds IS NOT NULL THEN -100 END) AS profit,
              count(*) FILTER (WHERE kind = 'bet' AND result IS NOT NULL AND odds IS NOT NULL) AS priced, min(posted_at) AS first_at,
              -- our own check: results by our scores, the channel's claims we confirmed / disproved
              count(*) FILTER (WHERE kind = 'bet' AND our_result = 'Win') AS o_won, count(*) FILTER (WHERE kind = 'bet' AND our_result = 'Loss') AS o_lost,
              sum(CASE WHEN kind = 'bet' AND our_result = 'Win' AND odds IS NOT NULL THEN (odds - 1) * 100 WHEN kind = 'bet' AND our_result = 'Loss' AND odds IS NOT NULL THEN -100 END) AS o_profit,
              count(*) FILTER (WHERE kind = 'bet' AND our_result IS NOT NULL AND odds IS NOT NULL) AS o_priced,
              count(*) FILTER (WHERE kind = 'bet' AND settled_by = 'slip' AND our_result IS NOT NULL AND NOT mismatch) AS confirmed,
              count(*) FILTER (WHERE kind = 'bet' AND mismatch) AS mismatches, count(*) FILTER (WHERE kind = 'bet' AND settled_by = 'ours') AS ours_only,
              count(*) FILTER (WHERE kind = 'bet' AND is_live) AS live, count(*) FILTER (WHERE kind = 'bet' AND is_live AND result = 'Win') AS live_won, count(*) FILTER (WHERE kind = 'bet' AND is_live AND result = 'Loss') AS live_lost,
              count(*) FILTER (WHERE deleted_at IS NOT NULL) AS deleted, count(*) FILTER (WHERE edited_at IS NOT NULL) AS edited,
              count(*) FILTER (WHERE kind = 'bet' AND deleted_at IS NOT NULL AND COALESCE(our_result, result) = 'Loss') AS deleted_lost,
              count(*) FILTER (WHERE kind = 'bet' AND odds_high) AS odds_high,
              -- this week (the «канал тижня»)
              count(*) FILTER (WHERE kind = 'bet' AND posted_at > now() - interval '7 days' AND COALESCE(our_result, result) = 'Win') AS w_won,
              count(*) FILTER (WHERE kind = 'bet' AND posted_at > now() - interval '7 days' AND COALESCE(our_result, result) = 'Loss') AS w_lost,
              sum(CASE WHEN kind = 'bet' AND posted_at > now() - interval '7 days' AND odds IS NOT NULL THEN CASE COALESCE(our_result, result) WHEN 'Win' THEN (odds - 1) * 100 WHEN 'Loss' THEN -100 END END) AS w_profit,
              count(*) FILTER (WHERE kind = 'bet' AND posted_at > now() - interval '7 days' AND odds IS NOT NULL AND COALESCE(our_result, result) IN ('Win', 'Loss')) AS w_priced
         FROM tg_posts GROUP BY handle`),
    pool.query<{ handle: string; n: string }>(`SELECT handle, count(*) AS n FROM tg_posts WHERE photos IS NULL GROUP BY handle`),
    // real money from the slips (the slip's currency): won → paid − staked, lost → −staked
    pool.query<{ handle: string; currency: string; profit: string; staked: string; n: string; won: string | null; lost: string | null; wins: string; losses: string; open: string | null; open_n: string; won_stake: string | null; big: string | null; w_profit: string | null; w_staked: string | null; w_n: string }>(
      `SELECT handle, currency, sum(CASE WHEN result = 'Win' THEN COALESCE(payout - stake, stake * (odds - 1)) WHEN result = 'Loss' THEN -stake ELSE 0 END) AS profit,
              sum(stake) FILTER (WHERE result IN ('Win', 'Loss')) AS staked, count(*) FILTER (WHERE result IN ('Win', 'Loss')) AS n,
              sum(COALESCE(payout - stake, stake * (odds - 1))) FILTER (WHERE result = 'Win') AS won, sum(stake) FILTER (WHERE result = 'Loss') AS lost,
              count(*) FILTER (WHERE result = 'Win') AS wins, count(*) FILTER (WHERE result = 'Loss') AS losses,
              sum(stake) FILTER (WHERE result IS NULL) AS open, count(*) FILTER (WHERE result IS NULL) AS open_n,
              -- «вінрейт у грошах»: the stakes that won, of all the stakes settled; the biggest stake
              sum(stake) FILTER (WHERE result = 'Win') AS won_stake, max(stake) FILTER (WHERE result IN ('Win', 'Loss')) AS big,
              -- the last 7 days (the channel of the week by money)
              sum(CASE WHEN result = 'Win' THEN COALESCE(payout - stake, stake * (odds - 1)) WHEN result = 'Loss' THEN -stake ELSE 0 END) FILTER (WHERE posted_at > now() - interval '7 days') AS w_profit,
              sum(stake) FILTER (WHERE result IN ('Win', 'Loss') AND posted_at > now() - interval '7 days') AS w_staked,
              count(*) FILTER (WHERE result IN ('Win', 'Loss') AND posted_at > now() - interval '7 days') AS w_n
         FROM tg_posts WHERE kind = 'bet' AND stake IS NOT NULL AND currency IS NOT NULL GROUP BY handle, currency`),
    // 7 days by kind, for the day sheet
    pool.query<{ handle: string; day: string; kind: string; reason: string | null; n: string }>(
      `SELECT handle, to_char(posted_at AT TIME ZONE 'Europe/Kyiv', 'YYYY-MM-DD') AS day, kind, reason, count(*) AS n FROM tg_posts
        WHERE posted_at > now() - interval '8 days' GROUP BY 1, 2, 3, 4`),
    // skill: CLV (the tip's odds against the closing odds of the match), and payoff by kind of bet
    pool.query<{ handle: string; grp: string; n: string; priced: string; profit: string | null; clv_n: string; clv: string | null; clv_better: string; odds_n: string; odds_sum: string | null }>(
      `SELECT handle, CASE WHEN market = 'Match Winner' THEN 'match' WHEN market ~ '^Map \\d Winner' THEN 'map' WHEN market ~ 'Handicap' THEN 'hcp' WHEN market ~ 'Total' THEN 'total' ELSE 'other' END AS grp,
              count(*) FILTER (WHERE COALESCE(our_result, result) IN ('Win', 'Loss')) AS n,
              count(*) FILTER (WHERE odds IS NOT NULL AND COALESCE(our_result, result) IN ('Win', 'Loss')) AS priced,
              sum(CASE WHEN odds IS NOT NULL THEN CASE COALESCE(our_result, result) WHEN 'Win' THEN (odds - 1) * 100 WHEN 'Loss' THEN -100 END END) AS profit,
              count(*) FILTER (WHERE closing_odds > 1 AND odds > 1) AS clv_n, avg(odds / closing_odds - 1) FILTER (WHERE closing_odds > 1 AND odds > 1) AS clv,
              count(*) FILTER (WHERE closing_odds > 1 AND odds > closing_odds) AS clv_better,
              count(*) FILTER (WHERE odds > 1 AND part_of IS NULL) AS odds_n, sum(odds) FILTER (WHERE odds > 1 AND part_of IS NULL) AS odds_sum
         FROM tg_posts WHERE kind = 'bet' GROUP BY 1, 2`),
    // copies: a tip another channel posted earlier (same match, bet and side, within 2 days)
    pool.query<{ handle: string; src: string; n: string }>(
      `SELECT a.handle, b.handle AS src, count(DISTINCT a.post_id) AS n FROM tg_posts a JOIN tg_posts b
          ON b.match_id = a.match_id AND b.market = a.market AND lower(COALESCE(b.pick, '')) = lower(COALESCE(a.pick, '')) AND b.handle <> a.handle
         AND b.kind = 'bet' AND b.posted_at < a.posted_at - interval '1 minute' AND b.posted_at > a.posted_at - interval '2 days'
       WHERE a.kind = 'bet' AND a.match_id NOT LIKE 'tg:express%' GROUP BY 1, 2`),
  ]);
  const GRP: Record<string, string> = { match: 'на матч', map: 'на карту', hcp: 'на фору', total: 'на тотал' };
  const skillOf = (h: string) => {
    const rs = skill.rows.filter((r) => r.handle === h);
    const clvN = rs.reduce((x, r) => x + Number(r.clv_n), 0), clvSum = rs.reduce((x, r) => x + Number(r.clv || 0) * Number(r.clv_n), 0);
    const kinds = rs.filter((r) => GRP[r.grp] && Number(r.priced) >= 3).map((r) => ({ kind: GRP[r.grp], n: Number(r.priced), roi: Math.round(Number(r.profit || 0) / Number(r.priced)) })).sort((a, b) => b.roi - a.roi);
    const cp = copies.rows.filter((r) => r.handle === h).sort((a, b) => Number(b.n) - Number(a.n))[0];
    const better = rs.reduce((x, r) => x + Number(r.clv_better || 0), 0), oN = rs.reduce((x, r) => x + Number(r.odds_n || 0), 0), oSum = rs.reduce((x, r) => x + Number(r.odds_sum || 0), 0);
    return { clv: clvN ? { avg: Math.round((clvSum / clvN) * 1000) / 10, n: clvN, better: Math.round((better / clvN) * 100) } : null, avgOdds: oN ? Math.round((oSum / oN) * 100) / 100 : null, best: kinds[0] ?? null, worst: kinds.length > 1 ? kinds[kinds.length - 1] : null, copies: cp && Number(cp.n) >= 3 ? { from: cp.src, n: Number(cp.n) } : null };
  };
  // whether the channel's tips go into the predictor's chance (20+ settled, ROI > 0) — and why not; a weak one (−20 % on 50+, CLV < 0) is cut out on its own
  const skills = await channelSkills();
  const predictorOf = (h: string) => {
    const k = skills.get(h);
    if (isGood(k)) return { on: true, why: null };
    if (!k || k.n < GOOD_MIN) return { on: false, why: `мало прогнозів (${k?.n ?? 0} з ${GOOD_MIN})` };
    if (k.n >= 50 && (k.roi ?? 0) < -20 && (k.clv ?? 0) < 0) return { on: false, weak: true, why: `ROI ${k.roi}% на ${k.n} прогнозах і CLV ${k.clv}% — вимкнено з шансу` };
    return { on: false, why: `ROI ${k.roi ?? 0}% — потрібен плюс` };
  };
  const agg = new Map(all.rows.map((r) => [r.handle, r]));
  const rereading = new Map(again.rows.map((r) => [r.handle, Number(r.n)]));
  const r2 = (x: string | null) => Math.round(Number(x || 0) * 100) / 100;
  const moneyOf = (h: string) => money.rows.filter((r) => r.handle === h && (Number(r.n) > 0 || Number(r.open_n) > 0))
    .map((r) => ({ currency: r.currency, profit: r2(r.profit), staked: r2(r.staked), bets: Number(r.n), won: r2(r.won), lost: r2(r.lost), wins: Number(r.wins), losses: Number(r.losses), open: r2(r.open), openBets: Number(r.open_n),
      profitUsd: toUsd(r2(r.profit), r.currency), stakedUsd: toUsd(r2(r.staked), r.currency),
      // payoff of the money: profit on what was staked — big stakes weigh more than small ones
      roi: Number(r.staked) > 0 ? Math.round((Number(r.profit) / Number(r.staked)) * 100) : null,
      // «вінрейт у грошах»: what share of the money staked won — a big lost stake pulls it down, the count of wins does not
      moneyWinrate: Number(r.staked) > 0 ? Math.round((Number(r.won_stake || 0) / Number(r.staked)) * 100) : null, biggest: r2(r.big),
      week: { profit: r2(r.w_profit), staked: r2(r.w_staked), n: Number(r.w_n), profitUsd: toUsd(r2(r.w_profit), r.currency), stakedUsd: toUsd(r2(r.w_staked), r.currency) } }))
    .sort((a, b) => Math.abs(b.profit) - Math.abs(a.profit));
  // the money's ROI over the last 7 days, all currencies in dollars — with 3+ settled slips, else null
  const weekMoneyRoi = (h: string) => {
    const ms = moneyOf(h), nW = ms.reduce((x, m) => x + m.week.n, 0), st = ms.reduce((x, m) => x + (m.week.stakedUsd ?? 0), 0);
    return nW >= 3 && st > 0 ? Math.round((ms.reduce((x, m) => x + (m.week.profitUsd ?? 0), 0) / st) * 100) : null;
  };
  const dayOf = (h: string, d: string) => {
    const rs = byDay.rows.filter((r) => r.handle === h && r.day === d), cnt = (f: (r: typeof rs[number]) => boolean) => rs.filter(f).reduce((x, r) => x + Number(r.n), 0);
    return { tips: cnt((r) => r.kind === 'bet'), unknown: cnt((r) => r.kind === 'unknown'), info: cnt((r) => r.kind === 'other' && r.reason !== 'Повтор' && r.reason !== 'Результат'), repeats: cnt((r) => r.kind === 'other' && (r.reason === 'Повтор' || r.reason === 'Результат')) };
  };
  const now = Date.now(), days = Array.from({ length: 7 }, (_, i) => kyivDay(now - (6 - i) * DAY));
  const who = new Map<string, Set<string>>(), blocked = new Set<string>();
  const invites: { name: string; link: string; who: string[] }[] = [];
  for (const g of groups.rows) {
    const h = publicHandle(g.link);
    if (!h) { if (/t\.me\/(\+|joinchat)/i.test(g.link) && g.status !== 'rejected') { const x = invites.find((i) => i.link === g.link); if (x) { if (g.username) x.who.push(`@${g.username}`); } else invites.push({ name: g.name, link: g.link, who: g.username ? [`@${g.username}`] : [] }); } continue; }
    if (g.status === 'rejected') blocked.add(h);
    if (g.username) (who.get(h) || who.set(h, new Set()).get(h)!).add(`@${g.username}`);
  }
  const channels = chs.rows.map((ch: any) => {
    const ps = posts.rows.filter((p) => p.handle === ch.handle);
    const wk = ps.filter((p) => now - Date.parse(p.posted_at) < 7 * DAY);
    const tips = wk.filter((p) => p.kind === 'bet').length, unk = wk.filter((p) => p.kind === 'unknown').length;
    const settled = ps.filter((p) => p.kind === 'bet' && p.result);
    const wins = settled.filter((p) => p.result === 'Win').length;
    const priced = settled.filter((p) => p.odds != null);
    const profit = priced.reduce((a, p) => a + (p.result === 'Win' ? Number(p.odds) - 1 : -1), 0);
    const users = [...(who.get(ch.handle) || [])];
    const a = agg.get(ch.handle), n = (x?: string | null) => Number(x || 0);
    const tipsAll = n(a?.tips), unkAll = n(a?.unknown), wonAll = n(a?.won), lostAll = n(a?.lost), pricedAll = n(a?.priced), profitAll = Math.round(n(a?.profit));
    return {
      ...ch, status: blocked.has(ch.handle) ? 'block' : ch.paused ? 'stop' : ch.error ? 'err' : 'run',
      posts7d: wk.length, tips7d: tips, unknown7d: unk, recognized: tips + unk ? Math.round((tips / (tips + unk)) * 100) : null,
      settled: settled.length, wins, winrate: settled.length ? Math.round((wins / settled.length) * 100) : null,
      roi: priced.length ? Math.round((profit / priced.length) * 100) : null, pending: ps.filter((p) => p.kind === 'bet' && !p.result).length,
      users, skill: skillOf(ch.handle), predictor: predictorOf(ch.handle), currency: ((ch as { profile?: { currency?: string } }).profile?.currency) || null, bookmakers: Object.entries(((ch as { profile?: { bookmakers?: Record<string, number> } }).profile?.bookmakers) || {}).sort((x, y) => y[1] - x[1]).slice(0, 4).map(([k]) => k), rereading: rereading.get(ch.handle) || 0, money: moneyOf(ch.handle), daysDetail: days.map((d) => dayOf(ch.handle, d)), progress: progress.get(ch.handle) || null,
      all: { posts: n(a?.total), tips: tipsAll, unknown: unkAll, other: n(a?.other), repeats: n(a?.repeats), won: wonAll, lost: lostAll, pending: n(a?.pending),
        recognized: tipsAll + unkAll ? Math.round((tipsAll / (tipsAll + unkAll)) * 100) : null, winrate: wonAll + lostAll ? Math.round((wonAll / (wonAll + lostAll)) * 100) : null,
        profit: pricedAll ? profitAll : null, roi: pricedAll ? Math.round(profitAll / pricedAll) : null, firstAt: a?.first_at ?? null,
        // our check: ROI by our scores, how honest the channel's results are (confirmed / (confirmed + disproved))
        ours: { won: n(a?.o_won), lost: n(a?.o_lost), roi: n(a?.o_priced) ? Math.round(n(a?.o_profit) / n(a?.o_priced)) : null, onlyOurs: n(a?.ours_only) },
        // honesty: of the settled tips, those not suspect (a disproved claim, a deleted loss, a tip posted live that won — half)
        confirmed: n(a?.confirmed), mismatches: n(a?.mismatches), honesty: honestyOf({ settled: wonAll + lostAll, mismatches: n(a?.mismatches), deletedLost: n(a?.deleted_lost), liveWon: n(a?.live_won) }),
        live: n(a?.live), liveWon: n(a?.live_won), liveLost: n(a?.live_lost), deleted: n(a?.deleted), edited: n(a?.edited), deletedLost: n(a?.deleted_lost), oddsHigh: n(a?.odds_high),
        week: { won: n(a?.w_won), lost: n(a?.w_lost), roi: n(a?.w_priced) ? Math.round(n(a?.w_profit) / n(a?.w_priced)) : null, moneyRoi: weekMoneyRoi(ch.handle) } },
      days: days.map((d) => wk.filter((p) => kyivDay(Date.parse(p.posted_at)) === d).length),
      // a high winrate while the money (all currencies, in $) is in the red: big stakes lost
      moneyWarn: (() => { const ms = moneyOf(ch.handle), usd = ms.reduce((x, m) => x + (m.profitUsd ?? 0), 0), wr = wonAll + lostAll ? Math.round((wonAll / (wonAll + lostAll)) * 100) : null;
        const m = ms[0]; return wr != null && wr >= 55 && ms.some((x) => x.bets > 0) && usd < 0 ? { winrate: wr, profitUsd: Math.round(usd), currency: m?.currency, profit: m?.profit, biggest: m?.biggest, moneyWinrate: m?.moneyWinrate } : null; })(),
    };
  });
  const p24 = posts.rows.filter((p) => now - Date.parse(p.posted_at) < DAY);
  const wk = posts.rows.filter((p) => now - Date.parse(p.posted_at) < 7 * DAY);
  const tips7 = wk.filter((p) => p.kind === 'bet').length, unk7 = wk.filter((p) => p.kind === 'unknown').length;
  const settled = posts.rows.filter((p) => p.kind === 'bet' && p.result);
  return c.json({
    channels, invites, days,
    totals: { channels: channels.length, running: channels.filter((x) => x.status === 'run').length, posts24h: p24.length, tips24h: p24.filter((p) => p.kind === 'bet').length,
      recognized: tips7 + unk7 ? Math.round((tips7 / (tips7 + unk7)) * 100) : null, unknown7d: unk7, queue: all.rows.reduce((x, r) => x + Number(r.unknown || 0), 0), settled30d: settled.length,
      winrate30d: settled.length ? Math.round((settled.filter((p) => p.result === 'Win').length / settled.length) * 100) : null, pending: posts.rows.filter((p) => p.kind === 'bet' && !p.result).length },
    // the channel of the week: the best ROI (ours where we checked) of the last 7 days, at least 3 settled tips
    // with 3+ settled slips this week, the money decides (a big lost stake is not hidden by many small wins)
    best: (() => { const c = channels.filter((x: any) => x.all.week.won + x.all.week.lost >= 3 && (x.all.week.moneyRoi != null || x.all.week.roi != null)).sort((x: any, y: any) => (y.all.week.moneyRoi ?? y.all.week.roi) - (x.all.week.moneyRoi ?? x.all.week.roi))[0]; return c ? { handle: c.handle, title: c.title, roi: c.all.week.roi, moneyRoi: c.all.week.moneyRoi, won: c.all.week.won, lost: c.all.week.lost } : null; })(),
    alerts: { unknown: all.rows.reduce((x, r) => x + Number(r.unknown || 0), 0), mismatches: all.rows.reduce((x, r) => x + Number(r.mismatches || 0), 0) },
    accuracy: await readAccuracy().catch(() => null),
    doubts: { ...doubtRun, open: Number((await pool.query<{ n: string }>(`SELECT count(*) AS n FROM tg_posts WHERE doubt IS NOT NULL AND fixed_by IS NULL`)).rows[0]?.n || 0) },
    tme: { limitedUntil: tme.limitedUntil > Date.now() ? new Date(tme.limitedUntil).toISOString() : null, limitedCount: tme.limitedCount, lastStatus: tme.lastStatus || null },
    account: { enabled: accountEnabled(), connectedAt: accountStats.connectedAt, error: accountStats.lastError },
    reader: { ai: aiEnabled(), model: aiStats.model || null, quota: aiQuota(), readers: readersInfo(), saved: { ...saved, batch: Math.max(0, batchStats.posts - batchStats.requests) }, golden: { ...(await lastGolden()), running: goldenRun.running, done: goldenRun.done, total: goldenRun.total }, aiCalls: aiStats.calls, aiFailed: aiStats.failed, aiError: aiStats.lastError,
      ocrImages: ocrStats.images, ocrFailed: ocrStats.failed, ocrAvgMs: ocrStats.images ? Math.round(ocrStats.ms / ocrStats.images) : null, ocrError: ocrStats.lastError },
    night: isNight(), nextAt: tgNextAt.at ? new Date(tgNextAt.at).toISOString() : null,
  });
});

const postCols = `handle, post_id AS "postId", posted_at AS "postedAt", text, kind, reason, game, match_id AS "matchId", team1, team2, market, pick, odds::float AS odds, result, score, fixed_by AS "fixedBy", COALESCE(photos, '{}') AS photos, ocr, slip, stake::float AS stake, currency, payout::float AS payout, our_odds::float AS "ourOdds", odds_high AS "oddsHigh", claim, our_result AS "ourResult", settled_by AS "settledBy", mismatch, is_live AS "isLive", deleted_at AS "deletedAt", edited_at AS "editedAt", legs, read_by AS "readBy", part_of AS "partOf", reply_to AS "replyTo", doubt, bookmaker, slip_id AS "slipId", live_score AS "liveScore"`;
/** A tip on a match of our feed that is on now / ahead: its live state and score. */
/** Screenshots of private channels («tgacc://…») as signed links to /api/tg-media (the admin's browser opens them). */
const media = (c: { req: { url: string; header: (k: string) => string | undefined } }) => {
  const u = new URL(c.req.url), proto = c.req.header('x-forwarded-proto') || u.protocol.replace(':', ''), origin = `${proto}://${c.req.header('x-forwarded-host') || u.host}`;
  return <T extends { photos?: string[] }>(r: T): T => (r.photos?.some((x) => x.startsWith('tgacc://')) ? { ...r, photos: r.photos.map((x) => mediaLink(x, origin)) } : r);
};

/** GET /api/tg-media/:id/:msg?s= — a private channel's screenshot (the link is signed, no login: an <img> can't send the token). */
tg.get('/tg-media/:id/:msg', async (c) => {
  const id = c.req.param('id') || '', msg = c.req.param('msg') || '';
  if (!/^\d+$/.test(id) || !/^\d+$/.test(msg) || c.req.query('s') !== mediaSig(id, msg)) return c.json({ error: 'Not found' }, 404);
  const buf = await accountMedia(`tgacc://${id}/${msg}`);
  if (!buf) return c.json({ error: 'Not found' }, 404);
  return new Response(new Uint8Array(buf), { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=86400' } });
});

function withLive<T extends { matchId?: string | null; kind?: string }>(rows: T[]): (T & { live?: { status: string; score1: number | null; score2: number | null; start: string } })[] {
  const feed = feedMatches();
  return rows.map((r) => { const m = r.kind === 'bet' && r.matchId ? feed.find((x) => x.id === r.matchId) : undefined; return m ? { ...r, live: { status: m.status, score1: m.score1, score2: m.score2, start: m.start } } : r; });
}

/** GET /api/admin/tg-sources/candidates — channels our channels point to (links, @mentions), most mentioned first: candidates to add. */
tg.get('/admin/tg-sources/candidates', requireAuth, requireAdmin, async (c) => {
  const { rows } = await pool.query(`SELECT handle, seen_in AS "seenIn", mentions, last_at AS "lastAt" FROM tg_candidates t
      WHERE NOT dismissed AND NOT EXISTS (SELECT 1 FROM tg_channels c WHERE c.handle = t.handle) ORDER BY mentions DESC, last_at DESC LIMIT 20`);
  return c.json({ candidates: rows });
});
/** DELETE /api/admin/tg-sources/candidates/:handle — not interesting: hidden from the list. */
tg.delete('/admin/tg-sources/candidates/:handle', requireAuth, requireAdmin, async (c) => {
  await pool.query('UPDATE tg_candidates SET dismissed = true WHERE handle = $1', [c.req.param('handle')]);
  return c.json({ ok: true });
});

/** GET /api/admin/tg-sources/:handle/slips — every post with money on a slip: what it shows and whether it is in «Гроші каналу» (a tip, once). */
tg.get('/admin/tg-sources/:handle/slips', requireAuth, requireAdmin, async (c) => {
  await moneyFromOcr().catch(() => 0); // the money and odds from saved OCR text, right now — not only on the next pass
  const { rows } = await pool.query<{ postId: number; postedAt: string; kind: string; reason: string | null; result: string | null; slip: string | null; stake: string; currency: string | null; payout: string | null; odds: string | null; team1: string | null; team2: string | null; pick: string | null; market: string | null; readBy: string | null }>(
    `SELECT post_id AS "postId", posted_at AS "postedAt", kind, reason, result, slip, stake, currency, payout, odds, team1, team2, pick, market, read_by AS "readBy"
       FROM tg_posts WHERE handle = $1 AND stake IS NOT NULL ORDER BY posted_at DESC LIMIT 200`, [c.req.param('handle')]);
  // the tips the channel gave without a sum: listed too («без суми»), counted in the winrate, not in the money
  const plain = (await pool.query<{ postId: number; postedAt: string; result: string | null; odds: string | null; team1: string | null; team2: string | null; pick: string | null; market: string | null }>(
    `SELECT post_id AS "postId", posted_at AS "postedAt", COALESCE(result, our_result) AS result, odds, team1, team2, pick, market
       FROM tg_posts WHERE handle = $1 AND kind = 'bet' AND stake IS NULL AND part_of IS NULL ORDER BY posted_at DESC LIMIT 200`, [c.req.param('handle')])).rows
    .map((r) => ({ ...r, kind: 'bet', reason: null, slip: null, stake: null, currency: null, payout: null, odds: r.odds != null ? Number(r.odds) : null, readBy: null, counted: false, profit: null, why: null, noStake: true }));
  const withSum = rows.map((r) => {
    const stake = Number(r.stake), payout = r.payout != null ? Number(r.payout) : null, odds = r.odds != null ? Number(r.odds) : null;
    const counted = r.kind === 'bet' && !!r.currency;
    const profit = !counted ? null : r.result === 'Win' ? Math.round(((payout ?? stake * (odds ?? 1)) - stake) * 100) / 100 : r.result === 'Loss' ? -stake : r.result === 'Void' ? 0 : null;
    const why = counted ? null : !r.currency ? 'не прочитано валюту' : r.reason === 'Результат' ? 'квиток з результатом — гроші на першому пості' : r.reason === 'Повтор' ? 'повтор — рахуємо раз' : r.reason === 'Повернення' ? 'ставку повернули — без прибутку' : r.kind === 'unknown' ? 'пост не розпізнано' : 'пост не прогноз';
    return { ...r, stake, payout, odds, counted, profit, why };
  });
  return c.json({ slips: [...withSum, ...plain].sort((a, b) => Date.parse(String(b.postedAt)) - Date.parse(String(a.postedAt))) });
});

/** GET /api/admin/tg-sources/:handle/posts — the channel's newest posts with what we made of them. */
tg.get('/admin/tg-sources/:handle/posts', requireAuth, requireAdmin, async (c) => {
  // ?filter=tips|pending|slips|unknown and ?before=<posted_at> for «Показати ще»
  // + the search and the filter: ?q= (text, teams, pick), ?result=Win|Loss|open|Void, ?book=, ?stake=with|without|big, ?game=cs2|dota2
  const f = c.req.query('filter'), before = c.req.query('before') || null, limit = 30;
  const { where, args } = postFilter(c.req.query(), 3);
  const cond = (f === 'tips' ? `AND kind = 'bet'` : f === 'pending' ? `AND kind = 'bet' AND result IS NULL` : f === 'slips' ? `AND stake IS NOT NULL` : f === 'unknown' ? `AND kind = 'unknown'` : '') + where;
  const { rows } = await pool.query(`SELECT ${postCols} FROM tg_posts p WHERE handle = $1 ${cond} AND ($2::timestamptz IS NULL OR posted_at < $2::timestamptz) ORDER BY posted_at DESC LIMIT ${limit + 1}`, [c.req.param('handle'), before, ...args]);
  return c.json({ posts: withLive(rows.slice(0, limit).map(media(c))), more: rows.length > limit });
});

/** The posts' search and filter as SQL (numbered from $first): text, result, bookmaker, the stake, the game. */
function postFilter(qs: Record<string, string>, first: number): { where: string; args: unknown[] } {
  const args: unknown[] = [], w: string[] = [];
  const arg = (v: unknown) => { args.push(v); return `$${first + args.length - 1}`; };
  const q = (qs.q || '').trim().slice(0, 60);
  if (q) { const a = arg(`%${q.toLowerCase()}%`); w.push(`(lower(coalesce(text, '')) LIKE ${a} OR lower(coalesce(team1, '')) LIKE ${a} OR lower(coalesce(team2, '')) LIKE ${a} OR lower(coalesce(pick, '')) LIKE ${a})`); }
  const r = qs.result;
  if (r === 'Win' || r === 'Loss' || r === 'Void') w.push(`kind = 'bet' AND COALESCE(our_result, result) = ${arg(r)}`);
  else if (r === 'open') w.push(`kind = 'bet' AND COALESCE(our_result, result) IS NULL`);
  if (qs.book) w.push(`lower(coalesce(bookmaker, '')) = ${arg(qs.book.toLowerCase().slice(0, 30))}`);
  if (qs.stake === 'with') w.push('stake IS NOT NULL');
  else if (qs.stake === 'without') w.push(`kind = 'bet' AND stake IS NULL`);
  else if (qs.stake === 'big') w.push(`stake >= 5 * (SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY o.stake) FROM tg_posts o WHERE o.handle = p.handle AND o.currency = p.currency AND o.stake > 0)`);
  if (qs.game === 'cs2' || qs.game === 'dota2') w.push(`game = ${arg(qs.game)}`);
  return { where: w.map((x) => ` AND ${x}`).join(''), args };
}

/** GET /api/admin/tg-sources/:handle/export.csv — the channel's posts (the same search and filter) as a CSV table for Excel / Google Sheets. */
tg.get('/admin/tg-sources/:handle/export.csv', requireAuth, requireAdmin, async (c) => {
  const handle = c.req.param('handle') || '';
  const { where, args } = postFilter(c.req.query(), 2);
  const { rows } = await pool.query<Record<string, unknown>>(
    `SELECT post_id, posted_at, kind, reason, game, team1, team2, market, pick, odds, result, our_result, score, stake, currency, payout, bookmaker, slip_id, is_live, live_score, deleted_at, text
       FROM tg_posts p WHERE handle = $1 ${where} ORDER BY posted_at DESC LIMIT 5000`, [handle, ...args]);
  const head = ['№', 'Час', 'Тип', 'Причина', 'Гра', 'Команда 1', 'Команда 2', 'Ставка', 'На кого', 'Кф', 'Результат каналу', 'Наш результат', 'Рахунок', 'Сума', 'Валюта', 'Виплата', 'Букмекер', 'ID ставки', 'Наживо', 'Рахунок на момент поста', 'Видалено', 'Текст'];
  const cell = (v: unknown) => { const t = v == null ? '' : v instanceof Date ? v.toISOString() : String(v); return /[",;\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
  const csv = '\ufeff' + [head.join(';'), ...rows.map((r) => Object.values(r).map(cell).join(';'))].join('\r\n');
  audit(c.get('user'), 'GET', `/admin/tg-sources/${handle}/export.csv`, { n: rows.length });
  return new Response(csv, { headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="tg-${handle}.csv"` } });
});

/** One tap in the queue: the fix the admin's «Розібрати» would send (match, market, side, line, odds), from a reader's answer on a match. */
type Fix = { kind: 'bet'; matchId: string; market: string; side?: 1 | 2; line?: number; over?: boolean; map?: number; odds?: number | null };
export function fixOf(ai: AiTip | null | undefined, m: { id: string; team1: string; team2: string }): Fix | null {
  if (!ai?.isTip) return null;
  const side = sameName(ai.pick, m.team1) ? 1 : sameName(ai.pick, m.team2) ? 2 : 0;
  const odds = ai.odds != null && ai.odds > 1 ? ai.odds : null, map = ai.map ? Math.min(5, Math.max(1, ai.map)) : undefined;
  switch (ai.market) {
    case 'match_winner': return side ? { kind: 'bet', matchId: m.id, market: 'Match Winner', side, odds } : null;
    case 'map_winner': return side && map ? { kind: 'bet', matchId: m.id, market: 'Map', side, map, odds } : null;
    case 'handicap': return side && ai.line != null ? { kind: 'bet', matchId: m.id, market: 'Handicap', side, line: ai.line, odds } : null;
    case 'total_maps': return ai.line != null ? { kind: 'bet', matchId: m.id, market: 'Total', line: ai.line, over: ai.over !== false, odds } : null;
    case 'map_handicap': return side && map && ai.line != null ? { kind: 'bet', matchId: m.id, market: 'MapHandicap', side, map, line: ai.line, odds } : null;
    case 'map_total': return map && ai.line != null ? { kind: 'bet', matchId: m.id, market: 'MapTotal', map, line: ai.line, over: ai.over !== false, odds } : null;
    default: return null;
  }
}
const MK: Record<string, string> = { match_winner: 'Перемога', map_winner: 'Карта', handicap: 'Фора', total_maps: 'Тотал карт', map_handicap: 'Фора раундів', map_total: 'Тотал раундів' };
const showAi = (a: AiTip) => `${MK[a.market || ''] || 'Ставка'}${a.map ? ` ${a.map}` : ''}${a.line != null ? ` ${a.line > 0 && a.market !== 'total_maps' && a.market !== 'map_total' ? '+' : ''}${a.line}` : ''}${a.pick ? ` · ${a.pick}` : ''}${a.odds ? ` @${a.odds}` : ''}`;

/** GET /api/admin/tg-posts/unrecognized — posts that look like tips but were not understood (not sorted yet, newest 100).
 *  Each gets what to pick in one tap: the matches of the team it names around the post, or the two readers' readings. */
tg.get('/admin/tg-posts/unrecognized', requireAuth, requireAdmin, async (c) => {
  // the post columns in a subquery, the channel's title joined outside — no column name clashes («game», «handle»)
  const { rows } = await pool.query<Record<string, unknown> & { postedAt: string; matchId: string | null; team1: string | null; team2: string | null; kind: string; reason: string | null; ai_raw: AiTip | null; ai_alt: (AiTip & { by?: string; firstBy?: string }) | null }>(
    `SELECT x.*, ch.title FROM (SELECT ${postCols}, ai_raw, ai_alt FROM tg_posts WHERE (kind = 'unknown' AND fixed_by IS NULL) OR (kind = 'bet' AND mismatch) OR (kind = 'bet' AND doubt IS NOT NULL AND fixed_by IS NULL)) x
       LEFT JOIN tg_channels ch ON ch.handle = x.handle ORDER BY x.mismatch DESC, x."postedAt" DESC LIMIT 100`);
  let cands: TgCandidate[] | null = null;
  const feed = new Map(feedMatches().map((m) => [m.id, m]));
  const out: ({ photos?: string[] } & Record<string, unknown>)[] = [];
  for (const r of rows) {
    const { ai_raw: ai, ai_alt: alt, ...post } = r;
    const suggest: { label: string; sub: string; fix: Fix; dim?: boolean }[] = [];
    const at = new Date(r.postedAt).getTime();
    // a match not found: our matches of the team(s) it names around the post (one over before the post — dimmed)
    if (r.kind === 'unknown' && ai?.isTip && (!r.matchId || /^Матч не знайдено/.test(r.reason || ''))) {
      cands ??= await tgCandidates(new Date(Date.now() - 30 * DAY).toISOString());
      const named = [ai.team1, ai.team2, ai.pick].filter((x): x is string => !!x && x.length >= 2);
      const near = cands.filter((m) => named.some((n) => sameName(n, m.team1) || sameName(n, m.team2)) && Math.abs(Date.parse(m.start) - at) < 20 * 3_600_000)
        .sort((a, b) => Math.abs(Date.parse(a.start) - at) - Math.abs(Date.parse(b.start) - at)).slice(0, 3);
      for (const m of near) {
        const fix = fixOf(ai, m) ?? (fixOf({ ...ai, pick: named.find((n) => sameName(n, m.team1) || sameName(n, m.team2)) }, m));
        if (!fix) continue;
        const f = feed.get(m.id), st = Date.parse(m.start), over = (f?.status === 'finished' || m.done) && st < at - 2.5 * 3_600_000;
        const when = new Date(st).toLocaleString('uk-UA', { timeZone: 'Europe/Kyiv', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
        suggest.push({ label: `${m.team1} — ${m.team2}`, sub: `${when}${over ? ` · вже закінчився${f?.score1 != null ? ` ${f.score1}:${f.score2}` : ''}` : f?.status === 'live' ? ' · йде' : ''} · ${showAi(ai)}`, fix, ...(over ? { dim: true } : {}) });
      }
    }
    // two readers read it differently: both readings on the post's match
    if (alt && ai?.isTip && r.matchId && r.team1 && r.team2 && !r.matchId.startsWith('tg:express')) {
      const m = { id: r.matchId, team1: r.team1, team2: r.team2 };
      for (const [a, by] of [[ai, alt.firstBy || 'Перший читач'], [alt, alt.by || 'Другий читач']] as const) {
        const fix = fixOf(a as AiTip, m);
        if (fix && !suggest.some((x) => JSON.stringify(x.fix) === JSON.stringify(fix))) suggest.push({ label: showAi(a as AiTip), sub: String(by), fix });
      }
    }
    out.push({ ...post, ...(suggest.length ? { suggest } : {}) } as { photos?: string[] } & Record<string, unknown>);
  }
  return c.json({ posts: out.map(media(c)) });
});

/** GET /api/admin/tg-posts/matches?q= — matches a post can be tied to: today, tomorrow, live (feed) and the last 30 days. */
tg.get('/admin/tg-posts/matches', requireAuth, requireAdmin, async (c) => {
  const q = (c.req.query('q') || '').trim().toLowerCase();
  const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const all = await tgCandidates(since);
  const feed = new Map(feedMatches().map((m) => [m.id, m]));
  const list = all.filter((m) => !q || `${m.team1} ${m.team2} ${(m.aliases1 || []).join(' ')} ${(m.aliases2 || []).join(' ')}`.toLowerCase().includes(q))
    .sort((a, b) => Math.abs(Date.parse(a.start) - Date.now()) - Math.abs(Date.parse(b.start) - Date.now())).slice(0, 20)
    .map(({ id, game, team1, team2, start }) => ({ id, game, team1, team2, start, status: (feed.get(id)?.status !== 'stale' && feed.get(id)?.status) || (Date.parse(start) < Date.now() - 6 * 3_600_000 ? 'finished' : 'upcoming') }));
  return c.json({ matches: list });
});

/** POST /api/admin/tg-posts/:handle/:postId — the admin's decision: «Не прогноз» or the tip (match, market, pick, odds); «remember» adds a channel rule. */
/** GET /api/admin/tg-posts/sample — 10 random posts of the last 7 days nobody checked yet: «Перевірити 10 постів». */
tg.get('/admin/tg-posts/sample', requireAuth, requireAdmin, async (c) => {
  const { rows } = await pool.query(
    `SELECT x.*, ch.title FROM (SELECT ${postCols} FROM tg_posts WHERE read_by IS NOT NULL AND part_of IS NULL AND read_wrong IS NULL AND fixed_by IS NULL
        AND kind IN ('bet', 'other') AND deleted_at IS NULL AND posted_at > now() - interval '7 days' ORDER BY random() LIMIT 10) x
      LEFT JOIN tg_channels ch ON ch.handle = x.handle ORDER BY x."postedAt" DESC`);
  return c.json({ posts: rows.map(media(c)) });
});

/** POST /api/admin/tg-posts/:handle/:postId/check {ok} — the admin says the post was read right or wrong. */
tg.post('/admin/tg-posts/:handle/:postId/check', requireAuth, requireAdmin, async (c) => {
  const actor = c.get('user'), handle = c.req.param('handle') || '', postId = Number(c.req.param('postId'));
  const b = await c.req.json().catch(() => ({})) as { ok?: boolean };
  // «Правильно» also takes a doubtful post out of the queue (the admin looked: it was read right)
  const { rowCount } = await pool.query('UPDATE tg_posts SET read_wrong = $3, checked_by = $4, checked_at = now(), doubt = CASE WHEN $3 THEN doubt ELSE NULL END WHERE handle = $1 AND post_id = $2', [handle, postId, b.ok === false, actor.username]);
  audit(actor, 'POST', `/admin/tg-posts/${handle}/${postId}/check`, { ok: b.ok !== false });
  return rowCount ? c.json({ ok: true }) : c.json({ error: 'Пост не знайдено' }, 404);
});

/** POST /api/admin/tg-posts/reread-doubtful — every «Сумнівно» post read again, in the background. */
tg.post('/admin/tg-posts/reread-doubtful', requireAuth, requireAdmin, async (c) => {
  void rereadDoubtful().catch((e) => console.warn('[tg] doubtful:', (e as Error).message));
  audit(c.get('user'), 'POST', '/admin/tg-posts/reread-doubtful', {});
  return c.json({ ok: true });
});

/** POST /api/admin/tg-posts/bulk {items: [{handle, postId}], reason?} — several posts at once made «Інфо» (or a repeat, a poll…). */
tg.post('/admin/tg-posts/bulk', requireAuth, requireAdmin, async (c) => {
  const actor = c.get('user');
  const b = await c.req.json().catch(() => null) as { items?: { handle: string; postId: number }[]; reason?: string | null } | null;
  const items = (b?.items || []).filter((x) => x && typeof x.handle === 'string' && Number(x.postId) > 0).slice(0, 200);
  if (!items.length) return c.json({ error: 'Немає постів' }, 400);
  const reason = ['Повтор', 'Опитування', 'Підсумок', 'Повернення'].includes(String(b?.reason)) ? String(b!.reason) : null;
  for (const x of items) {
    await markRead(x.handle, Number(x.postId), { kind: 'other' }, actor.username).catch(() => {});
    await pool.query(`UPDATE tg_posts SET kind = 'other', reason = $4, result = NULL, our_result = NULL, mismatch = false, settled_by = NULL, fixed_by = $3 WHERE handle = $1 AND post_id = $2`, [x.handle, Number(x.postId), actor.username, reason]);
    await learnFromFix(x.handle, Number(x.postId), { kind: 'other' }, actor.username).catch(() => {});
  }
  audit(actor, 'POST', '/admin/tg-posts/bulk', { n: items.length, reason });
  return c.json({ ok: true, n: items.length });
});

/** POST /api/admin/tg-posts/:handle/:postId/reread — this post read again (the admin's sorting of it dropped). */
tg.post('/admin/tg-posts/:handle/:postId/reread', requireAuth, requireAdmin, async (c) => {
  const handle = c.req.param('handle') || '', postId = Number(c.req.param('postId'));
  const ok = await rereadPost(handle, postId).catch((e: Error) => { console.warn('[tg] reread post:', e.message); return false; });
  if (!ok) return c.json({ error: 'Не вдалося перечитати пост' }, 400);
  audit(c.get('user'), 'POST', `/admin/tg-posts/${handle}/${postId}/reread`, {});
  return c.json({ ok: true });
});

tg.post('/admin/tg-posts/:handle/:postId', requireAuth, requireAdmin, async (c) => {
  const actor = c.get('user');
  const handle = c.req.param('handle') || '', postId = Number(c.req.param('postId'));
  const b = await c.req.json().catch(() => null) as { kind?: string; reason?: string | null; matchId?: string; market?: string; side?: 1 | 2; line?: number; over?: boolean; map?: number; odds?: number | null; remember?: boolean; result?: string | null; stake?: number | null; currency?: string | null } | null;
  if (!b || !postId) return c.json({ error: 'Invalid body' }, 400);
  if (b.kind === 'other') {
    // the admin's status for a post that is not a tip: info, a repeat, a poll, a results summary
    const reason = ['Повтор', 'Опитування', 'Підсумок', 'Результат', 'Повернення'].includes(String(b.reason)) ? String(b.reason) : null;
    await markRead(handle, postId, { kind: 'other' }, actor.username).catch(() => {});
    await pool.query(`UPDATE tg_posts SET kind = 'other', reason = $4, result = NULL, our_result = NULL, mismatch = false, settled_by = NULL, fixed_by = $3 WHERE handle = $1 AND post_id = $2`, [handle, postId, actor.username, reason]);
    await learnFromFix(handle, postId, { kind: 'other' }, actor.username).catch(() => {});
    audit(actor, 'POST', `/admin/tg-posts/${handle}/${postId}`, { kind: 'other', reason });
    return c.json({ ok: true });
  }
  // a match of our feed, or the one read from the post itself (not in the feed: «tg:…»)
  let m: { id: string; game: string; team1: string; team2: string } | undefined = (await tgCandidates()).find((x) => x.id === b.matchId);
  if (!m && b.matchId) {
    const own = (await pool.query<{ match_id: string; game: string | null; team1: string; team2: string }>('SELECT match_id, game, team1, team2 FROM tg_posts WHERE handle = $1 AND post_id = $2 AND match_id = $3', [handle, postId, b.matchId])).rows[0];
    if (own?.team1 && own.team2) m = { id: own.match_id, game: own.game || 'cs2', team1: own.team1, team2: own.team2 };
  }
  if (!m) return c.json({ error: 'Матч не знайдено — оберіть інший' }, 400);
  const mk = b.market || 'Match Winner';
  const ln = Math.abs(Number(b.line) || 1.5), mapN = Math.min(5, Math.max(1, Math.round(Number(b.map) || 1)));
  const market = mk === 'Match Winner' ? 'Match Winner' : mk === 'Total' ? `Total Maps ${b.over === false ? 'Under' : 'Over'} ${Number(b.line || 2.5)}`
    : mk === 'Handicap' ? `Handicap ${Number(b.line) > 0 ? '+' : '-'}${ln}` : mk === 'Map' ? `Map ${mapN} Winner`
    // rounds on one map
    : mk === 'MapHandicap' ? `Map ${mapN} Handicap ${Number(b.line) < 0 ? '-' : '+'}${Math.abs(Number(b.line) || 1.5)}`
    : mk === 'MapTotal' ? `Map ${mapN} Total ${b.over === false ? 'Under' : 'Over'} ${Math.abs(Number(b.line) || 26.5)}` : '';
  if (!market) return c.json({ error: 'Невідомий ринок' }, 400);
  const pick = mk === 'Total' || mk === 'MapTotal' ? '' : b.side === 2 ? m.team2 : m.team1;
  const odds = b.odds != null && Number(b.odds) > 1 ? Number(b.odds) : null;
  await markRead(handle, postId, { kind: 'bet', matchId: m.id, market, pick: pick || null, odds }, actor.username).catch(() => {});
  await pool.query(
    `UPDATE tg_posts SET kind = 'bet', reason = NULL, game = $3, match_id = $4, team1 = $5, team2 = $6, market = $7, pick = $8, odds = $9,
        result = CASE WHEN $11::text = 'auto' THEN CASE slip WHEN 'won' THEN 'Win' WHEN 'lost' THEN 'Loss' ELSE NULL END ELSE $12::text END,
        settled_by = CASE WHEN $11::text = 'auto' THEN NULL WHEN $12::text IS NULL THEN NULL ELSE 'admin' END,
        score = NULL, our_result = NULL, mismatch = false, fixed_by = $10 WHERE handle = $1 AND post_id = $2`,
    // result: 'auto' (from the slip, then our check), 'pending' (open — our check closes it), or the admin's Win / Loss / Void
    [handle, postId, m.game, m.id, m.team1, m.team2, market, pick, odds, actor.username, ['Win', 'Loss', 'Void', 'pending'].includes(String(b.result)) ? 'set' : 'auto', ['Win', 'Loss', 'Void'].includes(String(b.result)) ? String(b.result) : null]);
  await learnFromFix(handle, postId, { kind: 'bet', game: m.game, team1: m.team1, team2: m.team2, market, pick: pick || null, odds }, actor.username).catch(() => {});
  if (b.remember && mk === 'Match Winner') await pool.query(`UPDATE tg_channels SET rules = rules || jsonb_build_object('oddsOnly', $2::text) WHERE handle = $1`, [handle, b.side === 2 ? 'p2' : 'p1']);
  // the sum the admin typed (the slip's «Сумма»): kept with the channel's currency unless one is given
  if (b.stake !== undefined) {
    const st = b.stake != null && Number(b.stake) > 0 ? Math.round(Number(b.stake) * 100) / 100 : null;
    const cur = b.currency ? String(b.currency).toUpperCase().slice(0, 8) : null;
    await pool.query(`UPDATE tg_posts SET stake = $3, currency = CASE WHEN $3::numeric IS NULL THEN currency ELSE COALESCE($4, (SELECT ch.profile->>'currency' FROM tg_channels ch WHERE ch.handle = $1), currency) END,
        payout = CASE WHEN $3::numeric IS NULL THEN payout WHEN odds IS NOT NULL THEN round($3::numeric * odds, 2) ELSE payout END WHERE handle = $1 AND post_id = $2`, [handle, postId, st, cur]);
  }
  // a tip with a slip whose money was never read: OCR reads it now, so it is in «Квитки зі ставками»
  await fillSortedMoney(handle, postId).catch(() => 0);
  void settleTgTips().catch(() => {});
  audit(actor, 'POST', `/admin/tg-posts/${handle}/${postId}`, { kind: 'bet', match: `${m.team1} — ${m.team2}`, market, pick, odds, remember: !!b.remember });
  return c.json({ ok: true });
});

/** POST /api/admin/tg-posts/:handle/:postId/extra — one more bet from the same post (two bets on one screenshot):
 *  a row of its own (post id × 1000 + n, part_of = the post) that the admin then fills like any tip. */
tg.post('/admin/tg-posts/:handle/:postId/extra', requireAuth, requireAdmin, async (c) => {
  const actor = c.get('user'), handle = c.req.param('handle') || '', postId = Number(c.req.param('postId'));
  const main = (await pool.query<{ posted_at: Date; text: string; photos: string[] | null; ocr: string | null }>('SELECT posted_at, text, photos, ocr FROM tg_posts WHERE handle = $1 AND post_id = $2', [handle, postId])).rows[0];
  if (!main || postId >= 1e6) return c.json({ error: 'Пост не знайдено' }, 404);
  const n = Number((await pool.query<{ n: string }>('SELECT count(*) AS n FROM tg_posts WHERE handle = $1 AND part_of = $2', [handle, postId])).rows[0]?.n || 0) + 1;
  if (n > 9) return c.json({ error: 'Забагато ставок в одному пості' }, 400);
  const id = postId * 1000 + n;
  await pool.query(`INSERT INTO tg_posts(handle, post_id, posted_at, text, kind, reason, photos, ocr, part_of, read_by, fixed_by)
    VALUES ($1, $2, $3, $4, 'unknown', 'Додано вручну — оберіть матч і ставку', $5, $6, $7, 'admin', NULL) ON CONFLICT (handle, post_id) DO NOTHING`,
    [handle, id, main.posted_at, `Ще одна ставка з поста №${postId}`, main.photos ?? [], main.ocr, postId]);
  audit(actor, 'POST', `/admin/tg-posts/${handle}/${postId}/extra`, { id });
  return c.json({ ok: true, postId: id });
});

/** POST /api/admin/tg-sources/golden — every reader reads again the posts the admin sorted (≈6 s a request): who reads right. */
tg.post('/admin/tg-sources/golden', requireAuth, requireAdmin, async (c) => {
  if (goldenRun.running) return c.json({ ok: true, running: true });
  void runGolden().catch((e) => console.warn('[tg] golden:', (e as Error).message));
  audit(c.get('user'), 'POST', '/admin/tg-sources/golden', {});
  return c.json({ ok: true, running: true });
});

/** POST /api/admin/tg-sources/preview {link} — what the channel looks like before adding it. */
tg.post('/admin/tg-sources/preview', requireAuth, requireAdmin, async (c) => {
  const b = await c.req.json().catch(() => null) as { link?: string } | null;
  return c.json(await previewChannel(String(b?.link || '')));
});

/** POST /api/admin/tg-sources {link, game, test} — add a channel (a test one stays hidden from users) and read it right away. */
tg.post('/admin/tg-sources', requireAuth, requireAdmin, async (c) => {
  const actor = c.get('user');
  const b = await c.req.json().catch(() => null) as { link?: string; game?: string; test?: boolean } | null;
  let handle = publicHandle(b?.link), priv: { id: string; invite: string; title: string; subscribers: number | null } | null = null;
  const inv = handle ? null : inviteHash(b?.link);
  if (inv) {
    // a private channel: our Telegram account joins it by the invite, then it is read like any other
    if (!accountEnabled()) return c.json({ error: 'Для приватних каналів підключіть акаунт Telegram (TG_API_ID, TG_API_HASH, TG_SESSION)' }, 400);
    try { const j = await joinInvite(inv); priv = { id: j.id, invite: inv, title: j.title, subscribers: j.subscribers }; handle = privateHandle(j.id); } catch (e) { return c.json({ error: `Telegram: ${(e as Error).message.slice(0, 160)}` }, 400); }
  }
  if (!handle) return c.json({ error: 'Потрібне посилання t.me/…, @нікнейм або запрошення t.me/+…' }, 400);
  const game = b?.game === 'cs2' || b?.game === 'dota2' ? b.game : 'both';
  await pool.query(`INSERT INTO tg_channels(handle, game, is_test, added_by) VALUES($1,$2,$3,$4)
    ON CONFLICT (handle) DO UPDATE SET game = EXCLUDED.game, is_test = tg_channels.is_test AND EXCLUDED.is_test, paused = false`, [handle, game, b?.test !== false, `@${actor.username}`]);
  if (priv) await pool.query('UPDATE tg_channels SET private_id = $2, invite = $3, title = COALESCE(title, $4), subscribers = COALESCE(subscribers, $5) WHERE handle = $1', [handle, priv.id, priv.invite, priv.title, priv.subscribers]);
  audit(actor, 'POST', '/admin/tg-sources', { handle, game, test: b?.test !== false });
  // reading takes a while (screenshots, ≈6 s a post with the AI reader): it runs on, the list shows the progress
  void firstRead(handle).catch((e) => console.warn(`[tg] add ${handle}:`, (e as Error).message));
  return c.json({ ok: true, handle, started: true });
});

/** POST /api/admin/tg-sources/:handle/public {shown} — «Показувати користувачам»: a test channel (only the admin sees it) or one in the app. */
tg.post('/admin/tg-sources/:handle/public', requireAuth, requireAdmin, async (c) => {
  const actor = c.get('user'), handle = c.req.param('handle') || '';
  const b = await c.req.json().catch(() => ({})) as { shown?: boolean };
  const { rowCount } = await pool.query('UPDATE tg_channels SET is_test = $2 WHERE handle = $1', [handle, !b.shown]);
  if (!rowCount) return c.json({ error: 'Канал не знайдено' }, 404);
  audit(actor, 'POST', `/admin/tg-sources/${handle}/public`, { shown: !!b.shown });
  return c.json({ ok: true });
});

/** POST /api/admin/tg-sources/:handle/currency {currency} — the currency of the channel's slips (a site's coins are roubles); null = as read.
 *  Its slips already read take it at once. */
tg.post('/admin/tg-sources/:handle/currency', requireAuth, requireAdmin, async (c) => {
  const actor = c.get('user'), handle = c.req.param('handle') || '';
  const b = await c.req.json().catch(() => ({})) as { currency?: string | null };
  const cur = b.currency ? String(b.currency).toUpperCase() : null;
  if (cur && !['RUB', 'UAH', 'USD', 'USDT', 'EUR', 'KZT'].includes(cur)) return c.json({ error: 'Невідома валюта' }, 400);
  const { rowCount } = await pool.query(`UPDATE tg_channels SET profile = CASE WHEN $2::text IS NULL THEN COALESCE(profile, '{}'::jsonb) - 'currency' ELSE COALESCE(profile, '{}'::jsonb) || jsonb_build_object('currency', $2::text) END WHERE handle = $1`, [handle, cur]);
  if (!rowCount) return c.json({ error: 'Канал не знайдено' }, 404);
  if (cur) await pool.query(`UPDATE tg_posts SET currency = $2 WHERE handle = $1 AND (stake IS NOT NULL OR payout IS NOT NULL)`, [handle, cur]);
  audit(actor, 'POST', `/admin/tg-sources/${handle}/currency`, { currency: cur });
  return c.json({ ok: true });
});

/** POST /api/admin/tg-sources/:handle/pause {paused} — stop / start reading. */
tg.post('/admin/tg-sources/:handle/pause', requireAuth, requireAdmin, async (c) => {
  const actor = c.get('user'), handle = c.req.param('handle') || '';
  const b = await c.req.json().catch(() => ({})) as { paused?: boolean };
  const { rowCount } = await pool.query('UPDATE tg_channels SET paused = $2, auto_paused = NULL WHERE handle = $1', [handle, !!b.paused]);
  if (!rowCount) return c.json({ error: 'Канал не знайдено' }, 404);
  audit(actor, 'POST', `/admin/tg-sources/${handle}/pause`, { paused: !!b.paused });
  // started again: read it now, not at the next 10-minute pass (the card shows the progress)
  if (!b.paused) void collectChannel(handle).then(() => settleTgTips()).catch((e) => console.warn(`[tg] ${handle}:`, (e as Error).message));
  return c.json({ ok: true });
});

/** POST /api/admin/tg-sources/:handle/refresh — read the channel now (or all of them with handle «all»). */
tg.post('/admin/tg-sources/:handle/refresh', requireAuth, requireAdmin, async (c) => {
  const handle = c.req.param('handle') || '';
  if (handle === 'all') { void tgCycle().catch(() => {}); return c.json({ ok: true, started: true }); }
  // reading screenshots takes seconds a post: the pass runs on, the admin reloads the list
  void collectChannel(handle).then(() => settleTgTips()).catch((e) => console.warn(`[tg] ${handle}:`, (e as Error).message));
  return c.json({ ok: true, started: true });
});

/** POST /api/admin/tg-sources/:handle/reread — read the channel's saved posts again (after GEMINI_API_KEY is added, say); manual fixes stay. */
tg.post('/admin/tg-sources/:handle/reread', requireAuth, requireAdmin, async (c) => {
  const actor = c.get('user'), handle = c.req.param('handle') || '';
  // only the posts still on the channel's page can be read again (t.me/s shows the last ~20)
  const page = await fetchChannelPage(handle).catch(() => null);
  const ids = (page?.posts || []).map((p) => p.id);
  const { rowCount } = await pool.query('UPDATE tg_posts SET photos = NULL WHERE handle = $1 AND fixed_by IS NULL AND post_id = ANY($2::int[])', [handle, ids]);
  audit(actor, 'tg_channel_reread', handle, { posts: rowCount });
  void rereadChannel(handle, rowCount || 0).catch((e) => console.warn(`[tg] reread ${handle}:`, (e as Error).message));
  return c.json({ ok: true, posts: rowCount || 0 });
});

/** DELETE /api/admin/tg-sources/:handle — remove a test channel with its posts. */
tg.delete('/admin/tg-sources/:handle', requireAuth, requireAdmin, async (c) => {
  const actor = c.get('user'), handle = c.req.param('handle') || '';
  const { rowCount } = await pool.query('DELETE FROM tg_channels WHERE handle = $1 AND is_test', [handle]);
  if (!rowCount) return c.json({ error: 'Видалити можна лише тестовий канал' }, 400);
  await pool.query('DELETE FROM tg_posts WHERE handle = $1', [handle]);
  audit(actor, 'DELETE', `/admin/tg-sources/${handle}`, {});
  return c.json({ ok: true });
});

/** POST /api/admin/tg-posts/:handle/:postId/resolve {who: 'channel' | 'ours'} — a mismatch closed by the admin. */
tg.post('/admin/tg-posts/:handle/:postId/resolve', requireAuth, requireAdmin, async (c) => {
  const actor = c.get('user'), handle = c.req.param('handle') || '', postId = Number(c.req.param('postId'));
  const b = await c.req.json().catch(() => ({})) as { who?: string };
  const who = b.who === 'channel' ? 'channel' : 'ours';
  const { rowCount } = await pool.query(
    `UPDATE tg_posts SET result = CASE WHEN $3 = 'ours' THEN our_result ELSE result END, our_result = CASE WHEN $3 = 'channel' THEN result ELSE our_result END,
       mismatch = false, settled_by = 'admin', fixed_by = $4 WHERE handle = $1 AND post_id = $2 AND kind = 'bet'`, [handle, postId, who, actor.username]);
  audit(actor, 'POST', `/admin/tg-posts/${handle}/${postId}/resolve`, { who });
  return rowCount ? c.json({ ok: true }) : c.json({ error: 'Пост не знайдено' }, 404);
});

/** POST /api/admin/tg-sources/:handle/archive {pages} — older posts (before the oldest we have), read in the background. */
tg.post('/admin/tg-sources/:handle/archive', requireAuth, requireAdmin, async (c) => {
  const actor = c.get('user'), handle = c.req.param('handle') || '';
  const b = await c.req.json().catch(() => ({})) as { pages?: number };
  const pages = Math.min(10, Math.max(1, Math.round(Number(b.pages) || 5)));
  audit(actor, 'POST', `/admin/tg-sources/${handle}/archive`, { pages });
  void collectArchive(handle, pages).catch((e) => console.warn(`[tg] archive ${handle}:`, (e as Error).message));
  return c.json({ ok: true, started: true, pages });
});

/** GET /api/admin/tg-sources/:handle/stats — profit by day (the channel's results and ours), by game / market, streaks, the channel's own summaries. */
tg.get('/admin/tg-sources/:handle/stats', requireAuth, requireAdmin, async (c) => {
  const handle = c.req.param('handle') || '';
  const { rows } = await pool.query<{ day: string; dow: number; game: string | null; market: string; odds: number | null; result: string | null; our_result: string | null; tier: string | null }>(
    `SELECT to_char(p.posted_at AT TIME ZONE 'Europe/Kyiv', 'YYYY-MM-DD') AS day, extract(isodow FROM p.posted_at AT TIME ZONE 'Europe/Kyiv')::int AS dow, p.game, p.market, p.odds::float AS odds, p.result, p.our_result,
            COALESCE(p.tier, (SELECT h.tier FROM matches_history h WHERE h.match_id = p.match_id LIMIT 1)) AS tier FROM tg_posts p
      WHERE p.handle = $1 AND p.kind = 'bet' ORDER BY p.posted_at`, [handle]);
  const unit = (r: string | null, o: number | null) => (!o ? 0 : r === 'Win' ? (o - 1) * 100 : r === 'Loss' ? -100 : 0);
  // profit by day, cumulative
  const byDay = new Map<string, { claimed: number; ours: number }>();
  for (const r of rows) { const d = byDay.get(r.day) || { claimed: 0, ours: 0 }; d.claimed += unit(r.result, r.odds); d.ours += unit(r.our_result ?? r.result, r.odds); byDay.set(r.day, d); }
  let ca = 0, oa = 0;
  const chart = [...byDay.entries()].sort().map(([day, v]) => ({ day, claimed: Math.round((ca += v.claimed)), ours: Math.round((oa += v.ours)) }));
  // by game and by market
  const kindOf = (m: string) => /^Map \d (Total|Handicap)/.test(m) ? 'Карта: тотал/фора' : /^Map \d Winner/.test(m) ? 'Карта' : /^Total/.test(m) ? 'Тотал' : /^Handicap/.test(m) ? 'Фора' : m === 'Express' ? 'Експрес' : 'Матч';
  const group = (key: (r: typeof rows[number]) => string) => {
    const g = new Map<string, { won: number; lost: number; profit: number; priced: number }>();
    for (const r of rows) { const res = r.our_result ?? r.result; if (res !== 'Win' && res !== 'Loss') continue; const x = g.get(key(r)) || { won: 0, lost: 0, profit: 0, priced: 0 }; if (res === 'Win') x.won++; else x.lost++; if (r.odds) { x.profit += unit(res, r.odds); x.priced++; } g.set(key(r), x); }
    return [...g.entries()].map(([name, x]) => ({ name, won: x.won, lost: x.lost, winrate: Math.round((x.won / (x.won + x.lost)) * 100), roi: x.priced ? Math.round(x.profit / x.priced) : null })).sort((a, b) => b.won + b.lost - (a.won + a.lost));
  };
  // streaks
  let best = 0, worst = 0, cur = 0;
  for (const r of rows) { const res = r.our_result ?? r.result; if (res === 'Win') cur = cur > 0 ? cur + 1 : 1; else if (res === 'Loss') cur = cur < 0 ? cur - 1 : -1; else continue; best = Math.max(best, cur); worst = Math.min(worst, cur); }
  // the channel's own summaries next to our results of the same period (the day before the summary)
  const claims = (await pool.query<{ posted_at: string; claim: { won?: number; total?: number; period?: string }; text: string }>(
    `SELECT posted_at, claim, text FROM tg_posts WHERE handle = $1 AND claim IS NOT NULL ORDER BY posted_at DESC LIMIT 10`, [handle])).rows;
  const summaries = [];
  for (const cl of claims) {
    const at = new Date(cl.posted_at).getTime(); // pg gives a Date here, not a string
    const day = new Date(at - 86_400_000 + 2 * 3_600_000).toISOString().slice(0, 10), own = new Date(at).toISOString().slice(0, 10);
    const ours = rows.filter((r) => r.day === day || r.day === own).map((r) => r.our_result ?? r.result).filter((x) => x === 'Win' || x === 'Loss');
    summaries.push({ at: cl.posted_at, period: cl.claim.period || null, claimed: { won: cl.claim.won ?? null, total: cl.claim.total ?? null }, ours: { won: ours.filter((x) => x === 'Win').length, total: ours.length } });
  }
  // the channel's money slip by slip (its main currency): the balance after each settled slip
  const mrows = (await pool.query<{ post_id: number; at: string; currency: string; result: string; stake: number; payout: number | null; odds: number | null }>(
    `SELECT post_id, posted_at AS at, currency, result, stake::float AS stake, payout::float AS payout, odds::float AS odds FROM tg_posts
      WHERE handle = $1 AND kind = 'bet' AND stake IS NOT NULL AND currency IS NOT NULL AND result IN ('Win', 'Loss', 'Void') ORDER BY posted_at`, [handle])).rows;
  const cnt = new Map<string, number>(); for (const r of mrows) cnt.set(r.currency, (cnt.get(r.currency) || 0) + 1);
  const mainCur = [...cnt.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  let bal = 0;
  const money = mainCur ? { currency: mainCur, points: mrows.filter((r) => r.currency === mainCur).map((r) => ({ postId: Number(r.post_id), at: r.at, balance: Math.round((bal += r.result === 'Win' ? (r.payout ?? r.stake * (r.odds ?? 1)) - r.stake : r.result === 'Loss' ? -r.stake : 0) * 100) / 100 })) } : null;
  // «Відіграш»: the stake after a lost slip against the stake after a won one (its main currency, 3+ of each)
  const cm = mrows.filter((r) => r.currency === mainCur);
  const chase = chaseOf(cm.map((r) => ({ stake: r.stake, result: r.result })));
  // «Великі ставки», «вінрейт у грошах» and the warning: a high winrate while the money is in the red
  const wl = rows.reduce((a, r) => { const res = r.our_result ?? r.result; if (res === 'Win') a.w++; else if (res === 'Loss') a.l++; return a; }, { w: 0, l: 0 });
  const risk = stakeRiskOf(cm.map((r) => ({ postId: Number(r.post_id), stake: r.stake, result: r.result, profit: r.result === 'Win' ? (r.payout ?? r.stake * (r.odds ?? 1)) - r.stake : r.result === 'Loss' ? -r.stake : 0 })),
    wl.w + wl.l ? Math.round((wl.w / (wl.w + wl.l)) * 100) : null);
  if (money && risk?.big.length) { const bigIds = new Set(risk.big.map((x) => x.postId)); for (const p of money.points as { postId: number; big?: boolean }[]) if (bigIds.has(p.postId)) p.big = true; }
  // «Порівняння місяців»: each month's tips, wins, ROI (1 unit a tip) and the slips' money in the main currency
  const mon = new Map<string, { won: number; lost: number; profit: number; priced: number; money: number; slips: number; staked: number }>();
  const mOf = (k: string) => { let x = mon.get(k); if (!x) { x = { won: 0, lost: 0, profit: 0, priced: 0, money: 0, slips: 0, staked: 0 }; mon.set(k, x); } return x; };
  for (const r of rows) { const res = r.our_result ?? r.result; if (res !== 'Win' && res !== 'Loss') continue; const x = mOf(r.day.slice(0, 7)); if (res === 'Win') x.won++; else x.lost++; if (r.odds) { x.profit += unit(res, r.odds); x.priced++; } }
  const kyivMonth = (at: string) => new Date(new Date(at).getTime()).toLocaleDateString('sv-SE', { timeZone: 'Europe/Kyiv' }).slice(0, 7);
  for (const r of mrows) { if (r.currency !== mainCur) continue; const x = mOf(kyivMonth(r.at)); x.slips++; x.staked += r.stake; x.money += r.result === 'Win' ? (r.payout ?? r.stake * (r.odds ?? 1)) - r.stake : r.result === 'Loss' ? -r.stake : 0; }
  const nowM = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Kyiv' }).slice(0, 7);
  mOf(nowM);
  const months = [...mon.entries()].sort((a, b) => b[0].localeCompare(a[0])).map(([month, x]) => ({
    month, won: x.won, lost: x.lost, winrate: x.won + x.lost ? Math.round((x.won / (x.won + x.lost)) * 100) : null, roi: x.priced ? Math.round(x.profit / x.priced) : null,
    money: x.slips ? Math.round(x.money * 100) / 100 : null, slips: x.slips, moneyRoi: x.staked ? Math.round((x.money / x.staked) * 1000) / 10 : null }));
  // «Чесність»: what the channel does with the tips that lost — deleted, edited, marked won while our score says lost, left unclosed
  const hn = (await pool.query<{ deleted: string; edited: string; claimed: string; open: string; settled: string }>(
    `SELECT count(*) FILTER (WHERE deleted_at IS NOT NULL AND COALESCE(our_result, result) = 'Loss') AS deleted,
            count(*) FILTER (WHERE edited_at IS NOT NULL AND deleted_at IS NULL AND COALESCE(our_result, result) = 'Loss') AS edited,
            count(*) FILTER (WHERE result = 'Win' AND our_result = 'Loss') AS claimed,
            count(*) FILTER (WHERE settled_by = 'ours') AS open,
            count(*) FILTER (WHERE COALESCE(our_result, result) IN ('Win', 'Loss')) AS settled
       FROM tg_posts WHERE handle = $1 AND kind = 'bet'`, [handle])).rows[0];
  const bad = Number(hn.deleted) + Number(hn.edited) + Number(hn.claimed), settled = Number(hn.settled);
  const honesty = { deletedAfterLoss: Number(hn.deleted), editedAfterLoss: Number(hn.edited), claimedWin: Number(hn.claimed), notClosed: Number(hn.open), score: settled >= 5 ? Math.max(0, Math.round(100 - (bad / settled) * 100)) : null };
  // «Кф проти ринку»: the tip's odds against the price just before the match
  const cl = (await pool.query<{ n: string; avg: string | null; better: string }>(
    `SELECT count(*) AS n, avg(odds / closing_odds - 1) AS avg, count(*) FILTER (WHERE odds > closing_odds) AS better FROM tg_posts
      WHERE handle = $1 AND kind = 'bet' AND closing_odds > 1 AND odds > 1`, [handle])).rows[0];
  const clv = Number(cl.n) ? { n: Number(cl.n), avg: Math.round(Number(cl.avg || 0) * 1000) / 10, better: Math.round((Number(cl.better) / Number(cl.n)) * 100) } : null;
  const oddsBand = (o: number | null) => (!o ? 'без кф' : o < 1.5 ? 'до 1,50' : o < 2 ? '1,50 – 2,00' : '2,00 і більше');
  const byOdds = group((r) => oddsBand(r.odds)).filter((x) => x.name !== 'без кф').sort((a, b) => ['до 1,50', '1,50 – 2,00', '2,00 і більше'].indexOf(a.name) - ['до 1,50', '1,50 – 2,00', '2,00 і більше'].indexOf(b.name));
  const TIERS = ['Тір S', 'Тір A', 'Тір B', 'Тір C', 'Тір D', 'Тір невідомий'];
  const byTier = group((r) => (r.tier ? `Тір ${r.tier.toUpperCase()}` : 'Тір невідомий')).sort((a, b) => TIERS.indexOf(a.name) - TIERS.indexOf(b.name));
  const byWeekday = group((r) => (r.dow >= 6 ? 'Сб – Нд' : 'Пн – Пт')).sort((a, b) => b.name.localeCompare(a.name));
  // «Профіль каналу»: when it posts (Kyiv hours), its usual stake, the losses on risky odds (2.5+) and the ROI without them
  const hrs = (await pool.query<{ h: number; n: string }>(`SELECT extract(hour FROM posted_at AT TIME ZONE 'Europe/Kyiv')::int AS h, count(*) AS n FROM tg_posts WHERE handle = $1 AND kind = 'bet' GROUP BY 1`, [handle])).rows;
  const hours = Array.from({ length: 24 }, (_, h) => Number(hrs.find((x) => x.h === h)?.n || 0));
  const settledRows = rows.filter((r) => (r.our_result ?? r.result) === 'Win' || (r.our_result ?? r.result) === 'Loss');
  const risky = settledRows.filter((r) => (r.odds ?? 0) >= 2.5), safe = settledRows.filter((r) => r.odds && r.odds < 2.5);
  const roiOf = (xs: typeof rows) => { const pr = xs.filter((r) => r.odds); return pr.length ? Math.round(pr.reduce((x, r) => x + unit(r.our_result ?? r.result, r.odds), 0) / pr.length) : null; };
  const stakes = cm.map((r) => r.stake).sort((a, b) => a - b);
  const profile = {
    hours, usualStake: stakes.length >= 3 ? stakes[Math.floor(stakes.length / 2)] : null, biggestStake: stakes.length ? stakes[stakes.length - 1] : null, currency: mainCur || null,
    risky: { n: risky.length, won: risky.filter((r) => (r.our_result ?? r.result) === 'Win').length, losses: settledRows.filter((r) => (r.our_result ?? r.result) === 'Loss').length,
      riskyLosses: risky.filter((r) => (r.our_result ?? r.result) === 'Loss').length, roiWithout: risky.length ? roiOf(safe) : null },
  };
  return c.json({ profile, money, chase, risk, months, chart, byGame: group((r) => (r.game === 'dota2' ? 'Dota 2' : 'CS2')), byMarket: group((r) => kindOf(r.market)), byOdds, byTier, byWeekday, honesty, clv, streaks: { best, worst, current: cur }, summaries });
});

/** GET /api/admin/tg-sources/copies — who copies whom: the same bet (match, market, side) posted later by another channel (≤ 2 days). */
tg.get('/admin/tg-sources/copies', requireAuth, requireAdmin, async (c) => c.json(await copyEdges()));

/** POST /api/admin/tg-sources/verify — run our check now; returns how many tips it closed and its last errors / notes. */
tg.post('/admin/tg-sources/verify', requireAuth, requireAdmin, async (c) => {
  const n = await verifyTips().catch((e) => { verifyErrors.push(`verify: ${(e as Error).message}`); return 0; });
  const maps = (await pool.query(`SELECT game, to_char(date, 'YYYY-MM-DD') AS date, team1, team2, winners, source FROM match_maps ORDER BY updated_at DESC LIMIT 15`).catch(() => ({ rows: [] }))).rows;
  // the tips still open: why
  const open = (await pool.query<{ handle: string; post_id: number; match_id: string | null; team1: string; team2: string; market: string; game: string | null; day: string }>(
    `SELECT handle, post_id, match_id, team1, team2, market, game, to_char(posted_at AT TIME ZONE 'Europe/Kyiv', 'YYYY-MM-DD') AS day FROM tg_posts
      WHERE kind = 'bet' AND our_result IS NULL AND team1 IS NOT NULL AND posted_at > now() - interval '14 days' ORDER BY posted_at DESC LIMIT 15`)).rows;
  const why = [];
  for (const r of open) why.push(`${r.handle}/${r.post_id} ${r.team1} — ${r.team2} · ${r.market}: ${await explainTip(r).catch((e) => (e as Error).message)}`);
  return c.json({ checked: n, errors: verifyErrors.slice(-10), notes: diag.slice(-15), open: why, maps });
});

export default tg;
